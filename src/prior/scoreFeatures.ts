import type { Hand } from "../domain/types";
import { isBlackKey, whiteKeyIndex } from "../solver/keyboard";
import type { PriorNoteInput } from "./types";

// Worker messages clone the score. Finger locks do not change neural features.
export function snapshotInput(notes: readonly PriorNoteInput[]) {
  const input = new Float64Array(notes.length * 3);
  for (let i = 0; i < notes.length; i++) {
    input[3 * i] = notes[i].midi;
    input[3 * i + 1] = notes[i].timeMs;
    input[3 * i + 2] = notes[i].durationMs;
  }
  return input;
}

export function sameInput(input: Float64Array, notes: readonly PriorNoteInput[]) {
  return input.length === 3 * notes.length && notes.every((note, i) =>
    input[3 * i] === note.midi && input[3 * i + 1] === note.timeMs &&
    input[3 * i + 2] === note.durationMs
  );
}

const unit = (x: number) => Math.min(1, Math.max(-1, x));
export const SEQUENCE_INPUTS = 108;

/** Spatial context and held-key ranges, in the same order as features.py. */
function neighbourhood(
  x: Float32Array, base: number, i: number, dir: number,
  positions: number[], time: number[], duration: number[],
) {
  const j = i + dir;
  const side = dir < 0 ? 0 : 1;
  let lower = 0, higher = 0, equal = 0;
  let held = 0, minHeld = Infinity, maxHeld = -Infinity;
  let elapsed = 0;
  for (let k = 1; k <= 5; k++) {
    const other = i + dir * k;
    // Match the five slots in features.py. Only missing or non-overlapping
    // neighbours contribute zero. The current key is not an extra slot.
    let extent = 0;
    if (other >= 0 && other < positions.length) {
      const distance = positions[other] - positions[i];
      if (distance < 0) lower++;
      else if (distance > 0) higher++;
      else equal++;
      elapsed = Math.abs(time[i] - time[other]);
      if (elapsed > 0.001 && elapsed - duration[Math.min(i, other)] < -0.001) {
        held++;
        extent = distance;
      }
    }
    minHeld = Math.min(minHeld, extent);
    maxHeld = Math.max(maxHeld, extent);
  }
  const delta = positions[j] - positions[i];
  const dt = Math.abs(time[j] - time[i]);
  const gap = dt - duration[Math.min(i, j)];
  const difference = duration[j] - duration[i];
  x.set([
    lower / 5, higher / 5, equal / 5, Math.min(Math.abs(delta) / 14, 2),
    Number(gap > 0.001), Number(gap < -0.001), Math.min(held, 4) / 4,
    unit(minHeld / 14), unit(maxHeld / 14), unit(elapsed / 2), unit(duration[j]),
    Math.abs(difference) > 0.001 ? Math.sign(difference) : 0,
    dt / (dt + duration[i]), dt / (dt + duration[j]),
  ], base + 64 + side * 14);
  // Gaussian basis functions centred at half-key coordinates across an octave.
  for (let k = 0; k < 8; k++) {
    const offset = (delta - (4 * k - 14)) / 4;
    x[base + 92 + side * 8 + k] = Math.exp(-offset * offset);
  }
}

/** Canonicalize simultaneous notes from thumb to pinky, then undo this permutation at output. */
export function scoreFeatures(
  hand: Hand,
  notes: readonly PriorNoteInput[],
  mode: "semitones" | "keyboard"
) {
  const keyboard = mode === "keyboard";
  const width = keyboard ? 28 : 22;
  const octave = keyboard ? 14 : 12;
  const radius = keyboard ? 9 : 6;
  const inputs = keyboard ? SEQUENCE_INPUTS : 52;
  const sign = hand === "RH" ? 1 : -1;
  const order = notes.map((_, i) => i).sort((a, b) =>
    notes[a].timeMs - notes[b].timeMs || sign * (notes[a].midi - notes[b].midi));
  const pitch = order.map(i => sign * notes[i].midi);
  const time = order.map(i => notes[i].timeMs / 1000);
  const duration = order.map(i => notes[i].durationMs / 1000);
  const black = order.map(i => Number(isBlackKey(notes[i].midi)));
  // Twice the nominal white-key coordinate. In semitones E-F and F-F#
  // look alike, but the second interval covers half the horizontal distance.
  const positions = keyboard
    ? order.map((i, j) => sign * (2 * whiteKeyIndex(notes[i].midi) + black[j]))
    : pitch;
  const x = new Float32Array(notes.length * inputs);
  let first = 0;
  let last = 0;
  for (let i = 0; i < notes.length; i++) {
    if (time[i] !== time[i - 1]) {
      first = last = i;
      while (time[last + 1] === time[i]) last++;
    }
    const base = i * inputs;
    x.set([1, black[i], unit(duration[i]), sign, (i - first) / 4, (last - i) / 4,
      unit((pitch[i] - pitch[first]) / 12), unit((pitch[last] - pitch[i]) / 12)], base);

    // Same features for both temporal directions. Include exact small
    // intervals and the range covered by the five nearest notes on each side.
    for (let dir = -1; dir <= 1; dir += 2) {
      const j = i + dir;
      if (j < 0 || j >= notes.length) continue;
      const off = base + 8 + (dir < 0 ? 0 : width);
      const delta = positions[j] - positions[i];
      const dt = Math.abs(time[j] - time[i]);
      const gap = dt - duration[Math.min(i, j)];
      x.set([1, unit(dt), Number(dt === 0), unit(2 * gap) / 2, unit(delta / octave),
        Math.sign(delta), black[j]], off);
      x[off + 7 + radius + Math.min(radius, Math.max(-radius, delta))] = 1;
      let low = delta;
      let high = delta;
      for (let k = 2; k <= 5; k++) {
        const p = positions[i + dir * k];
        if (p === undefined) break;
        low = Math.min(low, p - positions[i]);
        high = Math.max(high, p - positions[i]);
      }
      x[off + width - 2] = unit(low / octave);
      x[off + width - 1] = unit(high / octave);
      if (keyboard) neighbourhood(x, base, i, dir, positions, time, duration);
    }
  }
  return { x, order };
}
