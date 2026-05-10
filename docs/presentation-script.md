# 30-Minute Presentation Script

Audience: senior/principal engineers and engineering managers.
Format: whiteboard + live demo.
Goal: show you can design, build, and reason about a production-grade RTB system.

---

## Minute 0–3 — Set the Stage

> "The problem is deceptively simple on the surface:
> an exchange sends us a bid request, we have 100ms to respond.
> But behind that 100ms window is 1 million of these per second, a budget that must not
> blow up, a machine-learning model that needs to score them, and events that trickle in
> hours later with only a bid ID to identify them.
> Let me walk you through how I'd architect this."

Sketch the basic exchange → DSP → exchange response loop on the whiteboard.

Key numbers to state up front:
- 1,000,000 bid requests / second
- 100ms exchange timeout, 20–30ms internal budget
- ~1–3% win rate → ~10,000–30,000 actual bids/second
- 7-day attribution window

---

## Minute 3–8 — High-Level Architecture

Draw (or show diagram 1 from docs/diagrams.md):
- Exchanges on the left
- Load balancer → bidding servers (stateless, horizontally scalable)
- Feature store (Redis/Aerospike)
- Bid context store (Redis/Aerospike — 7-day TTL)
- Config service + Budget Manager feeding the bidding servers
- Async event pipeline (Kafka) → Attribution Service → OLAP

**Key point to make:**
> "I split the system into three planes.
> The data plane is the hot path — it must never call a database or service registry.
> The control plane handles config distribution and budget leases on a slow background cycle.
> The async plane handles attribution, reporting, and model training completely decoupled."

---

## Minute 8–15 — The Hot Bid Path

Walk through the bid request flow (diagram 2 or the live simulation output):

1. **Static filter** — O(1) index lookup.
   > "At startup we compile all active campaigns into an inverted index keyed by
   > country × device × adSize × exchange. A request arriving at AppNexus from a US
   > mobile user with a 300×250 slot does one Map.get() and gets back [camp-001, camp-003].
   > No loop over all campaigns."

2. **Dynamic filters** — cheapest first.
   > "Static tells us who COULD bid. Dynamic tells us who SHOULD bid right now.
   > We check advertiser active, then campaign active, then frequency cap, then budget/pacing.
   > Pacing is last because it's the only one with any shared state."

3. **Feature lookup** — in-memory, no blocking I/O.
   > "We call the feature store with a hard 2ms timeout. On miss, we use cold-user defaults
   > immediately and bid conservatively. We never drop the request just because the feature
   > store is slow."

4. **ML scoring** — logistic regression.
   > "predictedCtr = sigmoid(bias + Σ weight_i × feature_i).
   > Then: bidCpm = predictedCtr × targetCpc × 1000.
   > We cap at maxBidCpm and drop below floor."

5. **Internal allocation** — why not just pick the highest bid?
   > "If we always bid the highest raw value, one budget-rich campaign crowds out everyone else.
   > Instead, adjustedScore = expectedValue × pacingMultiplier × priorityMultiplier × explorationBonus.
   > We take top-5 by adjustedScore and do weighted random selection.
   > High score → more likely to win, but not guaranteed. This prevents starvation."

6. **Bid context storage** — only for actual bids.
   > "We only store context for ~1–3% of requests. That's 10–30k writes/second instead of 1M/second."

Show the simulation running at this point. Walk through the console output.

---

## Minute 15–20 — Budget Pacing Deep Dive

Draw the pacing model on the whiteboard:

```
Budget Manager (control plane, every 30s)
    ↓ distributes local lease
Bidding Node (data plane, per-request)
    • checkPacing() → read-only, probabilistic
    • consumeLease() → called once per actual bid
    • async reconcile via win events → Budget Manager
```

> "The key insight is that checkPacing() is a pure read with no writes.
> It computes how much we've spent in the current 1-second window vs the target rate.
> If we're behind: multiplier = 1. If we're at 2× target: multiplier = 0, we stop.
> Between those: probabilistic throttle. No central counter per request.
> Slight over-delivery is a feature, not a bug — it's far better than adding
> serialisation latency to the hot path."

Mention the lease model:
> "Each node gets 1/N of the daily budget as a local lease for 30 seconds.
> If a node crashes with that lease, we lose 30 seconds of budget — acceptable.
> When the lease expires, the node requests a fresh one from the Budget Manager in the background."

---

## Minute 20–25 — Attribution & Service Registry

**Attribution (diagram 3):**
> "Events arrive on a Kafka stream. The attribution service runs async — completely decoupled
> from bidding. It deduplicates by eventId (Redis SET NX), then looks up the bidId in the
> context store. If found, it produces an AttributedEvent enriched with everything we need for
> reporting and ML feedback. If missing, it goes to a dead-letter queue."

**Service Registry — explicitly address the anti-pattern:**
> "ZooKeeper, etcd, Consul, and Kubernetes service discovery are all valid tools —
> for the control plane. A bidding server should discover exchange endpoints and feature store
> addresses ONCE at startup, cache them, and then maintain persistent connection pools.
> DNS lookup per request would add 10–100ms. A ZooKeeper call per request would be catastrophic.
> The rule is simple: the hot data plane never queries infrastructure services."

---

## Minute 25–30 — Trade-offs, Scale, and Q&A Setup

**Technology choices (keep it punchy):**

| Concern               | Choice            | Key tradeoff                                      |
|-----------------------|-------------------|---------------------------------------------------|
| Feature store         | Redis Cluster     | Low latency, rich ops tooling vs Aerospike for TB |
| Bid context store     | Redis / Aerospike | Aerospike better for 7-day large payloads         |
| Event pipeline        | Kafka (MSK)       | Ordering + replay vs Kinesis (simpler ops)        |
| OLAP reporting        | ClickHouse        | Columnar, fast aggregations vs Druid for streaming|
| Campaign config       | Postgres / Aurora | Familiar, ACID, easy to operate                   |
| Container orchestration| EKS              | K8s service discovery, sidecar (Envoy/xDS)        |

**Latency budget recap:**
| Step                          | Budget   |
|-------------------------------|----------|
| Network (exchange → LB → node)| ~2ms     |
| Request parse + normalise     | ~0.5ms   |
| Static index lookup           | <0.1ms   |
| Dynamic filters (per campaign)| ~0.2ms   |
| Feature store read            | ~1–2ms   |
| ML inference (per campaign)   | ~0.5ms   |
| Internal allocation           | <0.1ms   |
| Context store write (async)   | not on path |
| Response serialise + send     | ~0.5ms   |
| **Total (target)**            | **<20ms**|

**Closing:**
> "The hardest part of RTB is not the ML model — it's the latency discipline.
> Every design decision has to be evaluated through the lens of:
> does this add anything to the hot path? If yes, is it worth the latency?
> The answer is almost always no. Move it to the control plane or the async plane."

Open for questions.

---

## Anticipated Q&A

**Q: How do you prevent overspend?**
> "Local leases + async reconciliation. A 30-second lease limits over-delivery to
> at most one lease period worth of budget per node. We tolerate ~5% overspend as a
> tradeoff against adding writes to the hot path."

**Q: What if the feature store goes down?**
> "Circuit breaker trips at 2ms. We fall through to cold-user defaults immediately.
> We lose some CTR accuracy but never stall a request. Attribution still works because
> we log the cache-miss flag in the BidContext."

**Q: How would you scale to 5M req/s?**
> "More stateless bidding nodes. The static index is in-process per node. The feature store
> and context store scale horizontally with Redis Cluster. Budget Manager shards campaigns.
> The real bottleneck would be feature store bandwidth — that's where Aerospike or a
> tiered cache (local LRU → Redis) pays dividends."

**Q: Why not use a real-time model instead of logistic regression?**
> "LR is fast (~1µs inference), interpretable, and easy to debug. In production I'd
> add a second stage: LR for cheap pre-filtering, a gradient boosting or small neural net
> for the top candidates. The key is that expensive models only run after cheap filters."

**Q: How do you handle user consent / GDPR?**
> "User IDs in bid requests are pseudonymous (exchange hashes). The feature store key is
> the hashed ID. For GDPR deletion: delete the feature store key + mark the user ID in a
> suppression list so the bidding engine no-bids for that user immediately. The 7-day
> bid context store TTL is already within GDPR's erasure SLAs."

**Q: How would you A/B test a new model version?**
> "Config service controls which model version each bidding node uses.
> We route X% of traffic to nodes running model v2. Both versions log
> their modelVersion in the BidContext, so attribution and reporting segment correctly.
> We compare CTR, CVR, and CPC per model version over the same time window."
