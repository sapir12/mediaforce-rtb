import { RawEvent, AttributedEvent, UnattributedEvent } from '../domain/types';
import { BidContextStore }   from './bidContextStore';
import { EventDeduplicator } from './eventDeduplication';

export type AttributionResult = AttributedEvent | UnattributedEvent;

// Enriches raw events (which only carry bidId) with full campaign context.
//
// Flow:
//   1. Deduplicate — drop if already processed
//   2. Lookup bid context by bidId
//   3a. Found → produce AttributedEvent enriched with campaign metadata
//   3b. Missing → produce UnattributedEvent (→ dead-letter / retry queue)
//
// This service runs on the async event pipeline, NOT the hot bidding path.
export class EventAttributor {
  constructor(
    private readonly contextStore:  BidContextStore,
    private readonly deduplicator:  EventDeduplicator,
  ) {}

  // Returns null on duplicate (caller should log and discard).
  attribute(event: RawEvent): AttributionResult | null {
    if (this.deduplicator.isDuplicate(event.eventId)) {
      return null;
    }

    const ctx = this.contextStore.lookup(event.bidId);

    if (!ctx) {
      return {
        eventId:   event.eventId,
        eventType: event.eventType,
        bidId:     event.bidId,
        timestamp: event.timestamp,
        attributed: false,
        reason:    'missing_bid_context',
      } satisfies UnattributedEvent;
    }

    return {
      eventId:       event.eventId,
      eventType:     event.eventType,
      bidId:         event.bidId,
      timestamp:     event.timestamp,
      campaignId:    ctx.campaignId,
      advertiserId:  ctx.advertiserId,
      creativeId:    ctx.creativeId,
      bidPriceCpm:   ctx.bidPriceCpm,
      predictedCtr:  ctx.predictedCtr,
      exchange:      ctx.exchange,
      userId:        ctx.userId,
      country:       ctx.country,
      modelVersion:  ctx.modelVersion,
      configVersion: ctx.configVersion,
      attributed:    true,
    } satisfies AttributedEvent;
  }
}
