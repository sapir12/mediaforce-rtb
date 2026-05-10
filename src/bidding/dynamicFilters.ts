import { Campaign, Advertiser, BidRequest } from '../domain/types';
import { BudgetPacer } from './budgetPacing';

// ─── Frequency-cap store ─────────────────────────────────────────────────────

// In production: Redis with a per-day TTL key per (user, campaign).
export class FrequencyCapStore {
  private counts = new Map<string, number>();

  private key(userId: string, campaignId: string): string {
    return `${userId}:${campaignId}`;
  }

  get(userId: string, campaignId: string): number {
    return this.counts.get(this.key(userId, campaignId)) ?? 0;
  }

  increment(userId: string, campaignId: string): void {
    const k = this.key(userId, campaignId);
    this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
  }
}

// ─── Result ──────────────────────────────────────────────────────────────────

export interface DynamicFilterResult {
  passed:           boolean;
  reason?:          string;
  pacingMultiplier: number; // 0 when not passed; used for allocation scoring
}

// ─── Filter pipeline ─────────────────────────────────────────────────────────

// "Static filters decide who COULD bid. Dynamic filters decide who SHOULD bid right now."
//
// Order: cheapest checks first, most expensive (pacing/budget) last.
// Called only for campaigns that passed the static index — never for all campaigns.
export function runDynamicFilters(
  campaign:        Campaign,
  advertiser:      Advertiser | undefined,
  request:         BidRequest,
  pacer:           BudgetPacer,
  freqCap:         FrequencyCapStore,
): DynamicFilterResult {

  // 1. Advertiser active — cheap lookup, covers paused accounts
  if (!advertiser?.isActive) {
    return { passed: false, reason: 'advertiser_inactive', pacingMultiplier: 0 };
  }

  // 2. Campaign active — covers flight-date or manual pause
  if (!campaign.isActive) {
    return { passed: false, reason: 'campaign_inactive', pacingMultiplier: 0 };
  }

  // 3. Frequency cap — user has seen this campaign too many times today
  const seen = freqCap.get(request.user.id, campaign.id);
  if (seen >= campaign.frequencyCapPerDay) {
    return { passed: false, reason: 'frequency_cap_exceeded', pacingMultiplier: 0 };
  }

  // 4. Pacing / budget — most expensive, therefore last.
  //    Uses campaign.maxBidCpm as a pessimistic upper-bound;
  //    checkPacing() is read-only so calling it here is safe.
  const { allowed, pacingMultiplier } = pacer.checkPacing(campaign.id, campaign.maxBidCpm);
  if (!allowed) {
    return { passed: false, reason: 'budget_or_pacing', pacingMultiplier };
  }

  return { passed: true, pacingMultiplier };
}
