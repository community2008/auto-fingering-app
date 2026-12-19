import type { Finger } from "../domain/types";
import type { KeyHighlightState } from "./handPostureModel";

export interface KeyFingerHint {
  hand: "RH" | "LH";
  finger: Finger;
  state: "active" | "held";
  pedalSustained: boolean;
}

/**
 * Convert the posture frame's already-computed target metadata into the
 * compact finger chips drawn directly inside a virtual key. Keeping the hand
 * on each hint means the chip color (teal RH / indigo LH) always matches its
 * key's target fill, including while the key is pressed.
 */
export function keyFingerHints(info: KeyHighlightState | undefined): KeyFingerHint[] {
  if (!info) return [];
  const hints: KeyFingerHint[] = [];
  if (info.rh && info.rhFinger) {
    hints.push({
      hand: "RH",
      finger: info.rhFinger,
      state: info.rh,
      pedalSustained: Boolean(info.rhPedalSustained),
    });
  }
  if (info.lh && info.lhFinger) {
    hints.push({
      hand: "LH",
      finger: info.lhFinger,
      state: info.lh,
      pedalSustained: Boolean(info.lhPedalSustained),
    });
  }
  return hints;
}

/** Chip centers for a white or black key. One chip is centered; two sit side by side. */
export function keyFingerChipCenters(
  keyCenterX: number,
  isBlack: boolean,
  count: number,
): Array<{ x: number; y: number; radius: number }> {
  const radius = isBlack ? 4.6 : 5.8;
  const y = isBlack ? 20 + 100 - 19 : 20 + 142 - 27;
  if (count <= 1) return [{ x: keyCenterX, y, radius }];
  const gap = isBlack ? radius * 2 - 0.2 : radius * 2 + 1;
  return Array.from({ length: count }, (_, index) => ({
    x: keyCenterX + (index - (count - 1) / 2) * gap,
    y,
    radius,
  }));
}
