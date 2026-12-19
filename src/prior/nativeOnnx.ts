import { Capacitor, registerPlugin } from "@capacitor/core";
import { isNativeApp } from "../platform";

/**
 * JS bridge for the on-device ONNX fingering ensemble.
 *
 * The native side (FingeringOnnxPlugin / MainActivity#onCreate) starts loading
 * the four v2.9 models from assets/models/fingering-v2 as soon as the app
 * process starts, so `prepare()` usually resolves immediately.
 */
export interface OnnxEngineStatus {
  ready: boolean;
  loading: boolean;
  error: string;
  version: string;
  backend: string;
  modelCount: number;
  totalBytes?: number;
  loadedAtMs?: number;
}

const FALLBACK_STATUS: OnnxEngineStatus = {
  ready: false,
  loading: false,
  error: "当前环境没有原生 ONNX 引擎",
  version: "",
  backend: "",
  modelCount: 0,
};

interface FingeringOnnxNative {
  prepare(): Promise<OnnxEngineStatus>;
  status(): Promise<OnnxEngineStatus>;
  predict(options: { request: string }): Promise<{ result: string }>;
}

let cachedPlugin: FingeringOnnxNative | null = null;
let unavailable = false;

function nativePlugin(): FingeringOnnxNative | null {
  if (cachedPlugin) return cachedPlugin;
  if (unavailable || !isNativeApp()) return null;
  try {
    if (typeof Capacitor.isPluginAvailable === "function" && !Capacitor.isPluginAvailable("FingeringOnnx")) {
      unavailable = true;
      return null;
    }
    cachedPlugin = registerPlugin<FingeringOnnxNative>("FingeringOnnx");
    return cachedPlugin;
  } catch {
    unavailable = true;
    return null;
  }
}

/** True when the Android WebView shell exposes the bundled ONNX Runtime backend. */
export function isNativeOnnxAvailable(): boolean {
  return nativePlugin() !== null;
}

export async function prepareNativeOnnx(): Promise<OnnxEngineStatus> {
  const p = nativePlugin();
  if (!p) return { ...FALLBACK_STATUS };
  try {
    return await p.prepare();
  } catch (err) {
    return {
      ...FALLBACK_STATUS,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function nativeOnnxStatus(): Promise<OnnxEngineStatus> {
  const p = nativePlugin();
  if (!p) return { ...FALLBACK_STATUS };
  try {
    return await p.status();
  } catch (err) {
    return {
      ...FALLBACK_STATUS,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Run one prediction request (same JSON body as POST /predict) on-device. */
export async function nativeOnnxPredict(requestJson: string): Promise<unknown> {
  const p = nativePlugin();
  if (!p) throw new Error("当前环境没有原生 ONNX 引擎");
  const res = await p.predict({ request: requestJson });
  return JSON.parse(res.result);
}

/** Test seam: reset the cached bridge (used by unit tests). */
export function __resetNativeOnnxBridgeForTests(): void {
  cachedPlugin = null;
  unavailable = false;
}
