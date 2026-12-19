import { Browser } from "@capacitor/browser";
import { Preferences } from "@capacitor/preferences";
import {
  NATIVE_AUTH_CALLBACK,
  type AuthMeResponse,
  type LibraryListResponse,
  type LibraryScore,
  type ScoreCategoryId,
  type ScoreSectionId,
} from "../../shared/scoreLibrary";
import { DEFAULT_PAGE_SIZE } from "../../shared/scoreLibrary";
import { isNativeApp } from "../platform";

export const LIBRARY_AUTH_EVENT = "af-library-auth";
const TOKEN_STORAGE_KEY = "af_library_token";

function readConfiguredBase(): string {
  const raw = (import.meta.env.VITE_LIBRARY_API_BASE as string | undefined) ?? "";
  return raw.trim().replace(/\/+$/, "");
}

/**
 * The hosted site is a PRIVATE score-sharing backend (not a public website):
 * browsing it requires the `X-Share-Key` header injected at build time
 * (`VITE_SHARE_KEY`). The packaged app keeps its normal online-library / GitHub
 * login / score-sharing features enabled; `VITE_SHARE_ENABLED=0` is only an
 * explicit opt-out for a fully offline build.
 */
export function sharingEnabled(): boolean {
  return import.meta.env?.VITE_SHARE_ENABLED !== "0";
}

/** Shared secret for the private hosted backend (sent as `X-Share-Key`). */
function shareKey(): string {
  return ((import.meta.env?.VITE_SHARE_KEY as string | undefined) ?? "").trim();
}

/**
 * Base URL of the hosted score library API.
 * - Browser builds call their own origin (Cloudflare Pages Functions / Vite bridge).
 * - The packaged app calls the configured Pages/Worker origin; R2 itself is never public.
 */
export function libraryApiBase(): string {
  if (!isNativeApp()) return "";
  const base = readConfiguredBase();
  return /^https:\/\/[^\s/]+/i.test(base) ? base : "";
}

/** True when the online library can be used in this runtime (browser, or native with sharing opted in). */
export function onlineLibraryAvailable(): boolean {
  if (!isNativeApp()) return true; // browser calls its own origin
  return sharingEnabled() && Boolean(libraryApiBase());
}

export function getLibraryToken(): string | null {
  if (!isNativeApp()) return null;
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeLocalToken(token: string | null): void {
  try {
    if (token) window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private modes; the session simply stays in memory.
  }
}

function persistNativeToken(token: string | null): void {
  try {
    const operation = token
      ? Preferences.set({ key: TOKEN_STORAGE_KEY, value: token })
      : Preferences.remove({ key: TOKEN_STORAGE_KEY });
    void Promise.resolve(operation).catch(() => undefined);
  } catch {
    // Preferences are only available inside the native shell.
  }
}

function emitAuthChanged(): void {
  try {
    window.dispatchEvent(new Event(LIBRARY_AUTH_EVENT));
  } catch {
    // Non-DOM test runtimes.
  }
}

function saveLibraryToken(token: string | null, options: { notify?: boolean } = {}): void {
  if (!isNativeApp()) return;
  writeLocalToken(token);
  persistNativeToken(token);
  if (options.notify !== false) emitAuthChanged();
}

/**
 * Restores the native GitHub session on launch. The WebView localStorage is the
 * fast synchronous source; Capacitor Preferences (Android SharedPreferences) is
 * the durable backup so the login survives restarts and WebView storage resets.
 */
export async function hydrateLibraryToken(): Promise<string | null> {
  if (!isNativeApp()) return null;
  if (!onlineLibraryAvailable()) return null; // no hosted origin configured -> stay local-only
  let local: string | null = null;
  try {
    local = window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    local = null;
  }
  try {
    const stored = await Preferences.get({ key: TOKEN_STORAGE_KEY });
    const saved = stored.value || null;
    if (!local && saved) {
      writeLocalToken(saved);
      emitAuthChanged();
      return saved;
    }
    if (local && local !== saved) persistNativeToken(local);
  } catch {
    // Fall back to whatever localStorage holds.
  }
  return local;
}

/** Fetch wrapper that targets the hosted API in native builds and attaches the bearer token. */
export function libraryRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const base = libraryApiBase();
  const headers = new Headers(init.headers);
  if (isNativeApp()) {
    // The native WebView calls the hosted Pages/Worker API directly; every
    // request must carry the private-host key (and the bearer token if signed in).
    if (!base) {
      return Promise.reject(new Error("未配置在线曲谱库地址，请检查构建配置"));
    }
    const key = shareKey();
    if (sharingEnabled() && key) headers.set("X-Share-Key", key);
    const token = getLibraryToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return fetch(`${base}${path}`, { ...init, headers, credentials: "omit" });
  }
  return fetch(`${base}${path}`, { ...init, headers, credentials: "same-origin" });
}

async function send(path: string, init: RequestInit, fallbackError: string): Promise<Response> {
  try {
    return await libraryRequest(path, init);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new Error(isNativeApp() ? "无法连接曲谱库服务器，请检查网络后重试" : fallbackError);
  }
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as { error?: string };
    if (data && typeof data.error === "string" && data.error) return data.error;
  } catch {
    // Non-JSON error body.
  }
  return fallback || `HTTP ${response.status}`;
}

export interface LibraryQuery {
  section?: ScoreSectionId | null;
  category?: ScoreCategoryId | null;
  q?: string;
  limit?: number;
  offset?: number;
}

export async function fetchAuthMe(signal?: AbortSignal): Promise<AuthMeResponse> {
  const response = await send("/api/auth/me", { signal }, "无法连接曲谱库服务器");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await response.json()) as AuthMeResponse;
  if (isNativeApp()) {
    if (data.token) {
      // Server rotated the still-valid session; keep the newer token without re-triggering loads.
      if (data.token !== getLibraryToken()) saveLibraryToken(data.token, { notify: false });
    } else if (!data.user && data.authEnabled && getLibraryToken()) {
      // Drop a stored token the server no longer accepts so the UI offers login again.
      saveLibraryToken(null);
    }
  }
  return data;
}

export async function fetchLibraryScores(
  query: LibraryQuery = {},
  signal?: AbortSignal,
): Promise<LibraryListResponse> {
  const params = new URLSearchParams();
  if (query.section) params.set("section", query.section);
  if (query.category) params.set("category", query.category);
  if (query.q && query.q.trim()) params.set("q", query.q.trim());
  params.set("limit", String(query.limit ?? DEFAULT_PAGE_SIZE));
  if (query.offset) params.set("offset", String(query.offset));
  const response = await send(`/api/scores?${params.toString()}`, { signal }, "无法加载在线曲谱库");
  if (!response.ok) throw new Error(await errorMessage(response, "无法加载在线曲谱库"));
  const data = (await response.json()) as LibraryListResponse;
  if (!data || data.version !== 2 || !Array.isArray(data.items)) {
    throw new Error("曲谱库服务返回了无法识别的数据");
  }
  return data;
}

export interface UploadScoreInput {
  file: File;
  title: string;
  composer: string;
  section: ScoreSectionId;
  category: ScoreCategoryId;
  tags: string;
}

export async function uploadLibraryScore(input: UploadScoreInput): Promise<LibraryScore> {
  const form = new FormData();
  form.set("file", input.file, input.file.name);
  form.set("title", input.title);
  form.set("composer", input.composer);
  form.set("section", input.section);
  form.set("category", input.category);
  form.set("tags", input.tags);
  const response = await send("/api/scores", { method: "POST", body: form }, "无法连接曲谱库服务器");
  if (!response.ok) throw new Error(await errorMessage(response, "上传失败"));
  return (await response.json()) as LibraryScore;
}

export async function deleteLibraryScore(id: string): Promise<void> {
  const response = await send(
    `/api/scores/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    "无法连接曲谱库服务器",
  );
  if (!response.ok) throw new Error(await errorMessage(response, "删除失败"));
}

export async function logoutLibrary(): Promise<void> {
  if (isNativeApp()) {
    // Native sessions are stateless bearer tokens, so forgetting the token signs out.
    saveLibraryToken(null);
    return;
  }
  const response = await send("/api/auth/logout", { method: "POST" }, "无法连接曲谱库服务器");
  if (!response.ok) throw new Error(await errorMessage(response, "退出登录失败"));
}

export async function downloadLibraryScore(score: Pick<LibraryScore, "id" | "fileName">): Promise<File> {
  const response = await send(
    `/api/scores/${encodeURIComponent(score.id)}`,
    {},
    "无法连接曲谱库服务器",
  );
  if (!response.ok) throw new Error(await errorMessage(response, "无法下载曲谱"));
  const bytes = await response.arrayBuffer();
  return new File([bytes], score.fileName || "score.musicxml");
}

export function libraryLoginUrl(next: string): string {
  const params = new URLSearchParams({ next });
  if (isNativeApp()) params.set("native", "1");
  return `${libraryApiBase()}/api/auth/login?${params.toString()}`;
}

/** Opens GitHub OAuth in the system browser (Custom Tabs); the callback returns via deep link. */
export async function startNativeLibraryLogin(next: string): Promise<void> {
  const url = libraryLoginUrl(next);
  await Browser.open({ url });
}

export interface NativeLoginResult {
  ok: boolean;
  error?: string;
  next?: string;
}

/**
 * Handles the `autofingering://auth/callback?token=…` deep link from the hosted worker.
 * Returns null when the URL is not our auth callback.
 */
export function completeNativeLibraryLogin(url: string): NativeLoginResult | null {
  if (!url || !url.toLowerCase().startsWith(NATIVE_AUTH_CALLBACK.toLowerCase())) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  const error = parsed.searchParams.get("error");
  if (error) {
    saveLibraryToken(null);
    return { ok: false, error };
  }
  const token = parsed.searchParams.get("token");
  if (!token) return { ok: false, error: "missing_token" };
  saveLibraryToken(token);
  return { ok: true, next: parsed.searchParams.get("next") ?? undefined };
}
