// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ScoreViewer,
  buildSystemRowBands,
  findMeasureIndexAtScoreSec,
  type ScoreRendererHandle,
} from "../src/components/ScoreViewer";
import type { MeasureGeometry } from "../src/components/MarginRiskGutter";
import type { ScoreDocument } from "../src/domain/types";
import type { PlaybackFrame } from "../src/audio/playbackEngine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GEOMETRY: MeasureGeometry[] = [
  { measureIndex: 0, systemIndex: 0, top: 40, height: 100, left: 0, width: 200 },
  { measureIndex: 1, systemIndex: 0, top: 40, height: 100, left: 200, width: 200 },
  { measureIndex: 2, systemIndex: 1, top: 200, height: 140, left: 0, width: 200 },
  { measureIndex: 3, systemIndex: 1, top: 200, height: 140, left: 200, width: 200 },
];

function makeScoreDoc(): ScoreDocument {
  return {
    title: "t",
    xmlDoc: null as unknown as Document,
    xmlDeclaration: "",
    noteElementsByUid: new Map(),
    noteEvents: [],
    onsetSlices: [],
    isSingleStaff: false,
    defaultSingleStaffHand: "RH",
    measureCount: 4,
    ticksPerQuarter: 480,
    tempoPoints: [],
    timeSignaturePoints: [],
    measureTimelines: [0, 1, 2, 3].map((i) => ({
      measureIndex: i,
      startTick: i * 480,
      endTick: (i + 1) * 480,
      startSec: i,
      endSec: i + 1,
      timeBeats: 4,
      timeBeatType: 4,
      isPickup: false,
    })),
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function makeRenderer(): ScoreRendererHandle {
  return {
    render: vi.fn(async () => ({ measureCount: 4, measureGeometry: GEOMETRY })),
    highlightMeasure: vi.fn(),
    markAnchoredNotes: vi.fn(),
    scrollToMeasure: vi.fn(),
    dispose: vi.fn(),
  };
}

describe("single-system viewport", () => {
  it("groups measure geometry into system rows and finds the playing measure", () => {
    const bands = buildSystemRowBands(GEOMETRY);
    expect(bands).toHaveLength(2);
    expect(bands[0]).toMatchObject({ top: 40, height: 100, measureIndices: [0, 1] });
    expect(bands[1]).toMatchObject({ top: 200, height: 140, measureIndices: [2, 3] });
    // no systemIndex: measures sharing a top row still group together
    const withoutSystem = buildSystemRowBands(
      GEOMETRY.map(({ systemIndex: _systemIndex, ...rest }) => rest),
    );
    expect(withoutSystem.map((b) => b.measureIndices)).toEqual([[0, 1], [2, 3]]);
    // Engraved annotation ink extents (e.g. fingerings above the staff) extend
    // the row band so digits are never cut by the single-row clip window.
    const inked = buildSystemRowBands([
      { ...GEOMETRY[0], inkTop: 22, inkBottom: 158 },
      { ...GEOMETRY[1], inkTop: 22, inkBottom: 158 },
      { ...GEOMETRY[2], inkTop: 180, inkBottom: 366 },
      { ...GEOMETRY[3], inkTop: 180, inkBottom: 366 },
    ]);
    expect(inked[0]).toMatchObject({ top: 22, height: 136 });
    expect(inked[1]).toMatchObject({ top: 180, height: 186 });
    expect(findMeasureIndexAtScoreSec(makeScoreDoc().measureTimelines, 0.2)).toBe(0);
    expect(findMeasureIndexAtScoreSec(makeScoreDoc().measureTimelines, 2.3)).toBe(2);
    expect(findMeasureIndexAtScoreSec([], 2.3)).toBeNull();
  });

  it("shows one system row at a time and advances with playback and the line buttons", async () => {
    const renderer = makeRenderer();
    const onSelectMeasure = vi.fn();
    const scoreDoc = makeScoreDoc();
    const frameAt = (scoreSec: number): PlaybackFrame => ({
      scoreSec,
      totalDurationSec: 4,
      state: "playing",
    });
    const element = (selectedMeasureIndex: number, playbackFrame: PlaybackFrame | null) =>
      createElement(ScoreViewer, {
        xmlString: "<score-partwise/>",
        scoreDoc,
        noteEvents: [],
        measureRisks: [],
        anchoredNotes: [],
        selectedMeasureIndex,
        playbackFrame,
        layoutMode: "page",
        singleSystemView: true,
        onSelectMeasure,
        rendererFactory: () => renderer,
      });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(element(0, null));
      await Promise.resolve();
      await Promise.resolve();
    });

    const scroller = container.querySelector('[data-testid="score-scroll-container"]') as HTMLDivElement;
    const surface = container.querySelector('[data-testid="osmd-canvas-surface"]') as HTMLDivElement;
    // The viewport fills the score card instead of hugging one narrow strip.
    expect(scroller.style.height).toBe("");
    expect(scroller.className).toContain("flex-1");
    expect(surface.style.clipPath).toContain("inset(28px");
    expect(surface.style.clipPath).toContain("152px");
    expect(scroller.scrollTop).toBe(28); // fallback top-align: system 0 top 40 - padding 12
    expect(container.querySelector('[data-testid="score-system-indicator"]')?.textContent).toBe("1/2");

    // Manual next-line button selects the first measure of system 2.
    const nextBtn = container.querySelector('[data-testid="score-next-system-btn"]') as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
      await Promise.resolve();
    });
    expect(onSelectMeasure).toHaveBeenCalledWith(2);

    await act(async () => {
      root!.render(element(2, null));
      await Promise.resolve();
    });
    expect(surface.style.clipPath).toContain("inset(188px");
    expect(surface.style.clipPath).toContain("352px");
    expect(scroller.scrollTop).toBe(188); // system 1 top 200 - padding 12
    expect(container.querySelector('[data-testid="score-system-indicator"]')?.textContent).toBe("2/2");

    // Playback time inside measure 1 jumps back to system 1; entering measure 2
    // (system 2) after the first line ends snaps forward again.
    await act(async () => {
      root!.render(element(2, frameAt(1.5)));
      await Promise.resolve();
    });
    expect(scroller.scrollTop).toBe(28);
    expect(surface.style.clipPath).toContain("inset(28px");
    expect(surface.style.clipPath).toContain("152px");
    await act(async () => {
      root!.render(element(2, frameAt(2.5)));
      await Promise.resolve();
    });
    expect(scroller.scrollTop).toBe(188);
    expect(surface.style.clipPath).toContain("inset(188px");
    expect(surface.style.clipPath).toContain("352px");
    expect(renderer.scrollToMeasure).not.toHaveBeenCalled();
  });

  it("lists only the active row's measure buttons, positioned on the score surface grid", async () => {
    const renderer = makeRenderer();
    const onSelectMeasure = vi.fn();
    const scoreDoc = makeScoreDoc();
    const risks = [0, 1, 2, 3].map((measureIndex) => ({
      measureIndex,
      highestSeverity: "none" as const,
      warningCount: 0,
      firstWarningSliceId: null,
      firstSliceId: null,
      labels: [],
    }));
    const element = (selectedMeasureIndex: number) =>
      createElement(ScoreViewer, {
        xmlString: "<score-partwise/>",
        scoreDoc,
        noteEvents: [],
        measureRisks: risks,
        anchoredNotes: [],
        selectedMeasureIndex,
        layoutMode: "page",
        singleSystemView: true,
        onSelectMeasure,
        rendererFactory: () => renderer,
      });
    const measureButtons = () =>
      Array.from(
        container!.querySelectorAll<HTMLButtonElement>(
          "[data-testid='margin-risk-gutter'] [data-measure-index]",
        ),
      );

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(element(0));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Row 1 (measures 0,1): row 2 measures would overlap these same x offsets.
    let buttons = measureButtons();
    expect(buttons.map((b) => b.dataset.measureIndex)).toEqual(["0", "1"]);
    expect(buttons[0].style.left).toBe("0px");
    expect(buttons[0].style.width).toBe("198px");
    expect(buttons[1].style.left).toBe("200px");
    // The gutter wrapper has no horizontal padding, so its coordinate origin
    // matches the OSMD surface (both cards share the same border inset).
    expect(
      container.querySelector('[data-testid="single-system-gutter"]')?.className,
    ).toContain("px-0");

    await act(async () => {
      root!.render(element(2));
      await Promise.resolve();
    });
    buttons = measureButtons();
    expect(buttons.map((b) => b.dataset.measureIndex)).toEqual(["2", "3"]);
    expect(buttons[0].style.left).toBe("0px");
    expect(buttons[1].style.left).toBe("200px");
  });
});
