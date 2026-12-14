import type { Finger, Hand, OnsetSlice } from "../domain/types";

export type PriorMode = "classic" | "temporal" | "sequence" | "model-assist";
export type ModelMode = Exclude<PriorMode, "classic">;
export function isBundledPriorDisabled(): boolean {
  const value = import.meta.env?.VITE_BUNDLE_PRIOR;
  return value === "0" || value === "false";
}

export const DEFAULT_PRIOR_MODE: PriorMode = isBundledPriorDisabled() ? "classic" : "sequence";
export const TEMPORAL_LAMBDA = 1.25;
export const SEQUENCE_LAMBDA = 10;

/**
 * The temporal and Lumikey priors use a capped log loss. The sequence
 * model instead estimates the expected number of mismatched fingers.
 */
export const DEFAULT_PRIOR_LAMBDA = 0.85;
export const DEFAULT_PRIOR_PER_NOTE_CAP = 6.0;

export function defaultStrength(mode: PriorMode) {
  if (mode === "sequence") return SEQUENCE_LAMBDA;
  return mode === "temporal" ? TEMPORAL_LAMBDA : DEFAULT_PRIOR_LAMBDA;
}

/**
 * Normalized note representation consumed by a `FingeringPrior` implementation.
 * Matches `@lumikey/piano-fingering-model` semantics (milliseconds for time/duration,
 * chord notes ordered lowest-to-highest).
 */
export interface PriorNoteInput {
  noteUid: string;
  sliceId: string;
  hand: Hand;
  midi: number;
  /** Onset time in milliseconds (`onsetSec * 1000`). */
  timeMs: number;
  /** Duration in milliseconds (`max(100, durationSec * 1000)`). */
  durationMs: number;
  /** Fixed anchor finger (`1..5`) when pinned by user or preserved score `<fingering>`. */
  anchorFinger?: Finger;
}

/**
 * Precomputed additive prior cost table per `OnsetSlice` and candidate index.
 * Kept external to `generateSliceCandidates` so P0 physical constraints and anchors
 * retain absolute veto power.
 */
export interface PriorTable {
  /** Marginal error is bounded per note. Older priors use the capped log loss. */
  loss?: "mismatch";
  /** Raw log probabilities per note UID, ordered by fingers 1 through 5. */
  noteLogProbsByUid: Record<string, Float32Array>;
  /** Multiplier `lambda >= 0` applied to the chosen loss. */
  lambda: number;
  /** Per-note cap on `-logProb` before multiplying by `lambda` (default `6.0`). */
  perNoteCap: number;
}

/**
 * Seam interface for pluggable fingering priors (e.g. Lumikey Transformer, fake test prior,
 * or future HMM / motif-consistency models).
 */
export interface FingeringPrior {
  readonly loss?: "mismatch";
  /** True for a non-autoregressive model that needs no predicted finger history. */
  readonly scoreOnly?: boolean;
  readonly defaultLambda?: number;
  /**
   * Compute log-probabilities `log P(finger = 1..5)` for an ordered single-hand note sequence.
   *
   * @param hand `"RH"` or `"LH"`
   * @param notes Single-hand notes sorted by `(timeMs, midi)`
   * @param history In autoregressive models, use the first pass's fingers for a
   *                teacher-forced second pass. Without history these models predict
   *                greedily, respecting anchors. Score-only models ignore history.
   * @returns Flat `Float32Array` of length `notes.length * 5`, where `out[i * 5 + (f - 1)]`
   *          is `log P(finger = f | context)` for `notes[i]`.
   */
  logProbs(
    hand: Hand,
    notes: readonly PriorNoteInput[],
    history?: Readonly<Record<string, Finger>>
  ): Float32Array;
}

/**
 * Helper to compute the additive prior cost for a single slice candidate `cand`
 * from a precomputed `PriorTable`.
 * Returns `0` when `prior` is undefined/null, `lambda <= 0`, or notes are missing.
 */
export function computeCandidatePriorCost(
  slice: OnsetSlice,
  cand: readonly Finger[],
  prior?: PriorTable | null,
  shared?: Finger,
): number {
  if (!prior || prior.lambda <= 0) return 0;
  const { noteLogProbsByUid, lambda, perNoteCap } = prior;
  const cap = perNoteCap > 0 ? perNoteCap : DEFAULT_PRIOR_PER_NOTE_CAP;
  let sum = 0;
  for (let i = 0; i < slice.notes.length; i++) {
    const uid = slice.notes[i].noteUid;
    const logProbs = noteLogProbsByUid[uid];
    if (!logProbs || logProbs.length < 5) continue;
    const fIdx = cand[i] - 1;
    const lp = logProbs[fIdx];
    if (prior.loss === "mismatch") {
      // Expected number of incorrect digits for a complete path. At a
      // recurring position the shared path supplies a second estimate.
      const error = Number.isFinite(lp) ? 1 - Math.exp(Math.min(0, lp)) : 1;
      sum += shared ? (error + Number(cand[i] !== shared)) / 2 : error;
      continue;
    }
    const nll = Number.isFinite(lp) ? Math.max(0, -lp) : cap;
    sum += Math.min(cap, nll);
  }
  return lambda * sum;
}
