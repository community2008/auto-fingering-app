import type { Finger, Hand, OnsetSlice } from "../domain/types";
import { isNativeOnnxAvailable, nativeOnnxPredict } from "./nativeOnnx";
import {
  DEFAULT_PRIOR_PER_NOTE_CAP,
  type FingeringPrior,
  type PriorNoteInput,
  type PriorTable,
  type StructuredPriorWeights,
} from "./types";

export const DEFAULT_REMOTE_API_BASE = "/api/fingering";

export interface RemoteServiceHealth {
  ok: boolean;
  device?: string;
  baseModels?: number;
  refiners?: number;
  version?: string;
  error?: string;
}

export interface RemoteHandPrediction {
  unary: number[][];
  marg_log_probs: number[][];
  voice_pairs: Array<[number, number, number[]]>;
  intra_pairs: Array<[number, number, number[]]>;
}

export interface RemotePredictResponse {
  hands: Partial<Record<Hand, RemoteHandPrediction>>;
  structured_weights?: Partial<StructuredPriorWeights>;
  device?: string;
  cached?: boolean;
  elapsed_ms?: number;
}

export interface EncodedHandPayload {
  hand: Hand;
  sec: number;
  notes: Array<[number, number, number]>;
  anchors: number[];
  noteUids: string[];
}

const REQUEST_CACHE_LIMIT = 8;
const priorCache = new Map<string, FingeringPrior>();

function normalizeBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim();
  return (trimmed || DEFAULT_REMOTE_API_BASE).replace(/\/+$/, "");
}

function clampMidi(midi: number): number {
  return Math.max(21, Math.min(108, Math.round(midi)));
}

function estimateSecPerTick(slices: readonly OnsetSlice[]): number {
  for (const s of slices) {
    for (const n of s.notes) {
      if (n.durationTick > 0 && n.durationSec > 0) {
        return n.durationSec / n.durationTick;
      }
    }
  }
  for (let i = 1; i < slices.length; i++) {
    const dt = slices[i].onsetTick - slices[i - 1].onsetTick;
    const ds = slices[i].onsetSec - slices[i - 1].onsetSec;
    if (dt > 0 && ds > 0) return ds / dt;
  }
  return 1 / 960;
}

export function encodeHandPayload(
  slices: readonly OnsetSlice[],
  hand: Hand,
  ignoreExistingFingerings: boolean
): EncodedHandPayload | null {
  const handSlices = slices.filter(s => s.hand === hand);
  if (handSlices.length === 0) return null;
  const sec = estimateSecPerTick(handSlices);

  const collected: Array<{
    tick: number;
    dur: number;
    midi: number;
    anchor: number;
    uid: string;
  }> = [];

  for (const slice of handSlices) {
    const sorted = [...slice.notes].sort((a, b) => a.midi - b.midi);
    for (const note of sorted) {
      if (note.isTieStop) continue;
      const hasEffectiveAnchor =
        note.anchorFinger !== undefined &&
        !(ignoreExistingFingerings && note.anchorRawPreserved);
      collected.push({
        tick: Math.round(note.onsetTick),
        dur: Math.max(1, Math.round(note.durationTick || Math.round(note.durationSec / sec) || 1)),
        midi: clampMidi(note.midi),
        anchor: hasEffectiveAnchor && note.anchorFinger ? note.anchorFinger : 0,
        uid: note.noteUid,
      });
    }
  }

  if (collected.length === 0) return null;
  collected.sort((a, b) => a.tick - b.tick || a.midi - b.midi);

  return {
    hand,
    sec,
    notes: collected.map(c => [c.tick, c.dur, c.midi]),
    anchors: collected.map(c => c.anchor),
    noteUids: collected.map(c => c.uid),
  };
}

function buildRequestKey(
  endpointUrl: string,
  payloads: readonly EncodedHandPayload[]
): string {
  return JSON.stringify([
    endpointUrl,
    payloads.map(p => [p.hand, Number(p.sec.toFixed(6)), p.notes, p.anchors]),
  ]);
}

function rememberPrior(key: string, prior: FingeringPrior): void {
  priorCache.set(key, prior);
  if (priorCache.size > REQUEST_CACHE_LIMIT) {
    const first = priorCache.keys().next().value;
    if (first !== undefined) priorCache.delete(first);
  }
}

export function clearRemotePriorCache(): void {
  priorCache.clear();
}

export async function checkRemoteServiceHealth(
  baseUrl?: string,
  fetchFn?: typeof fetch
): Promise<RemoteServiceHealth> {
  const fetcher = fetchFn ?? globalThis.fetch?.bind(globalThis);
  if (!fetcher) return { ok: false, error: "fetch unavailable" };
  const base = normalizeBaseUrl(baseUrl);
  try {
    const res = await fetcher(`${base}/health`);
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    return {
      ok: Boolean(data.ok),
      device: typeof data.device === "string" ? data.device : undefined,
      baseModels: typeof data.base_models === "number" ? data.base_models : undefined,
      refiners: typeof data.refiners === "number" ? data.refiners : undefined,
      version: typeof data.version === "string" ? data.version : undefined,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function createRemotePriorFromResponse(
  payloads: readonly EncodedHandPayload[],
  response: RemotePredictResponse
): FingeringPrior {
  const noteLogProbsByUid: Record<string, Float32Array> = {};
  const unaryLogitsByUid: Record<string, Float32Array> = {};
  const transitionLogitsByPair = new Map<string, Float32Array>();
  const intraChordLogitsByPair = new Map<string, Float32Array>();

  for (const payload of payloads) {
    const hp = response.hands?.[payload.hand];
    if (!hp) continue;
    const n = payload.noteUids.length;
    for (let i = 0; i < n; i++) {
      const uid = payload.noteUids[i];
      if (hp.unary?.[i]) {
        unaryLogitsByUid[uid] = Float32Array.from(hp.unary[i]);
      }
      if (hp.marg_log_probs?.[i]) {
        noteLogProbsByUid[uid] = Float32Array.from(hp.marg_log_probs[i]);
      }
    }
    for (const [u, v, mat] of hp.voice_pairs ?? []) {
      const uidU = payload.noteUids[u];
      const uidV = payload.noteUids[v];
      if (uidU && uidV && Array.isArray(mat) && mat.length >= 25) {
        transitionLogitsByPair.set(`${uidU}->${uidV}`, Float32Array.from(mat));
      }
    }
    for (const [u, v, mat] of hp.intra_pairs ?? []) {
      const uidU = payload.noteUids[u];
      const uidV = payload.noteUids[v];
      if (uidU && uidV && Array.isArray(mat) && mat.length >= 25) {
        intraChordLogitsByPair.set(`${uidU}->${uidV}`, Float32Array.from(mat));
      }
    }
  }

  const swRaw = response.structured_weights ?? {};
  const structuredWeights: StructuredPriorWeights = {
    unary: typeof swRaw.unary === "number" ? swRaw.unary : 1.0,
    transition: typeof swRaw.transition === "number" ? swRaw.transition : 1.0,
    intraChord: typeof swRaw.intraChord === "number" ? swRaw.intraChord : 0.7,
    chordTuple: typeof swRaw.chordTuple === "number" ? swRaw.chordTuple : 0.0,
    ergonomic: typeof swRaw.ergonomic === "number" ? swRaw.ergonomic : 0.4,
  };

  return {
    scoreOnly: true,
    defaultLambda: 1.0,
    logProbs(_hand: Hand, notes: readonly PriorNoteInput[], _history?: Readonly<Record<string, Finger>>): Float32Array {
      const out = new Float32Array(notes.length * 5);
      const uniform = Math.log(0.2);
      for (let i = 0; i < notes.length; i++) {
        const lp = noteLogProbsByUid[notes[i].noteUid];
        if (lp && lp.length >= 5) {
          out.set(lp.subarray(0, 5), i * 5);
        } else {
          out.fill(uniform, i * 5, i * 5 + 5);
        }
      }
      return out;
    },
    buildStructuredTable(_onsetSlices, options): PriorTable {
      const lambda = options?.lambda ?? 1.0;
      return {
        noteLogProbsByUid,
        lambda,
        perNoteCap: DEFAULT_PRIOR_PER_NOTE_CAP,
        unaryLogitsByUid,
        transitionLogitsByPair,
        intraChordLogitsByPair,
        structuredWeights,
      };
    },
  };
}

/** Build the JSON body consumed by both POST /predict and the native ONNX plugin. */
export function buildPredictRequestBody(payloads: readonly EncodedHandPayload[]): {
  hands: Array<{
    hand: Hand;
    sec: number;
    notes: Array<[number, number, number]>;
    anchors: number[];
    other_hand_notes: Array<[number, number, number]> | null;
  }>;
} {
  const otherMap: Record<Hand, Array<[number, number, number]> | null> = { RH: null, LH: null };
  for (const p of payloads) otherMap[p.hand] = p.notes;
  // Explicitly compute the other hand for each payload (same as the FastAPI request).
  const rh = payloads.find(p => p.hand === "RH");
  const lh = payloads.find(p => p.hand === "LH");
  return {
    hands: payloads.map(p => ({
      hand: p.hand,
      sec: p.sec,
      notes: p.notes,
      anchors: p.anchors,
      other_hand_notes: p.hand === "RH" ? (lh ? lh.notes : null) : (rh ? rh.notes : null),
    })),
  };
}

export interface NativePriorBundle {
  payloads: EncodedHandPayload[];
  response: RemotePredictResponse;
}

/**
 * Runs the bundled ONNX ensemble through the Android native bridge and returns
 * the raw response plus the payload list (plain JSON, safe to post to workers).
 * Returns null when the native bridge is unavailable.
 */
const nativeBundleCache = new Map<string, NativePriorBundle>();

export function clearNativePriorCache(): void {
  nativeBundleCache.clear();
}

export async function buildNativeOnnxPriorBundle(
  onsetSlices: readonly OnsetSlice[],
  options?: { ignoreExistingFingerings?: boolean }
): Promise<NativePriorBundle | null> {
  if (!isNativeOnnxAvailable()) return null;
  const ignore = Boolean(options?.ignoreExistingFingerings);
  const payloads: EncodedHandPayload[] = [];
  const rh = encodeHandPayload(onsetSlices, "RH", ignore);
  const lh = encodeHandPayload(onsetSlices, "LH", ignore);
  if (rh) payloads.push(rh);
  if (lh) payloads.push(lh);
  if (payloads.length === 0) {
    return { payloads, response: { hands: {} } };
  }
  const cacheKey = JSON.stringify(payloads.map(p => [p.hand, Number(p.sec.toFixed(6)), p.notes, p.anchors]));
  const cached = nativeBundleCache.get(cacheKey);
  if (cached) return cached;
  const data = await nativeOnnxPredict(JSON.stringify(buildPredictRequestBody(payloads)));
  const bundle: NativePriorBundle = { payloads, response: data as RemotePredictResponse };
  nativeBundleCache.set(cacheKey, bundle);
  if (nativeBundleCache.size > REQUEST_CACHE_LIMIT) {
    const first = nativeBundleCache.keys().next().value;
    if (first !== undefined) nativeBundleCache.delete(first);
  }
  return bundle;
}

/** Convenience wrapper that turns the native response into a FingeringPrior. */
export async function fetchNativeOnnxPrior(
  onsetSlices: readonly OnsetSlice[],
  options?: { ignoreExistingFingerings?: boolean }
): Promise<FingeringPrior> {
  const bundle = await buildNativeOnnxPriorBundle(onsetSlices, options);
  if (!bundle) throw new Error("原生 ONNX 指法引擎不可用");
  return createRemotePriorFromResponse(bundle.payloads, bundle.response);
}

export async function fetchStructuredRemotePrior(
  onsetSlices: readonly OnsetSlice[],
  options?: {
    ignoreExistingFingerings?: boolean;
    baseUrl?: string;
    fetchFn?: typeof fetch;
  }
): Promise<FingeringPrior> {
  const ignore = Boolean(options?.ignoreExistingFingerings);
  const payloads: EncodedHandPayload[] = [];
  const rh = encodeHandPayload(onsetSlices, "RH", ignore);
  const lh = encodeHandPayload(onsetSlices, "LH", ignore);
  if (rh) payloads.push(rh);
  if (lh) payloads.push(lh);

  if (payloads.length === 0) {
    return createRemotePriorFromResponse([], { hands: {} });
  }

  const base = normalizeBaseUrl(options?.baseUrl);
  const cacheKey = buildRequestKey(base, payloads);
  const cached = priorCache.get(cacheKey);
  if (cached) return cached;

  // Native Android shell: run the bundled ONNX ensemble on-device instead of HTTP.
  if (!options?.fetchFn && !options?.baseUrl && isNativeOnnxAvailable()) {
    try {
      const data = (await nativeOnnxPredict(JSON.stringify({ hands: payloads.map(p => ({
        hand: p.hand,
        sec: p.sec,
        notes: p.notes,
        anchors: p.anchors,
        other_hand_notes: otherMap[p.hand],
      })) }))) as RemotePredictResponse;
      const prior = createRemotePriorFromResponse(payloads, data);
      rememberPrior(cacheKey, prior);
      return prior;
    } catch {
      // Fall through to HTTP so a dev build with a reachable FastAPI service still works.
    }
  }

  const fetcher = options?.fetchFn ?? globalThis.fetch?.bind(globalThis);
  if (!fetcher) {
    throw new Error("当前运行环境不支持网络请求本地指法服务");
  }

  const otherMap: Record<Hand, Array<[number, number, number]> | null> = {
    RH: lh ? lh.notes : null,
    LH: rh ? rh.notes : null,
  };

  const body = {
    hands: payloads.map(p => ({
      hand: p.hand,
      sec: p.sec,
      notes: p.notes,
      anchors: p.anchors,
      other_hand_notes: otherMap[p.hand],
    })),
  };

  const res = await fetcher(`${base}/predict`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`高精度指法服务不可用 (${res.status})${detail ? `: ${detail}` : ""}`);
  }
  const data = (await res.json()) as RemotePredictResponse;
  const prior = createRemotePriorFromResponse(payloads, data);
  rememberPrior(cacheKey, prior);
  return prior;
}
