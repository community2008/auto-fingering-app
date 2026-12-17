// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  LOCAL_LIBRARY_EVENT,
  deleteLocalScore,
  getLocalScore,
  listLocalScores,
  saveLocalScore,
} from "../src/library/localScoreStore";
import { ScoreWelcome } from "../src/components/ScoreWelcome";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function fakeFile(name: string, text: string): File {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

const XML = "<score-partwise><work><work-title>测试曲</work-title></work></score-partwise>";

afterEach(async () => {
  const existing = await listLocalScores();
  await Promise.all(existing.map((item) => deleteLocalScore(item.id)));
});

describe("local score shelf", () => {
  it("saves downloaded scores, dedupes by remote id and keeps the original bytes", async () => {
    expect(await listLocalScores()).toEqual([]);
    const events: string[] = [];
    const onEvent = () => events.push("changed");
    window.addEventListener(LOCAL_LIBRARY_EVENT, onEvent);

    const first = await saveLocalScore({
      remoteId: "aaaaaaaaaaaaaaaa",
      title: "天空之城",
      composer: "久石让",
      section: "human",
      category: "acg",
      source: "online",
      file: fakeFile("castles.musicxml", XML),
      savedAt: 1000,
    });
    expect(first.id).toBe("online:aaaaaaaaaaaaaaaa");
    expect(first.format).toBe("musicxml");
    expect(first.size).toBe(new TextEncoder().encode(XML).byteLength);
    expect(events).toEqual(["changed"]);

    // Re-downloading the same online score updates the entry instead of duplicating it.
    const second = await saveLocalScore({
      remoteId: "aaaaaaaaaaaaaaaa",
      title: "天空之城（更新）",
      composer: "久石让",
      section: "human",
      category: "acg",
      source: "online",
      file: fakeFile("castles-v2.musicxml", XML),
      savedAt: 2000,
    });
    expect(second.id).toBe(first.id);
    const listed = await listLocalScores();
    expect(listed).toHaveLength(1);
    expect(listed[0].title).toBe("天空之城（更新）");
    expect(listed[0].fileName).toBe("castles-v2.musicxml");

    const record = await getLocalScore("online:aaaaaaaaaaaaaaaa");
    expect(record).toBeDefined();
    expect(new TextDecoder().decode(record!.bytes)).toBe(XML);

    await deleteLocalScore("online:aaaaaaaaaaaaaaaa");
    expect(await listLocalScores()).toEqual([]);
    expect(await getLocalScore("online:aaaaaaaaaaaaaaaa")).toBeUndefined();
    window.removeEventListener(LOCAL_LIBRARY_EVENT, onEvent);
  });

  it("keeps mxl downloads as compressed scores and sorts newest first", async () => {
    const mxl = await saveLocalScore({
      remoteId: "bbbbbbbbbbbbbbbb",
      title: "哈农",
      source: "online",
      file: fakeFile("hanon.mxl", "PK\u0003\u0004"),
      savedAt: 500,
    });
    const local = await saveLocalScore({
      title: "本机曲谱",
      source: "import",
      file: fakeFile("mine.musicxml", XML),
      savedAt: 1500,
    });
    expect(mxl.format).toBe("mxl");
    expect(local.id.startsWith("local:")).toBe(true);
    const listed = await listLocalScores();
    expect(listed.map((item) => item.id)).toEqual([local.id, mxl.id]);
  });
});

describe("welcome local score shelf UI", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;

  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  it("lists downloaded scores and wires open / export / remove actions", () => {
    const onOpenLocalScore = vi.fn();
    const onExportLocalScore = vi.fn();
    const onDeleteLocalScore = vi.fn();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(ScoreWelcome, {
          optionsId: "opts",
          status: "就绪",
          error: null,
          onBrowse: () => undefined,
          onUpload: () => undefined,
          onExample: () => undefined,
          onOpenStudy: () => undefined,
          localScores: [
            {
              id: "online:aaaaaaaaaaaaaaaa",
              remoteId: "aaaaaaaaaaaaaaaa",
              title: "天空之城",
              composer: "久石让",
              fileName: "castles.musicxml",
              format: "musicxml",
              size: 2048,
              section: "human",
              category: "acg",
              source: "online",
              savedAt: 1000,
            },
          ],
          onOpenLocalScore,
          onExportLocalScore,
          onDeleteLocalScore,
        }),
      );
    });

    const heading = [...container.querySelectorAll("h2")].find((node) => node.textContent?.includes("我的乐谱"));
    expect(heading).toBeTruthy();
    expect(container.textContent).toContain("天空之城");
    expect(container.textContent).toContain("久石让 · 乐谱 · ACG");

    const buttons = [...container.querySelectorAll("button")];
    act(() => {
      (buttons.find((b) => b.getAttribute("aria-label") === "打开 天空之城") as HTMLButtonElement).click();
    });
    expect(onOpenLocalScore).toHaveBeenCalledWith("online:aaaaaaaaaaaaaaaa");

    act(() => {
      (buttons.find((b) => b.getAttribute("aria-label") === "导出 天空之城") as HTMLButtonElement).click();
    });
    expect(onExportLocalScore).toHaveBeenCalledWith("online:aaaaaaaaaaaaaaaa");

    act(() => {
      (buttons.find((b) => b.getAttribute("aria-label") === "移除 天空之城") as HTMLButtonElement).click();
    });
    expect(onDeleteLocalScore).toHaveBeenCalledWith("online:aaaaaaaaaaaaaaaa");
  });
});
