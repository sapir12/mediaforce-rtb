import { BidRequest, RawEvent, FeatureSet } from '../domain/types';
import { sampleAdvertisers, sampleCampaigns, sampleCreatives } from '../config/sampleConfig';
import { compileCampaignIndex }  from '../config/campaignConfigCompiler';
import { StaticFilterIndex }     from '../bidding/staticFilterIndex';
import { BudgetPacer }           from '../bidding/budgetPacing';
import { FeatureStore }          from '../bidding/featureStore';
import { BidContextStore }       from '../attribution/bidContextStore';
import { BiddingEngine }         from '../bidding/biddingEngine';
import { EventAttributor }       from '../attribution/eventAttribution';
import { EventDeduplicator }     from '../attribution/eventDeduplication';

// ─── Sample bid requests ─────────────────────────────────────────────────────

const NOW = Date.now();

const sampleBidRequests: BidRequest[] = [
  {
    // Expected: camp-001 (Nike mobile US) AND camp-004 (Spotify, but advertiser inactive)
    id: 'req-001', exchange: 'appnexus', timestamp: NOW,
    user: { id: 'user-001', country: 'US', deviceType: 'mobile' },
    slot: { adSize: '300x250', format: 'banner', floorPriceCpm: 0.50 },
  },
  {
    // Expected: camp-002 (Samsung desktop US)
    id: 'req-002', exchange: 'appnexus', timestamp: NOW,
    user: { id: 'user-002', country: 'US', deviceType: 'desktop' },
    slot: { adSize: '728x90', format: 'banner', floorPriceCpm: 0.80 },
  },
  {
    // Expected: camp-003 (Nike global mobile) via pubmatic
    id: 'req-003', exchange: 'pubmatic', timestamp: NOW,
    user: { id: 'user-003', country: 'UK', deviceType: 'mobile' },
    slot: { adSize: '320x50', format: 'banner', floorPriceCpm: 0.40 },
  },
  {
    // Expected: no match — rubicon + tablet + DE only matches camp-003 (DE ✓, tablet ✓, rubicon ✗)
    id: 'req-004', exchange: 'rubicon', timestamp: NOW,
    user: { id: 'user-004', country: 'DE', deviceType: 'tablet' },
    slot: { adSize: '300x250', format: 'banner', floorPriceCpm: 0.30 },
  },
  {
    // Same user as req-001 — frequency cap will kick in after req-001 wins
    id: 'req-005', exchange: 'appnexus', timestamp: NOW,
    user: { id: 'user-001', country: 'US', deviceType: 'mobile' },
    slot: { adSize: '300x250', format: 'banner', floorPriceCpm: 0.50 },
  },
];

// ─── Known-user feature seeds ─────────────────────────────────────────────────

const knownUserFeatures: FeatureSet[] = [
  {
    userId: 'user-001', campaignId: 'camp-001',
    userClickRate7d: 0.08, userConversionRate7d: 0.012, userAdInteractions30d: 15,
    campaignCtr7d: 0.025, campaignCvr7d: 0.008,
    hourOfDay: 14, dayOfWeek: 2, isWeekend: 0, isMobile: 1,
  },
  {
    userId: 'user-001', campaignId: 'camp-003',
    userClickRate7d: 0.06, userConversionRate7d: 0.009, userAdInteractions30d: 12,
    campaignCtr7d: 0.020, campaignCvr7d: 0.005,
    hourOfDay: 14, dayOfWeek: 2, isWeekend: 0, isMobile: 1,
  },
  {
    userId: 'user-002', campaignId: 'camp-002',
    userClickRate7d: 0.03, userConversionRate7d: 0.005, userAdInteractions30d: 8,
    campaignCtr7d: 0.018, campaignCvr7d: 0.003,
    hourOfDay: 14, dayOfWeek: 2, isWeekend: 0, isMobile: 0,
  },
];

// ─── Simulation ───────────────────────────────────────────────────────────────

export function runSimulation(): void {
  const hr = '═'.repeat(72);
  const dr = '─'.repeat(72);

  console.log(hr);
  console.log('  MediaForce RTB DSP — Bidding Engine Simulation');
  console.log('  Senior Software Engineer Workshop');
  console.log(hr);

  // ── Setup ────────────────────────────────────────────────────────────────
  console.log('\n[SETUP] Compiling campaign targeting index...');
  const index       = compileCampaignIndex(sampleCampaigns, sampleAdvertisers, sampleCreatives, 'cfg-v1.0.0');
  const staticIndex = new StaticFilterIndex(index);
  console.log(`[SETUP] Index compiled — ${sampleCampaigns.length} campaigns, ${sampleCreatives.length} creatives, version=${index.version}`);

  const pacer = new BudgetPacer();
  pacer.initialize(sampleCampaigns);
  console.log('[SETUP] Budget pacer initialised (local leases allocated per node)');

  const featureStore = new FeatureStore();
  featureStore.seed(knownUserFeatures);
  console.log(`[SETUP] Feature store seeded with ${knownUserFeatures.length} user-campaign feature vectors`);

  const contextStore = new BidContextStore();
  const engine       = new BiddingEngine(staticIndex, pacer, featureStore, contextStore);
  console.log('[SETUP] BiddingEngine ready\n');

  // ── Phase 1: Bid request processing ─────────────────────────────────────
  console.log(dr);
  console.log('  PHASE 1: BID REQUEST PROCESSING');
  console.log(dr);

  const winningBidIds: string[] = [];

  for (const request of sampleBidRequests) {
    const response = engine.process(request);
    if (response.winner) {
      winningBidIds.push(request.id);
    }
  }

  console.log(`\n[SUMMARY] ${sampleBidRequests.length} bid requests → ${winningBidIds.length} bids placed`);
  console.log(`[SUMMARY] Bid context store: ${contextStore.size()} entries`);

  // ── Phase 2: Downstream event attribution ───────────────────────────────
  console.log('\n' + dr);
  console.log('  PHASE 2: EVENT ATTRIBUTION  (async pipeline — not on the hot path)');
  console.log(dr);

  const deduplicator = new EventDeduplicator();
  const attributor   = new EventAttributor(contextStore, deduplicator);

  // Build events referencing actual winning bidIds plus edge cases
  const firstWin   = winningBidIds[0] ?? 'req-NONE';
  const sampleEvents: RawEvent[] = [
    { eventId: 'evt-001', eventType: 'impression',  bidId: firstWin,     timestamp: NOW + 1_000 },
    { eventId: 'evt-002', eventType: 'click',        bidId: firstWin,     timestamp: NOW + 5_000 },
    { eventId: 'evt-002', eventType: 'click',        bidId: firstWin,     timestamp: NOW + 5_100 }, // duplicate
    { eventId: 'evt-003', eventType: 'conversion',   bidId: firstWin,     timestamp: NOW + 60_000 },
    { eventId: 'evt-004', eventType: 'impression',   bidId: 'bid-ORPHAN', timestamp: NOW + 2_000 }, // no context
  ];

  // Also add events for any second winning bid if it exists
  if (winningBidIds.length >= 2) {
    sampleEvents.push(
      { eventId: 'evt-005', eventType: 'impression', bidId: winningBidIds[1], timestamp: NOW + 1_500 },
    );
  }

  for (const event of sampleEvents) {
    console.log(`\n→ EVENT [${event.eventId}]  type=${event.eventType}  bidId=${event.bidId}`);
    const result = attributor.attribute(event);

    if (result === null) {
      console.log(`  [DUPLICATE]     eventId=${event.eventId} already processed — discarding`);
    } else if (result.attributed) {
      console.log(
        `  [ATTRIBUTED]    campaign=${result.campaignId}` +
        `  advertiser=${result.advertiserId}` +
        `  creative=${result.creativeId}` +
        `  bidCpm=$${result.bidPriceCpm.toFixed(4)}` +
        `  model=${result.modelVersion}`,
      );
    } else {
      console.log(
        `  [UNATTRIBUTED]  bidId=${result.bidId}  reason=${result.reason}` +
        `  → sending to dead-letter queue for retry`,
      );
    }
  }

  // ── Final summary ────────────────────────────────────────────────────────
  console.log('\n' + hr);
  console.log('  Simulation complete.');
  console.log(`  • Processed  ${sampleBidRequests.length} bid requests`);
  console.log(`  • Placed     ${winningBidIds.length} bids  (${((winningBidIds.length / sampleBidRequests.length) * 100).toFixed(0)}% win rate on this sample)`);
  console.log(`  • Attributed ${sampleEvents.length} downstream events`);
  console.log(`  • Dedup seen ${deduplicator.size()} unique event IDs`);
  console.log(hr);
}
