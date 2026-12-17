// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { getAudioBus, AUDIO_BUS_HEADROOM } from "../src/audio/audioBus";
import { createPianoAudioEngine } from "../src/audio/pianoAudio";
import { createPlaybackEngine } from "../src/audio/playbackEngine";
import { parseMusicXml } from "../src/musicxml/parser";

function param(initial = 0) {
  return { value: initial } as AudioParam;
}

function createMasterContext(initialTime = 0) {
  const masterGain = {
    gain: param(1),
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const compressor = {
    threshold: param(0),
    knee: param(0),
    ratio: param(1),
    attack: param(0),
    release: param(0),
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const ctx = {
    currentTime: initialTime,
    state: "running",
    destination: {} as AudioDestinationNode,
    resume: vi.fn(async () => {}),
    createGain: vi.fn(() => masterGain),
    createDynamicsCompressor: vi.fn(() => compressor),
  };
  return { ctx: ctx as unknown as AudioContext, raw: ctx, masterGain, compressor };
}

function createNodeOnlyContext(initialTime = 0) {
  const oscillators: Array<{ stop: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }> = [];
  const gains: Array<{
    gain: {
      value: number;
      setValueAtTime: ReturnType<typeof vi.fn>;
      linearRampToValueAtTime: ReturnType<typeof vi.fn>;
      exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
      cancelScheduledValues: ReturnType<typeof vi.fn>;
    };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const filters: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const makeGain = () => {
    const g = {
      gain: {
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    gains.push(g);
    return g;
  };
  const ctx = {
    currentTime: initialTime,
    state: "running",
    destination: {} as AudioDestinationNode,
    resume: vi.fn(async () => {}),
    createGain: vi.fn(() => makeGain()),
    createOscillator: vi.fn(() => {
      const osc = {
        type: "sine",
        frequency: { setValueAtTime: vi.fn() },
        start: vi.fn(),
        stop: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      oscillators.push(osc);
      return osc;
    }),
    createBiquadFilter: vi.fn(() => {
      const filter = {
        type: "lowpass",
        frequency: { setValueAtTime: vi.fn() },
        Q: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      filters.push(filter);
      return filter;
    }),
  };
  return { ctx: ctx as unknown as AudioContext, raw: ctx, oscillators, gains, filters };
}

describe("shared master audio bus", () => {
  it("routes every source through headroom gain and a limiter, cached per context", () => {
    const { ctx, raw, masterGain, compressor } = createMasterContext();
    const bus = getAudioBus(ctx);
    expect(bus.input).toBe(masterGain);
    expect(bus.master).toBe(masterGain);
    expect(bus.limiter).toBe(compressor);
    expect(masterGain.gain.value).toBe(AUDIO_BUS_HEADROOM);
    expect(masterGain.connect).toHaveBeenCalledWith(compressor);
    expect(compressor.connect).toHaveBeenCalledWith(raw.destination);
    expect(compressor.threshold.value).toBe(-10);
    expect(compressor.ratio.value).toBe(12);
    expect(compressor.attack.value).toBe(0.003);
    expect(getAudioBus(ctx)).toBe(bus);
    expect(raw.createGain).toHaveBeenCalledTimes(1);
  });

  it("falls back to the raw destination on minimal contexts without a compressor", () => {
    const { ctx, raw } = createNodeOnlyContext();
    const bus = getAudioBus(ctx);
    expect(bus.input).toBe(raw.destination);
    expect(bus.master).toBeNull();
    expect(bus.limiter).toBeNull();
    expect(raw.createGain).not.toHaveBeenCalled();
  });
});

describe("audio backend hardening", () => {
  it("clamps late sample onsets, preserves future times and keeps grand velocities in the loaded layers", async () => {
    const ctx = {
      currentTime: 5,
      state: "running",
      destination: {} as AudioDestinationNode,
      resume: vi.fn(async () => {}),
    } as unknown as AudioContext;
    const start = vi.fn(() => () => undefined);
    const engine = createPianoAudioEngine({
      getAudioContext: () => ctx,
      loadSmplrPiano: async () => ({ load: Promise.resolve(), start, stop: vi.fn() }),
    });
    await engine.prepare();

    engine.triggerNote({ midi: 60, time: 1, duration: 0.5, velocity: 40 });
    expect(start).toHaveBeenLastCalledWith({
      note: 60,
      time: 5.001,
      duration: 0.5,
      velocity: 40,
    });

    engine.triggerNote({ midi: 61, time: 5.2, duration: 0.5, velocity: 140 });
    expect(start).toHaveBeenLastCalledWith({
      note: 61,
      time: 5.2,
      duration: 0.5,
      velocity: 127,
    });

    engine.triggerNote({ midi: 60, time: 5.1, duration: 0.5, velocity: 110 });
    expect(start).toHaveBeenLastCalledWith({
      note: 60,
      time: 5.1,
      duration: 0.5,
      velocity: 110,
    });

    // Loop-boundary times (slightly in the past) are kept intact.
    engine.triggerNote({ midi: 62, time: 4.9, duration: 0.5, velocity: 96 });
    expect(start).toHaveBeenLastCalledWith({
      note: 62,
      time: 4.9,
      duration: 0.5,
      velocity: 96,
    });
  });

  it("caps synth fallback polyphony and disposes finished voices", async () => {
    const { ctx, raw, oscillators } = createNodeOnlyContext(0);
    const engine = createPianoAudioEngine({
      getAudioContext: () => ctx,
      loadSmplrPiano: async () => {
        throw new Error("offline");
      },
    });
    expect(await engine.prepare()).toBe("synth");

    for (let index = 0; index < 40; index += 1) {
      engine.triggerNote({ midi: 48 + (index % 24), time: 0, duration: 5 });
    }
    // 40 notes × 3 partials = 120 scheduled stops, plus extra stops from stolen voices.
    const stopCalls = oscillators.reduce((sum, osc) => sum + osc.stop.mock.calls.length, 0);
    expect(oscillators.length).toBe(120);
    expect(stopCalls).toBeGreaterThan(120);
    expect(raw.createGain).toHaveBeenCalled();
  });

  it("clamps notes that fall far behind after a main-thread stall instead of scheduling them in the past", async () => {
    let currentTime = 0;
    const ctx = {
      get currentTime() {
        return currentTime;
      },
      state: "running",
      destination: {} as AudioDestinationNode,
    } as unknown as AudioContext;
    const triggered: Array<{ midi: number; time: number; duration: number }> = [];
    const audioEngine = {
      getStatus: () => "samples" as const,
      getTimbre: () => "grand-splendid" as const,
      setTimbre: vi.fn(() => null),
      getAudioContext: () => ctx,
      prepare: vi.fn(async () => "samples" as const),
      triggerNote: vi.fn((params: { midi: number; time: number; duration: number }) => {
        triggered.push(params);
      }),
      stopAll: vi.fn(),
      dispose: vi.fn(),
    };
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const engine = createPlaybackEngine({
      audioEngine,
      requestAnimationFrame: (cb) => {
        const id = nextId++;
        rafCallbacks.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafCallbacks.delete(id);
      },
      scheduleAheadRealSec: 1.0,
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <direction><sound tempo="120"/></direction>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>`;
    const doc = parseMusicXml(xml, { DOMParser: window.DOMParser });
    await engine.play(doc);
    expect(triggered.map((n) => n.midi)).toEqual([60, 62, 64]);

    // Simulate a long stall; the remaining F4 (score 1.5s) is now far behind.
    currentTime = 5;
    for (const [, cb] of Array.from(rafCallbacks.entries())) cb(5000);
    expect(triggered).toHaveLength(4);
    expect(triggered[3].midi).toBe(65);
    expect(triggered[3].time).toBeCloseTo(5.001, 5);

    engine.dispose();
  });
});
