import { BidCandidate } from '../domain/types';

// How many top candidates to consider for weighted random selection.
// Prevents a single high-scoring campaign from taking 100% of auctions.
const TOP_K = 5;

// Internal allocation layer — sits between ML scoring and the exchange bid.
//
// Problem: If we always pick the highest raw score, one well-funded campaign
// can starve all others, burning through budget on a single audience.
//
// Solution:
//   1. Hard-filter invalid candidates (handled in biddingEngine before this).
//   2. Compute adjustedScore = expectedValue × pacingMultiplier × priorityMultiplier × explorationMultiplier
//   3. Take top-K by adjustedScore.
//   4. Weighted random selection — higher score = more likely to win, but not guaranteed.
//
// The BID PRICE sent to the exchange is still bidCpm (value-based).
// adjustedScore only determines WHICH campaign gets the opportunity.
export function selectWinner(candidates: BidCandidate[]): BidCandidate | null {
  if (candidates.length === 0) return null;

  const topK = [...candidates]
    .sort((a, b) => b.adjustedScore - a.adjustedScore)
    .slice(0, TOP_K);

  const totalWeight = topK.reduce((sum, c) => sum + c.adjustedScore, 0);
  if (totalWeight === 0) return topK[0];

  let rand = Math.random() * totalWeight;
  for (const candidate of topK) {
    rand -= candidate.adjustedScore;
    if (rand <= 0) return candidate;
  }

  return topK[0]; // numerical safety
}

// Computes the internal allocation score for a single candidate.
// This is NOT the bid price — it is only used to rank candidates internally.
export function computeAdjustedScore(
  predictedValue:   number, // predictedCtr * targetCpc
  pacingMultiplier: number, // from budget pacer
  priority:         number, // campaign priority 1-10
  isColdUser:       boolean,
): { adjustedScore: number; priorityMultiplier: number; explorationMultiplier: number } {
  // Maps priority [1, 10] → [0.5, 2.0] so high-priority campaigns get more opportunities
  const priorityMultiplier = 0.5 + (priority / 10) * 1.5;

  // Give cold-user requests a small exploration bonus to gather training signal
  const explorationMultiplier = isColdUser ? 1.1 : 1.0;

  const adjustedScore =
    predictedValue * pacingMultiplier * priorityMultiplier * explorationMultiplier;

  return { adjustedScore, priorityMultiplier, explorationMultiplier };
}
