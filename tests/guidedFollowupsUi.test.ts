// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import type { ScoreRendererHandle } from "../src/components/ScoreViewer";
import type { MIDIAccessLike, MIDIInputLike, MIDIMessageEventLike } from "../src/midi/webMidi";
import { createInMemoryStorage } from "../src/persistence/inMemoryStorage";
import { localResolveFingering } from "../src/solver/localResolve";
import { solveFingering } from "../src/solver/solveFingering";
import { useGuidedSessionStore } from "../src/store/useGuidedSessionStore";
import type { WorkerRequest, WorkerResponse } from "../src/workers/protocol";
import { createSolverClient, type WorkerLike } from "../src/workers/solverClient";

import { disableCountInForSpec } from "./legacyCountIn";
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLElement | null = null;

function mount(element: ReturnType<typeof createElement>): HTMLElement {
  mountedContainer = document.createElement("div");
  document.body.appendChild(mountedContainer);
  disableCountInForSpec();
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(element);
  });
  return mountedContainer;
}

beforeEach(() => {
  try {
    window.sessionStorage.clear();
    window.localStorage.clear();
  } catch {
    // ignore
  }
});

afterEach(() => {
  vi.useRealTimers();
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
});

function inProcessSolverFactory() {
  return () => {
    const fakeWorker: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(rawMsg: unknown) {
        const msg = rawMsg as WorkerRequest;
        if (msg.type === "load-prior") {
          queueMicrotask(() => {
            fakeWorker.onmessage?.({
              data: { requestId: msg.requestId, type: "prior-ready", ok: true, priorReady: true },
            } as MessageEvent<WorkerResponse>);
          });
          return;
        }
        const result =
          msg.type === "local-resolve"
            ? localResolveFingering(msg)
            : solveFingering(msg.onsetSlices, msg.profile, {
                ignoreExistingFingerings: msg.ignoreExistingFingerings,
              });
        queueMicrotask(() => {
          fakeWorker.onmessage?.({
            data: { requestId: msg.requestId, ok: true, result } satisfies WorkerResponse,
          } as MessageEvent<WorkerResponse>);
        });
      },
      terminate() {},
    };
    return createSolverClient(() => fakeWorker);
  };
}

function createFakeAudioDeps() {
  let audioTime = 0;
  const rafQueue: FrameRequestCallback[] = [];
  const fakeCtx = {
    get currentTime() {
      return audioTime;
    },
    state: "running",
    destination: {},
    sampleRate: 44100,
    resume: vi.fn(async () => undefined),
    createGain: vi.fn(() => ({
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
        value: 1,
      },
      connect: vi.fn(),
    })),
    createOscillator: vi.fn(() => ({
      type: "sine",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    })),
  } as unknown as AudioContext;

  const loadSmplrPiano = vi.fn(async () => ({
    start: vi.fn(),
    stop: vi.fn(),
    disconnect: vi.fn(),
  }));

  return {
    audioDeps: {
      getAudioContext: () => fakeCtx,
      loadSmplrPiano,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: vi.fn(),
    },
    advanceAudio(sec: number) {
      audioTime += sec;
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const cb of batch) cb(audioTime * 1000);
    },
  };
}

function createSimulatedMidiDeps() {
  let listener: ((event: MIDIMessageEventLike) => void) | null = null;
  const input: MIDIInputLike = {
    id: "sim-piano-1",
    name: "Simulated Digital Piano 88",
    manufacturer: "SimTech",
    state: "connected",
    get onmidimessage() {
      return listener;
    },
    set onmidimessage(fn) {
      listener = fn;
    },
  };
  const access: MIDIAccessLike = {
    inputs: {
      values: () => [input].values(),
    },
    onstatechange: null,
  };

  return {
    midiDeps: {
      requestMIDIAccess: async () => access,
    },
    sendNoteOn(midi: number, velocity: number, timeStampMs: number) {
      listener?.({ data: new Uint8Array([0x90, midi, velocity]), timeStamp: timeStampMs });
    },
    sendNoteOff(midi: number, timeStampMs: number) {
      listener?.({ data: new Uint8Array([0x80, midi, 0]), timeStamp: timeStampMs });
    },
  };
}

function makeRendererFactory(): () => ScoreRendererHandle {
  return () => ({
    async render() {
      return { measureCount: 4, measureGeometry: [] };
    },
    highlightMeasure() {},
    highlightSpotlightRange() {},
    markAnchoredNotes() {},
    syncCursor() {},
    hitTestNoteAtClientPoint: () => null,
    scrollToMeasure() {},
    dispose() {},
  });
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeFourMeasureXml(title = "Followups Piece", topStartPitch: "C" | "D" = "C"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <work><work-title>${title}</work-title></work>
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>4</divisions>
        <key><fifths>0</fifths></key>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <staves>2</staves>
        <clef number="1"><sign>G</sign><line>2</line></clef>
        <clef number="2"><sign>F</sign><line>4</line></clef>
      </attributes>
      <direction placement="above"><sound tempo="120"/></direction>
      <note><pitch><step>${topStartPitch}</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <backup><duration>16</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>16</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
    </measure>
    <measure number="2">
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <backup><duration>16</duration></backup>
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>16</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
    </measure>
    <measure number="3">
      <attributes><barline location="left"><bar-style>light-light</bar-style></barline></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <backup><duration>16</duration></backup>
      <note><pitch><step>E</step><octave>3</octave></pitch><duration>16</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
    </measure>
    <measure number="4">
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice><type>half</type><staff>1</staff></note>
      <backup><duration>16</duration></backup>
      <note><pitch><step>G</step><octave>3</octave></pitch><duration>16</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`;
}

async function uploadScoreAndSplit(
  container: HTMLElement,
  fileName: string,
  xml: string,
  enterGuided = true,
) {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const fakeFile = {
    name: fileName,
    text: async () => xml,
    arrayBuffer: async () => new TextEncoder().encode(xml).buffer,
  };
  Object.defineProperty(input, "files", { value: [fakeFile], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(120);
  });
  if (enterGuided) {
    await act(async () => {
      (container.querySelector('[data-testid="enter-guided-session-btn"]') as HTMLButtonElement).click();
    });
    const splitBtn = container.querySelector(
      '[data-testid="chunk-barline-split-2"]',
    ) as HTMLButtonElement | null;
    if (splitBtn) {
      await act(async () => {
        splitBtn.click();
      });
    }
  }
}

describe("Guided Practice Follow-ups UI & Persistence E2E", () => {
  it("loops Active Rotation Pool into Round 2+ within time-box, switches header to dynamic round label, exits to summary on 1st end click and Free Studio on 2nd, and keeps quick-triage finite", async () => {
    vi.useFakeTimers();
    let now = Date.UTC(2026, 10, 20, 10, 0, 0);
    const storage = createInMemoryStorage({ now: () => now });
    const { audioDeps, advanceAudio } = createFakeAudioDeps();
    const { midiDeps, sendNoteOn, sendNoteOff } = createSimulatedMidiDeps();

    const container = mount(
      createElement(App, {
        solverClientFactory: inProcessSolverFactory(),
        practiceStorage: storage,
        audioDeps,
        midiDeps,
        clockDeps: { nowMs: () => now, getTimezoneOffsetMin: () => 0 },
        scoreRendererFactory: makeRendererFactory(),
      }),
    );

    await uploadScoreAndSplit(container, "loop-piece.musicxml", makeFourMeasureXml("Loop Piece"));

    // Select 15 min time-box & verify clicking end in launch exits directly
    await act(async () => {
      (container.querySelector('[data-testid="guided-timebox-15"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="guided-start-session-btn"]') as HTMLButtonElement).click();
    });

    // Chunk 1: graduate Stage 0 + finish continuous bout -> Micro-Rest -> C8 -> Audiation for chunk 2
    for (const step of [[60, 48], [62], [64, 43], [65]]) {
      now += 350;
      await act(async () => {
        for (const m of step) sendNoteOn(m, 88, now);
        for (const m of step) sendNoteOff(m, now + 60);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
      advanceAudio(5.0);
      await vi.advanceTimersByTimeAsync(30);
    });
    await act(async () => {
      sendNoteOn(108, 88, now + 50);
      sendNoteOff(108, now + 90);
    });
    await act(async () => {
      sendNoteOn(108, 88, now + 150);
      sendNoteOff(108, now + 190);
    });

    // Chunk 2: graduate Stage 0 + finish continuous bout while still well within 15 min
    for (const step of [[67, 52], [69], [71, 55], [72]]) {
      now += 350;
      await act(async () => {
        for (const m of step) sendNoteOn(m, 88, now);
        for (const m of step) sendNoteOff(m, now + 60);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
      advanceAudio(5.0);
      await vi.advanceTimersByTimeAsync(30);
    });

    // Instead of entering summary after Round 1, Active Rotation Pool appends Round 2!
    await act(async () => {
      sendNoteOn(108, 88, now + 50);
      sendNoteOff(108, now + 90);
    });
    expect(container.querySelector('[data-testid="guided-phase-badge"]')?.textContent).toContain("Audiation");

    // Enter Round 2 Chunk 1 -> header displays dynamic pool round label
    await act(async () => {
      sendNoteOn(108, 88, now + 150);
      sendNoteOff(108, now + 190);
    });
    expect(container.querySelector('[data-testid="guided-active-chunk-label"]')?.textContent).toContain(
      "第 3 块 · 池第 2 轮",
    );

    // Two-step early summary exit: 1st click after completed bouts enters summary, 2nd returns to Free Studio
    expect(container.querySelector('[data-testid="guided-end-session-btn"]')?.textContent).toContain(
      "结束并小结",
    );
    await act(async () => {
      (container.querySelector('[data-testid="guided-end-session-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="guided-phase-badge"]')?.textContent).toContain("本轮小结");
    expect(container.querySelector('[data-testid="guided-end-session-btn"]')?.textContent).toContain(
      "返回自由模式",
    );
    await act(async () => {
      (container.querySelector('[data-testid="guided-end-session-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="guided-launch-strip"]')).not.toBeNull();

    // Quick Triage remains finite (finishes both chunks -> summary without looping)
    await act(async () => {
      (container.querySelector('[data-testid="enter-guided-session-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="guided-quick-triage-btn"]') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(container.querySelector('[data-testid="guided-active-chunk-label"]')?.textContent).toContain(
      "块 1/2",
    );
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
        advanceAudio(5.0);
        await vi.advanceTimersByTimeAsync(30);
      });
      await act(async () => {
        sendNoteOn(108, 88, now + 50);
        sendNoteOff(108, now + 90);
      });
      if (i === 0) {
        await act(async () => {
          sendNoteOn(108, 88, now + 150);
          sendNoteOff(108, now + 190);
        });
      }
      now += 1000;
    }
    expect(container.querySelector('[data-testid="guided-phase-badge"]')?.textContent).toContain("本轮小结");
  });

  it("exposes per-piece performanceDateKey in Settings & Launch countdown badge, tightens FSRS state, and resets cleanly when switching scores", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 10, 20, 10, 0, 0); // 2026-11-20
    const storage = createInMemoryStorage({ now: () => now });
    const { audioDeps } = createFakeAudioDeps();
    const { midiDeps } = createSimulatedMidiDeps();

    const container = mount(
      createElement(App, {
        solverClientFactory: inProcessSolverFactory(),
        practiceStorage: storage,
        audioDeps,
        midiDeps,
        clockDeps: { nowMs: () => now, getTimezoneOffsetMin: () => 0 },
        scoreRendererFactory: makeRendererFactory(),
      }),
    );

    await uploadScoreAndSplit(container, "piece-a.musicxml", makeFourMeasureXml("Piece A", "C"));

    // Open Settings -> set performanceDateKey to 2026-11-30 (10 days away -> cap 8d)
    await act(async () => {
      (container.querySelector('[data-testid="header-midi-status-btn"]') as HTMLButtonElement).click();
    });
    const dateInput = container.querySelector('[data-testid="performance-date-input"]') as HTMLInputElement;
    expect(dateInput).not.toBeNull();
    await act(async () => {
      setInputValue(dateInput, "2026-11-30");
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.querySelector('[data-testid="performance-date-status"]')?.textContent).toContain(
      "距演出还有 10 天：最大复习间隔已收紧至 8 天",
    );

    await act(async () => {
      (container.querySelector('[data-testid="practice-settings-close-btn"]') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(50);
    });

    // Launch card displays countdown badge
    expect(
      container.querySelector('[data-testid="guided-launch-performance-countdown"]')?.textContent,
    ).toContain("距演出 10 天 · 上限 8 天");
    expect(useGuidedSessionStore.getState().piecePracticeState?.performanceDateKey).toBe("2026-11-30");

    // Persisted under Piece A's WorkspacePrefs
    const prefsA = (await storage.all("workspacePrefs")).find(
      (p) => p.performanceDateKey === "2026-11-30",
    );
    expect(prefsA).toBeDefined();

    // Switch back to Free Studio & upload Piece B -> performanceDateKey resets to null (no leak!)
    await act(async () => {
      (container.querySelector('[data-testid="guided-launch-back-free-btn"]') as HTMLButtonElement).click();
    });
    await uploadScoreAndSplit(
      container,
      "piece-b.musicxml",
      makeFourMeasureXml("Piece B", "D"),
      true,
    );
    expect(useGuidedSessionStore.getState().performanceDateKey).toBeNull();
    expect(
      container.querySelector('[data-testid="guided-launch-performance-countdown"]'),
    ).toBeNull();

    // Set and clear on Piece B
    await act(async () => {
      (container.querySelector('[data-testid="header-midi-status-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      setInputValue(
        container.querySelector('[data-testid="performance-date-input"]') as HTMLInputElement,
        "2026-11-25",
      );
      await vi.advanceTimersByTimeAsync(30);
    });
    await act(async () => {
      (container.querySelector('[data-testid="performance-date-clear-btn"]') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(useGuidedSessionStore.getState().performanceDateKey).toBeNull();
    expect(container.querySelector('[data-testid="performance-date-status"]')?.textContent).toContain(
      "未设置",
    );
  });

  it("writes 0ms template takeaway to PracticeEvent, upgrades the originating eventId asynchronously after LLM resolves on a later chunk, and recalls lastCoachTakeaway in AudiationPrimingBar", async () => {
    vi.useFakeTimers();
    const storage = createInMemoryStorage();
    const { audioDeps, advanceAudio } = createFakeAudioDeps();
    const { midiDeps, sendNoteOn, sendNoteOff } = createSimulatedMidiDeps();

    let resolveLlmFetch: ((res: Response) => void) | null = null;
    const coachFetch = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveLlmFetch = resolve;
        }),
    );

    const container = mount(
      createElement(App, {
        solverClientFactory: inProcessSolverFactory(),
        practiceStorage: storage,
        audioDeps,
        midiDeps,
        coachFetch,
        clockDeps: { nowMs: () => performance.now(), getTimezoneOffsetMin: () => 0 },
        scoreRendererFactory: makeRendererFactory(),
      }),
    );

    await uploadScoreAndSplit(container, "takeaway-ui.musicxml", makeFourMeasureXml("Takeaway UI"), false);

    // Enable remote OpenAI coach (on-demand)
    await act(async () => {
      (container.querySelector('[data-testid="practice-settings-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="coach-enabled-toggle"]') as HTMLInputElement).click();
      setInputValue(
        container.querySelector('[data-testid="coach-apikey-input"]') as HTMLInputElement,
        "sk-test-takeaway",
      );
      (container.querySelector('[data-testid="practice-settings-close-btn"]') as HTMLButtonElement).click();
    });

    await act(async () => {
      (container.querySelector('[data-testid="enter-guided-session-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="chunk-barline-split-2"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="guided-start-session-btn"]') as HTMLButtonElement).click();
    });

    // Graduate Chunk 1 Stage 0 & play Chunk 1 continuous bout with real velocity > 1 notes
    for (const step of [[60, 48], [62], [64, 43], [65]]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
        const ts = performance.now();
        for (const m of step) sendNoteOn(m, 88, ts);
        for (const m of step) sendNoteOff(m, ts + 60);
      });
    }
    const bout1Start = performance.now();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    for (const [idx, step] of [
      [60, 48],
      [62],
      [64, 43],
      [65],
    ].entries()) {
      await act(async () => {
        for (const m of step) sendNoteOn(m, 88, bout1Start + idx * 900);
        for (const m of step) sendNoteOff(m, bout1Start + idx * 900 + 180);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
      advanceAudio(5.0);
      await vi.advanceTimersByTimeAsync(50);
    });

    const profiles = await storage.all("pieceProfiles");
    const pieceId = profiles[0].pieceId;
    const eventsAfterBout1 = await storage.listPracticeEvents(pieceId);
    expect(eventsAfterBout1).toHaveLength(1);
    const ev1Id = eventsAfterBout1[0].eventId;
    expect(eventsAfterBout1[0].coachTakeaway).toBeTruthy();

    // Skip Micro-Rest -> Audiation for Chunk 2; trigger remote LLM coach while on Chunk 1 feedback
    await act(async () => {
      const ts = performance.now();
      sendNoteOn(108, 88, ts);
      sendNoteOff(108, ts + 40);
    });
    await act(async () => {
      (container.querySelector('[data-testid="coach-trigger-btn"]') as HTMLButtonElement).click();
    });
    expect(coachFetch).toHaveBeenCalledTimes(1);

    // Advance immediately to Chunk 2 and complete Chunk 2 BEFORE Chunk 1's LLM fetch resolves!
    await act(async () => {
      const ts = performance.now();
      sendNoteOn(108, 88, ts);
      sendNoteOff(108, ts + 40);
    });
    for (const step of [[67, 52], [69], [71, 55], [72]]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
        const ts = performance.now();
        for (const m of step) sendNoteOn(m, 88, ts);
        for (const m of step) sendNoteOff(m, ts + 60);
      });
    }
    const bout2Start = performance.now();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    for (const [idx, step] of [
      [67, 52],
      [69],
      [71, 55],
      [72],
    ].entries()) {
      await act(async () => {
        for (const m of step) sendNoteOn(m, 88, bout2Start + idx * 900);
        for (const m of step) sendNoteOff(m, bout2Start + idx * 900 + 180);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
      advanceAudio(5.0);
      await vi.advanceTimersByTimeAsync(50);
    });

    const eventsBeforeResolve = await storage.listPracticeEvents(pieceId);
    expect(eventsBeforeResolve).toHaveLength(2);
    const ev2TakeawayBefore = eventsBeforeResolve[1].coachTakeaway;
    expect(ev2TakeawayBefore).toBeTruthy();

    // Now resolve Chunk 1's LLM fetch -> must upgrade ev1Id ONLY, never ev2!
    await act(async () => {
      resolveLlmFetch?.(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    praise: "第1-2小节声响稳定清晰。",
                    focusCues: [],
                    nextPassListeningGoal: "下一遍听见低音与高声部像水波一样平稳推进。",
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const eventsAfterResolve = await storage.listPracticeEvents(pieceId);
    expect(eventsAfterResolve.find((e) => e.eventId === ev1Id)?.coachTakeaway).toContain(
      "下一遍听见低音与高声部像水波一样平稳推进。",
    );
    expect(eventsAfterResolve[1].coachTakeaway).toBe(ev2TakeawayBefore);

    // Skip Chunk 2 Micro-Rest -> enters Round 2 Audiation for Chunk 1 -> recalls upgraded lastCoachTakeaway!
    await act(async () => {
      const ts = performance.now();
      sendNoteOn(108, 88, ts);
      sendNoteOff(108, ts + 40);
    });
    expect(container.querySelector('[data-testid="guided-phase-badge"]')?.textContent).toContain("Audiation");
    expect(
      container.querySelector('[data-testid="audiation-last-coach-takeaway"]')?.textContent,
    ).toContain("下一遍听见低音与高声部像水波一样平稳推进。");
  });
});
