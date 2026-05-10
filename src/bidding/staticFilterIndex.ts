import { Campaign, Advertiser, Creative, CampaignIndex, BidRequest } from '../domain/types';

// Wraps the compiled CampaignIndex and exposes a single O(1) lookup.
// No iteration over all campaigns — only the indexed set for this request's key.
export class StaticFilterIndex {
  constructor(private readonly index: CampaignIndex) {}

  // Returns every campaign that could possibly serve this request based on
  // country × device × adSize × exchange.  Inactive campaigns are excluded
  // at compile time, so this list is already pre-filtered.
  findCandidates(request: BidRequest): Campaign[] {
    const { user, slot, exchange } = request;
    const key = `${user.country}:${user.deviceType}:${slot.adSize}:${exchange}`;

    const ids = this.index.byTargeting.get(key);
    if (!ids || ids.size === 0) return [];

    return Array.from(ids)
      .map(id => this.index.campaigns.get(id))
      .filter((c): c is Campaign => c !== undefined);
  }

  getCampaign(id: string):   Campaign   | undefined { return this.index.campaigns.get(id);   }
  getAdvertiser(id: string): Advertiser | undefined { return this.index.advertisers.get(id); }
  getCreative(id: string):   Creative   | undefined { return this.index.creatives.get(id);   }
  getVersion():              string                 { return this.index.version;              }
}
