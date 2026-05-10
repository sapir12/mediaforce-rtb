import { BidRequest, BidResponse, BidCandidate, BidContext } from '../domain/types';
import { StaticFilterIndex }                                   from './staticFilterIndex';
import { runDynamicFilters, FrequencyCapStore }                from './dynamicFilters';
import { BudgetPacer }                                         from './budgetPacing';
import { FeatureStore }                                        from './featureStore';
import { predictCtr }                                          from './logisticRegressionModel';
import { selectWinner, computeAdjustedScore }                  from './internalAllocator';
import { selectCreative }                                      from './creativeSelector';
import { BidContextStore }                                     from '../attribution/bidContextStore';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class BiddingEngine {
  // Frequency cap is per-process; in production it lives in Redis.
  private readonly freqCap = new FrequencyCapStore();

  constructor(
    private readonly staticIndex:   StaticFilterIndex,
    private readonly pacer:         BudgetPacer,
    private readonly featureStore:  FeatureStore,
    private readonly contextStore:  BidContextStore,
  ) {}

  process(request: BidRequest): BidResponse {
    const start         = Date.now();
    const configVersion = this.staticIndex.getVersion();
    const ts            = new Date(request.timestamp);
    const hourOfDay     = ts.getUTCHours();
    const dayOfWeek     = ts.getUTCDay();
    const isMobile      = request.user.deviceType === 'mobile';

    console.log(
      `\n→ BID REQUEST [${request.id}]  exchange=${request.exchange}` +
      `  user=${request.user.id}  country=${request.user.country}` +
      `  device=${request.user.deviceType}  size=${request.slot.adSize}`,
    );

    // ── Step 1: Static filtering ─────────────────────────────────────────
    // O(1) index lookup — no loop over all campaigns.
    const staticCandidates = this.staticIndex.findCandidates(request);
    console.log(
      `  [STATIC]   ${staticCandidates.length} candidate(s): ` +
      staticCandidates.map(c => c.id).join(', ') || 'none',
    );

    if (staticCandidates.length === 0) {
      return this.noBid(request.id, 'no_static_candidates', start);
    }

    // ── Steps 2–6: Per-candidate dynamic filter + feature + ML ──────────
    const bidCandidates: BidCandidate[] = [];

    for (const campaign of staticCandidates) {
      const advertiser = this.staticIndex.getAdvertiser(campaign.advertiserId);

      // Dynamic filters: advertiser active, campaign active, freq-cap, pacing
      const dynResult = runDynamicFilters(campaign, advertiser, request, this.pacer, this.freqCap);
      if (!dynResult.passed) {
        console.log(`  [DYNAMIC]  ${campaign.id} removed — ${dynResult.reason}`);
        continue;
      }

      // Feature lookup — in-memory; no I/O on the hot path
      const { features, cacheHit } = this.featureStore.getFeatures(
        request.user.id, campaign.id, hourOfDay, dayOfWeek, isMobile,
      );

      // ML inference — logistic regression, ~1–2 µs
      const { ctr, modelVersion } = predictCtr(features);
      const expectedValue = ctr * campaign.targetCpc;
      const bidCpm        = Math.min(expectedValue * 1000, campaign.maxBidCpm);

      console.log(
        `  [ML]       ${campaign.id}  ctr=${ctr.toFixed(4)}` +
        `  expectedValue=$${expectedValue.toFixed(4)}` +
        `  bidCpm=$${bidCpm.toFixed(4)}` +
        `  cacheHit=${cacheHit}`,
      );

      // Floor price check — post-ML, uses computed bid not estimate
      const floorCpm = Math.max(campaign.floorPriceCpm, request.slot.floorPriceCpm);
      if (bidCpm < floorCpm) {
        console.log(`  [FLOOR]    ${campaign.id} removed — bidCpm $${bidCpm.toFixed(4)} < floor $${floorCpm.toFixed(4)}`);
        continue;
      }

      // Creative selection — find a matching ad for this slot
      const creative = selectCreative(
        campaign,
        request.slot.adSize,
        request.slot.format,
        id => this.staticIndex.getCreative(id),
      );
      if (!creative) {
        console.log(`  [CREATIVE] ${campaign.id} removed — no eligible creative`);
        continue;
      }

      // Internal allocation scoring
      const { adjustedScore, priorityMultiplier, explorationMultiplier } = computeAdjustedScore(
        expectedValue,
        dynResult.pacingMultiplier,
        campaign.priority,
        !cacheHit,
      );

      console.log(
        `  [ALLOC]    ${campaign.id}` +
        `  pacingMult=${dynResult.pacingMultiplier.toFixed(3)}` +
        `  priorityMult=${priorityMultiplier.toFixed(3)}` +
        `  explorationMult=${explorationMultiplier.toFixed(3)}` +
        `  adjustedScore=${adjustedScore.toFixed(4)}`,
      );

      bidCandidates.push({
        campaign,
        creative,
        predictedCtr:         ctr,
        expectedValue,
        bidCpm,
        pacingMultiplier:     dynResult.pacingMultiplier,
        priorityMultiplier,
        explorationMultiplier,
        adjustedScore,
        modelVersion,
        configVersion,
        cacheHit,
      });
    }

    if (bidCandidates.length === 0) {
      return this.noBid(request.id, 'all_candidates_filtered', start);
    }

    // ── Step 7: Internal allocation — weighted random among top-K ────────
    const winner = selectWinner(bidCandidates);
    if (!winner) {
      return this.noBid(request.id, 'allocator_returned_null', start);
    }

    console.log(
      `  [WINNER]   campaign=${winner.campaign.id}` +
      `  creative=${winner.creative.id}` +
      `  bidCpm=$${winner.bidCpm.toFixed(4)}`,
    );

    // ── Step 8: Consume budget lease for the winner ───────────────────────
    this.pacer.consumeLease(winner.campaign.id, winner.bidCpm);

    // ── Step 9: Store bid context — only for actual bids ─────────────────
    // ~1-3% of requests reach this point. Storage is small and cheap.
    const bidContext: BidContext = {
      bidId:         request.id,
      campaignId:    winner.campaign.id,
      advertiserId:  winner.campaign.advertiserId,
      creativeId:    winner.creative.id,
      bidPriceCpm:   winner.bidCpm,
      predictedCtr:  winner.predictedCtr,
      exchange:      request.exchange,
      userId:        request.user.id,
      country:       request.user.country,
      deviceType:    request.user.deviceType,
      modelVersion:  winner.modelVersion,
      configVersion: winner.configVersion,
      timestamp:     request.timestamp,
      expiresAt:     request.timestamp + SEVEN_DAYS_MS,
    };
    this.contextStore.save(bidContext);
    console.log(
      `  [CONTEXT]  stored bidId=${request.id}` +
      `  (total stored: ${this.contextStore.size()})`,
    );

    // Record impression opportunity for frequency capping
    this.freqCap.increment(request.user.id, winner.campaign.id);

    const processingMs = Date.now() - start;
    console.log(
      `  [RESPONSE] bidRequestId=${request.id}` +
      `  bidCpm=$${winner.bidCpm.toFixed(4)}` +
      `  processingMs=${processingMs}ms`,
    );

    return { bidRequestId: request.id, winner, processingMs };
  }

  private noBid(bidRequestId: string, reason: string, start: number): BidResponse {
    const processingMs = Date.now() - start;
    console.log(`  [NO-BID]   reason=${reason}  processingMs=${processingMs}ms`);
    return { bidRequestId, winner: null, noBidReason: reason, processingMs };
  }
}
