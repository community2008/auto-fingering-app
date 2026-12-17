/**
 * TypeScript port of marcomusy/pianoplayer's per-hand fingering optimiser (MIT).
 *
 * The upstream implementation (pianoplayer/hand.py + models.py) minimises the
 * weighted finger velocity needed to play a look-ahead window of notes. This
 * module follows it closely:
 *
 *   - finger rest geometry, finger strength and black-key bias;
 *   - hand-size presets (XXS..XXL) scaling rest positions and physical limits;
 *   - the posture state machine with optional memory, follow-lag / finger-gap /
 *     spanning constraints;
 *   - the exact `skip()` pruning rules, including chord ordering and stretch;
 *   - the `optimize_seq()` look-ahead DFS with automatic depth up to 9 notes;
 *   - chord-group consistency repair when the best branch reuses a finger.
 *
 * It is self-contained (no Python runtime) and runs synchronously in the Web
 * Worker next to the existing A* solver.
 */
import type { Finger, Hand, OnsetSlice, SpanPreset } from "../domain/types";
import { isBlackKey } from "../solver/keyboard";

export type HandSizePreset = "XXS" | "XS" | "S" | "M" | "L" | "XL" | "XXL";

export const HAND_SIZE_FACTORS: Record<HandSizePreset, number> = {
  XXS: 0.33,
  XS: 0.46,
  S: 0.64,
  M: 0.82,
  L: 1.0,
  XL: 1.1,
  XXL: 1.2,
};

/** Relaxed finger rest positions in centimetres (upstream values at L size). */
export const BASE_REST_CM: Record<Finger, number> = {
  1: -7.0,
  2: -2.8,
  3: 0.0,
  4: 2.8,
  5: 5.6,
};

/** Relative finger strength, matching pianoplayer's Hand.weights. */
export const FINGER_STRENGTH: Record<Finger, number> = {
  1: 1.1,
  2: 1.0,
  3: 1.1,
  4: 0.9,
  5: 0.8,
};

/** Black-key bias; lower values make a finger less likely to land on black keys. */
export const BLACK_KEY_BIAS: Record<Finger, number> = {
  1: 0.3,
  2: 1.0,
  3: 1.1,
  4: 0.8,
  5: 0.7,
};

/** Maximum comfortable stretch in cm for each unordered finger pair. */
export const CHORD_STRETCH_CM: Record<string, number> = {
  "3,4": 5,
  "4,5": 5,
  "2,3": 6,
  "2,4": 7,
  "3,5": 8,
  "2,5": 11,
  "1,2": 12,
  "1,3": 14,
  "1,4": 16,
};

/** Reference beat length when a score's tempo map is not available in slices. */
export const DEFAULT_BEAT_SECONDS = 0.5;
/** Small stagger used by upstream to linearise simultaneous chord notes (beats). */
export const CHORD_STAGGER_BEATS = 0.05;

export const FINGERS: readonly Finger[] = [1, 2, 3, 4, 5];

export interface HandGeometry {
  size: HandSizePreset;
  hf: number;
  rest: Record<Finger, number>;
  maxSpanCm: number;
  maxFollowLagCm: number;
  minFingerGapCm: number;
}

export function createHandGeometry(size: HandSizePreset = "M"): HandGeometry {
  const hf = HAND_SIZE_FACTORS[size] ?? HAND_SIZE_FACTORS.M;
  const rest = {} as Record<Finger, number>;
  for (const finger of FINGERS) rest[finger] = BASE_REST_CM[finger] * hf;
  return {
    size,
    hf,
    rest,
    maxSpanCm: 21.0 * hf,
    maxFollowLagCm: 2.5 * hf,
    minFingerGapCm: 0.15 * hf,
  };
}

/** Map the project's S/M/L key-span presets onto pianoplayer hand sizes. */
export function handSizeForPreset(preset: SpanPreset): HandSizePreset {
  if (preset === "S") return "S";
  if (preset === "L") return "L";
  return "M";
}

/**
 * Keyboard geometry in centimetres, following upstream's white-key layout
 * (`models._kb_layout`): 16.5 cm per octave, white keys at 0.5..6.5 units and
 * black keys at 1.0..6.0 units. The flat-semitone `keypos_midi` helper in
 * upstream leaves out the octave wrap (G4 and C5 collide), so we use the
 * same layout as its primary MusicXML reader.
 */
const SEMITONE_KEY_UNITS = [0.5, 1.0, 1.5, 2.0, 2.5, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5];
const OCTAVE_CM = 16.5;
const WHITE_KEY_CM = OCTAVE_CM / 7;

export function keyPositionCm(midi: number): number {
  const pitch = Math.max(0, Math.round(midi));
  const octave = Math.floor(pitch / 12) - 1;
  const semitone = ((pitch % 12) + 12) % 12;
  return OCTAVE_CM * octave + SEMITONE_KEY_UNITS[semitone] * WHITE_KEY_CM;
}

function handKeyX(midi: number, hand: Hand): number {
  const x = keyPositionCm(midi);
  return hand === "LH" ? -x : x;
}

export interface RolloutNote {
  noteUid: string;
  midi: number;
  /** Hand-frame horizontal position in centimetres (LH is mirrored). */
  x: number;
  /** Onset in beats relative to the same reference as upstream. */
  time: number;
  /** Duration in beats. */
  duration: number;
  isBlack: boolean;
  isChord: boolean;
  chordId: number;
  chordIndex: number;
  chordCount: number;
  anchorFinger?: Finger;
  hand: Hand;
}

function effectiveAnchorFinger(
  anchorFinger: Finger | undefined,
  anchorRawPreserved: boolean | undefined,
  ignoreExistingFingerings: boolean
): Finger | undefined {
  if (anchorFinger === undefined || anchorFinger < 1 || anchorFinger > 5) return undefined;
  if (ignoreExistingFingerings && anchorRawPreserved) return undefined;
  return anchorFinger;
}

export function buildRolloutNotes(
  slices: readonly OnsetSlice[],
  hand: Hand,
  options?: {
    beatSeconds?: number;
    chordStaggerBeats?: number;
    ignoreExistingFingerings?: boolean;
  }
): RolloutNote[] {
  const beatSeconds =
    options?.beatSeconds && options.beatSeconds > 0
      ? options.beatSeconds
      : DEFAULT_BEAT_SECONDS;
  const stagger = options?.chordStaggerBeats ?? CHORD_STAGGER_BEATS;
  const ignore = Boolean(options?.ignoreExistingFingerings);
  const ordered = slices
    .filter((slice) => slice.hand === hand)
    .sort(
      (a, b) =>
        a.onsetSec - b.onsetSec || a.onsetTick - b.onsetTick || a.sliceId.localeCompare(b.sliceId)
    );

  const notes: RolloutNote[] = [];
  let chordId = 0;
  for (const slice of ordered) {
    const sliceNotes = [...slice.notes].sort(
      (a, b) => a.midi - b.midi || a.noteUid.localeCompare(b.noteUid)
    );
    const count = sliceNotes.length;
    if (count === 0) continue;
    const onsetBeats = Math.max(0, slice.onsetSec) / beatSeconds;
    for (let j = 0; j < count; j++) {
      const note = sliceNotes[j];
      const durationSec = Number.isFinite(note.durationSec) && note.durationSec > 0
        ? note.durationSec
        : 0.05;
      const isChord = count > 1;
      const timeBeats = isChord
        ? onsetBeats - stagger * (count - j - 1)
        : onsetBeats;
      const durationBeats = durationSec / beatSeconds + (isChord ? stagger * (count - 1) : 0);
      notes.push({
        noteUid: note.noteUid,
        midi: note.midi,
        x: handKeyX(note.midi, hand),
        time: timeBeats,
        duration: durationBeats,
        isBlack: isBlackKey(note.midi),
        isChord,
        chordId,
        chordIndex: j,
        chordCount: count,
        anchorFinger: effectiveAnchorFinger(
          note.anchorFinger,
          note.anchorRawPreserved,
          ignore
        ),
        hand,
      });
    }
    chordId++;
  }
  return notes;
}

export interface OptimizerOptions {
  size?: HandSizePreset;
  geometry?: HandGeometry;
  /** Upstream's opt-in posture memory; disabled by default as upstream does. */
  preservePostureMemory?: boolean;
  relocationAlpha?: number;
  autoDepth?: boolean;
  depth?: number;
  /** Force the exponential DFS even when the exact DP path is available. */
  forceDfs?: boolean;
}

export interface RolloutResult {
  fingerByNoteUid: Record<string, Finger>;
  notes: RolloutNote[];
  /** Cost recorded per note by the upstream-like generate loop. */
  costByNoteUid: Record<string, number>;
}

/** Mirrors pianoplayer.hand.Hand for one hand and one note sequence. */
export class PianoplayerHand {
  readonly hand: Hand;
  readonly lr: "left" | "right";
  readonly geometry: HandGeometry;
  readonly preservePostureMemory: boolean;
  readonly relocationAlpha: number;
  readonly forceDfs: boolean;

  positions: number[];
  hasPositionState = false;
  autodepth: boolean;
  depth: number;

  constructor(hand: Hand, options?: OptimizerOptions) {
    this.hand = hand;
    this.lr = hand === "LH" ? "left" : "right";
    this.geometry = options?.geometry ?? createHandGeometry(options?.size ?? "M");
    this.preservePostureMemory = options?.preservePostureMemory ?? false;
    this.relocationAlpha = options?.relocationAlpha ?? 0.3;
    this.forceDfs = options?.forceDfs ?? false;
    this.autodepth = options?.autoDepth ?? true;
    this.depth = Math.max(3, Math.min(9, options?.depth ?? 9));
    this.positions = this.initialPositions();
  }

  private initialPositions(): number[] {
    const state = [0, 0, 0, 0, 0, 0];
    for (const finger of FINGERS) state[finger] = this.geometry.rest[finger];
    return state;
  }

  private fillRelaxedTargets(fi: number, noteX: number, out: number[]): void {
    const ifx = this.geometry.rest[fi as Finger];
    for (const finger of FINGERS) {
      out[finger] = (this.geometry.rest[finger] - ifx) + noteX;
    }
    out[fi] = noteX;
  }

  private applyConstraints(state: number[], fi: number, noteX: number, targets: number[]): void {
    const { maxFollowLagCm, minFingerGapCm, maxSpanCm } = this.geometry;
    for (const finger of FINGERS) {
      if (finger === fi) continue;
      const pos = state[finger];
      const target = targets[finger];
      const lag = pos - target;
      if (lag > maxFollowLagCm) state[finger] = target + maxFollowLagCm;
      else if (lag < -maxFollowLagCm) state[finger] = target - maxFollowLagCm;
    }
    for (let finger = 2; finger <= 5; finger++) {
      const a = state[finger - 1];
      const b = state[finger];
      const minAllowed = a + minFingerGapCm;
      if (b < minAllowed) state[finger] = minAllowed;
    }
    if (state[1] !== undefined && state[5] !== undefined) {
      const span = state[5] - state[1];
      if (span > maxSpanCm) {
        const limit = maxSpanCm / 2;
        for (const finger of FINGERS) {
          if (finger === fi) continue;
          const off = state[finger] - noteX;
          if (off > limit) state[finger] = noteX + limit;
          else if (off < -limit) state[finger] = noteX - limit;
        }
      }
    }
    state[fi] = noteX;
  }

  /**
   * Update the posture after finger `fings[i]` lands on `notes[i]`.
   * Pass `state` to mutate an external trial posture (used by aveVelocity).
   */
  setFingersPositions(
    fings: readonly number[],
    notes: readonly RolloutNote[],
    i: number,
    state?: number[],
    forceRelaxed = false
  ): void {
    const isInternal = state === undefined;
    const targetState = state ?? this.positions;
    const fi = fings[i];
    const noteX = notes[i].x;
    const shouldReset = isInternal ? forceRelaxed || !this.hasPositionState || !this.preservePostureMemory : forceRelaxed || !this.preservePostureMemory;

    if (shouldReset) {
      this.fillRelaxedTargets(fi, noteX, targetState);
      if (isInternal) this.hasPositionState = true;
      return;
    }

    const targets = [0, 0, 0, 0, 0, 0];
    this.fillRelaxedTargets(fi, noteX, targets);
    for (const finger of FINGERS) {
      if (finger === fi) {
        targetState[finger] = noteX;
        continue;
      }
      const prev = targetState[finger];
      const target = targets[finger];
      targetState[finger] =
        this.relocationAlpha * prev + (1 - this.relocationAlpha) * target;
    }
    this.applyConstraints(targetState, fi, noteX, targets);
    if (isInternal) this.hasPositionState = true;
  }

  private chordPenalty(fingering: readonly number[], notes: readonly RolloutNote[]): number {
    let penalty = 0;
    const seen = new Map<number, Array<[number, number]>>();
    for (let i = 0; i < this.depth && i < notes.length; i++) {
      const n = notes[i];
      if (!n.isChord) continue;
      const fi = fingering[i];
      if (!(fi >= 1 && fi <= 5)) {
        penalty += 1.0e6;
        continue;
      }
      let prior = seen.get(n.chordId);
      if (!prior) {
        prior = [];
        seen.set(n.chordId, prior);
      }
      for (const [prevPitch, prevFinger] of prior) {
        if (fi === prevFinger && n.midi !== prevPitch) {
          penalty += 1.0e6;
          continue;
        }
        if (this.lr === "right") {
          if (n.midi > prevPitch && fi <= prevFinger) penalty += 2.0e5;
          else if (n.midi < prevPitch && fi >= prevFinger) penalty += 2.0e5;
        } else {
          if (n.midi > prevPitch && fi >= prevFinger) penalty += 2.0e5;
          else if (n.midi < prevPitch && fi <= prevFinger) penalty += 2.0e5;
        }
      }
      prior.push([n.midi, fi]);
    }
    return penalty;
  }

  /** Upstream ave_velocity: mean weighted finger velocity over the window. */
  aveVelocity(fingering: readonly number[], notes: readonly RolloutNote[]): number {
    const depth = Math.min(this.depth, notes.length);
    if (depth <= 1) return 0;
    const chordPenalty = this.chordPenalty(fingering, notes);

    const state = this.positions.slice();
    this.setFingersPositions(fingering, notes, 0, state, false);

    let vmean = 0;
    for (let i = 1; i < depth; i++) {
      const na = notes[i - 1];
      const nb = notes[i];
      const fb = fingering[i];
      const fingerPos = state[fb];
      const dx = Math.abs(nb.x - fingerPos);
      const dt = Math.abs(nb.time - na.time) + 0.1;
      let v = dx / dt;
      const weight = FINGER_STRENGTH[fb as Finger] || 1.0;
      if (nb.isBlack) {
        v /= weight * (BLACK_KEY_BIAS[fb as Finger] || 1.0);
      } else {
        v /= weight;
      }
      vmean += v;
      this.setFingersPositions(fingering, notes, i, state, false);
    }
    return vmean / (depth - 1) + chordPenalty;
  }

  /** Upstream skip(): local fingering feasibility / pruning rules. */
  skip(fa: number, fb: number, na: RolloutNote, nb: RolloutNote): boolean {
    const xba = nb.x - na.x;
    if (!na.isChord && !nb.isChord) {
      if (fa === fb && xba !== 0 && na.duration < 4) return true;
      if (fa > 1) {
        if (fb > 1 && (fb - fa) * xba < 0) return true;
        if (fb === 1 && nb.isBlack && xba > 0) return true;
      } else if (na.isBlack && xba < 0 && fb > 1 && na.duration < 2) {
        return true;
      }
    } else if (na.isChord && nb.isChord && na.chordId === nb.chordId) {
      const axba = (Math.abs(xba) * this.geometry.hf) / 0.8;
      if (fa === fb) return true;
      if (fa < fb && this.lr === "left") return true;
      if (fa > fb && this.lr === "right") return true;
      const pair = `${Math.min(fa, fb)},${Math.max(fa, fb)}`;
      const threshold = CHORD_STRETCH_CM[pair];
      if (threshold !== undefined && axba > threshold) return true;
    }
    return false;
  }

  optimizeSeq(
    nseq: readonly RolloutNote[],
    istart: number
  ): { fingers: number[]; velocity: number } {
    if (this.autodepth) {
      if (nseq[0].isChord) {
        this.depth = Math.max(3, nseq[0].chordCount - nseq[0].chordIndex + 1);
      } else {
        const tn0 = nseq[0].time;
        for (const i of [4, 5, 6, 7, 8, 9]) {
          this.depth = i;
          if (nseq[i - 1].time - tn0 > 3.5) break;
        }
      }
    }
    const depth = Math.max(1, Math.min(this.depth, nseq.length, 9));
    const uStart = istart === 0 ? FINGERS.slice() : [istart];
    // With posture memory disabled (upstream's default), every step only
    // depends on the previous finger, so the window objective is additive and
    // can be solved exactly by dynamic programming instead of DFS.
    if (!this.preservePostureMemory && !this.forceDfs) {
      const dp = this.optimizeSeqDp(nseq, depth, uStart);
      if (dp) return dp;
    }
    return this.optimizeSeqDfs(nseq, depth, uStart);
  }

  private optimizeSeqDfs(
    nseq: readonly RolloutNote[],
    depth: number,
    uStart: readonly number[]
  ): { fingers: number[]; velocity: number } {
    let best: number[] = new Array(9).fill(0);
    let minvel = 1.0e10;
    const candidate: number[] = new Array(9).fill(0);

    const backtrack = (level: number): void => {
      if (level === depth) {
        const velocity = this.aveVelocity(candidate, nseq);
        if (velocity < minvel) {
          best = candidate.slice();
          minvel = velocity;
        }
        return;
      }
      const choices = level === 0 ? uStart : FINGERS;
      for (const finger of choices) {
        if (
          level > 0 &&
          this.skip(candidate[level - 1], finger, nseq[level - 1], nseq[level])
        ) {
          continue;
        }
        candidate[level] = finger;
        backtrack(level + 1);
      }
    };
    backtrack(0);

    if (minvel >= 1.0e10) {
      const fallback = uStart.length > 0 ? uStart[0] : 3;
      best = new Array(9).fill(fallback);
      minvel = this.aveVelocity(best, nseq);
    }
    return { fingers: best, velocity: minvel };
  }

  private chordPairPenalty(
    prevPitch: number,
    prevFinger: number,
    pitch: number,
    finger: number
  ): number {
    let penalty = 0;
    if (finger === prevFinger && pitch !== prevPitch) penalty += 1.0e6;
    if (this.lr === "right") {
      if (pitch > prevPitch && finger <= prevFinger) penalty += 2.0e5;
      else if (pitch < prevPitch && finger >= prevFinger) penalty += 2.0e5;
    } else {
      if (pitch > prevPitch && finger >= prevFinger) penalty += 2.0e5;
      else if (pitch < prevPitch && finger <= prevFinger) penalty += 2.0e5;
    }
    return penalty;
  }

  /**
   * Exact DP for the upstream default (no posture memory). Objective is
   * `sum velocity + (depth - 1) * chordPenalty`, identical to aveVelocity.
   */
  private optimizeSeqDp(
    nseq: readonly RolloutNote[],
    depth: number,
    uStart: readonly number[]
  ): { fingers: number[]; velocity: number } | null {
    if (depth <= 0) return null;
    const chordIdAt = new Array<number>(depth).fill(-1);
    for (let i = 0; i < depth; i++) {
      if (nseq[i].isChord) chordIdAt[i] = nseq[i].chordId;
    }
    // Block start index for each chord note inside the window.
    const blockStart: number[] = new Array<number>(depth).fill(0);
    for (let i = 1; i < depth; i++) {
      if (chordIdAt[i] >= 0 && chordIdAt[i] === chordIdAt[i - 1]) blockStart[i] = blockStart[i - 1];
      else blockStart[i] = i;
    }

    interface DpState {
      prev: number;
      chord: number[];
      cost: number;
      fingers: number[];
    }
    const across = depth - 1;
    let layer = new Map<string, DpState>();
    for (const finger of uStart) {
      const chord = chordIdAt[0] >= 0 ? [finger] : [];
      const key = `${finger}|${chord.join(",")}`;
      if (!layer.has(key)) {
        layer.set(key, { prev: finger, chord, cost: 0, fingers: [finger] });
      }
    }
    if (layer.size === 0) return null;

    for (let i = 1; i < depth; i++) {
      const next = new Map<string, DpState>();
      const prevNote = nseq[i - 1];
      const note = nseq[i];
      const sameChordBlock = chordIdAt[i] >= 0 && chordIdAt[i] === chordIdAt[i - 1];
      const start = blockStart[i];
      const prevRest = this.geometry.rest;
      const dt = Math.abs(note.time - prevNote.time) + 0.1;
      for (const state of layer.values()) {
        for (const finger of FINGERS) {
          if (this.skip(state.prev, finger, prevNote, note)) continue;
          // Relaxed posture around the previous note (memory disabled).
          const target = prevNote.x + prevRest[finger] - prevRest[state.prev as Finger];
          let v = Math.abs(note.x - target) / dt;
          v /= FINGER_STRENGTH[finger];
          if (note.isBlack) v /= BLACK_KEY_BIAS[finger];
          let chordPen = 0;
          if (chordIdAt[i] >= 0) {
            // Prior peers in the same contiguous chord block inside the window.
            const peerFingers = state.fingers;
            for (let j = start; j < i; j++) {
              chordPen += this.chordPairPenalty(
                nseq[j].midi,
                peerFingers[j],
                note.midi,
                finger
              );
            }
          }
          const total = state.cost + v + across * chordPen;
          const nextChord = chordIdAt[i] >= 0
            ? sameChordBlock ? [...state.chord, finger] : [finger]
            : [];
          const key = `${finger}|${nextChord.join(",")}`;
          const prevBest = next.get(key);
          if (!prevBest || total < prevBest.cost) {
            next.set(key, {
              prev: finger,
              chord: nextChord,
              cost: total,
              fingers: [...state.fingers, finger],
            });
          }
        }
      }
      if (next.size === 0) return null;
      layer = next;
    }

    let bestState: DpState | null = null;
    for (const state of layer.values()) {
      if (!bestState || state.cost < bestState.cost) bestState = state;
    }
    if (!bestState) return null;
    const fingers = new Array<number>(9).fill(0);
    for (let i = 0; i < depth; i++) fingers[i] = bestState.fingers[i];
    return { fingers, velocity: bestState.cost / across };
  }

  private enforceChordGroupConsistency(
    index: number,
    finger: number,
    notes: readonly RolloutNote[],
    assigned: readonly number[]
  ): number {
    if (!(finger >= 1 && finger <= 5)) return finger;
    const note = notes[index];
    if (!note.isChord) return finger;

    const peers: Array<[number, number]> = [];
    for (let k = 0; k < index; k++) {
      const prev = notes[k];
      if (!prev.isChord || prev.chordId !== note.chordId) continue;
      const prevF = Math.abs(assigned[k] || 0);
      if (prevF >= 1 && prevF <= 5) peers.push([prev.midi, prevF]);
    }
    if (peers.length === 0) return finger;

    const used = new Set(peers.map(([, f]) => f));
    let candidates = FINGERS.filter((f) => !used.has(f));
    if (candidates.length === 0) candidates = [finger as Finger];

    let bestCand = candidates[0];
    let bestPenalty = Infinity;
    let bestDiff = Infinity;
    for (const cand of candidates) {
      let penalty = 0;
      for (const [peerPitch, peerFinger] of peers) {
        if (this.lr === "right") {
          if (note.midi > peerPitch && cand <= peerFinger) penalty += 100 + (peerFinger - cand);
          else if (note.midi < peerPitch && cand >= peerFinger) penalty += 100 + (cand - peerFinger);
        } else {
          if (note.midi > peerPitch && cand >= peerFinger) penalty += 100 + (cand - peerFinger);
          else if (note.midi < peerPitch && cand <= peerFinger) penalty += 100 + (peerFinger - cand);
        }
      }
      const diff = Math.abs(cand - finger);
      if (penalty < bestPenalty || (penalty === bestPenalty && diff < bestDiff) || (penalty === bestPenalty && diff === bestDiff && cand < bestCand)) {
        bestPenalty = penalty;
        bestDiff = diff;
        bestCand = cand;
      }
    }
    return bestCand;
  }

  /** Upstream generate(): look-ahead window sweep across the whole sequence. */
  generate(notes: readonly RolloutNote[]): { fingers: number[]; costs: number[] } {
    const initialAutodepth = this.autodepth;
    const initialDepth = this.depth;
    this.positions = this.initialPositions();
    this.hasPositionState = false;

    const n = notes.length;
    const assigned: number[] = new Array(n).fill(0);
    const costs: number[] = new Array(n).fill(0);
    let out: number[] = [];
    let startFinger = 0;
    let vel = 0;

    try {
      this.depth = Math.max(3, Math.min(9, this.depth));
      for (let i = 0; i < n; i++) {
        if (i > n - 11) {
          if (this.autodepth) {
            this.autodepth = false;
            this.depth = Math.max(3, Math.min(9, n - i));
          }
        }
        const window = notes.slice(i, i + 9);
        if (window.length === 0) break;
        const last = window[window.length - 1];
        while (window.length < 9) window.push(last);

        const anchored = notes[i].anchorFinger;
        if (anchored && anchored >= 1 && anchored <= 5) {
          assigned[i] = anchored;
          const res = this.optimizeSeq(window, anchored);
          out = res.fingers;
          vel = res.velocity;
          startFinger = out.length > 1 ? out[1] : anchored;
          this.setFingersPositions(out, window, 0);
          costs[i] = vel;
          continue;
        }

        let bestFinger = 0;
        if (i > n - 10) {
          if (out.length > 1) {
            bestFinger = out.splice(1, 1)[0];
            out[0] = bestFinger;
            startFinger = out.length > 1 ? out[1] : bestFinger;
          } else {
            const res = this.optimizeSeq(window, startFinger);
            out = res.fingers;
            vel = res.velocity;
            bestFinger = out[0];
            startFinger = out.length > 1 ? out[1] : out[0];
          }
        } else {
          const res = this.optimizeSeq(window, startFinger);
          out = res.fingers;
          vel = res.velocity;
          bestFinger = out[0];
          startFinger = out.length > 1 ? out[1] : out[0];
        }

        bestFinger = this.enforceChordGroupConsistency(i, bestFinger, notes, assigned);
        out[0] = bestFinger;
        assigned[i] = bestFinger;
        this.setFingersPositions(out, window, 0);
        costs[i] = vel;
      }
    } finally {
      this.autodepth = initialAutodepth;
      this.depth = initialDepth;
    }

    return { fingers: assigned, costs };
  }
}

/**
 * Run the full pianoplayer-style optimiser for every hand present in `slices`.
 * Returns noteUid -> suggested finger for all non-empty slices.
 */
export function runPianoplayerOptimizer(
  slices: readonly OnsetSlice[],
  options?: OptimizerOptions & {
    beatSeconds?: number;
    ignoreExistingFingerings?: boolean;
    chordStaggerBeats?: number;
  }
): RolloutResult {
  const fingerByNoteUid: Record<string, Finger> = {};
  const costByNoteUid: Record<string, number> = {};
  const allNotes: RolloutNote[] = [];
  for (const hand of ["RH", "LH"] as const) {
    const notes = buildRolloutNotes(slices, hand, {
      beatSeconds: options?.beatSeconds,
      chordStaggerBeats: options?.chordStaggerBeats,
      ignoreExistingFingerings: options?.ignoreExistingFingerings,
    });
    if (notes.length === 0) continue;
    allNotes.push(...notes);
    const optimizer = new PianoplayerHand(hand, options);
    const { fingers, costs } = optimizer.generate(notes);
    for (let i = 0; i < notes.length; i++) {
      const f = fingers[i];
      if (f >= 1 && f <= 5) fingerByNoteUid[notes[i].noteUid] = f as Finger;
      costByNoteUid[notes[i].noteUid] = costs[i];
    }
  }
  return { fingerByNoteUid, notes: allNotes, costByNoteUid };
}
