// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storedPreferences = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: vi.fn(async () => ({ value: storedPreferences.value })),
    set: vi.fn(async ({ value }: { value: string }) => {
      storedPreferences.value = value;
    }),
    remove: vi.fn(async () => {
      storedPreferences.value = null;
    }),
  },
}));

import {
  LIBRARY_AUTH_EVENT,
  completeNativeLibraryLogin,
  deleteLibraryScore,
  fetchAuthMe,
  fetchLibraryScores,
  getLibraryToken,
  hydrateLibraryToken,
  libraryApiBase,
  libraryLoginUrl,
  logoutLibrary,
  onlineLibraryAvailable,
  uploadLibraryScore,
} from "../src/library/libraryClient";

const BASE = "https://scores.example.com";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

beforeEach(() => {
  // Capacitor reports Android when the WebView bridge is present.
  (window as unknown as Record<string, unknown>).androidBridge = {};
  vi.stubEnv("VITE_LIBRARY_API_BASE", `${BASE}/`);
  window.localStorage.clear();
  storedPreferences.value = null;
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).androidBridge;
  window.localStorage.clear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("native score library client", () => {
  it("targets the configured hosted API and sends the native flag on login", () => {
    expect(libraryApiBase()).toBe(BASE);
    expect(onlineLibraryAvailable()).toBe(true);
    expect(libraryLoginUrl("/?library=1")).toBe(`${BASE}/api/auth/login?next=%2F%3Flibrary%3D1&native=1`);
  });

  it("is unavailable in native builds without a valid https server", () => {
    vi.stubEnv("VITE_LIBRARY_API_BASE", "");
    expect(libraryApiBase()).toBe("");
    expect(onlineLibraryAvailable()).toBe(false);
    vi.stubEnv("VITE_LIBRARY_API_BASE", "http://insecure.example");
    expect(libraryApiBase()).toBe("");
    expect(onlineLibraryAvailable()).toBe(false);
  });

  it("stores the token from the OAuth deep link and uses it as a Bearer token", async () => {
    const events: string[] = [];
    const onAuth = () => events.push("auth");
    window.addEventListener(LIBRARY_AUTH_EVENT, onAuth);
    const result = completeNativeLibraryLogin("autofingering://auth/callback?token=tok.sig&next=%2F%3Flibrary%3D1");
    window.removeEventListener(LIBRARY_AUTH_EVENT, onAuth);
    expect(result).toEqual({ ok: true, next: "/?library=1" });
    expect(getLibraryToken()).toBe("tok.sig");
    expect(events).toEqual(["auth"]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${BASE}/api/scores?`)) {
        return jsonResponse({ version: 2, items: [], total: 0, limit: 60, offset: 0, facets: null });
      }
      if (url === `${BASE}/api/scores` && init?.method === "POST") {
        return jsonResponse(
          {
            id: "aaaaaaaaaaaaaaaa",
            title: "练习",
            composer: "",
            section: "ai",
            category: "etude",
            tags: [],
            fileName: "a.musicxml",
            format: "musicxml",
            size: 10,
            uploader: { login: "alice", avatarUrl: "" },
            createdAt: "2026-12-17T10:00:00.000Z",
          },
          201,
        );
      }
      if (url === `${BASE}/api/scores/aaaaaaaaaaaaaaaa` && init?.method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await fetchLibraryScores({ section: "ai", category: "etude", q: "练习" });
    const [listUrl, listInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const params = new URL(listUrl).searchParams;
    expect(params.get("section")).toBe("ai");
    expect(params.get("category")).toBe("etude");
    expect(params.get("q")).toBe("练习");
    expect(listInit.credentials).toBe("omit");
    expect(headerOf(listInit, "Authorization")).toBe("Bearer tok.sig");

    await uploadLibraryScore({
      file: new File(["<score-partwise/>"], "a.musicxml", { type: "application/xml" }),
      title: "练习",
      composer: "",
      section: "ai",
      category: "etude",
      tags: "",
    });
    const [uploadUrl, uploadInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(uploadUrl).toBe(`${BASE}/api/scores`);
    expect(uploadInit.method).toBe("POST");
    expect(headerOf(uploadInit, "Authorization")).toBe("Bearer tok.sig");

    await deleteLibraryScore("aaaaaaaaaaaaaaaa");
    const [deleteUrl, deleteInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(deleteUrl).toBe(`${BASE}/api/scores/aaaaaaaaaaaaaaaa`);
    expect(deleteInit.method).toBe("DELETE");
    expect(headerOf(deleteInit, "Authorization")).toBe("Bearer tok.sig");

    // Native logout is client-side: the token is dropped and no request is needed.
    await logoutLibrary();
    expect(getLibraryToken()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("clears the token on error callbacks and ignores unrelated deep links", async () => {
    completeNativeLibraryLogin("autofingering://auth/callback?token=tok.sig");
    expect(getLibraryToken()).toBe("tok.sig");
    const failed = completeNativeLibraryLogin("autofingering://auth/callback?error=state");
    expect(failed).toEqual({ ok: false, error: "state" });
    expect(getLibraryToken()).toBeNull();
    expect(completeNativeLibraryLogin("autofingering://auth/callback")).toEqual({ ok: false, error: "missing_token" });
    expect(completeNativeLibraryLogin("https://scores.example.com/?library=1")).toBeNull();
    expect(completeNativeLibraryLogin("other-app://auth/callback?token=x")).toBeNull();
  });

  it("persists the login across launches and restores it from native preferences", async () => {
    completeNativeLibraryLogin("autofingering://auth/callback?token=persisted.sig");
    expect(storedPreferences.value).toBe("persisted.sig");

    // Simulate a fresh WebView where localStorage was cleared but Preferences survived.
    window.localStorage.clear();
    expect(getLibraryToken()).toBeNull();
    const events: string[] = [];
    const onAuth = () => events.push("auth");
    window.addEventListener(LIBRARY_AUTH_EVENT, onAuth);
    const restored = await hydrateLibraryToken();
    window.removeEventListener(LIBRARY_AUTH_EVENT, onAuth);
    expect(restored).toBe("persisted.sig");
    expect(getLibraryToken()).toBe("persisted.sig");
    expect(events).toEqual(["auth"]);

    await logoutLibrary();
    expect(storedPreferences.value).toBeNull();
    expect(window.localStorage.getItem("af_library_token")).toBeNull();
  });

  it("stores a server-rotated token returned by /api/auth/me without re-triggering listeners", async () => {
    completeNativeLibraryLogin("autofingering://auth/callback?token=old.sig");
    const events: string[] = [];
    const onAuth = () => events.push("auth");
    window.addEventListener(LIBRARY_AUTH_EVENT, onAuth);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          user: { id: 7, login: "alice", name: "Alice", avatarUrl: "" },
          authEnabled: true,
          token: "new.sig",
        }),
      ),
    );
    const me = await fetchAuthMe();
    window.removeEventListener(LIBRARY_AUTH_EVENT, onAuth);
    expect(me.user?.login).toBe("alice");
    expect(getLibraryToken()).toBe("new.sig");
    expect(storedPreferences.value).toBe("new.sig");
    expect(events).toEqual([]);
  });

  it("drops a stored token the server no longer recognizes", async () => {
    completeNativeLibraryLogin("autofingering://auth/callback?token=stale.token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ user: null, authEnabled: true })),
    );
    const me = await fetchAuthMe();
    expect(me.user).toBeNull();
    expect(getLibraryToken()).toBeNull();
  });

  it("reports a friendly error when the hosted API is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(fetchLibraryScores()).rejects.toThrow("无法连接曲谱库服务器，请检查网络后重试");
  });
});
