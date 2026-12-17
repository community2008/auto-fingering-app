import { getAudioBus } from "./audioBus";

export type AudioEngineStatus = "idle" | "loading" | "samples" | "synth";

export type PianoTimbreId =
  | "ep-fluid-ep1"
  | "ep-musyng-ep1"
  | "ep-fluid-ep2"
  | "ep-cp80"
  | "ep-wurlitzer"
  | "ep-tx81z"
  | "grand-splendid";

export interface PianoTimbrePreset {
  id: PianoTimbreId;
  label: string;
  shortLabel: string;
  kind: "electric" | "acoustic";
  source: "soundfont" | "electric-piano" | "splendid-grand";
  kit?: "FluidR3_GM" | "MusyngKite";
  instrument?: string;
}

export const DEFAULT_PIANO_TIMBRE: PianoTimbreId = "grand-splendid";

export const PIANO_TIMBRE_PRESETS: readonly PianoTimbrePreset[] = [
  {
    id: "grand-splendid",
    label: "原声三角钢琴 (Splendid Grand)",
    shortLabel: "Splendid 三角钢",
    kind: "acoustic",
    source: "splendid-grand",
  },
  {
    id: "ep-fluid-ep1",
    label: "电钢琴 1 · Rhodes (FluidR3_GM)",
    shortLabel: "FluidR3 电钢 1",
    kind: "electric",
    source: "soundfont",
    kit: "FluidR3_GM",
    instrument: "electric_piano_1",
  },
  {
    id: "ep-musyng-ep1",
    label: "电钢琴 1 · Rhodes (MusyngKite)",
    shortLabel: "MusyngKite 电钢 1",
    kind: "electric",
    source: "soundfont",
    kit: "MusyngKite",
    instrument: "electric_piano_1",
  },
  {
    id: "ep-fluid-ep2",
    label: "电钢琴 2 · FM / 合唱电钢 (FluidR3_GM)",
    shortLabel: "FluidR3 电钢 2",
    kind: "electric",
    source: "soundfont",
    kit: "FluidR3_GM",
    instrument: "electric_piano_2",
  },
  {
    id: "ep-cp80",
    label: "Yamaha CP-80 舞台电钢 (SFZ 采样)",
    shortLabel: "Yamaha CP-80",
    kind: "electric",
    source: "electric-piano",
    instrument: "CP80",
  },
  {
    id: "ep-wurlitzer",
    label: "Wurlitzer EP200 复古电钢 (SFZ 采样)",
    shortLabel: "Wurlitzer EP200",
    kind: "electric",
    source: "electric-piano",
    instrument: "WurlitzerEP200",
  },
  {
    id: "ep-tx81z",
    label: "Yamaha TX81Z FM 电钢 (SFZ 采样)",
    shortLabel: "Yamaha TX81Z",
    kind: "electric",
    source: "electric-piano",
    instrument: "TX81Z",
  },
] as const;

export function isValidPianoTimbreId(value: unknown): value is PianoTimbreId {
  return typeof value === "string" && PIANO_TIMBRE_PRESETS.some((p) => p.id === value);
}

export function getPianoTimbrePreset(id: PianoTimbreId): PianoTimbrePreset {
  return PIANO_TIMBRE_PRESETS.find((p) => p.id === id) ?? PIANO_TIMBRE_PRESETS[0];
}

export interface TriggerNoteParams {
  midi: number;
  time: number;
  duration: number;
  velocity?: number;
}

export interface SmplrPianoLike {
  load?: Promise<unknown>;
  ready?: Promise<unknown>;
  scheduler?: { stop?: () => void };
  start(event: { note: number; time?: number; duration?: number; velocity?: number }): unknown;
  stop(target?: unknown): void;
  disconnect?(): void;
}

export interface PianoAudioEngine {
  getStatus(): AudioEngineStatus;
  getTimbre(): PianoTimbreId;
  setTimbre(timbre: PianoTimbreId): Promise<"samples" | "synth"> | null;
  getAudioContext(): AudioContext;
  prepare(): Promise<"samples" | "synth">;
  triggerNote(params: TriggerNoteParams): void;
  stopAll(): void;
  dispose(): void;
}

export interface PianoAudioDeps {
  timbre?: PianoTimbreId;
  getAudioContext?: () => AudioContext;
  loadSmplrPiano?: (ctx: AudioContext, timbre: PianoTimbreId) => Promise<SmplrPianoLike>;
  onStatusChange?: (status: AudioEngineStatus) => void;
}

const LIGHTWEIGHT_PIANO_NOTES = [24, 36, 48, 60, 72, 84, 96];
/**
 * The bundled Splendid Grand preset has five velocity layers. Playback and
 * on-screen/MIDI notes use 85-127, so only those two layers are decoded
 * (14 files instead of 35), which cuts startup latency and memory pressure.
 */
const SPLENDID_VELOCITY_RANGE: [number, number] = [85, 127];
const MAX_SMPLR_VOICES = 64;
// smplr default dispatch window is only 200ms, polled every 50ms. A 650ms
// window lets notes be committed to Web Audio well before they sound, so a
// busy JS thread (React renders, OSC/score updates) cannot delay attacks.
const SMPLR_SCHEDULER_LOOKAHEAD_MS = 650;
const SMPLR_SCHEDULER_INTERVAL_MS = 25;
// AB-loop wraps restart slightly in the past relative to the tick; keep those
// musical boundary times intact and only correct genuinely late notes.
const LATE_NOTE_TOLERANCE_SEC = 0.25;
export const SAMPLE_LOAD_TIMEOUT_MS = 20_000;

/**
 * Local bundled Splendid Grand samples. When present (native APK / offline
 * build) the piano loads entirely from the app bundle so audio quality does
 * not depend on reaching the GitHub Pages CDN — which is slow or blocked on
 * many Android networks. The same URL works on the static web build as long as
 * the `public/samples` folder is published with the site.
 */
export const LOCAL_SAMPLE_BASE_URL = "samples/splendid-grand";

/** Whether to prefer local bundled samples. Can be overridden via env in builds. */
export function localSamplesEnabled(): boolean {
  if (typeof import.meta !== "undefined") {
    const flag = (import.meta as unknown as { env?: Record<string, string> }).env
      ?.VITE_LOCAL_PIANO_SAMPLES;
    if (flag === "0" || flag === "false") return false;
  }
  return true;
}

function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

interface ActiveSynthVoice {
  oscillators: OscillatorNode[];
  envelopeGain: GainNode;
  filter: BiquadFilterNode;
  partialGains: GainNode[];
  startTime: number;
  stopTime: number;
}

const MAX_SYNTH_VOICES = 32;

// Normalised partial mix: the old 0.72 + 0.24 + 0.10 sum could exceed 1.0
// per voice once several keys were held, clipping before the master bus.
const HARMONICS: Array<{ ratio: number; type: OscillatorType; level: number }> = [
  { ratio: 1, type: "triangle", level: 0.6 },
  { ratio: 2, type: "sine", level: 0.22 },
  { ratio: 3, type: "sine", level: 0.09 },
];

/**
 * Pure Web Audio API harmonic-envelope piano synthesizer used as a zero-dependency
 * offline fallback when sample loading fails or is unavailable.
 */
function createSynthPiano(ctx: AudioContext) {
  const activeVoices = new Set<ActiveSynthVoice>();
  const output = getAudioBus(ctx).input;

  const disposeVoiceNodes = (voice: ActiveSynthVoice) => {
    for (const node of [voice.envelopeGain, voice.filter, ...voice.partialGains]) {
      try {
        node.disconnect?.();
      } catch {
        // ignore mock or already disconnected nodes
      }
    }
  };

  const pruneFinishedVoices = (now: number) => {
    for (const voice of activeVoices) {
      if (voice.stopTime <= now) {
        activeVoices.delete(voice);
        disposeVoiceNodes(voice);
      }
    }
  };

  // Cap polyphony so long pedal-like sustains cannot grow an unbounded node graph.
  const stealOldestVoice = (now: number) => {
    let oldest: ActiveSynthVoice | null = null;
    for (const voice of activeVoices) {
      if (!oldest || voice.startTime < oldest.startTime) oldest = voice;
    }
    if (!oldest) return;
    activeVoices.delete(oldest);
    try {
      const gain = oldest.envelopeGain.gain;
      gain.cancelScheduledValues(now);
      const current = Math.max(0.0001, Number(gain.value) || 0.0001);
      gain.setValueAtTime(current, now);
      gain.linearRampToValueAtTime(0.0001, now + 0.012);
    } catch {
      // ignore mock nodes
    }
    for (const osc of oldest.oscillators) {
      try {
        osc.stop(now + 0.016);
      } catch {
        // ignore already stopped oscillators
      }
    }
  };

  return {
    triggerNote({ midi, time, duration, velocity = 88 }: TriggerNoteParams) {
      const now = ctx.currentTime;
      // A note that arrives long after its onset (main-thread stall) must still
      // begin slightly ahead of currentTime; scheduling far in the past clicks.
      const startTime =
        Number.isFinite(time) && time >= now - LATE_NOTE_TOLERANCE_SEC
          ? Math.max(0, time)
          : now + 0.001;
      pruneFinishedVoices(now);
      if (activeVoices.size >= MAX_SYNTH_VOICES) stealOldestVoice(now);

      const freq = midiToFrequency(midi);
      const safeDuration = Math.max(0.06, duration);
      const releaseSec = Math.min(0.35, Math.max(0.14, safeDuration * 0.35));
      const releaseStart = startTime + safeDuration;
      const stopTime = releaseStart + releaseSec;
      const peakGain = Math.min(0.22, Math.max(0.02, (velocity / 127) * 0.18));

      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(Math.min(7200, Math.max(900, freq * 6)), startTime);
      filter.Q.value = 0.7;

      const envGain = ctx.createGain();
      envGain.gain.setValueAtTime(0.0001, startTime);
      envGain.gain.linearRampToValueAtTime(peakGain, startTime + 0.008);
      envGain.gain.exponentialRampToValueAtTime(
        Math.max(0.0005, peakGain * 0.38),
        startTime + Math.min(safeDuration, 0.18)
      );
      envGain.gain.setValueAtTime(Math.max(0.0005, peakGain * 0.38), releaseStart);
      envGain.gain.exponentialRampToValueAtTime(0.0001, stopTime);

      filter.connect(envGain);
      envGain.connect(output);

      const oscillators: OscillatorNode[] = [];
      const partialGains: GainNode[] = [];
      for (const h of HARMONICS) {
        const osc = ctx.createOscillator();
        osc.type = h.type;
        osc.frequency.setValueAtTime(freq * h.ratio, startTime);

        const partialGain = ctx.createGain();
        partialGain.gain.setValueAtTime(h.level, startTime);
        osc.connect(partialGain);
        partialGain.connect(filter);

        osc.start(startTime);
        osc.stop(stopTime + 0.01);
        oscillators.push(osc);
        partialGains.push(partialGain);
      }

      const voice: ActiveSynthVoice = {
        oscillators,
        envelopeGain: envGain,
        filter,
        partialGains,
        startTime,
        stopTime: stopTime + 0.02,
      };
      activeVoices.add(voice);
    },

    stopAll() {
      const now = ctx.currentTime;
      for (const voice of activeVoices) {
        try {
          voice.envelopeGain.gain.cancelScheduledValues(now);
          voice.envelopeGain.gain.setValueAtTime(0.0001, now);
        } catch {
          // ignore mocked or closed audio nodes
        }
        try {
          voice.envelopeGain.disconnect?.();
        } catch {
          // ignore mocked or closed audio nodes
        }
        for (const osc of voice.oscillators) {
          try {
            osc.stop(now + 0.01);
          } catch {
            // ignore already stopped oscillator
          }
        }
      }
      activeVoices.clear();
    },
  };
}

type SmplrStorage = import("smplr").Storage;

let sharedSmplrStorage: SmplrStorage | null = null;

async function getSmplrStorage(): Promise<SmplrStorage> {
  if (sharedSmplrStorage) return sharedSmplrStorage;
  const { CacheStorage, HttpStorage } = await import("smplr");
  if (typeof window !== "undefined" && "caches" in window) {
    try {
      sharedSmplrStorage = new CacheStorage("auto-fingering-smplr");
      return sharedSmplrStorage;
    } catch {
      sharedSmplrStorage = HttpStorage;
      return sharedSmplrStorage;
    }
  }
  sharedSmplrStorage = HttpStorage;
  return sharedSmplrStorage;
}

export async function defaultLoadSmplrPiano(
  ctx: AudioContext,
  timbre: PianoTimbreId = DEFAULT_PIANO_TIMBRE
): Promise<SmplrPianoLike> {
  const preset = getPianoTimbrePreset(timbre);
  const usesLocalSamples = preset.source === "splendid-grand" && localSamplesEnabled();
  // Local bundled samples work offline; only require a connection when the
  // selected timbre must be fetched from the CDN.
  if (!usesLocalSamples && typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error("Browser is offline.");
  }

  const [storage, smplr] = await Promise.all([getSmplrStorage(), import("smplr")]);
  const bus = getAudioBus(ctx);
  const scheduler = smplr.Scheduler(ctx, {
    lookaheadMs: SMPLR_SCHEDULER_LOOKAHEAD_MS,
    intervalMs: SMPLR_SCHEDULER_INTERVAL_MS,
  });
  // Spread via a variable so smplr's extra routing/voice options stay type-safe.
  const outputOptions = { destination: bus.input, maxVoices: MAX_SMPLR_VOICES, scheduler };
  let piano: SmplrPianoLike;
  // Resolve the local sample base against the document so it works both on a
  // static site sub-path and inside the Capacitor WebView (https://localhost/).
  const localBase =
    typeof document !== "undefined"
      ? new URL(LOCAL_SAMPLE_BASE_URL, document.baseURI).toString().replace(/\/$/, "")
      : LOCAL_SAMPLE_BASE_URL;

  if (preset.source === "soundfont") {
    piano = new smplr.Soundfont(ctx, {
      ...outputOptions,
      kit: preset.kit ?? "FluidR3_GM",
      instrument: preset.instrument ?? "electric_piano_1",
      storage,
    });
  } else if (preset.source === "electric-piano") {
    piano = new smplr.ElectricPiano(ctx, {
      ...outputOptions,
      instrument: preset.instrument ?? "CP80",
      storage,
    });
  } else {
    // Prefer the bundled local samples for reliable, offline, high-quality
    // audio (especially on Android where the CDN is often unreachable).
    // Fall back to smplr's CDN base only when local samples are disabled.
    piano = new smplr.SplendidGrandPiano(ctx, {
      ...outputOptions,
      baseUrl: localSamplesEnabled() ? localBase : undefined,
      notesToLoad: {
        notes: LIGHTWEIGHT_PIANO_NOTES,
        velocityRange: SPLENDID_VELOCITY_RANGE,
        fallback: "nearest",
      },
      decayTime: 0.4,
      storage,
    });
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      piano.ready ?? piano.load ?? Promise.resolve(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error("Sample load timeout")),
          SAMPLE_LOAD_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
  return piano;
}

function createBrowserAudioContext(): AudioContext {
  const AudioCtx =
    globalThis.AudioContext ??
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error("Web Audio API AudioContext is unavailable in this environment.");
  }
  return new AudioCtx();
}

/**
 * Creates a lazy-loading piano audio engine that defers all sample fetching until
 * `prepare()` is invoked and seamlessly falls back to a built-in Web Audio harmonic
 * synthesizer if sample loading fails or the browser is offline.
 */
export function createPianoAudioEngine(deps?: PianoAudioDeps): PianoAudioEngine {
  let status: AudioEngineStatus = "idle";
  let currentTimbre: PianoTimbreId =
    deps?.timbre && isValidPianoTimbreId(deps.timbre) ? deps.timbre : DEFAULT_PIANO_TIMBRE;
  let audioCtx: AudioContext | null = null;
  let smplrPiano: SmplrPianoLike | null = null;
  let synthPiano: ReturnType<typeof createSynthPiano> | null = null;
  let preparePromise: Promise<"samples" | "synth"> | null = null;
  let loadToken = 0;

  interface TrackedSmplrStop {
    stop: () => void;
    endTime: number;
  }
  const activeSmplrStops = new Set<TrackedSmplrStop>();

  const pruneSmplrStops = (now: number) => {
    for (const entry of activeSmplrStops) {
      if (entry.endTime <= now) {
        activeSmplrStops.delete(entry);
      }
    }
  };

  const stopSmplrVoices = () => {
    // smplr.stop() only stops already-dispatched voices and leaves future notes queued in scheduler
    smplrPiano?.scheduler?.stop?.();
    for (const entry of activeSmplrStops) {
      try {
        entry.stop();
      } catch {
        // ignore already stopped or disposed note handle
      }
    }
    activeSmplrStops.clear();
    smplrPiano?.stop();
  };

  const disposeSmplrInstance = () => {
    stopSmplrVoices();
    try {
      smplrPiano?.disconnect?.();
    } catch {
      // ignore disconnect failures on mocked or closed instances
    }
    smplrPiano = null;
  };

  const setStatus = (next: AudioEngineStatus) => {
    if (status !== next) {
      status = next;
      deps?.onStatusChange?.(next);
    }
  };

  const ensureAudioContext = (): AudioContext => {
    if (!audioCtx) {
      audioCtx = deps?.getAudioContext ? deps.getAudioContext() : createBrowserAudioContext();
    }
    return audioCtx;
  };

  const ensureSynth = (): ReturnType<typeof createSynthPiano> => {
    if (!synthPiano) {
      synthPiano = createSynthPiano(ensureAudioContext());
    }
    return synthPiano;
  };

  const resumeContextIfNeeded = async (ctx: AudioContext): Promise<void> => {
    const ctxState = ctx.state as string;
    if ((ctxState === "suspended" || ctxState === "interrupted") && typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch {
        // proceed even if resume is restricted in tests or autoplay-blocked environments
      }
    }
  };

  const prepare = async (): Promise<"samples" | "synth"> => {
    if (status === "samples" && smplrPiano) {
      await resumeContextIfNeeded(ensureAudioContext());
      return "samples";
    }
    if (status === "synth") {
      await resumeContextIfNeeded(ensureAudioContext());
      return "synth";
    }
    if (preparePromise) return preparePromise;

    const myToken = ++loadToken;
    const targetTimbre = currentTimbre;
    // A denied AudioContext can become available on a subsequent user gesture.
    // Only share the loading promise once context creation has succeeded.
    const ctx = ensureAudioContext();

    preparePromise = (async () => {
      await resumeContextIfNeeded(ctx);
      if (myToken !== loadToken) {
        return status === "samples" ? "samples" : "synth";
      }
      setStatus("loading");
      try {
        const loader = deps?.loadSmplrPiano ?? defaultLoadSmplrPiano;
        const piano = await loader(ctx, targetTimbre);
        if (myToken !== loadToken) {
          piano.disconnect?.();
          return status === "samples" ? "samples" : "synth";
        }
        if (piano.ready) {
          await piano.ready;
        } else if (piano.load) {
          await piano.load;
        }
        if (myToken !== loadToken) {
          piano.disconnect?.();
          return status === "samples" ? "samples" : "synth";
        }
        smplrPiano = piano;
        setStatus("samples");
        return "samples" as const;
      } catch {
        if (myToken !== loadToken) {
          return status === "samples" ? "samples" : "synth";
        }
        smplrPiano = null;
        ensureSynth();
        setStatus("synth");
        return "synth" as const;
      }
    })();

    return preparePromise;
  };

  return {
    getStatus: () => status,
    getTimbre: () => currentTimbre,

    setTimbre(timbre: PianoTimbreId) {
      const nextTimbre = isValidPianoTimbreId(timbre) ? timbre : DEFAULT_PIANO_TIMBRE;
      if (currentTimbre === nextTimbre && status !== "synth") {
        return status === "idle" ? null : prepare();
      }
      const shouldReload = status !== "idle";
      currentTimbre = nextTimbre;
      loadToken += 1;
      preparePromise = null;
      disposeSmplrInstance();
      synthPiano?.stopAll();

      if (!shouldReload) {
        return null;
      }
      status = "idle";
      return prepare();
    },

    getAudioContext: () => ensureAudioContext(),

    prepare,

    triggerNote(params: TriggerNoteParams) {
      if (status === "samples" && smplrPiano) {
        const ctx = ensureAudioContext();
        const now = ctx.currentTime;
        pruneSmplrStops(now);
        const safeDuration = Math.max(0.05, params.duration);
        // Never hand smplr an onset that is already in the past: clamping keeps
        // the release envelope valid and avoids bursty catch-up attacks.
        const scheduledTime =
          Number.isFinite(params.time) && params.time >= now - LATE_NOTE_TOLERANCE_SEC
            ? params.time
            : now + 0.001;
        const rawVelocity = Math.round(params.velocity ?? 88);
        // Keep soft dynamics intact (the sampler resolves missing layers by
        // nearest loaded velocity); only guard against out-of-range values.
        const velocity = Math.min(127, Math.max(1, rawVelocity));
        const stopHandle = smplrPiano.start({
          note: params.midi,
          time: scheduledTime,
          duration: safeDuration,
          velocity,
        });
        if (typeof stopHandle === "function") {
          activeSmplrStops.add({
            stop: stopHandle as () => void,
            endTime: Math.max(now, scheduledTime) + safeDuration + 1.0,
          });
        }
        return;
      }
      ensureSynth().triggerNote(params);
    },

    stopAll() {
      stopSmplrVoices();
      synthPiano?.stopAll();
    },

    dispose() {
      loadToken += 1;
      preparePromise = null;
      disposeSmplrInstance();
      synthPiano?.stopAll();
      synthPiano = null;
    },
  };
}
