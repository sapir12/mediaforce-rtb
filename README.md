# MediaForce RTB DSP — System Design

**Senior Software Engineer Workshop** · Interview Architecture Demo

This project explains and demonstrates a high-level architecture for a
Real-Time Bidding (RTB) Demand-Side Platform that handles **1,000,000+ bid requests/second**,
responds within the **100ms exchange timeout**, and uses only **~20ms internal processing time**.

```
npm install
npm run dev
```

---

## Table of Contents

1. [Problem Summary](#1-problem-summary)
2. [Key Assumptions](#2-key-assumptions)
3. [High-Level Architecture](#3-high-level-architecture)
4. [Hot Path Bid Request Flow](#4-hot-path-bid-request-flow)
5. [Event Attribution Flow](#5-event-attribution-flow)
6. [Static vs Dynamic Filters](#6-static-vs-dynamic-filters)
7. [Internal Campaign Allocation](#7-internal-campaign-allocation)
8. [Budget Pacing Design](#8-budget-pacing-design)
9. [Feature Lookup + ML Inference](#9-feature-lookup--ml-inference)
10. [Service Discovery & Registry](#10-service-discovery--registry)
11. [Data Model](#11-data-model)
12. [Latency Budget](#12-latency-budget)
13. [Failure Modes](#13-failure-modes)
14. [Technology Choices & Trade-offs](#14-technology-choices--trade-offs)
15. [Cost Efficiency](#15-cost-efficiency)
16. [30-Minute Presentation Script](#16-30-minute-presentation-script)
17. [Q&A Preparation](#17-qa-preparation)

---

## 1. Problem Summary

An Ad Exchange sends us an OpenRTB bid request for every ad slot it auctions.
We have **100ms** from receipt to response. Our internal budget must be **~20ms**.
The remaining 80ms is network round-trip and exchange processing.

At peak:
- **1,000,000 bid requests / second** across all exchanges
- **~2% win rate** → ~20,000 bids placed / second
- **7-day attribution window** for downstream events (impression, click, conversion)
- Events arrive with only a `bidId`; we must enrich them with full campaign context

The hardest constraints are:
1. **Latency**: No database call, DNS lookup, or service-registry call on the hot path
2. **Budget**: Must not overspend daily limits, but must not add synchronous writes per bid
3. **Fairness**: One campaign must not starve all others even if it has more budget
4. **Attribution**: Events arrive long after the bid; must reconstruct full context

---

## 2. Key Assumptions

- Exchanges use **OpenRTB 2.x** (HTTP/2 or HTTP/1.1 with JSON or Protobuf)
- User IDs from exchanges are **pseudonymous** (exchange-hashed; we never see raw IDs)
- **~1–3% of bid requests result in actual bids** (win + response, not just response)
- Daily budget is the primary spend constraint; hourly pacing is derived from it
- Slight over-delivery (~5%) is acceptable vs adding strict central writes to the hot path
- Attribution is **last-touch** with a 7-day window
- Feature freshness of **5–15 minutes** is sufficient for ML accuracy
- This simulation uses TypeScript in-memory maps; production substitutes are noted throughout

---

## 3. High-Level Architecture

```mermaid
graph TB
    subgraph Exchanges["Ad Exchanges"]
        EX1[AppNexus]
        EX2[OpenX]
        EX3[PubMatic / Rubicon]
    end

    subgraph DataPlane["Data Plane — latency-critical  ≤20ms"]
        LB[Load Balancer\nEnvoy / ALB]
        BS1[Bidding Server 1]
        BS2[Bidding Server 2]
        BS3[Bidding Server N]
        FS[(Feature Store\nRedis Cluster / Aerospike)]
        BCS[(Bid Context Store\nRedis / Aerospike — 7d TTL)]
    end

    subgraph ControlPlane["Control Plane — background refresh"]
        CFG[Config Service\nversioned snapshots]
        BM[Budget Manager\nlease allocator]
        SR[Service Registry\nConsul / etcd / k8s]
    end

    subgraph AsyncPlane["Async Plane — attribution & reporting"]
        EP[Event Pipeline\nKafka / Kinesis]
        AS[Attribution Service]
        RPT[OLAP Reporting\nClickHouse / Druid]
        ML[ML Training\noffline batch]
    end

    EX1 & EX2 & EX3 -->|OpenRTB BidRequest| LB
    LB --> BS1 & BS2 & BS3

    BS1 & BS2 & BS3 -->|feature lookup ~1ms| FS
    BS1 & BS2 & BS3 -->|store bid context async| BCS

    CFG -->|push versioned config at startup + watch| BS1 & BS2 & BS3
    BM  -->|distribute budget leases every 30s| BS1 & BS2 & BS3
    SR  -->|endpoint cache at startup — never per-request| BS1 & BS2 & BS3

    BS1 & BS2 & BS3 -->|win/loss events| EP
    EX1 & EX2 & EX3 -->|impression · click · conversion| EP

    EP --> AS
    AS -->|AttributedEvent| RPT
    RPT --> ML
    ML -->|new model weights| CFG
```

**Three-plane separation is the key architectural pattern:**

| Plane        | Latency budget | What lives here                                   |
|--------------|----------------|---------------------------------------------------|
| Data Plane   | ≤20ms / request | Bidding, filtering, ML, feature reads            |
| Control Plane| Seconds–minutes | Config, leases, service discovery                |
| Async Plane  | Seconds–hours  | Attribution, reporting, ML training               |

---

## 4. Hot Path Bid Request Flow

```mermaid
sequenceDiagram
    autonumber
    participant EX as Exchange
    participant BS as Bidding Server
    participant IDX as Static Index (memory)
    participant DYN as Dynamic Filters (memory)
    participant FS as Feature Store (Redis)
    participant ML as LR Model (memory)
    participant ALLOC as Allocator (memory)
    participant CTX as Bid Context Store

    EX->>BS: OpenRTB BidRequest
    BS->>IDX: findCandidates(country, device, size, exchange)
    IDX-->>BS: [camp-001, camp-003]  O(1) lookup

    loop For each candidate campaign
        BS->>DYN: runDynamicFilters(campaign, pacer, freqCap)
        DYN-->>BS: { passed, pacingMultiplier }
        BS->>FS: getFeatures(userId, campaignId)
        FS-->>BS: FeatureSet or cold defaults
        BS->>ML: predictCtr(features)
        ML-->>BS: { ctr, modelVersion }
        Note over BS: bidCpm = min(ctr × targetCpc × 1000, maxBid)
        Note over BS: adjustedScore = bidValue × pacingMult × priorityMult
    end

    BS->>ALLOC: selectWinner(candidates)
    ALLOC-->>BS: winner (weighted random top-K)
    BS->>CTX: save(BidContext)  async
    BS-->>EX: BidResponse  <20ms total
```

**Step-by-step:**

1. **Receive & parse** — normalise the OpenRTB request (~0.1ms)
2. **Static filtering** — O(1) index lookup returns candidate campaigns (~0.05ms)
3. **Dynamic filtering** — per candidate: advertiser active, campaign active, freq-cap, pacing
4. **Feature fetch** — Redis read with 2ms hard timeout; cold defaults on miss
5. **ML inference** — logistic regression: `predictedCtr = sigmoid(bias + Σ w_i × f_i)`
6. **Bid price** — `bidCpm = min(predictedCtr × targetCpc × 1000, maxBidCpm)`
7. **Floor check** — drop if below campaign or exchange floor
8. **Creative selection** — find eligible creative for this slot
9. **Internal allocation** — adjusted score → weighted random selection
10. **Consume lease** — decrement local budget counter once for winner
11. **Store context** — async write to bid context store (only for actual bids)
12. **Respond** — serialise BidResponse and send to exchange

---

## 5. Event Attribution Flow

```mermaid
sequenceDiagram
    autonumber
    participant EX as Exchange / Pixel
    participant EP as Event Pipeline (Kafka)
    participant AS as Attribution Service
    participant DEDUP as Dedup Store (Redis SET NX)
    participant CTX as Bid Context Store
    participant RPT as OLAP Reporting

    EX->>EP: RawEvent { eventId, eventType, bidId }
    EP->>AS: consume (at-least-once delivery)
    AS->>DEDUP: isDuplicate(eventId)

    alt Duplicate event
        DEDUP-->>AS: true → discard, increment metric
    else First occurrence
        DEDUP-->>AS: false
        AS->>CTX: lookup(bidId)
        alt Context found
            CTX-->>AS: BidContext
            Note over AS: produce AttributedEvent\n(campaign, advertiser, creative,\nbidPrice, model version, config version)
            AS->>RPT: AttributedEvent
        else Context missing / expired
            CTX-->>AS: null
            Note over AS: UnattributedEvent { reason: missing_bid_context }
            AS->>EP: → dead-letter queue
        end
    end
```

**Why events only carry `bidId`:**
The exchange does not know which campaign won the internal allocation.
It only knows the auction ID (`bidId = BidRequest.id`).
All enrichment (campaignId, advertiserId, bidPrice, model version) comes from
the BidContext we stored at bid time.

---

## 6. Static vs Dynamic Filters

> **Static filters decide who _could_ bid.**
> **Dynamic filters decide who _should_ bid right now.**

### Static Filters (compiled at startup)

Built into the inverted index by `compileCampaignIndex`. These never change
within a request cycle and require no real-time lookups:

| Filter           | How it is applied                                          |
|------------------|------------------------------------------------------------|
| Country          | Index key includes country code                            |
| Device type      | Index key includes deviceType                              |
| Ad size          | Index key includes adSize                                  |
| Exchange         | Index key includes exchange name                           |
| Campaign active  | Inactive campaigns are excluded at compile time            |

**Index key format:** `"country:device:adSize:exchange"` → `Set<campaignId>`

One `Map.get()` returns all candidates. No loop over all campaigns ever happens.

### Dynamic Filters (per request, per candidate)

Run only for campaigns that passed the static index. Ordered cheapest-first:

```mermaid
flowchart LR
    A[Advertiser\nactive?] -->|yes| B[Campaign\nactive?]
    B -->|yes| C[Frequency\ncap ok?]
    C -->|yes| D[Budget /\npacing ok?]
    D -->|yes| E[→ proceed\nto ML]
    A & B & C & D -->|no| REMOVE([remove])
```

| Filter           | Why dynamic                                         | Cost   |
|------------------|-----------------------------------------------------|--------|
| Advertiser active | Checked separately from campaign (account-level pause) | O(1) map lookup |
| Campaign active  | Flight dates, manual pause after index compile      | O(1) map lookup |
| Frequency cap    | Real-time per-user state                            | O(1) Redis/in-memory |
| Budget / pacing  | Changes every second                                | O(1) in-memory |

---

## 7. Internal Campaign Allocation

### The problem with always picking the highest bid

If we always select the campaign with the highest `bidCpm`, a single high-CPC campaign
with a large budget wins every auction. Other campaigns — even with valid targeting —
never get impressions. The advertiser gets everything; others get nothing.

### Solution: adjusted score + weighted random selection

```typescript
adjustedScore = expectedValue         // predictedCtr × targetCpc
              × pacingMultiplier      // [0, 1] — are we ahead of pace?
              × priorityMultiplier    // [0.5, 2.0] — campaign priority 1-10
              × explorationMultiplier // 1.1 for cold users, 1.0 for known
```

Then:
1. Sort candidates by `adjustedScore` descending
2. Take top-K (K = 5)
3. Weighted random selection: `rand = Math.random() × totalWeight`

**Result:** High-score campaigns win more often, but not exclusively.
Low-score campaigns still win a proportional share of impressions.

**Critical distinction:** `adjustedScore` controls **opportunity allocation**.
The `bidCpm` sent to the exchange is still value-based — we bid what the user is worth.

---

## 8. Budget Pacing Design

### Why no global counter per request

At 1M req/s, a global atomic increment would require:
- Centralised Redis writes on every request → 1M writes/sec just for budget
- Serialisation under lock if using strict decrement
- Added ~2–5ms round-trip per bid

### Local lease model

```
Budget Manager (control plane, every 30s)
    ↓ issues lease = dailyBudget / numNodes
Bidding Node
    • checkPacing()  — READ-ONLY — probabilistic gate
    • consumeLease() — WRITE — called once per actual bid
    • async reconcile via win events
```

### Pacing algorithm

```
pacingRatio      = spentThisSecond / (dailyBudget / 86400)
pacingMultiplier = clamp(2 − pacingRatio, 0, 1)
allowed          = random() < pacingMultiplier
```

| pacingRatio | multiplier | behaviour          |
|-------------|------------|--------------------|
| 0.5         | 1.0        | always bid         |
| 1.0         | 1.0        | always bid         |
| 1.5         | 0.5        | bid 50% of time    |
| 2.0         | 0.0        | stop bidding       |

Probabilistic throttling prevents all nodes from synchronising their stop/start cycle,
which would create bursty traffic. **Slight over-delivery is acceptable** and is
far preferable to adding latency to the hot path.

---

## 9. Feature Lookup + ML Inference Design

### Feature store abstraction

```typescript
featureStore.getFeatures(userId, campaignId, hour, day, isMobile)
  → { features: FeatureSet, cacheHit: boolean }
```

In production this could be:
- **Redis Cluster** — low latency (<1ms p99), familiar ops, good for <500GB
- **Aerospike** — sub-millisecond, handles multi-TB, built for ad-tech
- **DynamoDB + DAX** — managed, auto-scale, good for variable load

**Cache miss behaviour:**
- Return cold-user default features immediately (never block)
- Set `cacheHit = false` in BidContext for post-hoc analysis
- Apply `explorationMultiplier = 1.1` to encourage bidding on cold users

### Feature freshness

User behavioural features (CTR over 7 days, interactions over 30 days) are
computed offline by the ML pipeline and pushed to the feature store every 5–15 minutes.
Context features (hour of day, device type) are injected at request time.

### Logistic regression model

```
logit         = bias + Σ (weight_i × feature_i)
predictedCtr  = sigmoid(logit) = 1 / (1 + e^(-logit))
expectedValue = predictedCtr × campaign.targetCpc
bidCpm        = min(expectedValue × 1000, campaign.maxBidCpm)
```

Weights are loaded from the model registry at startup and refreshed on config push.
Inference is ~1–2 µs in a tight loop — no external call needed.

**Why logistic regression (not a neural net)?**
- ~1µs inference vs ~10µs+ for a small neural net
- Fully interpretable — easy to explain bid decisions
- Easy to retrain on new data
- In production: LR for all candidates, gradient boosting for top-10 only

---

## 10. Service Discovery & Registry

### ZooKeeper / etcd / Consul / Kubernetes DNS — control plane only

These tools are excellent for:
- Service endpoint registration and discovery
- Leader election (e.g. Budget Manager primary)
- Distributed config coordination (config service watches)
- Health-check aggregation

**They must never be called per bid request.** A ZooKeeper read is ~1–5ms with 
low variance but adds up instantly at 1M req/s. More importantly, ZooKeeper / etcd
are not designed for 1M concurrent reads/second.

### Correct pattern for bidding servers

```
Startup:
    1. Query Service Registry (k8s DNS / Consul) for:
       - Feature store endpoints
       - Bid context store endpoints
       - Config service address
    2. Store resolved IPs in local in-process cache
    3. Open persistent HTTP/2 / TCP connection pools to each endpoint
    4. Start background watcher to refresh endpoint cache every 60s

Per-request:
    - Use existing connection from pool
    - No DNS resolution
    - No registry call
    - No service discovery
```

### With a service mesh (Envoy / Linkerd / Istio)

A sidecar proxy handles endpoint discovery and load balancing transparently.
The bidding server connects to `localhost:port` (the sidecar) and the sidecar
manages all upstream routing via xDS protocol from the control plane.
This is the recommended pattern on Kubernetes.

### What this solves

| Anti-pattern                        | Problem             | Correct approach                    |
|-------------------------------------|---------------------|-------------------------------------|
| DNS lookup per bid request          | +10–100ms latency   | Persistent connection pools         |
| ZooKeeper call per bid request      | +2–5ms + ZK overload | Endpoint cache at startup + watch  |
| Feature store connection per request | TCP handshake overhead | Long-lived connection pool        |
| Config pull per bid request         | Config DB overload  | Pushed snapshot, in-process cache   |

---

## 11. Data Model

See [`docs/data-model.md`](docs/data-model.md) for the full field-by-field reference.

**Key entities:**

| Entity          | Where stored       | Notes                                         |
|-----------------|--------------------|-----------------------------------------------|
| Advertiser      | Postgres           | Rarely changes                                |
| Campaign        | Postgres           | Changes propagated via Config Service         |
| Creative        | Postgres + CDN     | Assets on CDN; metadata in Postgres           |
| TargetingRule   | Embedded in Campaign | Compiled into index                         |
| BudgetState     | In-process memory  | Per bidding node; reconciled async            |
| BidRequest      | Transient          | Never persisted                               |
| BidCandidate    | Transient          | Never persisted                               |
| BidContext      | Redis / Aerospike  | 7-day TTL; ~20k writes/sec                   |
| RawEvent        | Kafka topic        | At-least-once delivery                        |
| AttributedEvent | OLAP store         | ClickHouse / Druid for fast aggregation       |
| FeatureSet      | Redis Cluster      | Updated every 5–15 min by ML pipeline        |

---

## 12. Latency Budget

Target: respond to the exchange in **≤100ms**.
Network round-trip consumes ~75–80ms, leaving **~20ms** for internal processing.

| Step                          | Time       | Notes                               |
|-------------------------------|------------|-------------------------------------|
| Network (exchange → LB → node)| ~2ms       | Same-region; H/2 multiplexed        |
| Request parse + normalise     | ~0.5ms     |                                     |
| Static index lookup           | <0.1ms     | O(1) Map.get()                      |
| Dynamic filters (per campaign)| ~0.1ms ea  | In-memory; no I/O                   |
| Feature store read            | 1–2ms      | Redis p99 within same AZ            |
| ML inference (per campaign)   | <0.5ms ea  | Logistic regression, in-process     |
| Internal allocation           | <0.1ms     | Weighted random, in-process         |
| Context store write           | async      | Not on critical path                |
| Response serialise + send     | ~0.5ms     |                                     |
| **Total (typical)**           | **~5ms**   | Well within 20ms budget             |
| **Total (feature store slow)**| **~8ms**   | Still within budget                 |
| **Total (4 candidates)**      | **~10ms**  | Linear in # candidates              |

---

## 13. Failure Modes

See [`docs/failure-modes.md`](docs/failure-modes.md) for full analysis.

**Summary:**

| Failure                    | Hot-Path Impact         | Mitigation                              |
|----------------------------|-------------------------|-----------------------------------------|
| Feature store slow         | Fallback to cold defaults | Circuit breaker + cold-user defaults  |
| Config partial rollout     | None                    | Atomic index swap + versioned contexts  |
| Budget Manager unavailable | None for ~30s           | Local leases + lease expiry alert       |
| Event pipeline down        | None                    | Kafka durability + replay on recovery   |
| Bid context missing        | N/A (async path)        | Dead-letter queue + retry               |
| Duplicate events           | None                    | Redis SET NX deduplication              |
| Node crash with lease      | Under-delivery <30s     | Budget Manager reissues on health-check |
| Registry outage            | None (endpoint cached)  | Local endpoint cache + connection pools |
| DNS issue                  | None (IP pools)         | No per-request DNS resolution           |

---

## 14. Technology Choices & Trade-offs

### Feature Store

| Option             | Latency  | Scale   | Ops complexity | Best for                    |
|--------------------|----------|---------|----------------|-----------------------------|
| **Redis Cluster**  | <1ms p99 | ~1 TB   | Low            | ≤500GB, familiar team       |
| **Aerospike**      | <1ms p99 | Multi-TB| Medium         | Large feature sets, ad-tech |
| **DynamoDB + DAX** | ~1ms p50 | Unlimited | Low (managed)| Variable load, AWS-native   |

**Choice:** Redis Cluster for most deployments; migrate to Aerospike when data exceeds 500GB.

### Event Pipeline

| Option      | Ordering    | Replay | Ops complexity | Best for                    |
|-------------|-------------|--------|----------------|-----------------------------|
| **Kafka/MSK** | Per-partition | Yes  | Medium         | High throughput, replay     |
| **Kinesis** | Per-shard   | 24h    | Low (managed)  | Simpler ops, AWS-native     |

**Choice:** Kafka (MSK) for production; Kinesis for smaller teams that want managed ops.

### OLAP / Reporting

| Option         | Query speed  | Ingestion  | Real-time   | Best for                   |
|----------------|--------------|------------|-------------|----------------------------|
| **ClickHouse** | Very fast    | High       | Minutes     | Ad-tech analytics          |
| **Apache Druid**| Fast        | High       | Seconds     | Real-time dashboards        |
| **Amazon Redshift** | Fast    | Medium     | Minutes     | AWS-native, familiar SQL   |
| **Apache Pinot** | Very fast  | High       | Seconds     | Sub-second queries at scale|

**Choice:** ClickHouse for offline reporting; Druid/Pinot if real-time pacing dashboards needed.

### Campaign Config Store

| Option           | Notes                                                       |
|------------------|-------------------------------------------------------------|
| **PostgreSQL / Aurora** | ACID, familiar, easy schema migrations, good for <50k campaigns |

### Container Orchestration & Service Discovery

| Option             | Discovery mechanism           | Notes                            |
|--------------------|-------------------------------|----------------------------------|
| **EKS + k8s DNS**  | CoreDNS + kube-proxy          | Simple, standard                 |
| **EKS + Envoy xDS**| Sidecar, no per-request DNS   | Best for latency-critical paths  |
| **Consul**         | Agent + DNS or HTTP API       | Multi-cloud, strong consistency  |
| **etcd**           | Key-watch for config          | ZooKeeper alternative; use for config coordination only |

**Key rule regardless of choice:** Bidding servers cache all discovered endpoints
in-process. The registry is queried at startup and every 60 seconds in the background.
Never per request.

---

## 15. Cost Efficiency

### The bid-rate ratio is your biggest lever

At 1M req/s with a 2% win rate:
- **Bidding infrastructure** must handle 1M req/s (the full request volume)
- **Feature store** only needs to serve requests for campaigns with matching inventory
- **Bid context store** only receives ~20k writes/sec (2% of 1M)
- **Attribution pipeline** only processes ~20k events/sec (plus downstream events)

Implication: **optimising the no-bid path is as important as optimising the bid path**.
Fast static filtering that eliminates 90% of requests before any I/O is critical.

### Infrastructure cost model

| Component         | Scale driver        | Cost driver             |
|-------------------|---------------------|-------------------------|
| Bidding servers   | req/sec             | Compute (CPU-bound)     |
| Feature store     | matched req/sec     | Memory (data size)      |
| Bid context store | win rate × req/sec  | Memory + IOPS           |
| Event pipeline    | event throughput    | Storage + throughput    |
| OLAP reporting    | event volume        | Storage + query compute |

### Key optimisations

1. **Stateless bidding servers** → horizontal auto-scale; no sticky sessions
2. **In-process index** → eliminates a Redis call for static filtering
3. **Store only bid contexts** (not all requests) → 50–100× smaller context store
4. **Local budget leases** → eliminates per-request budget writes
5. **Asynchronous context writes** → decouples storage latency from bid latency
6. **Same-AZ feature store placement** → sub-millisecond reads, minimal egress cost

---

## 16. 30-Minute Presentation Script

See [`docs/presentation-script.md`](docs/presentation-script.md) for the full script with timing.

**Structure:**

| Segment                       | Minutes | Key message                                       |
|-------------------------------|---------|---------------------------------------------------|
| Problem statement             | 0–3     | 100ms, 1M req/s, the 3 hard constraints           |
| High-level architecture       | 3–8     | Three planes; control vs data vs async            |
| Hot path deep dive            | 8–15    | Static index, filters, ML, internal allocation    |
| Budget pacing deep dive       | 15–20   | Local leases, probabilistic throttle, no locks    |
| Attribution + service registry| 20–25   | Async attribution; registry is control-plane only |
| Trade-offs + Q&A setup        | 25–30   | Tech choices, latency budget, open questions      |

---

## 17. Q&A Preparation

**Q: How do you prevent overspend?**

Local leases limit over-delivery to at most one lease period (~30s) worth of budget per node.
Budget Manager re-issues tighter leases if global spend is trending high.
We tolerate ~5% overspend to avoid serialisation on the hot path.

**Q: What if the feature store goes down?**

Circuit breaker trips at 2ms. Cold-user defaults are applied immediately.
We never stall a request. The `cacheHit = false` flag is stored in BidContext
so downstream analysis can segment affected bids.

**Q: How would you scale to 5M req/s?**

More stateless bidding nodes — the in-process index scales linearly.
Feature store scales horizontally (Redis Cluster sharding / Aerospike replication).
Budget Manager shards campaigns across instances.
The real bottleneck at 5M req/s is feature store bandwidth (~200MB/s of reads).
An in-process LRU (60-second TTL) for hot users drops feature store load by 40–60%.

**Q: Why not a neural net instead of logistic regression?**

LR inference is ~1µs vs ~10µs+ for a small neural net. At 1M req/s with
5 candidates each, that's 5M model calls/second. LR is also fully interpretable:
we can explain exactly why any bid was made or not made.
Production approach: LR for pre-filtering, gradient boosting for top candidates.

**Q: How do you A/B test a new model?**

Config service controls `modelVersion` per bidding node group.
Route X% of traffic to nodes running model v2 by canary deployment.
Both versions log `modelVersion` in BidContext → attribution reports segment by version.
Compare CTR, CVR, CPC per version over matched time windows.

**Q: How do you handle GDPR user deletion?**

1. Delete the feature store key for the user's hashed ID
2. Add user ID to a suppression list that the bidding engine checks before bidding
3. BidContext rows have a 7-day TTL — they will expire naturally
4. For faster erasure: propagate deletion as a config event; nodes clear in-process freq-cap state

**Q: How do you avoid a bidding server becoming a single point of failure?**

All bidding servers are stateless replicas behind a load balancer.
Each server maintains its own in-process index, budget leases, and frequency cap state.
Any server can handle any request. If a server crashes, in-flight requests fail
(exchange retries or takes the no-bid). Budget Manager detects the absence of win events
from the crashed node and adjusts lease distribution.

---

## Project Structure

```
rtb-dsp-design/
├── README.md                        ← You are here
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts                     ← Entry point
│   ├── domain/
│   │   └── types.ts                 ← All TypeScript interfaces
│   ├── config/
│   │   ├── sampleConfig.ts          ← Sample advertisers, campaigns, creatives
│   │   └── campaignConfigCompiler.ts← Builds inverted targeting index
│   ├── bidding/
│   │   ├── staticFilterIndex.ts     ← O(1) index lookup
│   │   ├── dynamicFilters.ts        ← Per-candidate real-time checks
│   │   ├── budgetPacing.ts          ← Local lease + probabilistic pacing
│   │   ├── featureStore.ts          ← Redis abstraction + cold defaults
│   │   ├── logisticRegressionModel.ts← predictCtr via sigmoid
│   │   ├── internalAllocator.ts     ← adjustedScore + weighted random
│   │   ├── creativeSelector.ts      ← Find eligible creative for slot
│   │   └── biddingEngine.ts         ← Orchestrates full bid request flow
│   ├── attribution/
│   │   ├── bidContextStore.ts       ← Bid context keyed by bidId
│   │   ├── eventDeduplication.ts    ← SET NX pattern
│   │   └── eventAttribution.ts      ← Enrich raw events with campaign context
│   └── simulation/
│       └── runSimulation.ts         ← End-to-end demo with console output
└── docs/
    ├── architecture.md              ← Deep-dive architecture notes
    ├── data-model.md                ← Full field-by-field data model
    ├── diagrams.md                  ← All 5 Mermaid diagrams
    ├── failure-modes.md             ← 10 failure modes with mitigations
    └── presentation-script.md      ← 30-minute timed script + Q&A
```

## Running the Simulation

```bash
npm install
npm run dev
```

The simulation demonstrates, with console output:
- Static index returning candidates in O(1)
- Dynamic filter removing an inactive-advertiser campaign
- ML scoring with feature cache hits and misses
- Pacing and priority multipliers per candidate
- Internal allocation winner selection
- Bid context stored only for actual bids
- Event attribution with full campaign enrichment
- Duplicate event detection and discarding
- Orphan event (missing bid context) routed to dead-letter queue
