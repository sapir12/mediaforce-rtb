import { FeatureSet } from '../domain/types';

export const MODEL_VERSION = 'lr-v2.1';

// Weights trained offline and loaded into memory at startup.
// In production these are versioned artifacts fetched from a model registry.
const WEIGHTS = {
  userClickRate7d:       3.50,
  userConversionRate7d:  4.20,
  userAdInteractions30d: 0.08,
  campaignCtr7d:         2.80,
  campaignCvr7d:         3.10,
  hourOfDay:             0.02,
  dayOfWeek:             0.01,
  isWeekend:             0.15,
  isMobile:              0.25,
};

const BIAS = -4.5;

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

// Returns predicted CTR in [0, 1].
//
// Formula:
//   logit = bias + Σ(weight_i * feature_i)
//   predictedCtr = sigmoid(logit)
//
// Then in the engine:
//   expectedValue = predictedCtr * campaign.targetCpc
//   bidCpm        = expectedValue * 1000   (capped at maxBidCpm)
export function predictCtr(features: FeatureSet): { ctr: number; modelVersion: string } {
  const logit =
    BIAS +
    features.userClickRate7d       * WEIGHTS.userClickRate7d       +
    features.userConversionRate7d  * WEIGHTS.userConversionRate7d  +
    features.userAdInteractions30d * WEIGHTS.userAdInteractions30d +
    features.campaignCtr7d         * WEIGHTS.campaignCtr7d         +
    features.campaignCvr7d         * WEIGHTS.campaignCvr7d         +
    features.hourOfDay             * WEIGHTS.hourOfDay             +
    features.dayOfWeek             * WEIGHTS.dayOfWeek             +
    features.isWeekend             * WEIGHTS.isWeekend             +
    features.isMobile              * WEIGHTS.isMobile;

  return { ctr: sigmoid(logit), modelVersion: MODEL_VERSION };
}
