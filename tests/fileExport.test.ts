// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nativeMocks = vi.hoisted(() => ({
  writeFile: vi.fn(),
  getUri: vi.fn(),
  share: vi.fn(),
}));

vi.mock("@capacitor/filesystem", () => ({
  Directory: { Cache: "CACHE" },
  Filesystem: {
    writeFile: nativeMocks.writeFile,
    getUri: nativeMocks.getUri,
  },
}));

vi.mock("@capacitor/share", () => ({
  Share: { share: nativeMocks.share },
}));

import { bytesToBase64, exportFile, sanitizeExportFileName } from "../src/library/fileExport";

const XML = "<score-partwise/>";

beforeEach(() => {
  nativeMocks.writeFile.mockReset().mockResolvedValue({ uri: "file:///cache/exports/a.musicxml" });
  nativeMocks.getUri.mockReset().mockResolvedValue({ uri: "file:///cache/exports/a.musicxml" });
  nativeMocks.share.mockReset().mockResolvedValue({});
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).androidBridge;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("exportFile", () => {
  it("sanitizes file names and encodes bytes as base64", () => {
    const sanitized = sanitizeExportFileName('a/b:c*?"<>|.musicxml');
    expect(sanitized).toMatch(/^[^\\/:*?"<>|]+$/);
    expect(sanitized.endsWith(".musicxml")).toBe(true);
    expect(sanitizeExportFileName("   ")).toBe("score.musicxml");
    expect(bytesToBase64(new TextEncoder().encode("AB"))).toBe("QUI=");
  });

  it("uses an anchor download in the browser", async () => {
    const createObjectURL = vi.fn(() => "blob:export");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
    const clicks: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this);
    });

    const outcome = await exportFile({
      fileName: "天空之城-fingered.musicxml",
      mimeType: "application/vnd.recordare.musicxml+xml;charset=utf-8",
      bytes: new TextEncoder().encode(XML),
    });

    expect(outcome).toBe("downloaded");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveLength(1);
    expect(clicks[0].download).toBe("天空之城-fingered.musicxml");
    expect(clicks[0].href).toBe("blob:export");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:export");
  });

  it("writes to the app cache and opens the Android share sheet in the packaged app", async () => {
    (window as unknown as Record<string, unknown>).androidBridge = {};
    const bytes = new TextEncoder().encode(XML);

    const outcome = await exportFile({
      fileName: "我的乐谱-fingered.musicxml",
      mimeType: "application/vnd.recordare.musicxml+xml;charset=utf-8",
      bytes,
    });

    expect(outcome).toBe("shared");
    expect(nativeMocks.writeFile).toHaveBeenCalledWith({
      path: "exports/我的乐谱-fingered.musicxml",
      data: bytesToBase64(bytes),
      directory: "CACHE",
      recursive: true,
    });
    expect(nativeMocks.getUri).toHaveBeenCalledWith({
      path: "exports/我的乐谱-fingered.musicxml",
      directory: "CACHE",
    });
    expect(nativeMocks.share).toHaveBeenCalledWith({
      title: "我的乐谱-fingered.musicxml",
      dialogTitle: "导出乐谱",
      files: ["file:///cache/exports/a.musicxml"],
    });
  });
});
