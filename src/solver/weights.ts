import type { Finger } from "../domain/types";
import rawWeights from "./weights.json";

export type FingerWeightMap = Record<Finger, number>;

export interface VerticalWeights {
  fingerSpacing: number;
  spacingWeight: number;
  depthSpan: number;
  repeatDeviation: number;
  doubleStopBase: number;
  overSpanBase: number;
  overSpanSlope: number;
  overSpanTiebreaker: number;
  wideStretchThreshold: number;
  thumbLoad: number;
  nonThumbLoad: number;
  chordStretch: number;
  chordCramp: number;
  chordStretchAdj: number;
  chordAdjThreshold: number;
  chordNaturalThreshold: number;
  chordCrampThreshold: number;
  heldStealPenalty: number;
  heldShapeWeight: number;
  heldInversionThumb: number;
  finger4: number;
  finger5: number;
  thumbBlackLearned: number;
  thumbBlackAvoid: number;
  pinkyBlack: number;
  chordVoicingScale: number;
  chordOuterFramePenalty: number;
  chordInnerVoicingPenalty: number;
  chordHeldAttenuation: number;
  octave14SmallPenalty: number;
  octave14MediumPenalty: number;
}

export interface HorizontalWeights {
  crossBase: number;
  crossOffset: number;
  crossLift: number;
  crossLeverage: number;
  pivotDistance: number;
  underReach: number;
  spanMobility: number;
  crossWideThreshold: number;
  crossWideSlope: number;
  crossMax: number;
  crossThumbBlackLearned: number;
  crossThumbBlackAvoid: number;
  awkwardCrossingBase: number;
  awkwardCrossingDist: number;
  awkward34Extra: number;
  sameFingerBase: number;
  sameFingerDist: number;
  sameFingerVelocity: number;
  sameKeyRepeatFast: number;
  sameKeyRepeatFastThreshold: number;
  sameKeyNewFingerSlowPenalty: number;
  stretchLinear: number;
  crampLinear: number;
  stretchDeviation: number;
  stretchDeviationThreshold: number;
  fastOverSpanBase: number;
  fastWideStretch: number;
  repositionSec: number;
  chordSameFingerThumbBase: number;
  chordSameFingerThumbDist: number;
  chordSameFingerOtherBase: number;
  chordSameFingerOtherDist: number;
  chordOuterTransitionWeight: number;
  parallelChordShapeShift: number;
  parallelChordSameShape: number;
  shiftFreeBase: number;
  shiftFreeCross: number;
  shiftCost: number;
  shiftCostStableMultiplier: number;
  velocityThreshold: number;
  velocitySlope: number;
  ergonomicVelocityWeight: number;
  doubleNoteScale: number;
  doubleThirdReusePenalty: number;
  doubleOctaveSameShapePenalty: number;
}

export interface CostWeights {
  fingerStrength: FingerWeightMap;
  blackEase: FingerWeightMap;
  relaxedOffset: FingerWeightMap;
  vertical: VerticalWeights;
  horizontal: HorizontalWeights;
}

function toFingerMap(record: Record<string, number>): FingerWeightMap {
  return {
    1: record["1"],
    2: record["2"],
    3: record["3"],
    4: record["4"],
    5: record["5"],
  };
}

/**
 * Baseline ergonomic weights that informed the motion model
 * - `shafranek-js/pianomotion-studio` (`W_TEXTBOOK` + `LEARNED_W`, tuned on PIG 031-150; MIT w/ attribution)
 * - `marcomusy/pianoplayer` per-finger strength and black-key comfort factors (MIT)
 * - Nakamura, Saito & Yoshii (2020) PIG-trained FHMM1 transition priors (e.g. `3<->4` IFR guard)
 */
export const DEFAULT_COST_WEIGHTS: CostWeights = {
  fingerStrength: toFingerMap(rawWeights.fingerStrength),
  blackEase: toFingerMap(rawWeights.blackEase),
  relaxedOffset: toFingerMap(rawWeights.relaxedOffset),
  vertical: { ...rawWeights.vertical },
  horizontal: { ...rawWeights.horizontal },
};
