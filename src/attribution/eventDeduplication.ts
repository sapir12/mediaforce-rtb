// Deduplicates raw events arriving from the exchange or click-tracking pixels.
//
// Why duplicates happen:
//   • Exchange fires impression + our own pixel fires impression → 2 events
//   • Click-tracking redirect retries on network error → 2 clicks
//   • At-least-once delivery from the event pipeline (Kafka/Kinesis)
//
// In production: Redis SET NX with TTL = attribution window.
//   Key: dedup:{eventId}   TTL: 7 days
//   SET NX returns 1 = first time seen; 0 = duplicate
export class EventDeduplicator {
  private seen = new Set<string>();

  // Returns true if this eventId has already been processed.
  isDuplicate(eventId: string): boolean {
    if (this.seen.has(eventId)) return true;
    this.seen.add(eventId);
    return false;
  }

  size(): number { return this.seen.size; }
}
