# Failure Modes & Mitigations

Each failure mode is analysed by: **impact on latency**, **impact on revenue**, and **mitigation**.

---

## 1. Feature Store Slow / Unavailable

**What happens:** Redis/Aerospike read times out or returns an error during the hot path.

**Impact:** Without mitigation, every bid request blocks until timeout → latency breaches exchange SLA.

**Mitigation:**
- Set a hard read timeout of ~2–3 ms with a circuit breaker.
- On timeout or error, fall back to cold-user default features immediately.
- Cold features produce a conservative but still valid bid.
- Log feature-store errors to a metric; alert if cache-miss rate spikes.
- In production, use a local in-process LRU cache (e.g. 60-second TTL) as a second layer.

**Acceptable tradeoff:** Slightly lower predicted CTR for affected users; marginally lower revenue.
Preferable to dropping the request entirely.

---

## 2. Config Update Partially Applied

**What happens:** A new campaign config is pushed while some nodes are mid-update.
Node A has v2, Node B still has v1. Campaign X exists in v2 but not v1.

**Impact:** Inconsistent targeting for the duration of the rollout (seconds to minutes).

**Mitigation:**
- Version every config snapshot (e.g. `cfg-v1.0.0`).
- Nodes swap to the new compiled index atomically (pointer swap, not field-by-field update).
- Rolling restarts / canary deployments spread config updates gradually.
- `configVersion` is stored in every BidContext, so any attributions during a partial rollout
  can be segmented in reporting.

---

## 3. Budget Manager Unavailable

**What happens:** The centralised Budget Manager cannot issue new leases to bidding nodes.

**Impact:** Nodes run on existing local leases until they expire (up to 30 seconds).
After expiry, nodes have no lease and will stop bidding for affected campaigns.

**Mitigation:**
- Short lease duration (30 s) limits over-delivery window.
- Slight over-delivery is tolerable; under-delivery (stopping) is the safer failure mode.
- Budget Manager can be deployed with a standby replica for HA.
- Nodes log lease-expiry events to alert on-call.

---

## 4. Stream / Event Pipeline Unavailable

**What happens:** Kafka/Kinesis becomes unavailable; win/loss and impression events are not consumed.

**Impact:**
- Attribution service falls behind; events queue up.
- Budget reconciliation (spend totals) drifts from reality.
- ML training data is delayed.

**Mitigation:**
- At-least-once delivery: producers retry with exponential back-off.
- Events are durably buffered by Kafka/Kinesis; attribution service catches up when pipeline recovers.
- Budget Manager reconciles from win events; temporary drift is bounded by lease duration.
- The bidding hot path is completely decoupled — it is never blocked by pipeline availability.

---

## 5. Bid Context Missing During Attribution

**What happens:** An impression/click event arrives with a `bidId` that has no entry in the context store.

**Possible causes:**
- No-bid request: exchange fired an impression despite no bid (exchange-side bug).
- Expired context: event arrived after the 7-day TTL.
- Bidding node crashed before the async write completed.
- Node was processing the bid context write when the crash happened (lost write).

**Mitigation:**
- Mark as `UnattributedEvent { reason: 'missing_bid_context' }`.
- Route to a dead-letter topic for manual review and optional reprocessing.
- Monitor rate of unattributed events as a health signal.
- For the crash case: use a write-ahead log or dual-write (local + remote) before confirming the bid.

---

## 6. Duplicate Events

**What happens:** Exchange fires an impression event; the tracking pixel also fires one.
Or Kafka delivers the same event twice (at-least-once guarantee).

**Impact:** Double-counting impressions/clicks → inflated spend, inaccurate CTR signals.

**Mitigation:**
- `EventDeduplicator` uses Redis `SET NX` on `eventId` with a 7-day TTL.
- First occurrence: process normally.
- Subsequent occurrences: discard, increment a dedup-dropped counter for monitoring.

---

## 7. Bidding Node Crash with Local Budget Lease

**What happens:** A bidding node holds a 30-second local lease for several campaigns and crashes.

**Impact:** The leased budget is "lost" for those 30 seconds (under-delivery, not over-delivery).
The Budget Manager will detect the node is gone (health-check failure) and re-issue leases
to surviving nodes.

**Mitigation:**
- Short lease window (30 s) limits the exposure window.
- Budget Manager has a lease registry; expired / unclaimed leases are reissued.
- In-flight bids that were confirmed by the exchange but not yet reconciled are handled
  by the exchange's win-notification mechanism.

---

## 8. Hot Campaign / Counter Contention

**What happens:** A single high-spend campaign saturates one Budget Manager shard or one
Redis slot, creating a hot key.

**Impact:** Pacing counter updates slow down; latency increases for all campaigns sharing that shard.

**Mitigation:**
- Budget leases are per-node; the Budget Manager does not receive per-request writes.
- Budget reconciliation happens asynchronously (via win events), not synchronously.
- Feature store clients are cluster-aware and route by hash-slot, distributing load.
- For extreme cases, the Budget Manager can shard campaigns across multiple instances.

---

## 9. Service Registry / Discovery Outage

**What happens:** Consul / etcd / Kubernetes DNS becomes unavailable.

**Impact:**
- If bidding servers query the registry per-request: catastrophic — every bid fails.
- If bidding servers cache endpoint lists: zero impact during the outage.

**Mitigation (why this is not a problem with the correct design):**
- Bidding servers discover endpoints **at startup** and store them in an in-process cache.
- A background watcher refreshes the cache every 30–60 seconds.
- During a registry outage, servers continue using the last-known-good endpoint list.
- Persistent connection pools (HTTP/2 keepalive) mean no DNS lookup per request.
- Service mesh (Envoy / Linkerd) with xDS can push endpoint updates without per-request
  registry calls.

**Key architectural rule:** Service registries are control-plane infrastructure.
They must NEVER be in the critical path of a bid request.

---

## 10. DNS Issue

**What happens:** A bidding node's DNS resolver becomes slow or returns stale results.

**Impact:** If DNS is resolved per request, latency spikes by 10–100+ ms per bid.

**Mitigation:**
- Exchange endpoints are resolved once at startup into persistent `hostname → IP` maps.
- Feature store and context store clients connect to IPs (or cluster-aware SDK handles routing),
  not DNS names, on the hot path.
- OS-level DNS caching (nscd / systemd-resolved) provides a backup.
- Connection pools with keepalive mean connections are reused without re-resolving.

---

## Failure Mode Summary Table

| Failure              | Hot-Path Impact | Revenue Impact | Recovery Time |
|----------------------|-----------------|----------------|---------------|
| Feature store slow   | +2ms latency    | ~5% CTR drop   | Immediate (fallback) |
| Config partial rollout | None         | Negligible     | Seconds (atomic swap) |
| Budget Manager down  | None           | Under-delivery for ~30s | Automatic lease reissue |
| Event pipeline down  | None           | Attribution lag | Self-heals on recovery |
| Bid context missing  | N/A (async)    | Unattributed events | Dead-letter retry |
| Duplicate events     | None           | Prevented by dedup | Immediate |
| Node crash w/ lease  | None           | ~30s under-delivery | Automatic reissue |
| Registry outage      | None (if cached)| None           | No recovery needed |
| DNS issue            | None (if pools) | None           | No recovery needed |
