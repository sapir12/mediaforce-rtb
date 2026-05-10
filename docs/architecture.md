# Architecture Deep Dive

## System Context

The DSP (Demand-Side Platform) sits between advertisers and ad exchanges.
Advertisers load campaigns and budgets. Exchanges send us bid requests (OpenRTB 2.x)
from publishers. We have ~100ms to respond; internally we target ≤20ms.

At 1M bid requests/second and a ~2% win rate, we place ~20,000 bids/second.
The ratio matters: **98% of work is filtering and scoring, not bidding**.

---

## Three Planes

### Data Plane (hot path)

Everything in the critical request path. Must be:
- In-process or backed by sub-millisecond stores
- Free of DNS lookups, service registry calls, or database writes
- Stateless horizontally — any node can serve any request

Components:
- Bidding Engine (in-process)
- Static Index (compiled, in-process)
- Dynamic Filters (in-process)
- Feature Store client (Redis/Aerospike with connection pool)
- Bid Context Store client (write-after-bid, async is acceptable)
- ML Model Weights (loaded into process memory at startup)
- Local Budget Lease (in-process per-campaign state)

### Control Plane (slow path — seconds to minutes)

Configuration, discovery, and budget distribution.

Components:
- Campaign Config Service — watches Postgres, compiles and pushes versioned snapshots
- Budget Manager — receives win events, re-issues leases to bidding nodes every 30 seconds
- Service Registry (Consul / etcd / k8s) — endpoint discovery at startup only
- Model Registry — serves weight artifacts to bidding nodes on version bump

**Critical rule:** Bidding nodes NEVER call control-plane services per request.
They cache all control-plane data locally and refresh in the background.

### Async Plane (event-driven)

Decoupled from real-time bidding. Latency tolerance: seconds to minutes.

Components:
- Event Pipeline (Kafka/MSK or Kinesis) — win/loss/impression/click/conversion events
- Attribution Service — dedup → context lookup → produce AttributedEvent
- OLAP Reporting (ClickHouse/Druid) — aggregation, dashboards, pacing reporting
- ML Training Pipeline — offline batch, uses attributed events as training data
- Budget Reconciliation — consumes win events, updates global spend totals

---

## Bidding Server Startup Sequence

```
1. Pull versioned config snapshot from Config Service (HTTP call, one-time)
2. Compile campaign targeting index (in-process, ~100ms for 10k campaigns)
3. Load ML model weights from Model Registry (one-time)
4. Request initial budget leases from Budget Manager (one-time per campaign)
5. Resolve service endpoints (feature store, context store) from Service Registry or
   environment variables — store in local cache
6. Open persistent connection pools to feature store and context store
7. Start accepting bid requests
8. Background: watch Config Service for updates, refresh index atomically on change
9. Background: request new budget leases every 30 seconds
10. Background: flush win events to event pipeline asynchronously
```

---

## Static Index Construction

The `compileCampaignIndex` function builds an inverted index:

```
Key:   "country:deviceType:adSize:exchange"
Value: Set<campaignId>
```

Example entries:
```
"US:mobile:300x250:appnexus" → { "camp-001", "camp-003", "camp-004" }
"US:desktop:728x90:appnexus" → { "camp-002" }
"UK:mobile:320x50:pubmatic"  → { "camp-003" }
```

For a campaign with 2 countries × 2 devices × 3 ad sizes × 3 exchanges,
the compiler writes 36 index entries. Lookup is O(1) regardless of total campaign count.

Config refresh: the compiler runs in a background thread on config change.
The new index is swapped in atomically (reference swap). In-flight requests
complete using the old index. No locking required.

---

## Budget Pacing Model

### Lease Lifecycle
```
Budget Manager                    Bidding Node
     |                                 |
     |-------- issue 30s lease ------->|
     |         (dailyBudget / N)       |
     |                                 |  checkPacing() → read-only, probabilistic
     |                                 |  consumeLease() → decrement local counter
     |<-------- win event (async) -----|
     |    (for reconciliation only)    |
     |-------- renew lease ----------->|  (background, every 30s)
```

### Pacing Algorithm
```
pacingRatio     = spentThisSecond / pacingTargetPerSecond
pacingMultiplier = clamp(2 - pacingRatio, 0, 1)
allowed          = random() < pacingMultiplier
```

At `pacingRatio = 0.5`: multiplier = 1.0 → always allowed
At `pacingRatio = 1.0`: multiplier = 1.0 → always allowed
At `pacingRatio = 1.5`: multiplier = 0.5 → 50% chance
At `pacingRatio = 2.0`: multiplier = 0.0 → blocked

The randomisation prevents all nodes from synchronising their throttle,
which would create bursty traffic patterns.

---

## Internal Allocation

### Problem
If we always pick the highest raw bidCpm, a single well-funded high-CPC campaign
wins every auction. Other campaigns never get impressions, even if their targeting is valid.

### Solution: adjustedScore
```
adjustedScore = expectedValue
              × pacingMultiplier      # are we ahead or behind pace?
              × priorityMultiplier    # advertiser's campaign priority (0.5–2.0)
              × explorationMultiplier # 1.1 for cold users (gather training data)
```

Then: take top-5 by adjustedScore, perform **weighted random selection**.

Weighted random means: a campaign with adjustedScore = 0.20 wins ~4× more often
than one with adjustedScore = 0.05, but both win some fraction of the time.

The **bid price sent to the exchange** is still `bidCpm` (value-based).
`adjustedScore` is only used for internal ranking.

---

## ML Inference Pipeline

### Online Path (hot path)
```
FeatureStore.getFeatures(userId, campaignId)   # ~1ms Redis read
predictCtr(features)                           # ~1µs logistic regression
bidCpm = min(ctr * targetCpc * 1000, maxBidCpm)
```

### Offline Path (async, every few hours)
```
AttributedEvents → feature engineering → train new LR model
→ version artifact → push weights to Config Service
→ bidding nodes load new weights on next config refresh
```

### Cold-User Handling
Users with no history in the feature store get conservative default features.
The explorationMultiplier gives these bids a 10% score bonus so we still
bid on cold users and collect training signal.

---

## Attribution Model

### Why bidId is the only key we need
The exchange fires all downstream events (impression, click, conversion) with a
`bidId` that matches the `BidRequest.id`. We only need to store context for
requests where we actually bid (~1–3%).

### 7-Day TTL
Last-click attribution windows are typically 1–30 days.
We use 7 days as a conservative default. Events arriving after TTL expiry
are marked as `expired_bid_context` in the dead-letter queue.

### Deduplication
At-least-once delivery from Kafka means any event might arrive twice.
The exchange might also fire its own impression pixel in addition to ours.
`EventDeduplicator` uses Redis `SET NX` with a matching 7-day TTL.
