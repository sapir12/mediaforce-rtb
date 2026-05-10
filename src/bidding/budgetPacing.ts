import { BudgetState, Campaign } from '../domain/types';

const LEASE_DURATION_MS      = 30_000; // local node holds a 30s lease
const PACING_WINDOW_MS       = 1_000;  // 1-second sliding window for spend rate
const ASSUMED_BIDDING_NODES  = 8;      // initial lease = dailyBudget / nodes

// Local-lease budget pacing.
//
// Each bidding node holds a small slice of the campaign's daily budget.
// checkPacing() is READ-ONLY — no writes on the hot path.
// consumeLease() is called once, after the winner is confirmed.
// Slight over-delivery is acceptable; strict global locks are not worth it.
export class BudgetPacer {
  private budgets = new Map<string, BudgetState>();

  initialize(campaigns: Campaign[]): void {
    const now = Date.now();
    for (const campaign of campaigns) {
      const leaseUsd           = campaign.budgetDailyUsd / ASSUMED_BIDDING_NODES;
      const pacingPerSecond    = campaign.budgetDailyUsd / (24 * 3600);
      this.budgets.set(campaign.id, {
        campaignId:            campaign.id,
        dailyBudgetUsd:        campaign.budgetDailyUsd,
        spentTodayUsd:         0,
        localLeaseUsd:         leaseUsd,
        leaseExpiresAt:        now + LEASE_DURATION_MS,
        pacingTargetPerSecond: pacingPerSecond,
        spentThisSecond:       0,
        lastPacingReset:       now,
      });
    }
  }

  // Pure read — tells us whether pacing allows a bid, and by how much.
  // Uses probabilistic throttling so requests are not serialised.
  checkPacing(campaignId: string, bidCpm: number): { allowed: boolean; pacingMultiplier: number } {
    const state = this.budgets.get(campaignId);
    if (!state) return { allowed: false, pacingMultiplier: 0 };

    const bidCostUsd = bidCpm / 1000;
    if (state.localLeaseUsd < bidCostUsd) return { allowed: false, pacingMultiplier: 0 };

    const now = Date.now();
    const windowSpend = (now - state.lastPacingReset < PACING_WINDOW_MS)
      ? state.spentThisSecond
      : 0;

    // pacingRatio > 1 means we are spending faster than target for this window
    const pacingRatio     = windowSpend / Math.max(state.pacingTargetPerSecond, 0.0001);
    // Linear throttle: at pace = 1 → multiplier = 1; at pace = 2 → multiplier = 0
    const pacingMultiplier = Math.max(0, Math.min(1, 2 - pacingRatio));

    // Probabilistic gate prevents thundering-herd synchronisation across threads
    const allowed = Math.random() < pacingMultiplier;

    return { allowed, pacingMultiplier };
  }

  // Called exactly once after the winning candidate is confirmed.
  consumeLease(campaignId: string, bidCpm: number): void {
    const state = this.budgets.get(campaignId);
    if (!state) return;

    const now = Date.now();
    if (now - state.lastPacingReset > PACING_WINDOW_MS) {
      state.spentThisSecond = 0;
      state.lastPacingReset = now;
    }

    const costUsd          = bidCpm / 1000;
    state.localLeaseUsd    = Math.max(0, state.localLeaseUsd - costUsd);
    state.spentThisSecond += costUsd;
  }

  // Called asynchronously after a confirmed win (exchange reports win price).
  recordWin(campaignId: string, winPriceCpm: number): void {
    const state = this.budgets.get(campaignId);
    if (state) state.spentTodayUsd += winPriceCpm / 1000;
  }

  getState(campaignId: string): BudgetState | undefined {
    return this.budgets.get(campaignId);
  }
}
