// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ScoreLibraryDialog } from "../src/components/ScoreLibraryDialog";
import {
  buildFacets,
  filterAndSortScores,
  type LibraryListResponse,
  type LibraryScore,
} from "../shared/scoreLibrary";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

const SCORES: LibraryScore[] = [
  {
    id: "aaaaaaaaaaaaaaaa",
    title: "天空之城",
    composer: "久石让",
    section: "human",
    category: "acg",
    tags: ["动漫"],
    fileName: "castles.musicxml",
    format: "musicxml",
    size: 2048,
    uploader: { login: "alice", avatarUrl: "" },
    createdAt: "2026-12-17T10:00:00.000Z",
  },
  {
    id: "bbbbbbbbbbbbbbbb",
    title: "AI 编配哈农练习",
    composer: "",
    section: "ai",
    category: "etude",
    tags: ["初级"],
    fileName: "hanon.musicxml",
    format: "musicxml",
    size: 4096,
    uploader: { login: "bob", avatarUrl: "" },
    createdAt: "2026-12-16T10:00:00.000Z",
  },
];

function installFetch(user = true) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === "/api/auth/me") {
      return {
        ok: true,
        json: async () => ({
          user: user ? { id: 1, login: "alice", name: "Alice", avatarUrl: "" } : null,
          authEnabled: true,
        }),
      };
    }
    if (url.startsWith("/api/scores")) {
      const params = new URL(url, "https://example.test").searchParams;
      const section = params.get("section");
      const category = params.get("category");
      const q = params.get("q") ?? "";
      const filtered = filterAndSortScores(SCORES, {
        section: section === "ai" || section === "human" ? section : null,
        category: category === "acg" || category === "etude" ? category : null,
        q,
      });
      const body: LibraryListResponse = {
        version: 2,
        items: filtered,
        total: filtered.length,
        limit: 60,
        offset: 0,
        facets: buildFacets(SCORES),
      };
      return { ok: true, json: async () => body };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

async function flush(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(user = true) {
  const calls = installFetch(user);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(ScoreLibraryDialog, {
        open: true,
        onClose: () => undefined,
        onOpenScore: () => undefined,
      }),
    );
  });
  await flush();
  return { container: container!, calls: calls.calls };
}

function clickButton(el: HTMLElement, text: string) {
  const button = Array.from(el.querySelectorAll<HTMLButtonElement>("button")).find((item) =>
    item.textContent?.includes(text),
  );
  expect(button, `button ${text}`).toBeDefined();
  act(() => button!.click());
}

describe("ScoreLibraryDialog", () => {
  it("shows the two top-level sections and their subcategories, then filters via the API", async () => {
    const { container: el, calls } = await mount();
    const tabs = Array.from(el.querySelectorAll<HTMLButtonElement>(".library-tabs button"));
    expect(tabs.map((tab) => tab.textContent)).toEqual(["乐谱1", "AI 乐谱1"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    const categories = Array.from(el.querySelectorAll<HTMLButtonElement>(".library-categories button")).map(
      (button) => button.textContent,
    );
    expect(categories).toEqual(["全部", "ACG1", "练习曲0", "古典0", "流行0", "其他0"]);
    expect(el.querySelectorAll(".library-card-body strong")).toHaveLength(1);
    expect(el.querySelector(".library-card-body strong")?.textContent).toBe("天空之城");

    clickButton(el, "AI 乐谱");
    await flush();
    expect(calls.some((url) => url.includes("section=ai"))).toBe(true);
    const aiTitles = Array.from(el.querySelectorAll(".library-card-body strong")).map((n) => n.textContent);
    expect(aiTitles).toEqual(["AI 编配哈农练习"]);
    expect(el.querySelector(".library-categories button")?.textContent).toBe("全部");

    clickButton(el, "练习曲");
    await flush();
    expect(calls.some((url) => url.includes("section=ai") && url.includes("category=etude"))).toBe(true);
    expect(el.querySelectorAll(".library-card")).toHaveLength(1);

    clickButton(el, "ACG");
    await flush();
    expect(el.textContent).toContain("ACG 暂时还没有曲谱");
  });

  it("debounces search input and queries the library with the typed keyword", async () => {
    const { container: el, calls } = await mount();
    const input = el.querySelector<HTMLInputElement>(".library-search input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "久石让");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(320);
    expect(calls.some((url) => url.includes("q=" + encodeURIComponent("久石让")))).toBe(true);
    expect(el.querySelectorAll(".library-card-body strong")).toHaveLength(1);
  });

  it("shows a GitHub login action for guests and an upload entry for the signed-in owner", async () => {
    const guest = await mount(false);
    const loginButton = Array.from(guest.container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("使用 GitHub 登录"),
    );
    expect(loginButton).toBeDefined();
    expect(loginButton!.disabled).toBe(false);
    expect(Array.from(guest.container.querySelectorAll("button")).some((b) => b.textContent?.includes("登录后上传"))).toBe(true);
    expect(guest.container.querySelector(".library-delete")).toBeNull();
    act(() => root!.unmount());
    root = null;
    guest.container.remove();

    const owner = await mount(true);
    expect(owner.container.querySelector(".library-user-name")?.textContent).toBe("Alice");
    expect(
      Array.from(owner.container.querySelectorAll("button")).some((button) =>
        button.textContent?.trim() === "上传曲谱",
      ),
    ).toBe(true);
    // Alice owns the "天空之城" card but not Bob's score; the visible human section shows her delete button.
    expect(owner.container.querySelector(".library-delete")).not.toBeNull();

    // The picker must accept every file: Android's document picker hides .musicxml/.mxl when accept is set.
    const uploadToggle = owner.container.querySelector<HTMLButtonElement>(".library-upload-toggle")!;
    act(() => uploadToggle.click());
    await flush();
    const fileInput = owner.container.querySelector<HTMLInputElement>(`.library-file-picker input[type="file"]`);
    expect(fileInput).not.toBeNull();
    expect(fileInput!.getAttribute("accept")).toBeNull();
  });
});
