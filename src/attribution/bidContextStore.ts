import { BidContext } from '../domain/types';

const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7-day attribution window

// Stores bid context keyed by bidId.
//
// Why only actual bids?
//   At 1M req/s and a 1-3% win rate, storing all requests would be
//   ~100× larger with zero attribution value for non-bids.
//   We store ~10k–30k entries/sec instead of 1M/sec.
//
// In production: Redis Cluster or Aerospike with a TTL key.
//   Key pattern: bid_ctx:{bidId}
//   TTL: 7 days (matches attribution window for last-click attribution)
export class BidContextStore {
  private contexts = new Map<string, BidContext>();

  save(context: BidContext): void {
    this.contexts.set(context.bidId, context);
  }

  lookup(bidId: string): BidContext | null {
    const ctx = this.contexts.get(bidId);
    if (!ctx) return null;

    if (Date.now() > ctx.expiresAt) {
      // Lazy expiry — in production TTL is handled by the store itself
      this.contexts.delete(bidId);
      return null;
    }

    return ctx;
  }

  size(): number { return this.contexts.size; }
}
