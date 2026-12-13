import type { Finger, HandSpanProfile, OnsetSlice } from "../domain/types";
import { computeHorizontalCost, computeVerticalCost } from "./costModel";

const fingers: Finger[] = [1, 2, 3, 4, 5];
const candidates = fingers.map(f => [f]);

function direction(a: OnsetSlice, b: OnsetSlice): number {
  if (a.hand !== b.hand || a.phraseId !== b.phraseId ||
      a.notes.length !== 1 || b.notes.length !== 1 || a.isGrace || b.isGrace ||
      a.heldNotes.length || b.heldNotes.length) return 0;
  const from = a.notes[0];
  const to = b.notes[0];
  if (from.voice !== to.voice || from.isTieStart || from.isTieStop || to.isTieStop ||
      a.onsetTick + from.durationTick !== b.onsetTick) return 0;
  return Math.sign(to.midi - from.midi);
}

/**
 * Collapse octave copies and return trips onto the same chain of decisions.
 * The first and last positions are independent. Each interior octave join
 * links the penultimate and second positions through one shared finger.
 * Conditioning on that finger cuts the cycle into an ordinary shortest path.
 */
function commonPath(
  run: OnsetSlice[],
  octave: number | null,
  length: number,
  profile: HandSpanProfile,
): Array<Finger | undefined> {
  const period = octave ?? length;
  const zero = () => fingers.map(() => 0);
  // Slots 0 and period are the endpoints. A shared octave join gets its
  // own slot, since it can have a different finger from both endpoints.
  const join = period + 1;
  const slot = run.map((_, t) => {
    const i = Math.min(t, 2 * length - t);
    if (i === 0) return 0;
    if (i === length) return period;
    return i % period || join;
  });
  const visits = new Uint16Array(period + 2);
  const unary = Array.from({ length: period + 2 }, zero);
  const edges = Array.from({ length: period }, () => fingers.map(zero));
  const joinIn = fingers.map(zero);
  const joinOut = fingers.map(zero);
  const empty = new Map<Finger, number>();

  for (let t = 0; t < run.length; t++) {
    visits[slot[t]]++;
    const costs = unary[slot[t]];
    for (let a = 0; a < fingers.length; a++) {
      costs[a] += computeVerticalCost(run[t], candidates[a], empty, profile).cost;
    }
    if (t === 0) continue;
    // Orient all factors in the outbound direction, preserving asymmetric
    // crossing costs by transposing the return transitions.
    const reversed = t > length;
    const from = slot[reversed ? t : t - 1];
    const to = slot[reversed ? t - 1 : t];
    const transition = from === join ? joinOut : to === join ? joinIn : edges[from];
    for (let a = 0; a < fingers.length; a++) {
      for (let b = 0; b < fingers.length; b++) {
        transition[reversed ? b : a][reversed ? a : b] +=
          computeHorizontalCost(run[t - 1], candidates[a], run[t], candidates[b], profile, true).cost;
      }
    }
  }

  if (octave === length) {
    // A single octave played out and back gives no interior join to price.
    // Evaluate the same cycle twice, once to start/finish and once through
    // the join. The key geometry repeats exactly, so we can reuse its factors.
    // No extra notes or constraints are introduced in the actual score.
    for (let a = 0; a < fingers.length; a++) {
      unary[join][a] = unary[0][a];
      for (let i = 1; i < period; i++) unary[i][a] *= 2;
      for (let b = 0; b < fingers.length; b++) {
        joinIn[a][b] = edges[period - 1][a][b];
        joinOut[a][b] = edges[0][a][b];
        for (let i = 1; i < period - 1; i++) edges[i][a][b] *= 2;
      }
    }
  }
  let best = Infinity;
  const chosen: Finger[] = [];
  for (let pivot = 0; pivot < (octave ? fingers.length : 1); pivot++) {
    const parent = unary.map(zero);
    let cost = unary[0];
    for (let i = 1; i <= period; i++) {
      cost = unary[i].map((base, b) => {
        let min = Infinity;
        for (let a = 0; a < fingers.length; a++) {
          const value = cost[a] + edges[i - 1][a][b];
          if (value < min) {
            min = value;
            parent[i][b] = a;
          }
        }
        return base + min + (i === 1 ? joinOut[pivot][b] : 0)
          + (i === period - 1 ? joinIn[b][pivot] : 0);
      });
    }
    const end = Math.min(...cost);
    if (end + unary[join][pivot] >= best) continue;
    best = end + unary[join][pivot];
    let j = cost.indexOf(end);
    for (let i = period; i >= 0; i--) {
      chosen[i] = fingers[j];
      j = parent[i][j];
    }
    chosen[join] = fingers[pivot];
  }
  // A unique turn or endpoint has no partner. Let the surrounding phrase
  // choose its finger without any preference from the folded graph.
  return slot.map(id => visits[id] > 1 ? chosen[id] : undefined);
}

function octavePeriod(length: number, pitch: (i: number) => number) {
  const octaves = (pitch(length) - pitch(0)) / 12;
  const period = length / Math.abs(octaves);
  if (!Number.isInteger(octaves) || !Number.isInteger(period) || period < 2) return null;
  const offset = 12 * Math.sign(octaves);
  for (let i = period; i <= length; i++) {
    if (pitch(i) - pitch(i - period) !== offset) return null;
  }
  return period;
}

/** Detect exact recurring contours in a single-hand phrase, without a key or scale catalogue. */
export function recurringRunFingers(slices: OnsetSlice[], profile: HandSpanProfile) {
  const suggestions = new Map<string, Finger>();
  for (let start = 0; start < slices.length - 1;) {
    const dir = direction(slices[start], slices[start + 1]);
    if (!dir) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end + 1 < slices.length && direction(slices[end], slices[end + 1]) === dir) end++;
    const first = start;
    start = end;
    const length = end - first;
    const pitch = (i: number) => slices[first + i].notes[0].midi;
    if (length < 2) continue;
    const period = octavePeriod(length, pitch);
    let mirror = end + length < slices.length;
    for (let i = 1; mirror && i <= length; i++) {
      mirror = direction(slices[end + i - 1], slices[end + i]) === -dir &&
        pitch(length + i) === pitch(length - i);
    }
    if (mirror) start += length;
    if (!mirror && (period === null || period === length)) continue;
    const run = slices.slice(first, start + 1);
    // These are finite preferences, never additional anchors. The full solver
    // retains every candidate and can depart from the cycle at any point.
    commonPath(run, period, length, profile).forEach((finger, i) => {
      if (finger) suggestions.set(run[i].sliceId, finger);
    });
  }
  return suggestions;
}
