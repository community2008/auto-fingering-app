import type { Hand } from "../domain/types";
import { isBlackKey } from "../solver/keyboard";
import { logitsToLogProbs } from "./lumikeyAdapter";
import { TEMPORAL_LAMBDA, type FingeringPrior, type PriorNoteInput } from "./types";

// 52 inputs, a pointwise projection, four residual 3-tap convolutions
// and a 5-class head. Batch normalization is folded into the weights.
const INPUTS = 52;
const WIDTH = 48;
const DILATIONS = [1, 2, 4, 8];
const PAD = Math.max(...DILATIONS);
const HEADER = 16;
const PARAMS = WIDTH * (INPUTS + 1 + DILATIONS.length * (3 * WIDTH + 1)) + 5 * (WIDTH + 1);
export const TEMPORAL_MODEL_BYTES = HEADER + PARAMS * 4;

function checksum(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function weightsFrom(bytes: Uint8Array) {
  if (bytes.byteLength !== TEMPORAL_MODEL_BYTES) throw new Error("轻量模型文件长度错误");
  const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER);
  if (header.getUint32(0) !== 0x4654434e || header.getUint32(4, true) !== 1 ||
      header.getUint32(8, true) !== WIDTH) throw new Error("轻量模型版本不兼容");
  if (header.getUint32(12, true) !== checksum(bytes.subarray(HEADER))) {
    throw new Error("轻量模型校验失败");
  }
  const data = new Float32Array(bytes.buffer.slice(bytes.byteOffset + HEADER, bytes.byteOffset + bytes.length));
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

const unit = (x: number) => Math.min(1, Math.max(-1, x));

/** Canonicalize simultaneous notes from thumb to pinky, then undo this permutation at output. */
function encode(hand: Hand, notes: readonly PriorNoteInput[]) {
  const sign = hand === "RH" ? 1 : -1;
  const order = notes.map((_, i) => i).sort((a, b) =>
    notes[a].timeMs - notes[b].timeMs || sign * (notes[a].midi - notes[b].midi));
  const pitch = order.map(i => sign * notes[i].midi);
  const time = order.map(i => notes[i].timeMs / 1000);
  const duration = order.map(i => notes[i].durationMs / 1000);
  const black = order.map(i => Number(isBlackKey(notes[i].midi)));
  const x = new Float32Array(notes.length * INPUTS);
  let first = 0;
  let last = 0;
  for (let i = 0; i < notes.length; i++) {
    if (time[i] !== time[i - 1]) {
      first = last = i;
      while (time[last + 1] === time[i]) last++;
    }
    const base = i * INPUTS;
    x.set([1, black[i], unit(duration[i]), sign, (i - first) / 4, (last - i) / 4,
      unit((pitch[i] - pitch[first]) / 12), unit((pitch[last] - pitch[i]) / 12)], base);

    // Same features for both temporal directions. Include exact small
    // intervals and the range covered by the five nearest notes on each side.
    for (let dir = -1; dir <= 1; dir += 2) {
      const j = i + dir;
      if (j < 0 || j >= notes.length) continue;
      const off = base + (dir < 0 ? 8 : 30);
      const delta = pitch[j] - pitch[i];
      const dt = Math.abs(time[j] - time[i]);
      const gap = dt - duration[Math.min(i, j)];
      x.set([1, unit(dt), Number(dt === 0), unit(2 * gap) / 2, unit(delta / 12),
        Math.sign(delta), black[j]], off);
      x[off + 13 + Math.min(6, Math.max(-6, delta))] = 1;
      let low = delta;
      let high = delta;
      for (let k = 2; k <= 5; k++) {
        const p = pitch[i + dir * k];
        if (p === undefined) break;
        low = Math.min(low, p - pitch[i]);
        high = Math.max(high, p - pitch[i]);
      }
      x[off + 20] = unit(low / 12);
      x[off + 21] = unit(high / 12);
    }
  }
  return { x, order };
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
      if (cached && cached.input.length === 3 * notes.length && notes.every((note, i) =>
        cached.input[3 * i] === note.midi && cached.input[3 * i + 1] === note.timeMs &&
        cached.input[3 * i + 2] === note.durationMs
      )) return cached.probabilities.slice();

      const { x, order } = encode(hand, notes);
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
      const input = new Float64Array(3 * notes.length);
      for (let i = 0; i < notes.length; i++) {
        input[3 * i] = notes[i].midi;
        input[3 * i + 1] = notes[i].timeMs;
        input[3 * i + 2] = notes[i].durationMs;
        for (let j = 0; j < 5; j++) {
          let value = head.bias[j];
          for (let k = 0; k < WIDTH; k++) value += head.weights[j * WIDTH + k] * a[(i + PAD) * WIDTH + k];
          logits[j] = value;
        }
        result.set(logitsToLogProbs(logits), 5 * order[i]);
      }
      recent.set(hand, { input, probabilities: result.slice() });
      return result;
    },
  };
}
