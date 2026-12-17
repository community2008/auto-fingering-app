/**
 * Shared master output bus for every sound source in the app (sampled piano,
 * synth fallback, metronome, example player). Routing everything through one
 * gain stage + limiter prevents summed chords from clipping at the hardware
 * destination (the main source of distorted / crackling playback).
 *
 * One bus is created per AudioContext and cached for its lifetime.
 */
export interface AudioBus {
  /** Instruments connect here instead of `ctx.destination`. */
  input: AudioNode;
  /** Master headroom gain (null when running on a minimal/mock context). */
  master: GainNode | null;
  /** Output limiter (null when DynamicsCompressor is unavailable). */
  limiter: DynamicsCompressorNode | null;
}

export const AUDIO_BUS_HEADROOM = 0.78;

const LIMITER_SETTINGS = {
  threshold: -10,
  knee: 6,
  ratio: 12,
  attack: 0.003,
  release: 0.18,
} as const;

const buses = new WeakMap<AudioContext, AudioBus>();

function createBus(ctx: AudioContext): AudioBus {
  const maybeCtx = ctx as AudioContext & {
    createDynamicsCompressor?: () => DynamicsCompressorNode;
  };
  // Minimal audio contexts (older WebViews, unit-test stubs) may only expose
  // a subset of the node factories. Fall back to direct output instead of
  // failing playback.
  if (typeof ctx.createGain !== "function" || typeof maybeCtx.createDynamicsCompressor !== "function") {
    return { input: ctx.destination, master: null, limiter: null };
  }
  try {
    const master = ctx.createGain();
    master.gain.value = AUDIO_BUS_HEADROOM;
    const limiter = maybeCtx.createDynamicsCompressor();
    const params = limiter as unknown as {
      threshold?: AudioParam;
      knee?: AudioParam;
      ratio?: AudioParam;
      attack?: AudioParam;
      release?: AudioParam;
    };
    if (params.threshold) params.threshold.value = LIMITER_SETTINGS.threshold;
    if (params.knee) params.knee.value = LIMITER_SETTINGS.knee;
    if (params.ratio) params.ratio.value = LIMITER_SETTINGS.ratio;
    if (params.attack) params.attack.value = LIMITER_SETTINGS.attack;
    if (params.release) params.release.value = LIMITER_SETTINGS.release;
    master.connect(limiter);
    limiter.connect(ctx.destination);
    return { input: master, master, limiter };
  } catch {
    return { input: ctx.destination, master: null, limiter: null };
  }
}

export function getAudioBus(ctx: AudioContext): AudioBus {
  const existing = buses.get(ctx);
  if (existing) return existing;
  const bus = createBus(ctx);
  buses.set(ctx, bus);
  return bus;
}
