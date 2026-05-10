// ─── Primitive enums ────────────────────────────────────────────────────────

export type AdSize = '300x250' | '728x90' | '320x50' | '160x600';
export type AdFormat = 'banner' | 'video' | 'native';
export type DeviceType = 'desktop' | 'mobile' | 'tablet';
export type EventType = 'impression' | 'click' | 'conversion';

// ─── Config / Campaign entities ─────────────────────────────────────────────

export interface Advertiser {
  id: string;
  name: string;
  isActive: boolean;
}

export interface Creative {
  id: string;
  advertiserId: string;
  campaignId: string;
  adSize: AdSize;
  format: AdFormat;
  url: string;
}

export interface TargetingRule {
  countries: string[];
  deviceTypes: DeviceType[];
  adSizes: AdSize[];
  exchanges: string[];
  formats: AdFormat[];
}

export interface Campaign {
  id: string;
  advertiserId: string;
  name: string;
  isActive: boolean;
  targetingRule: TargetingRule;
  budgetDailyUsd: number;
  targetCpc: number;       // target cost-per-click in USD
  maxBidCpm: number;       // hard ceiling sent to exchange
  floorPriceCpm: number;   // minimum we're willing to bid
  priority: number;        // 1-10, used in internal allocation
  creativeIds: string[];
  frequencyCapPerDay: number;
}

// ─── Budget / Pacing state ───────────────────────────────────────────────────

export interface BudgetState {
  campaignId: string;
  dailyBudgetUsd: number;
  spentTodayUsd: number;        // approximate; reconciled asynchronously
  localLeaseUsd: number;        // amount reserved to this bidding node
  leaseExpiresAt: number;       // unix ms; node re-fetches on expiry
  pacingTargetPerSecond: number;
  spentThisSecond: number;
  lastPacingReset: number;
}

// ─── Bidding I/O ─────────────────────────────────────────────────────────────

export interface BidRequest {
  id: string;
  exchange: string;
  timestamp: number;
  user: {
    id: string;
    country: string;
    deviceType: DeviceType;
  };
  slot: {
    adSize: AdSize;
    format: AdFormat;
    floorPriceCpm: number;
  };
  site?: {
    domain: string;
    categories: string[];
  };
}

export interface BidCandidate {
  campaign: Campaign;
  creative: Creative;
  predictedCtr: number;
  expectedValue: number;        // predictedCtr * targetCpc
  bidCpm: number;               // expectedValue * 1000, capped at maxBidCpm
  pacingMultiplier: number;     // [0, 1] from pacing check
  priorityMultiplier: number;   // [0.5, 2.0] from campaign priority
  explorationMultiplier: number; // bonus for cold users to gather signal
  adjustedScore: number;        // internal allocation score (not the bid price)
  modelVersion: string;
  configVersion: string;
  cacheHit: boolean;
}

export interface BidResponse {
  bidRequestId: string;
  winner: BidCandidate | null;
  noBidReason?: string;
  processingMs: number;
}

// ─── Attribution ─────────────────────────────────────────────────────────────

// Stored only for actual bids (~1-3% of requests). 7-day TTL in production.
export interface BidContext {
  bidId: string;
  campaignId: string;
  advertiserId: string;
  creativeId: string;
  bidPriceCpm: number;
  predictedCtr: number;
  exchange: string;
  userId: string;
  country: string;
  deviceType: DeviceType;
  modelVersion: string;
  configVersion: string;
  timestamp: number;
  expiresAt: number;
}

export interface RawEvent {
  eventId: string;
  eventType: EventType;
  bidId: string;
  timestamp: number;
  metadata?: Record<string, string>;
}

export interface AttributedEvent {
  eventId: string;
  eventType: EventType;
  bidId: string;
  timestamp: number;
  campaignId: string;
  advertiserId: string;
  creativeId: string;
  bidPriceCpm: number;
  predictedCtr: number;
  exchange: string;
  userId: string;
  country: string;
  modelVersion: string;
  configVersion: string;
  attributed: true;
}

export interface UnattributedEvent {
  eventId: string;
  eventType: EventType;
  bidId: string;
  timestamp: number;
  attributed: false;
  reason: 'missing_bid_context' | 'expired_bid_context';
}

// ─── Feature store ───────────────────────────────────────────────────────────

export interface FeatureSet {
  userId: string;
  campaignId: string;
  // User behavioural features
  userClickRate7d: number;
  userConversionRate7d: number;
  userAdInteractions30d: number;
  // Campaign performance features
  campaignCtr7d: number;
  campaignCvr7d: number;
  // Context features (injected at request time)
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: number;
  isMobile: number;
}

// ─── Compiled in-memory index ────────────────────────────────────────────────

// Built once at startup (or on config refresh) from the campaign database.
// Key format: "<country>:<deviceType>:<adSize>:<exchange>"
export interface CampaignIndex {
  byTargeting: Map<string, Set<string>>;
  campaigns: Map<string, Campaign>;
  advertisers: Map<string, Advertiser>;
  creatives: Map<string, Creative>;
  version: string;
}
