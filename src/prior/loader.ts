import {
  createLumikeyPrior,
  EXPECTED_WEIGHT_BIN_BYTES,
  parseLumikeyWeightBinary,
} from "./lumikeyTransformer";
import { createTemporalPrior, TEMPORAL_MODEL_BYTES } from "./temporal";
import { createSequencePrior, SEQUENCE_MODEL_BYTES } from "./sequence";
import { createDynamicPrior } from "./dynamicPrior";
import { isBundledPriorDisabled, type BundledModelMode, type FingeringPrior } from "./types";
export { isBundledPriorDisabled } from "./types";

export interface PriorLoadProgress {
  loadedBytes: number;
  totalBytes: number;
}

export interface LoadLumikeyPriorOptions {
  /**
   * Custom base URL (e.g. `"https://example.com/models"` or `"/models"`).
   * Expects `lumikey-prior-left.bin` and `lumikey-prior-right.bin` under this base path.
   */
  baseUrl?: string;
  /** Optional custom `fetch` implementation for tests. */
  fetchFn?: typeof fetch;
  /** Progress callback receiving `{ loadedBytes, totalBytes }`. */
  onProgress?: (progress: PriorLoadProgress) => void;
}

interface Entry {
  baseUrl: string;
  loading: Promise<FingeringPrior>;
  prior?: FingeringPrior;
}

// The optional custom URL belongs only to the legacy two-file model.
const entries = new Map<BundledModelMode, Entry>();
const localModels = {
  sequence: { file: "sequence-v1.bin", bytes: SEQUENCE_MODEL_BYTES, create: createSequencePrior },
  temporal: { file: "temporal-v1.bin", bytes: TEMPORAL_MODEL_BYTES, create: createTemporalPrior },
};
function baseFor(mode: BundledModelMode, url?: string) {
  return (mode === "model-assist" && url?.trim() || "/models").replace(/\/+$/, "");
}

let dynamicPrior: FingeringPrior | null = null;
function getDynamicPrior(): FingeringPrior {
  if (!dynamicPrior) dynamicPrior = createDynamicPrior();
  return dynamicPrior;
}

export function getCachedPrior(mode: BundledModelMode, url?: string): FingeringPrior | null {
  if (mode === "dynamic") return getDynamicPrior();
  const entry = entries.get(mode);
  return entry?.baseUrl === baseFor(mode, url) ? entry.prior ?? null : null;
}

export function clearCachedLumikeyPrior(): void {
  entries.delete("model-assist");
}

async function fetchBinaryWithProgress(
  url: string,
  fetchFn: typeof fetch,
  expectedBytes: number,
  onChunk: (bytesDelta: number) => void
): Promise<Uint8Array> {
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch model weights (${url}): HTTP ${res.status}`);
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const bytes = new Uint8Array(expectedBytes);
    let totalLen = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (totalLen + value.byteLength > expectedBytes) {
          void reader.cancel().catch(() => undefined);
          throw new Error("指法模型文件过大，请检查权重地址");
        }
        bytes.set(value, totalLen);
        totalLen += value.byteLength;
        onChunk(value.byteLength);
      }
    }
    if (totalLen !== expectedBytes) throw new Error("指法模型文件长度错误，请检查权重地址");
    return bytes;
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength !== expectedBytes) throw new Error("指法模型文件长度错误，请检查权重地址");
  onChunk(buf.byteLength);
  return buf;
}

export async function loadPrior(
  mode: BundledModelMode,
  options?: LoadLumikeyPriorOptions,
): Promise<FingeringPrior> {
  // The dynamic backend is pure TypeScript: no downloaded weights, no service.
  if (mode === "dynamic") {
    options?.onProgress?.({ loadedBytes: 1, totalBytes: 1 });
    return getDynamicPrior();
  }
  if (isBundledPriorDisabled() && (mode !== "model-assist" || !options?.baseUrl?.trim())) {
    throw new Error("当前构建已关闭内置指法模型");
  }
  const baseUrl = baseFor(mode, options?.baseUrl);
  const local = mode === "model-assist" ? undefined : localModels[mode];
  const totalBytes = local?.bytes ?? EXPECTED_WEIGHT_BIN_BYTES * 2;
  const current = entries.get(mode);
  if (current?.baseUrl === baseUrl) {
    const model = await current.loading;
    options?.onProgress?.({ loadedBytes: totalBytes, totalBytes });
    return model;
  }

  const fetchFn = options?.fetchFn ?? globalThis.fetch?.bind(globalThis);
  if (!fetchFn) throw new Error("当前浏览器无法加载指法模型");
  let loadedBytes = 0;
  const fileBytes = local?.bytes ?? EXPECTED_WEIGHT_BIN_BYTES;
  const read = (file: string) => fetchBinaryWithProgress(`${baseUrl}/${file}`, fetchFn, fileBytes, delta => {
    loadedBytes = Math.min(totalBytes, loadedBytes + delta);
    options?.onProgress?.({ loadedBytes, totalBytes });
  });

  const loading = local
    ? read(local.file).then(local.create)
    : Promise.all([read("lumikey-prior-left.bin"), read("lumikey-prior-right.bin")])
        .then(([left, right]) => createLumikeyPrior({
          left: parseLumikeyWeightBinary(left),
          right: parseLumikeyWeightBinary(right),
        }));
  const entry: Entry = { baseUrl, loading };
  entries.set(mode, entry);
  try {
    entry.prior = await loading;
    return entry.prior;
  } catch (error) {
    // A stale response must never overwrite or evict a newer model.
    if (entries.get(mode) === entry) entries.delete(mode);
    throw error;
  }
}

export function loadLumikeyPrior(options?: LoadLumikeyPriorOptions) {
  return loadPrior("model-assist", options);
}
