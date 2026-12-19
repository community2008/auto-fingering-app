import type { Hand } from "../domain/types";
import { modelPayload } from "./modelBinary";
import { sameInput, scoreFeatures, snapshotInput } from "./scoreFeatures";
import { logitsToLogProbs } from "./lumikeyAdapter";
import { TEMPORAL_LAMBDA, type FingeringPrior } from "./types";

// 52 inputs, a pointwise projection, four residual 3-tap convolutions
// and a 5-class head. Batch normalization is folded into the weights.
const INPUTS = 52;
const WIDTH = 48;
const DILATIONS = [1, 2, 4, 8];
const PAD = Math.max(...DILATIONS);
const HEADER = 16;
const PARAMS = WIDTH * (INPUTS + 1 + DILATIONS.length * (3 * WIDTH + 1)) + 5 * (WIDTH + 1);
export const TEMPORAL_MODEL_BYTES = HEADER + PARAMS * 4;

function weightsFrom(bytes: Uint8Array) {
  const payload = modelPayload(bytes, TEMPORAL_MODEL_BYTES, 0x4654434e, [1, WIDTH], "轻量模型");
  const data = new Float32Array(Uint8Array.from(payload).buffer);
  if (!data.every(Number.isFinite)) throw new Error("轻量模型参数无效");
  let start = 0;
  function take(n: number) {
    const values = data.subarray(start, start + n);
    start += n;
    return values;
  }
  const layer = (m: number, n: number) => ({ weights: take(m * n), bias: take(n) });
  return {
    projection: layer(INPUTS, WIDTH),
    blocks: DILATIONS.map(dilation => ({ dilation, ...layer(3 * WIDTH, WIDTH) })),
    head: layer(WIDTH, 5),
  };
}

export function createTemporalPrior(bytes: Uint8Array): FingeringPrior {
  const { projection, blocks, head } = weightsFrom(bytes);
  // Finger anchors, hand size and solver weights never enter the network.
  // Worker messages clone the score, so match the actual inputs by value.
  // Keep only the last sequence per hand, with no references to score objects.
  const recent = new Map<Hand, { input: Float64Array; probabilities: Float32Array }>();
  return {
    scoreOnly: true,
    defaultLambda: TEMPORAL_LAMBDA,
    logProbs(hand, notes) {
      const cached = recent.get(hand);
      if (cached && sameInput(cached.input, notes)) return cached.probabilities.slice();

      const { x, order } = scoreFeatures(hand, notes, "semitones");
      const size = (notes.length + 2 * PAD) * WIDTH;
      // Rotate two padded buffers. Padding remains zero through all four layers.
      let a = new Float32Array(size);
      let b = new Float32Array(size);
      for (let i = 0; i < notes.length; i++) {
        for (let j = 0; j < WIDTH; j++) {
          let value = projection.bias[j];
          for (let k = 0; k < INPUTS; k++) value += projection.weights[j * INPUTS + k] * x[i * INPUTS + k];
          a[(i + PAD) * WIDTH + j] = Math.max(0, value);
        }
      }
      for (const { weights, bias, dilation } of blocks) {
        const stride = dilation * WIDTH;
        for (let i = 0; i < notes.length; i++) {
          const row = (i + PAD) * WIDTH;
          for (let j = 0; j < WIDTH; j++) {
            let value = bias[j];
            const w = j * 3 * WIDTH;
            for (let k = 0; k < WIDTH; k++) {
              value += weights[w + k] * a[row - stride + k] +
                weights[w + WIDTH + k] * a[row + k] +
                weights[w + 2 * WIDTH + k] * a[row + stride + k];
            }
            b[row + j] = a[row + j] + Math.max(0, value);
          }
        }
        [a, b] = [b, a];
      }
      const result = new Float32Array(notes.length * 5);
      const logits = new Float32Array(5);
      for (let i = 0; i < notes.length; i++) {
        for (let j = 0; j < 5; j++) {
          let value = head.bias[j];
          for (let k = 0; k < WIDTH; k++) value += head.weights[j * WIDTH + k] * a[(i + PAD) * WIDTH + k];
          logits[j] = value;
        }
        result.set(logitsToLogProbs(logits), 5 * order[i]);
      }
      recent.set(hand, { input: snapshotInput(notes), probabilities: result.slice() });
      return result;
    },
  };
}
