# Data Model Reference

---

## Config / Campaign Entities (stored in Postgres / Aurora)

### Advertiser
| Field      | Type    | Notes                                      |
|------------|---------|--------------------------------------------|
| id         | string  | UUID                                       |
| name       | string  |                                            |
| isActive   | boolean | Global pause — overrides all campaigns     |

### Campaign
| Field              | Type    | Notes                                                  |
|--------------------|---------|--------------------------------------------------------|
| id                 | string  | UUID                                                   |
| advertiserId       | string  | FK → Advertiser                                        |
| name               | string  |                                                        |
| isActive           | boolean | Flight-date or manual pause                            |
| targetingRule      | object  | See below                                              |
| budgetDailyUsd     | number  | Soft daily cap; distributed as local leases            |
| targetCpc          | number  | Target cost-per-click; drives ML → bid conversion      |
| maxBidCpm          | number  | Hard ceiling sent to exchange                          |
| floorPriceCpm      | number  | Minimum we're willing to bid                           |
| priority           | number  | 1–10; multiplies internal allocation score             |
| creativeIds        | string[]| Ordered list of eligible creative IDs                  |
| frequencyCapPerDay | number  | Max impressions per user per day                       |

### TargetingRule (embedded in Campaign)
| Field       | Type       | Notes                                      |
|-------------|------------|--------------------------------------------|
| countries   | string[]   | ISO 3166-1 alpha-2 codes                   |
| deviceTypes | enum[]     | desktop · mobile · tablet                  |
| adSizes     | enum[]     | 300x250 · 728x90 · 320x50 · 160x600        |
| exchanges   | string[]   | appnexus · openx · rubicon · pubmatic …    |
| formats     | enum[]     | banner · video · native                    |

### Creative
| Field        | Type   | Notes                                         |
|--------------|--------|-----------------------------------------------|
| id           | string | UUID                                          |
| advertiserId | string | FK → Advertiser                               |
| campaignId   | string | FK → Campaign                                 |
| adSize       | enum   | Must match slot size for exact selection      |
| format       | enum   | Must match slot format                        |
| url          | string | CDN URL of the creative asset                 |

---

## Bidding I/O (transient — not persisted)

### BidRequest (inbound from exchange)
| Field               | Type   | Notes                                        |
|---------------------|--------|----------------------------------------------|
| id                  | string | Unique per auction; becomes bidId if we bid  |
| exchange            | string |                                              |
| timestamp           | number | Unix ms                                      |
| user.id             | string | Exchange user ID (hashed)                    |
| user.country        | string | ISO country code                             |
| user.deviceType     | enum   |                                              |
| slot.adSize         | enum   |                                              |
| slot.format         | enum   |                                              |
| slot.floorPriceCpm  | number | Exchange-imposed floor                       |

### BidCandidate (internal — one per surviving campaign)
| Field                | Type    | Notes                                        |
|----------------------|---------|----------------------------------------------|
| campaign             | object  |                                              |
| creative             | object  |                                              |
| predictedCtr         | number  | sigmoid(logistic regression)                 |
| expectedValue        | number  | predictedCtr × targetCpc                     |
| bidCpm               | number  | min(expectedValue × 1000, maxBidCpm)         |
| pacingMultiplier     | number  | [0, 1] from pacing check                     |
| priorityMultiplier   | number  | [0.5, 2.0] mapped from campaign.priority     |
| explorationMultiplier| number  | 1.1 for cold users, 1.0 for known users      |
| adjustedScore        | number  | Internal ranking score (not the bid price)   |
| modelVersion         | string  |                                              |
| configVersion        | string  |                                              |
| cacheHit             | boolean | Whether features came from cache or defaults |

### BidResponse (outbound to exchange)
| Field         | Type           | Notes                             |
|---------------|----------------|-----------------------------------|
| bidRequestId  | string         |                                   |
| winner        | BidCandidate   | null = no-bid                     |
| noBidReason   | string?        | Populated only on no-bid          |
| processingMs  | number         | Wall-clock latency                |

---

## Attribution Entities

### BidContext (stored in Redis / Aerospike — 7-day TTL)
| Field         | Type   | Notes                                               |
|---------------|--------|-----------------------------------------------------|
| bidId         | string | = BidRequest.id; used as lookup key for events      |
| campaignId    | string |                                                     |
| advertiserId  | string |                                                     |
| creativeId    | string |                                                     |
| bidPriceCpm   | number |                                                     |
| predictedCtr  | number | For model evaluation post-hoc                       |
| exchange      | string |                                                     |
| userId        | string |                                                     |
| country       | string |                                                     |
| deviceType    | enum   |                                                     |
| modelVersion  | string | Which model scored this bid                         |
| configVersion | string | Which campaign config was active                    |
| timestamp     | number |                                                     |
| expiresAt     | number | timestamp + 7 days                                  |

**Key design**: Only ~1–3% of requests result in bids.
Storing only bid contexts keeps storage ~50–100× smaller than storing all requests.
At 1M req/s and 2% win rate: 20k writes/sec to the context store vs 1M writes/sec.

### RawEvent (from exchange / tracking pixels)
| Field     | Type   | Notes                                                  |
|-----------|--------|--------------------------------------------------------|
| eventId   | string | Unique per event fire; used for deduplication          |
| eventType | enum   | impression · click · conversion                        |
| bidId     | string | Ties event back to the original auction                |
| timestamp | number |                                                        |
| metadata  | object | Optional — exchange-specific fields                    |

### AttributedEvent (produced by Attribution Service)
All RawEvent fields, plus enrichment from BidContext:
campaignId, advertiserId, creativeId, bidPriceCpm, predictedCtr,
exchange, userId, country, modelVersion, configVersion.

### UnattributedEvent
| Field     | Type   | Notes                                                    |
|-----------|--------|----------------------------------------------------------|
| ...       |        | All RawEvent fields                                      |
| attributed| false  |                                                          |
| reason    | enum   | missing_bid_context · expired_bid_context                |

Sent to a dead-letter topic for manual investigation or retry.

---

## Budget / Pacing State (in-process memory per bidding node)

### BudgetState
| Field                 | Type   | Notes                                             |
|-----------------------|--------|---------------------------------------------------|
| campaignId            | string |                                                   |
| dailyBudgetUsd        | number |                                                   |
| spentTodayUsd         | number | Approximate; reconciled async from win events     |
| localLeaseUsd         | number | Slice of budget reserved for this node            |
| leaseExpiresAt        | number | Node re-requests lease from Budget Manager        |
| pacingTargetPerSecond | number | dailyBudget / (24 × 3600)                         |
| spentThisSecond       | number | Rolling 1-second window                           |
| lastPacingReset       | number | Timestamp of last window reset                    |

---

## Feature Store Schema

### FeatureSet (per userId × campaignId pair)
| Field                  | Type   | Notes                                            |
|------------------------|--------|--------------------------------------------------|
| userId                 | string |                                                  |
| campaignId             | string |                                                  |
| userClickRate7d        | float  | User CTR over past 7 days across all ads         |
| userConversionRate7d   | float  | User CVR over past 7 days                        |
| userAdInteractions30d  | int    | Total ad interactions last 30 days               |
| campaignCtr7d          | float  | Campaign's overall CTR over past 7 days          |
| campaignCvr7d          | float  | Campaign's overall CVR over past 7 days          |
| hourOfDay              | int    | Injected at request time 0–23                    |
| dayOfWeek              | int    | Injected at request time 0–6                     |
| isWeekend              | int    | 0/1 derived at request time                      |
| isMobile               | int    | 0/1 derived at request time                      |
