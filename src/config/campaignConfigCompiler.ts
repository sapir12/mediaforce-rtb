import { Campaign, Advertiser, Creative, CampaignIndex } from '../domain/types';

// Compiles the full campaign database into a fast inverted targeting index.
// Run at startup, then refreshed in the background on config change.
// The resulting index is swapped in atomically — bidding threads always see
// a consistent snapshot; no locking needed on the hot path.
export function compileCampaignIndex(
  campaigns: Campaign[],
  advertisers: Advertiser[],
  creatives: Creative[],
  version: string
): CampaignIndex {
  const campaignMap   = new Map(campaigns.map(c  => [c.id,  c ]));
  const advertiserMap = new Map(advertisers.map(a => [a.id,  a ]));
  const creativeMap   = new Map(creatives.map(cr  => [cr.id, cr]));
  const byTargeting   = new Map<string, Set<string>>();

  for (const campaign of campaigns) {
    if (!campaign.isActive) continue;

    const { countries, deviceTypes, adSizes, exchanges } = campaign.targetingRule;

    // Build every composite key this campaign is eligible for.
    // This is the only place O(n) work happens; the lookup is O(1).
    for (const country of countries) {
      for (const device of deviceTypes) {
        for (const adSize of adSizes) {
          for (const exchange of exchanges) {
            const key = `${country}:${device}:${adSize}:${exchange}`;
            if (!byTargeting.has(key)) byTargeting.set(key, new Set());
            byTargeting.get(key)!.add(campaign.id);
          }
        }
      }
    }
  }

  return { byTargeting, campaigns: campaignMap, advertisers: advertiserMap, creatives: creativeMap, version };
}
