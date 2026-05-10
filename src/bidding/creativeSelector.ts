import { Campaign, Creative, AdSize, AdFormat } from '../domain/types';

// Returns the first creative that matches the slot's size and format constraints.
// If no exact match, falls back to the first available creative for the campaign
// so we always have something to bid with.
export function selectCreative(
  campaign:   Campaign,
  adSize:     AdSize,
  format:     AdFormat,
  getCreative: (id: string) => Creative | undefined,
): Creative | null {
  // Preferred: exact size + format match
  for (const id of campaign.creativeIds) {
    const cr = getCreative(id);
    if (cr && cr.adSize === adSize && cr.format === format) return cr;
  }
  // Fallback: any available creative (exchange may resize)
  for (const id of campaign.creativeIds) {
    const cr = getCreative(id);
    if (cr) return cr;
  }
  return null;
}
