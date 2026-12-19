import { Capacitor, registerPlugin } from "@capacitor/core";
import {
  DEFAULT_PIANO_TIMBRE,
  isValidPianoTimbreId,
  type AudioEngineStatus,
  type PianoAudioDeps,
  type PianoAudioEngine,
  type PianoTimbreId,
  type TriggerNoteParams,
} from "./pianoAudio";
import type { MetronomeAudio } from "./metronome";

interface NativePianoAudioPrepareResult {
  ready: boolean;
  engine?: string;
  error?: string;
  sampleCount?: number;
  clickCount?: number;
}

interface NativeScheduledNote {
  midi: number;
  atTimeSec: number;
  durationMs: number;
  velocity: number;
}

interface NativeScheduledClick {
  atTimeSec: number;
  accent: boolean;
  volume: number;
}

interface NativePianoAudioBridge {
  prepare(): Promise<NativePianoAudioPrepareResult>;
  getPlaybackTime(): Promise<{ timeSec: number; sampleRate?: number }>;
  /** One Capacitor call for a whole look-ahead tick; avoids per-note bridge traffic. */
  scheduleEvents(events: {
    notes: NativeScheduledNote[];
    clicks: NativeScheduledClick[];
  }): Promise<void>;
  stopAll(): Promise<void>;
  cancelPendingClicks(): Promise<void>;
  stopClicks(): Promise<void>;
}

let nativeBridge: NativePianoAudioBridge | null = null;

function getNativeBridge(): NativePianoAudioBridge | null {
  if (nativeBridge) return nativeBridge;
  try {
    if (!Capacitor.isNativePlatform()) return null;
    if (!Capacitor.isPluginAvailable("PianoAudio")) return null;
    nativeBridge = registerPlugin<NativePianoAudioBridge>("PianoAudio");
    return nativeBridge;
  } catch {
    return null;
  }
}

/** Android 安装包内是否存在独立的原生 PianoAudio 后端。 */
export function isNativePianoAudioAvailable(): boolean {
  return getNativeBridge() !== null;
}

/**
 * 原生后端不创建 AudioContext：用 AudioTrack 播放头时钟替代 Web Audio 的
 * `AudioContext.currentTime`。混音线程会提前写入约 80 ms 数据，所以不能直接
 * 用 performance.now() 当可视时钟，否则快照与真正听到的声音会错位。
 */
type NativeAudioClock = AudioContext & { setBase(timeSec: number): void };

function createNativeClock(): NativeAudioClock {
  let basePerfMs = performance.now();
  let baseTimeSec = 0;
  const nowSec = () => Math.max(0, baseTimeSec + (performance.now() - basePerfMs) / 1000);
  const clock = {
    /** 对齐到原生 AudioTrack 播放头；返回后由 performance.now() 向后外推。 */
    setBase(timeSec: number) {
      if (!Number.isFinite(timeSec)) return;
      baseTimeSec = Math.max(0, timeSec);
      basePerfMs = performance.now();
    },
    get currentTime() {
      return nowSec();
    },
    get state() {
      return "running";
    },
    get sampleRate() {
      return 48000;
    },
    getOutputTimestamp() {
      return { contextTime: nowSec(), performanceTime: performance.now() };
    },
    resume() {
      return Promise.resolve();
    },
    suspend() {
      return Promise.resolve();
    },
    close() {
      return Promise.resolve();
    },
  };
  return clock as unknown as NativeAudioClock;
}

function clampMetronomeVolume(value: number): number {
  if (!Number.isFinite(value)) return 0.7;
  return Math.min(1, Math.max(0, Math.round(value * 100) / 100));
}

function fireAndForget(call: Promise<void>): void {
  void call.catch(() => {
    // 原生桥在销毁或异常时会 reject，单次调用失败不应阻塞练习流程。
  });
}

/**
 * Android 原生钢琴后端：单 AudioTrack PCM 混音器（采样级调度 + 原生节拍器）。
 * 与 Web Audio 后端实现同一个 PianoAudioEngine 接口；不加载 smplr、不创建 AudioContext。
 */
export function createNativePianoAudioEngine(deps?: PianoAudioDeps): PianoAudioEngine {
  const bridge = getNativeBridge();
  if (!bridge) throw new Error("当前环境没有原生音频后端");

  let status: AudioEngineStatus = "idle";
  let currentTimbre: PianoTimbreId =
    deps?.timbre && isValidPianoTimbreId(deps.timbre) ? deps.timbre : DEFAULT_PIANO_TIMBRE;
  let preparePromise: Promise<"samples" | "synth"> | null = null;
  let disposed = false;
  const clock = createNativeClock();

  // triggerNote/triggerClick calls happen in a synchronous scheduling loop.
  // Coalesce them into one microtask-sized native call instead of creating one
  // Capacitor callback per note: a fast score otherwise floods the JS bridge
  // right in front of the highlighted keyboard render.
  const pendingNotes: NativeScheduledNote[] = [];
  const pendingClicks: NativeScheduledClick[] = [];
  let flushQueued = false;
  const flushScheduledEvents = () => {
    flushQueued = false;
    if (disposed || status !== "samples") {
      pendingNotes.length = 0;
      pendingClicks.length = 0;
      return;
    }
    if (pendingNotes.length === 0 && pendingClicks.length === 0) return;
    const notes = pendingNotes.splice(0);
    const clicks = pendingClicks.splice(0);
    try {
      fireAndForget(bridge.scheduleEvents({ notes, clicks }));
    } catch {
      // A bridge failure is handled by the normal Web Audio fallback path on next prepare().
    }
  };
  const queueScheduleFlush = () => {
    if (flushQueued) return;
    flushQueued = true;
    if (typeof queueMicrotask === "function") {
      queueMicrotask(flushScheduledEvents);
    } else {
      void Promise.resolve().then(flushScheduledEvents);
    }
  };

  const setStatus = (next: AudioEngineStatus) => {
    if (status === next) return;
    status = next;
    deps?.onStatusChange?.(next);
  };

  const prepare = async (): Promise<"samples" | "synth"> => {
    if (status === "samples") return "samples";
    if (preparePromise) return preparePromise;
    setStatus("loading");
    preparePromise = bridge
      .prepare()
      .then(async (result) => {
        if (!result?.ready) {
          throw new Error(result?.error || "原生音频采样尚未就绪");
        }
        if (disposed) throw new Error("音频引擎已销毁");
        const playbackTime = await bridge.getPlaybackTime();
        const timeSec = Number(playbackTime?.timeSec);
        if (!Number.isFinite(timeSec) || timeSec < 0) {
          throw new Error("原生音频播放时钟不可用");
        }
        clock.setBase(timeSec);
        setStatus("samples");
        return "samples" as const;
      })
      .catch((error: unknown) => {
        pendingNotes.length = 0;
        pendingClicks.length = 0;
        preparePromise = null;
        setStatus("idle");
        throw error;
      });
    return preparePromise;
  };

  const metronome = (): MetronomeAudio => {
    let volume = 0.7;
    return {
      getVolume: () => volume,
      setVolume(nextVolume: number) {
        volume = clampMetronomeVolume(nextVolume);
      },
      triggerClick({ time, isAccent }) {
        const atTimeSec = Math.max(clock.currentTime, Number.isFinite(time) ? time : clock.currentTime);
        pendingClicks.push({ atTimeSec, accent: isAccent, volume });
        queueScheduleFlush();
      },
      cancelPending() {
        pendingClicks.length = 0;
        fireAndForget(bridge.cancelPendingClicks());
      },
      stopAll() {
        pendingClicks.length = 0;
        fireAndForget(bridge.stopClicks());
      },
    };
  };

  return {
    getStatus: () => status,
    getTimbre: () => currentTimbre,
    setTimbre(nextTimbre: PianoTimbreId) {
      const next = isValidPianoTimbreId(nextTimbre) ? nextTimbre : DEFAULT_PIANO_TIMBRE;
      if (next !== "grand-splendid") {
        throw new Error("原生音频后端仅支持内置三角钢琴采样");
      }
      if (currentTimbre === next) {
        return status === "idle" ? null : prepare();
      }
      currentTimbre = next;
      preparePromise = null;
      disposed = false;
      setStatus("idle");
      return null;
    },
    getAudioContext: () => clock,
    prepare,
    triggerNote(params: TriggerNoteParams) {
      if (disposed || status !== "samples") return;
      const now = clock.currentTime;
      const targetTime = Number.isFinite(params.time) ? params.time : now;
      const rawDelay = targetTime - now;
      // 与 Web 后端保持一致：已明显过期的音不再补发；轻微过去的边界音按时发出。
      if (rawDelay < -0.25) return;
      const durationMs = Math.max(0.05, params.duration) * 1000;
      const velocity = Math.min(127, Math.max(1, Math.round(params.velocity ?? 88)));
      pendingNotes.push({
        midi: params.midi,
        atTimeSec: Math.max(0, targetTime),
        durationMs,
        velocity,
      });
      queueScheduleFlush();
    },
    stopAll() {
      pendingNotes.length = 0;
      fireAndForget(bridge.stopAll());
    },
    createMetronome: metronome,
    dispose() {
      disposed = true;
      pendingNotes.length = 0;
      pendingClicks.length = 0;
      fireAndForget(bridge.stopAll());
      fireAndForget(bridge.stopClicks());
    },
  };
}
