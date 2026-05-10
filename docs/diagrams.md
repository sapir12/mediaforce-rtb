# Architecture Diagrams

All diagrams use [Mermaid](https://mermaid.js.org/). Paste any block into
[mermaid.live](https://mermaid.live) to render interactively.

---

## 1 — High-Level System Architecture

```mermaid
graph TB
    subgraph Exchanges["Ad Exchanges (AppNexus · OpenX · Rubicon · PubMatic)"]
        EX1[Exchange A]
        EX2[Exchange B]
        EX3[Exchange C]
    end

    subgraph DataPlane["Data Plane — latency-critical"]
        LB[Load Balancer\nL4 / Envoy]
        BS1[Bidding Server 1\nNode.js / Go]
        BS2[Bidding Server 2]
        BS3[Bidding Server N]
        FS[(Feature Store\nRedis Cluster / Aerospike)]
        BCS[(Bid Context Store\nRedis / Aerospike\n7-day TTL)]
    end

    subgraph ControlPlane["Control Plane — config & discovery"]
        CFG[Config Service\nversioned snapshots]
        BM[Budget Manager\nlease allocator]
        SR[Service Registry\nConsul / etcd / k8s]
    end

    subgraph AsyncPlane["Async Pipeline — reporting & attribution"]
        EP[Event Pipeline\nKafka / Kinesis]
        AS[Attribution Service]
        RPT[OLAP Reporting\nClickHouse / Druid]
        ML[ML Training\noffline / batch]
    end

    EX1 & EX2 & EX3 -->|OpenRTB 2.x| LB
    LB --> BS1 & BS2 & BS3

    BS1 & BS2 & BS3 -->|feature lookup\n~1ms| FS
    BS1 & BS2 & BS3 -->|store bid ctx\nasync| BCS

    CFG -->|push versioned config\nat startup + watch| BS1 & BS2 & BS3
    BM  -->|distribute budget leases\nevery 30s| BS1 & BS2 & BS3
    SR  -->|endpoint cache at startup\nnever per-request| BS1 & BS2 & BS3

    BS1 & BS2 & BS3 -->|win/loss events| EP
    EX1 & EX2 & EX3 -->|impression · click · conversion| EP

    EP --> AS
    AS -->|enriched attributed events| RPT
    AS -->|dead-letter unattributed| AS
    RPT --> ML
    ML -->|new model weights| CFG
```

---

## 2 — Bid Request Hot Path (Sequence)

```mermaid
sequenceDiagram
    autonumber
    participant EX as Exchange
    participant BS as Bidding Server
    participant IDX as Static Index (memory)
    participant DYN as Dynamic Filters (memory)
    participant FS as Feature Store (Redis)
    participant ML as LR Model (memory)
    participant ALLOC as Internal Allocator (memory)
    participant CTX as Bid Context Store (Redis)

    EX->>BS: OpenRTB BidRequest (HTTP/2)
    Note over BS: parse + normalise ~0.1ms

    BS->>IDX: findCandidates(country, device, size, exchange)
    IDX-->>BS: [camp-001, camp-003]  O(1) lookup

    loop For each candidate
        BS->>DYN: runDynamicFilters(campaign, request, pacer, freqCap)
        DYN-->>BS: { passed, pacingMultiplier }

        BS->>FS: getFeatures(userId, campaignId)
        FS-->>BS: FeatureSet (or cold defaults)

        BS->>ML: predictCtr(features)
        ML-->>BS: { ctr, modelVersion }

        Note over BS: bidCpm = min(ctr × targetCpc × 1000, maxBid)
        Note over BS: adjustedScore = expectedValue × pacingMult × priorityMult
    end

    BS->>ALLOC: selectWinner(candidates)
    ALLOC-->>BS: winner (weighted random top-K)

    BS->>CTX: save(BidContext)  async write
    BS-->>EX: OpenRTB BidResponse  <20ms total
```

---

## 3 — Event Attribution Path (Sequence)

```mermaid
sequenceDiagram
    autonumber
    participant EX as Exchange / Pixel
    participant EP as Event Pipeline (Kafka)
    participant AS as Attribution Service
    participant DEDUP as Deduplication (Redis SET NX)
    participant CTX as Bid Context Store (Redis)
    participant RPT as OLAP / Reporting

    EX->>EP: RawEvent { eventId, eventType, bidId }
    EP->>AS: consume (at-least-once)

    AS->>DEDUP: isDuplicate(eventId)
    alt Duplicate
        DEDUP-->>AS: true
        Note over AS: discard — log metric
    else First occurrence
        DEDUP-->>AS: false
        AS->>CTX: lookup(bidId)
        alt BidContext found
            CTX-->>AS: BidContext
            Note over AS: produce AttributedEvent\nenriched with campaignId, advertiserId,\ncreativeId, bidPrice, modelVersion
            AS->>RPT: AttributedEvent
        else BidContext missing / expired
            CTX-->>AS: null
            Note over AS: produce UnattributedEvent\nreason=missing_bid_context
            AS->>EP: → dead-letter queue (retry / investigate)
        end
    end
```

---

## 4 — Control Plane vs Data Plane

```mermaid
graph LR
    subgraph CP["Control Plane (slow path — seconds to minutes)"]
        CM[Campaign Manager\nPostgres / Aurora]
        CFG[Config Service\nversioned snapshots]
        BM[Budget Manager\nlease issuer]
        SR[Service Registry\nConsul / etcd]
        MODEL[Model Registry\nartifact store]
    end

    subgraph DP["Data Plane (hot path — microseconds to milliseconds)"]
        IDX[Static Index\nin-process memory]
        LEASE[Local Budget Lease\nin-process memory]
        FEAT[Feature Store Client\nlong-lived connection pool]
        WEIGHTS[Model Weights\nin-process memory]
        EPOOLS[Exchange Connection Pools\npersistent HTTP/2]
    end

    CM   -->|config change event| CFG
    CFG  -->|push versioned snapshot\n(background thread)| IDX
    CFG  -->|new model weights| WEIGHTS
    BM   -->|30-second lease| LEASE
    SR   -->|endpoint list at startup\nnever per-request| EPOOLS
    SR   -->|endpoint list at startup| FEAT

    style CP fill:#f0f4ff,stroke:#6677aa
    style DP fill:#fff8f0,stroke:#aa8833
```

---

## 5 — Static + Dynamic Filtering Pipeline

```mermaid
flowchart TD
    REQ([BidRequest])
    IDX{Static Index\nO-1 lookup}
    EMPTY{candidates\nempty?}
    NOBID1([NO-BID\nno_static_candidates])

    subgraph DynamicLoop["Per-Candidate Dynamic Filter Loop"]
        ADV{Advertiser\nactive?}
        CAMP{Campaign\nactive?}
        FREQ{Frequency cap\nok?}
        PACE{Budget / pacing\nallowed?}
        ML[Feature Fetch\n+ ML Inference]
        FLOOR{bidCpm ≥\nfloor price?}
        CREAT{Creative\navailable?}
        SCORE[Compute\nadjustedScore]
        ADD[Add to candidates]
    end

    ALLOC([Internal Allocator\nweighted random top-K])
    CTX([Store BidContext])
    RESP([BidResponse])

    REQ --> IDX --> EMPTY
    EMPTY -->|yes| NOBID1
    EMPTY -->|no| ADV

    ADV -->|no| ADV_X([remove: advertiser_inactive])
    ADV -->|yes| CAMP
    CAMP -->|no| CAMP_X([remove: campaign_inactive])
    CAMP -->|yes| FREQ
    FREQ -->|no| FREQ_X([remove: freq_cap_exceeded])
    FREQ -->|yes| PACE
    PACE -->|no| PACE_X([remove: budget_or_pacing])
    PACE -->|yes| ML --> FLOOR
    FLOOR -->|no| FLOOR_X([remove: below_floor])
    FLOOR -->|yes| CREAT
    CREAT -->|no| CREAT_X([remove: no_creative])
    CREAT -->|yes| SCORE --> ADD

    ADD --> ALLOC --> CTX --> RESP

    style NOBID1 fill:#ffdddd
    style ADV_X  fill:#ffdddd
    style CAMP_X fill:#ffdddd
    style FREQ_X fill:#ffdddd
    style PACE_X fill:#ffdddd
    style FLOOR_X fill:#ffdddd
    style CREAT_X fill:#ffdddd
    style RESP   fill:#ddffdd
```
