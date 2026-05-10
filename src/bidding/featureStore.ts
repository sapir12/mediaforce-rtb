import { FeatureSet } from '../domain/types';

// Default features applied to users we have never seen before.
// We bid conservatively rather than skipping the request entirely,
// so we still gather training data and serve some ads.
const COLD_USER_DEFAULTS = {
  userClickRate7d:       0.010,
  userConversionRate7d:  0.001,
  userAdInteractions30d: 2,
  campaignCtr7d:         0.015,
  campaignCvr7d:         0.002,
};

// Simulates an online feature store (Redis Cluster / Aerospike in production).
//
// Production notes:
//   • Clients are cluster-aware and route reads by hash-slot to avoid
//     cross-shard hops.
//   • A cache miss never blocks the hot path — cold defaults are applied
//     immediately, and the user profile is populated async.
//   • Feature freshness is ~5-15 minutes; stale reads are acceptable.
export class FeatureStore {
  private store = new Map<string, FeatureSet>();

  seed(features: FeatureSet[]): void {
    for (const f of features) {
      this.store.set(this.storeKey(f.userId, f.campaignId), f);
    }
  }

  getFeatures(
    userId:    string,
    campaignId: string,
    hourOfDay: number,
    dayOfWeek: number,
    isMobile:  boolean,
  ): { features: FeatureSet; cacheHit: boolean } {
    const contextOverride = {
      hourOfDay,
      dayOfWeek,
      isWeekend: dayOfWeek === 0 || dayOfWeek === 6 ? 1 : 0,
      isMobile:  isMobile ? 1 : 0,
    };

    const cached = this.store.get(this.storeKey(userId, campaignId));
    if (cached) {
      return { features: { ...cached, ...contextOverride }, cacheHit: true };
    }

    // Cold-user path — bid conservatively with default behavioural features
    return {
      features: { userId, campaignId, ...COLD_USER_DEFAULTS, ...contextOverride },
      cacheHit: false,
    };
  }

  private storeKey(userId: string, campaignId: string): string {
    return `${userId}:${campaignId}`;
  }
}
