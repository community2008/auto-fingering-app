import type { Hand } from "../domain/types";
import { GATES } from "./gates.generated";
import { modelPayload } from "./modelBinary";
import { sameInput, scoreFeatures, SEQUENCE_INPUTS, snapshotInput } from "./scoreFeatures";
import { SEQUENCE_LAMBDA, type FingeringPrior, type PriorNoteInput } from "./types";

// Match scripts/fingering/sequence.py. Each output row stores a float32
// scale, a float32 bias and signed 8-bit weights.
const WIDTH = 96;
const OUTPUTS = 25;
const OBSERVATION_NOISE = 0.003;
const HEADER = 24;
const ROWS = 4 * WIDTH;
export const SEQUENCE_MODEL_BYTES = HEADER
  + 2 * ROWS * (SEQUENCE_INPUTS + WIDTH + 8) + OUTPUTS * (2 * WIDTH + 8);

interface Dense {
  weights: Float32Array;
  bias: Float32Array;
  columns: number;
}

type Projection = (input: Float32Array, output: Float32Array) => void;

function acceleratedGates() {
  // Older browsers and restrictive content security policies can disable
  // WebAssembly or SIMD. In either case run the same model in TypeScript.
  try {
    const code = Uint8Array.from(atob(GATES), c => c.charCodeAt(0));
    const module = new WebAssembly.Module(code);
    return [new WebAssembly.Instance(module).exports, new WebAssembly.Instance(module).exports];
  } catch {
    return [];
  }
}

function gateProjection(wasm: WebAssembly.Exports | undefined, layer: Dense): Projection {
  const rows = layer.bias.length;
  const { columns } = layer;
  // These are the fixed dimensions of the optional kernel in gates.c.
  if (!wasm || rows !== 384 || columns !== 204) {
    return (x, out) => multiply(layer, x, 0, out);
  }
  const buffer = (wasm.memory as WebAssembly.Memory).buffer;
  const weights = new Float64Array(buffer, Number(wasm.weights), rows * columns);
  const input = new Float64Array(buffer, Number(wasm.input), columns);
  const output = new Float32Array(buffer, Number(wasm.output), rows);
  const gates = wasm.gates as () => void;
  new Float32Array(buffer, Number(wasm.bias), rows).set(layer.bias);
  // Pack groups of eight rows once at load time, outside the recurrent loop.
  let dest = 0;
  for (let i = 0; i < rows; i += 8) {
    for (let j = 0; j < columns; j++) {
      for (let k = 0; k < 8; k++) weights[dest++] = layer.weights[(i + k) * columns + j];
    }
  }
  return (x, out) => {
    input.set(x);
    gates();
    out.set(output);
  };
}

function readNetwork(bytes: Uint8Array) {
  const payload = modelPayload(bytes, SEQUENCE_MODEL_BYTES, 0x46435246, [1, SEQUENCE_INPUTS, WIDTH, OUTPUTS], "乐句模型");
  const data = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let cursor = 0;
  function dense(columns: number, rows: number): Dense {
    const bias = new Float32Array(rows);
    const weights = new Float32Array(rows * columns);
    const start = cursor + 8 * rows;
    for (let i = 0; i < rows; i++) {
      const scale = data.getFloat32(cursor + 4 * i, true);
      bias[i] = data.getFloat32(cursor + 4 * (i + rows), true);
      if (!(scale > 0) || !Number.isFinite(scale) || !Number.isFinite(bias[i])) {
        throw new Error("乐句模型参数无效");
      }
      for (let k = i * columns; k < (i + 1) * columns; k++) {
        weights[k] = scale * data.getInt8(start + k);
      }
    }
    cursor = start + weights.length;
    return { weights, bias, columns };
  }
  const [forward, backward] = acceleratedGates();
  return {
    forward: gateProjection(forward, dense(SEQUENCE_INPUTS + WIDTH, ROWS)),
    backward: gateProjection(backward, dense(SEQUENCE_INPUTS + WIDTH, ROWS)),
    output: dense(2 * WIDTH, OUTPUTS),
  };
}

// Every row is a multiple of four floats. Keep the hot loop allocation-free.
function multiply(layer: Dense, input: Float32Array, offset: number, target: Float32Array) {
  const { weights, bias, columns } = layer;
  let k = 0;
  for (let i = 0; i < bias.length; i++) {
    let value = bias[i];
    for (let j = offset; j < offset + columns; j += 4) {
      value += weights[k] * input[j] + weights[k + 1] * input[j + 1]
        + weights[k + 2] * input[j + 2] + weights[k + 3] * input[j + 3];
      k += 4;
    }
    target[i] = value;
  }
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

function lstm(project: Projection, input: Float32Array, output: Float32Array, reverse: boolean) {
  const features = SEQUENCE_INPUTS;
  const count = input.length / features;
  const row = new Float32Array(features + WIDTH);
  const cell = new Float32Array(WIDTH);
  const gates = new Float32Array(ROWS);
  for (let t = 0; t < count; t++) {
    const i = reverse ? count - 1 - t : t;
    const dest = i * WIDTH * 2 + (reverse ? WIDTH : 0);
    // Concatenating the current features with the previous hidden state
    // lets one matrix multiplication produce all four LSTM gates.
    row.set(input.subarray(i * features, (i + 1) * features));
    project(row, gates);
    for (let j = 0; j < WIDTH; j++) {
      cell[j] = sigmoid(gates[j + WIDTH]) * cell[j] + sigmoid(gates[j]) * Math.tanh(gates[j + 2 * WIDTH]);
      output[dest + j] = row[features + j] = sigmoid(gates[j + 3 * WIDTH]) * Math.tanh(cell[j]);
    }
  }
}

function transitionFactors(model: ReturnType<typeof readNetwork>, hand: Hand, notes: readonly PriorNoteInput[]) {
  const { x, order } = scoreFeatures(hand, notes, "keyboard");
  const factors = new Float32Array(OUTPUTS * notes.length);
  const logits = new Float32Array(OUTPUTS);
  const state = new Float32Array(2 * WIDTH * notes.length);
  lstm(model.forward, x, state, false);
  lstm(model.backward, x, state, true);
  for (let i = 0; i < notes.length; i++) {
    multiply(model.output, state, i * 2 * WIDTH, logits);
    let max = -Infinity;
    for (let j = 0; j < OUTPUTS; j++) max = Math.max(max, logits[j]);
    for (let j = 0; j < OUTPUTS; j++) factors[OUTPUTS * i + j] = Math.exp(logits[j] - max);
  }
  return { order, factors, input: snapshotInput(notes) };
}

function normalize(v: Float64Array) {
  const sum = v[0] + v[1] + v[2] + v[3] + v[4];
  for (let j = 0; j < 5; j++) v[j] /= sum;
}

/**
 * Linear-chain CRF. Sum over all possible previous and following fingers.
 * Scale each step to avoid underflow. A lock contributes the same noisy
 * observation as in training. Feasible locks are enforced by the solver.
 */
function marginals({ order, factors }: ReturnType<typeof transitionFactors>, notes: readonly PriorNoteInput[]) {
  const alpha = new Float64Array(5).fill(1);
  const beta = new Float64Array(5).fill(1);
  const tmp = new Float64Array(5);
  const result = new Float32Array(5 * order.length);
  for (let t = 0; t < order.length; t++) {
    const anchor = notes[order[t]].anchorFinger;
    for (let j = 0; j < 5; j++) {
      let sum = 0;
      for (let i = 0; i < 5; i++) sum += alpha[i] * factors[25 * t + 5 * i + j];
      tmp[j] = anchor && anchor !== j + 1 ? sum * OBSERVATION_NOISE : sum;
    }
    normalize(tmp);
    alpha.set(tmp);
    result.set(alpha, 5 * order[t]);
  }
  for (let t = order.length - 1; t >= 0; t--) {
    const base = 5 * order[t];
    const anchor = notes[order[t]].anchorFinger;
    for (let j = 0; j < 5; j++) tmp[j] = result[base + j] * beta[j];
    normalize(tmp);
    for (let j = 0; j < 5; j++) {
      result[base + j] = Math.log(tmp[j]);
      if (anchor && anchor !== j + 1) beta[j] *= OBSERVATION_NOISE;
    }
    for (let i = 0; i < 5; i++) {
      let sum = 0;
      for (let j = 0; j < 5; j++) sum += beta[j] * factors[25 * t + 5 * i + j];
      tmp[i] = sum;
    }
    normalize(tmp);
    beta.set(tmp);
  }
  return result;
}

export function createSequencePrior(bytes: Uint8Array): FingeringPrior {
  const model = readNetwork(bytes);
  const recent = new Map<Hand, ReturnType<typeof transitionFactors>>();
  return {
    scoreOnly: true,
    defaultLambda: SEQUENCE_LAMBDA,
    loss: "mismatch",
    logProbs(hand, notes) {
      let chain = recent.get(hand);
      if (!chain || !sameInput(chain.input, notes)) {
        chain = transitionFactors(model, hand, notes);
        recent.set(hand, chain);
      }
      // Changes to locks only require a new sum-product pass over the chain.
      return marginals(chain, notes);
    },
  };
}
