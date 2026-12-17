// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeFs = vi.hoisted(() => ({
  files: new Map<string, string>(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true },
}));

vi.mock("@capacitor/filesystem", () => ({
  Directory: { Data: "DATA" },
  Encoding: { UTF8: "utf8" },
  Filesystem: {
    writeFile: vi.fn(async (options: { path: string; data: string; directory: string }) => {
      if (options.directory !== "DATA") throw new Error(`unexpected directory ${options.directory}`);
      nativeFs.files.set(options.path, options.data);
      return { uri: `file:///data/user/0/app/files/${options.path}` };
    }),
    readFile: vi.fn(async (options: { path: string; directory: string }) => {
      if (options.directory !== "DATA") throw new Error(`unexpected directory ${options.directory}`);
      const data = nativeFs.files.get(options.path);
      if (data === undefined) throw new Error("File does not exist");
      return { data };
    }),
    deleteFile: vi.fn(async (options: { path: string; directory: string }) => {
      if (!nativeFs.files.delete(options.path)) throw new Error("File does not exist");
    }),
    getUri: vi.fn(async (options: { path: string }) => ({
      uri: `file:///data/user/0/app/files/${options.path}`,
    })),
    mkdir: vi.fn(async () => undefined),
  },
}));

import {
  deleteLocalScore,
  getLocalScore,
  listLocalScores,
  NATIVE_SCORE_DIR,
  saveLocalScore,
} from "../src/library/localScoreStore";

const XML = "<score-partwise><work><work-title>内部存储</work-title></work></score-partwise>";

function fakeFile(name: string, text: string): File {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

beforeEach(() => {
  nativeFs.files.clear();
  // Nested directory referenced by tests must stay consistent with the store root.
  expect(NATIVE_SCORE_DIR).toBe("scores");
});

describe("native internal-path score shelf", () => {
  it("writes scores under the app internal data directory and round-trips bytes", async () => {
    const saved = await saveLocalScore({
      remoteId: "aaaaaaaaaaaaaaaa",
      title: "天空之城",
      composer: "久石让",
      section: "human",
      category: "acg",
      source: "online",
      file: fakeFile("castles.musicxml", XML),
      savedAt: 1000,
    });

    expect(saved.id).toBe("online:aaaaaaaaaaaaaaaa");
    expect([...nativeFs.files.keys()].sort()).toEqual([
      "scores/files/online_aaaaaaaaaaaaaaaa.bin",
      "scores/index.json",
    ]);
    const index = JSON.parse(nativeFs.files.get("scores/index.json")!);
    expect(index.items[0]).toMatchObject({
      id: saved.id,
      title: "天空之城",
      composer: "久石让",
      fileName: "castles.musicxml",
      size: new TextEncoder().encode(XML).byteLength,
      section: "human",
      category: "acg",
    });

    const record = await getLocalScore(saved.id);
    expect(record).toBeDefined();
    expect(new TextDecoder().decode(record!.bytes)).toBe(XML);
    expect(await listLocalScores()).toEqual([saved]);
  });

  it("keeps the shelf after a module reload (data lives in internal files, not memory)", async () => {
    await saveLocalScore({
      remoteId: "bbbbbbbbbbbbbbbb",
      title: "哈农",
      source: "online",
      file: fakeFile("hanon.mxl", "PK\u0003\u0004"),
      savedAt: 500,
    });

    vi.resetModules();
    const fresh = await import("../src/library/localScoreStore");
    const listed = await fresh.listLocalScores();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: "online:bbbbbbbbbbbbbbbb", title: "哈农", format: "mxl" });
    const record = await fresh.getLocalScore("online:bbbbbbbbbbbbbbbb");
    expect(new TextDecoder().decode(record!.bytes)).toBe("PK\u0003\u0004");
  });

  it("updates the same internal file on re-download and deletes file plus index entry", async () => {
    const first = await saveLocalScore({
      remoteId: "cccccccccccccccc",
      title: "旧标题",
      source: "online",
      file: fakeFile("old.musicxml", XML),
      savedAt: 100,
    });
    const second = await saveLocalScore({
      remoteId: "cccccccccccccccc",
      title: "新标题",
      source: "online",
      file: fakeFile("new.musicxml", XML),
      savedAt: 200,
    });
    expect(second.id).toBe(first.id);
    expect((await listLocalScores()).map((item) => item.title)).toEqual(["新标题"]);
    expect([...nativeFs.files.keys()].filter((path) => path.startsWith("scores/files/"))).toHaveLength(1);

    await deleteLocalScore(second.id);
    expect(await listLocalScores()).toEqual([]);
    expect(nativeFs.files.has("scores/files/online_cccccccccccccccc.bin")).toBe(false);
    expect(await getLocalScore(second.id)).toBeUndefined();
  });
});
