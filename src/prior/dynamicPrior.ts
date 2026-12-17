/**
 * Dynamic fingering backend inspired by marcomusy/pianoplayer (MIT).
 *
 * This is a fuller port of pianoplayer's optimisation ideas than a plain
 * distance heuristic. It runs the upstream-style per-hand look-ahead optimiser
 * (rest geometry, hand-size presets, finger strength, black-key bias, posture
 * memory and constraints, skip rules, chord ordering/stretch, chord-group
 * consistency) to obtain a global suggestion. That suggestion, together with
 * pianoplayer's per-transition velocity/skip costs and chord potentials, is
 * then expressed as structured logits for the project's existing A* / beam
 * solver. The original solver still enforces its hard physical constraints and
 * contributes its own ergonomic cost model (kinematics, hand span, cross-hand
 * crowding, held-note releases) while decoding.
 *
 * The implementation is self-contained TypeScript: no Python runtime, model
 * download or network service is needed on the Android device.
 */
import type { Finger, Hand, HandSpanProfile, OnsetSlice } from "../domain/types";
import { isBlackKey } from "../solver/keyboard";
import {
  BLACK_KEY_BIAS,
  CHORD_STRETCH_CM,
  DEFAULT_BEAT_SECONDS,
  FINGER_STRENGTH,
  FINGERS,
  buildRolloutNotes,
  createHandGeometry,
  handSizeForPreset,
  keyPositionCm,
  runPianoplayerOptimizer,
  type HandGeometry,
  type HandSizePreset,
} from "./pianoplayerOptimizer";
import {
  DEFAULT_PRIOR_PER_NOTE_CAP,
  type FingeringPrior,
  type PriorNoteInput,
  type PriorTable,
  type StructuredPriorWeights,
} from "./types";

/** Kept for callers/tests that used the original base rest table. */
export const DYNAMIC_REST_CM: Record<Finger, number> = {
  1: -7.0,
  2: -2.8,
  3: 0.0,
  4: 2.8,
  5: 5.6,
};

const STRUCTURED_WEIGHTS: StructuredPriorWeights = {
  unary: 0.6,
  transition: 1.0,
  intraChord: 0.9,
  chordTuple: 0.8,
  ergonomic: 0.6,
};

/** Pianoplayer-style rule penalties (soft because the solver keeps hard vetoes). */
const RULE_PENALTY = {
  sameFingerShort: 2.8,
  cross: 2.4,
  thumbBlack: 2.0,
  thumbOutBlack: 1.8,
  chordSameFinger: 4.0,
  chordReverseOrder: 3.0,
  chordStretchPerCm: 0.25,
};

/** Bonuses for agreeing with the full pianoplayer-style rollout. */
const GUIDE = {
  unary: 1.1,
  transition: 0.9,
  chordPair: 1.0,
  chordTuple: 2.0,
};

export interface DynamicPriorOptions {
  /** Hand-size preset; normally derived from the solver's hand-span profile. */
  size?: HandSizePreset;
  /** Pianoplayer's opt-in posture memory (enabled in this port for realism). */
  preservePostureMemory?: boolean;
  relocationAlpha?: number;
  beatSeconds?: number;
  /** Scale the rollout agreement bonuses (0 disables guidance). */
  guideWeight?: number;
}

export interface DynamicTransitionContext {
  geometry?: HandGeometry;
  hand?: Hand;
  beatSeconds?: number;
}

/** White-key centre position in cm, using pianoplayer's 16.5 cm octave. */
export function dynamicKeyPositionCm(midi: number): number {
  return keyPositionCm(midi);
}

function pairKey(a: Finger, b: Finger): string {
  return a < b ? `${a},${b}` : `${b},${a}`;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function handFrameX(midi: number, hand: Hand): number {
  const x = keyPositionCm(midi);
  return hand === "LH" ? -x : x;
}

/** Soft unary logits for one note; higher means a more natural finger choice. */
function unaryLogits(
  midi: number,
  handCenterCm: number,
  geometry: HandGeometry,
  hand: Hand,
  anchor?: Finger,
  suggested?: Finger,
  guideWeight = 1
): Float32Array {
  const out = new Float32Array(5);
  if (anchor) {
    out.fill(-8);
    out[anchor - 1] = 0;
    return out;
  }
  const rel = handFrameX(midi, hand) - handCenterCm;
  const black = isBlackKey(midi);
  for (const finger of FINGERS) {
    const stretch = Math.abs(rel - geometry.rest[finger]);
    const overReach = Math.max(0, stretch - 10.5 * geometry.hf);
    const strengthCost = (1 / FINGER_STRENGTH[finger] - 1) * 1.6;
    const blackCost = black ? (1 / BLACK_KEY_BIAS[finger] - 1) * 1.2 : 0;
    const cost = (0.055 * stretch + 0.16 * overReach + strengthCost + blackCost) / geometry.hf;
    out[finger - 1] = -cost;
  }
  if (suggested && guideWeight > 0) out[suggested - 1] += GUIDE.unary * guideWeight;
  return out;
}

/**
 * 5x5 transition logits from the previous note/finger to the current note.
 * Mirrors pianoplayer's `skip` rules and weighted finger-velocity model:
 * relaxed finger positions around the previous note, `dt = |delta beat| + 0.1`,
 * finger strength and black-key bias.
 */
export function dynamicTransitionLogits(
  prev: { midi: number; onsetSec: number; durationSec: number },
  curr: { midi: number; onsetSec: number },
  context?: DynamicTransitionContext
): Float32Array {
  const geometry = context?.geometry ?? createHandGeometry("M");
  const hand = context?.hand ?? "RH";
  const beatSeconds =
    context?.beatSeconds && context.beatSeconds > 0
      ? context.beatSeconds
      : DEFAULT_BEAT_SECONDS;

  const mat = new Float32Array(25);
  const prevBeats = prev.onsetSec / beatSeconds;
  const currBeats = curr.onsetSec / beatSeconds;
  const prevDurationBeats = prev.durationSec / beatSeconds;
  const dt = Math.abs(currBeats - prevBeats) + 0.1;

  const xPrev = handFrameX(prev.midi, hand);
  const xCurr = handFrameX(curr.midi, hand);
  const dx = xCurr - xPrev;
  const prevBlack = isBlackKey(prev.midi);
  const currBlack = isBlackKey(curr.midi);

  for (const fa of FINGERS) {
    for (const fb of FINGERS) {
      // Position of the incoming finger after the previous note was played,
      // with relaxed hand geometry around that previous key.
      const relaxedTarget = xPrev + geometry.rest[fb] - geometry.rest[fa];
      const travel = Math.abs(xCurr - relaxedTarget);
      let velocity = travel / dt;
      velocity /= FINGER_STRENGTH[fb];
      if (currBlack) velocity /= BLACK_KEY_BIAS[fb];
      let cost = 0.035 * velocity;

      // Exact skip() rules from pianoplayer.hand.Hand.skip.
      if (fa === fb && dx !== 0 && prevDurationBeats < 4) cost += RULE_PENALTY.sameFingerShort;
      if (fa > 1) {
        if (fb > 1 && (fb - fa) * dx < 0) cost += RULE_PENALTY.cross;
        if (fb === 1 && currBlack && dx > 0) cost += RULE_PENALTY.thumbBlack;
      } else if (prevBlack && dx < 0 && fb > 1 && prevDurationBeats < 2) {
        cost += RULE_PENALTY.thumbOutBlack;
      }

      mat[(fa - 1) * 5 + (fb - 1)] = -cost;
    }
  }
  return mat;
}

/** 5x5 intra-chord logits: hand-direction ordering, uniqueness and stretch. */
export function dynamicIntraChordLogits(
  hand: Hand,
  midiA: number,
  midiB: number,
  geometry: HandGeometry = createHandGeometry("M")
): Float32Array {
  const mat = new Float32Array(25);
  const xA = keyPositionCm(midiA);
  const xB = keyPositionCm(midiB);
  // Upstream normalises chord gaps by hand size and a 0.8 reference factor.
  const gap = (Math.abs(xB - xA) * geometry.hf) / 0.8;
  const aIsLower = midiA <= midiB;
  for (const fingerA of FINGERS) {
    for (const fingerB of FINGERS) {
      let cost = 0;
      if (fingerA === fingerB) {
        cost += RULE_PENALTY.chordSameFinger;
      }
      const ordered =
        hand === "RH"
          ? aIsLower ? fingerA < fingerB : fingerA > fingerB
          : aIsLower ? fingerA > fingerB : fingerA < fingerB;
      if (!ordered) cost += RULE_PENALTY.chordReverseOrder;
      const limit = CHORD_STRETCH_CM[pairKey(fingerA, fingerB)] ?? 16;
      if (gap > limit) cost += RULE_PENALTY.chordStretchPerCm * (gap - limit);
      mat[(fingerA - 1) * 5 + (fingerB - 1)] = -cost;
    }
  }
  return mat;
}

/** Monotonic chord tuples in hand-frame order converted to slice-note order. */
function chordTuplesInSliceOrder(slice: OnsetSlice): Finger[][] {
  const k = slice.notes.length;
  if (k < 1 || k > 5) return [];
  const orderedIndices = slice.notes.map((_, i) => i);
  if (slice.hand === "LH") orderedIndices.reverse();
  const out: Finger[][] = [];
  const current: Finger[] = [];
  const build = (start: number) => {
    if (current.length === k) {
      const assigned = new Array<Finger>(k);
      for (let pos = 0; pos < k; pos++) assigned[orderedIndices[pos]] = current[pos];
      out.push(assigned);
      return;
    }
    for (let idx = start; idx < FINGERS.length; idx++) {
      current.push(FINGERS[idx]);
      build(idx + 1);
      current.pop();
    }
  };
  build(0);
  return out;
}

function effectiveAnchor(note: OnsetSlice["notes"][number], ignoreExisting: boolean): Finger | undefined {
  if (note.anchorFinger === undefined || note.anchorFinger < 1 || note.anchorFinger > 5) {
    return undefined;
  }
  if (ignoreExisting && note.anchorRawPreserved) return undefined;
  return note.anchorFinger;
}

function buildDynamicTable(
  slices: readonly OnsetSlice[],
  tableOptions: { ignoreExistingFingerings?: boolean; lambda?: number; profile?: HandSpanProfile; guideWeight?: number },
  priorOptions: DynamicPriorOptions
): PriorTable {
  const lambda = Math.max(0, tableOptions.lambda ?? 1);
  const ignoreExisting = Boolean(tableOptions.ignoreExistingFingerings);
  const guideWeight = Math.max(0, priorOptions.guideWeight ?? 1);
  const preset = tableOptions.profile?.preset;
  const geometry = preset
    ? createHandGeometry(handSizeForPreset(preset))
    : createHandGeometry(priorOptions.size ?? "M");
  const beatSeconds = priorOptions.beatSeconds;

  const unaryLogitsByUid: Record<string, Float32Array> = {};
  const transitionLogitsByPair = new Map<string, Float32Array>();
  const intraChordLogitsByPair = new Map<string, Float32Array>();
  const sliceTupleLogScoresBySliceId = new Map<string, Map<string, number>>();

  for (const hand of ["RH", "LH"] as const) {
    // Preserve the solver's slice order so transition pairs line up.
    const handSlices = slices.filter((slice) => slice.hand === hand);
    if (handSlices.length === 0) continue;

    const rollout = runPianoplayerOptimizer(handSlices, {
      geometry,
      preservePostureMemory: priorOptions.preservePostureMemory,
      relocationAlpha: priorOptions.relocationAlpha,
      beatSeconds,
      ignoreExistingFingerings: ignoreExisting,
    });
    const suggested = rollout.fingerByNoteUid;

    const positions = handSlices.flatMap((slice) =>
      slice.notes.map((note) => handFrameX(note.midi, hand))
    );
    const handCenter = median(positions);

    for (const slice of handSlices) {
      for (const note of slice.notes) {
        const anchor = effectiveAnchor(note, ignoreExisting);
        const logits = unaryLogits(
          note.midi,
          handCenter,
          geometry,
          hand,
          anchor,
          guideWeight > 0 ? suggested[note.noteUid] : undefined,
          guideWeight
        );
        unaryLogitsByUid[note.noteUid] = logits;
      }

      if (slice.notes.length >= 2) {
        for (let i = 0; i < slice.notes.length; i++) {
          for (let j = i + 1; j < slice.notes.length; j++) {
            const ni = slice.notes[i];
            const nj = slice.notes[j];
            const mat = dynamicIntraChordLogits(hand, ni.midi, nj.midi, geometry);
            const si = suggested[ni.noteUid];
            const sj = suggested[nj.noteUid];
            if (guideWeight > 0 && si && sj) {
              mat[(si - 1) * 5 + (sj - 1)] += GUIDE.chordPair * guideWeight;
            }
            intraChordLogitsByPair.set(`${ni.noteUid}->${nj.noteUid}`, mat);
          }
        }

        const suggestedTuple = slice.notes.map((note) => suggested[note.noteUid]);
        if (guideWeight > 0 && suggestedTuple.every(Boolean) && slice.notes.length <= 5) {
          const tupleScores = new Map<string, number>();
          const tuplePenalty = GUIDE.chordTuple * guideWeight;
          const suggestedKey = suggestedTuple.join(",");
          for (const tuple of chordTuplesInSliceOrder(slice)) {
            const key = tuple.join(",");
            tupleScores.set(key, key === suggestedKey ? 0 : -tuplePenalty);
          }
          if (!tupleScores.has(suggestedKey)) tupleScores.set(suggestedKey, 0);
          sliceTupleLogScoresBySliceId.set(slice.sliceId, tupleScores);
        }
      }
    }

    // Transition logits for every aligned (prev note, current note) pair.
    for (let s = 1; s < handSlices.length; s++) {
      const prevSlice = handSlices[s - 1];
      const currSlice = handSlices[s];
      for (const pn of prevSlice.notes) {
        for (const cn of currSlice.notes) {
          const mat = dynamicTransitionLogits(
            { midi: pn.midi, onsetSec: pn.onsetSec, durationSec: pn.durationSec },
            { midi: cn.midi, onsetSec: cn.onsetSec },
            { geometry, hand, beatSeconds }
          );
          const sp = suggested[pn.noteUid];
          const sc = suggested[cn.noteUid];
          if (guideWeight > 0 && sp && sc) {
            mat[(sp - 1) * 5 + (sc - 1)] += GUIDE.transition * guideWeight;
          }
          transitionLogitsByPair.set(`${pn.noteUid}->${cn.noteUid}`, mat);
        }
      }
    }
  }

  return {
    noteLogProbsByUid: {},
    lambda,
    perNoteCap: DEFAULT_PRIOR_PER_NOTE_CAP,
    unaryLogitsByUid,
    transitionLogitsByPair,
    intraChordLogitsByPair,
    sliceTupleLogScoresBySliceId,
    structuredWeights: STRUCTURED_WEIGHTS,
  };
}

/** Softmax over unary logits, used when the caller requests plain log-probs. */
function softmax(logits: Float32Array): Float32Array {
  let max = -Infinity;
  for (const v of logits) max = Math.max(max, v);
  const out = new Float32Array(5);
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    out[i] = Math.exp(clamp(logits[i] - max, -40, 0) * 2);
    sum += out[i];
  }
  for (let i = 0; i < 5; i++) out[i] = Math.log(out[i] / sum);
  return out;
}

/**
 * Create the dynamic (pianoplayer-style) fingering prior. Deterministic,
 * offline and cheap enough to recompute on the device after every edit.
 */
export function createDynamicPrior(options: DynamicPriorOptions = {}): FingeringPrior {
  const geometry = createHandGeometry(options.size ?? "M");
  return {
    scoreOnly: true,
    defaultLambda: 1,
    logProbs(hand: Hand, notes: readonly PriorNoteInput[]): Float32Array {
      if (notes.length === 0) return new Float32Array(0);
      const center = median(notes.map((n) => handFrameX(n.midi, hand)));
      const out = new Float32Array(notes.length * 5);
      for (let i = 0; i < notes.length; i++) {
        const note = notes[i];
        const logits = unaryLogits(note.midi, center, geometry, hand, note.anchorFinger);
        out.set(softmax(logits), i * 5);
      }
      return out;
    },
    buildStructuredTable(onsetSlices, buildOptions) {
      return buildDynamicTable(onsetSlices, buildOptions ?? {}, options);
    },
  };
}

/** Exposed for tests: build the full pianoplayer-style rollout suggestion. */
export function computeDynamicRollout(
  slices: readonly OnsetSlice[],
  options?: DynamicPriorOptions & { profile?: HandSpanProfile; ignoreExistingFingerings?: boolean }
): Record<string, Finger> {
  const preset = options?.profile?.preset;
  const geometry = preset
    ? createHandGeometry(handSizeForPreset(preset))
    : createHandGeometry(options?.size ?? "M");
  return runPianoplayerOptimizer(slices, {
    geometry,
    preservePostureMemory: options?.preservePostureMemory,
    relocationAlpha: options?.relocationAlpha,
    beatSeconds: options?.beatSeconds,
    ignoreExistingFingerings: options?.ignoreExistingFingerings,
  }).fingerByNoteUid;
}

/** Exposed for tests and documentation. */
export const DYNAMIC_HAND_GEOMETRY = {
  baseRestCm: DYNAMIC_REST_CM,
  buildRolloutNotes,
};
