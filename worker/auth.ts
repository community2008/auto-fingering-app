import { NATIVE_AUTH_CALLBACK, type AuthMeResponse, type AuthUser } from "../shared/scoreLibrary.ts";
import type { LibraryEnv } from "./types.ts";

const SESSION_COOKIE = "af_session";
const STATE_COOKIE = "af_oauth_state";
const NEXT_COOKIE = "af_oauth_next";
const NATIVE_COOKIE = "af_oauth_native";
const SESSION_TTL_SECONDS = 365 * 24 * 60 * 60;
/** Refresh a still-valid session once it has less than this much lifetime left. */
const SESSION_RENEW_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const OAUTH_STATE_TTL_SECONDS = 10 * 60;

const encoder = new TextEncoder();

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function randomHex(bytes = 16): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("Cookie") ?? "";
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) cookies[name] = value;
  }
  return cookies;
}

function cookieHeader(request: Request, name: string, value: string, options: { maxAge: number; path: string }): string {
  const parts = [`${name}=${value}`, `Path=${options.path}`, "HttpOnly", "SameSite=Lax", `Max-Age=${options.maxAge}`];
  if (new URL(request.url).protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

export function githubOAuthConfigured(env: LibraryEnv): boolean {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && sessionSecret(env));
}

export function authEnabled(env: LibraryEnv): boolean {
  return Boolean(env.DEV_AUTH_USER || githubOAuthConfigured(env));
}

function sessionSecret(env: LibraryEnv): string {
  return env.SESSION_SECRET || (env.DEV_AUTH_USER ? "auto-fingering-local-dev-only-secret" : "");
}

async function sign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return base64UrlEncode(new Uint8Array(signature));
}

interface SessionPayload extends AuthUser {
  exp: number;
}

async function issueSessionToken(env: LibraryEnv, user: AuthUser): Promise<string> {
  const payload: SessionPayload = { ...user, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS };
  const encoded = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await sign(sessionSecret(env), encoded);
  return `${encoded}.${signature}`;
}

export async function createSessionToken(request: Request, env: LibraryEnv, user: AuthUser): Promise<string> {
  return cookieHeader(request, SESSION_COOKIE, await issueSessionToken(env, user), {
    maxAge: SESSION_TTL_SECONDS,
    path: "/",
  });
}

/** Session token from either the browser cookie or an Authorization: Bearer header (native app). */
function sessionTokenFromRequest(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (bearer && bearer[1]) return bearer[1].trim();
  return parseCookies(request)[SESSION_COOKIE] ?? null;
}

interface SessionInfo {
  user: AuthUser;
  exp: number;
  /** True when the session arrived as Authorization: Bearer (native app). */
  bearer: boolean;
}

async function readSession(request: Request, env: LibraryEnv): Promise<SessionInfo | null> {
  const secret = sessionSecret(env);
  if (!secret) return null;
  const token = sessionTokenFromRequest(request);
  if (!token) return null;
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;
  const expected = await sign(secret, encoded);
  if (!safeEqual(expected, signature)) return null;
  const bytes = base64UrlDecode(encoded);
  if (!bytes) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as SessionPayload;
    if (!payload || typeof payload.login !== "string" || typeof payload.exp !== "number") return null;
    if (payload.exp * 1000 < Date.now()) return null;
    return {
      exp: payload.exp,
      bearer: /^Bearer\s+/i.test((request.headers.get("Authorization") ?? "").trim()),
      user: {
        id: typeof payload.id === "number" ? payload.id : 0,
        login: payload.login,
        name: typeof payload.name === "string" ? payload.name : payload.login,
        avatarUrl: typeof payload.avatarUrl === "string" ? payload.avatarUrl : "",
      },
    };
  } catch {
    return null;
  }
}

export async function readSessionUser(request: Request, env: LibraryEnv): Promise<AuthUser | null> {
  return (await readSession(request, env))?.user ?? null;
}

function sanitizeNext(raw: string | null): string {
  if (!raw) return "/";
  let value = raw.trim();
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/";
  // Keep the redirect loop-free: never bounce back into the auth endpoints.
  if (value.startsWith("/api/")) return "/";
  value = value.replace(/[\r\n]/g, "");
  return value || "/";
}

/** Custom-scheme callback for the native app; falls back to the app's fixed scheme for safety. */
function nativeRedirectTarget(env: LibraryEnv): string {
  const raw = (env.NATIVE_AUTH_REDIRECT || NATIVE_AUTH_CALLBACK).trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(https?|javascript):/i.test(raw)) return NATIVE_AUTH_CALLBACK;
  return raw;
}

function nativeLoginRedirect(env: LibraryEnv, params: Record<string, string>, cookies: string[] = []): Response {
  let location = nativeRedirectTarget(env);
  for (const [key, value] of Object.entries(params)) location = appendQueryParam(location, key, value);
  return redirect(location, cookies);
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function clearCookie(request: Request, name: string, path: string): string {
  return cookieHeader(request, name, "", { maxAge: 0, path });
}

function appendQueryParam(location: string, key: string, value: string): string {
  const hashIndex = location.indexOf("#");
  const base = hashIndex >= 0 ? location.slice(0, hashIndex) : location;
  const hash = hashIndex >= 0 ? location.slice(hashIndex) : "";
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`;
}

async function exchangeGitHubCode(
  request: Request,
  env: LibraryEnv,
  code: string,
  fetchImpl: FetchLike,
): Promise<AuthUser | null> {
  const redirectUri = `${new URL(request.url).origin}/api/auth/callback`;
  const tokenResponse = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "auto-fingering-score-library",
    },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID ?? "",
      client_secret: env.GITHUB_CLIENT_SECRET ?? "",
      code,
      redirect_uri: redirectUri,
    }).toString(),
  });
  if (!tokenResponse.ok) return null;
  const tokenJson = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenJson.access_token) return null;

  const userResponse = await fetchImpl("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "auto-fingering-score-library",
    },
  });
  if (!userResponse.ok) return null;
  const userJson = (await userResponse.json()) as {
    id?: number;
    login?: string;
    name?: string | null;
    avatar_url?: string;
  };
  if (!userJson.login) return null;
  return {
    id: typeof userJson.id === "number" ? userJson.id : 0,
    login: userJson.login,
    name: userJson.name || userJson.login,
    avatarUrl: userJson.avatar_url ?? "",
  };
}

/**
 * Handles /api/auth/*. Returns null when the path is not an auth route.
 */
export async function handleAuthRequest(
  request: Request,
  env: LibraryEnv,
  pathname: string,
  fetchImpl: FetchLike = fetch,
): Promise<Response | null> {
  const url = new URL(request.url);

  if (pathname === "/api/auth/me") {
    const session = await readSession(request, env);
    const body: AuthMeResponse = {
      user: session?.user ?? null,
      authEnabled: authEnabled(env),
      ...(env.DEV_AUTH_USER ? { devAuth: true } : {}),
    };
    // Keep an active login alive: rotate the session before it expires.
    const headers = new Headers();
    if (session && session.exp - Math.floor(Date.now() / 1000) < SESSION_RENEW_WINDOW_SECONDS) {
      const refreshed = await issueSessionToken(env, session.user);
      if (session.bearer) {
        body.token = refreshed;
      } else {
        headers.set(
          "Set-Cookie",
          cookieHeader(request, SESSION_COOKIE, refreshed, { maxAge: SESSION_TTL_SECONDS, path: "/" }),
        );
      }
    }
    return json(body, 200, headers);
  }

  if (pathname === "/api/auth/login") {
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    const next = sanitizeNext(url.searchParams.get("next"));
    const nativeFlag = url.searchParams.get("native");
    const nativeLogin = nativeFlag === "1" || nativeFlag === "true";
    if (env.DEV_AUTH_USER) {
      const user: AuthUser = {
        id: 0,
        login: env.DEV_AUTH_USER,
        name: env.DEV_AUTH_USER,
        avatarUrl: "",
      };
      if (nativeLogin) {
        return nativeLoginRedirect(env, { token: await issueSessionToken(env, user), next });
      }
      const cookie = await createSessionToken(request, env, user);
      return redirect(next, [cookie]);
    }
    if (!githubOAuthConfigured(env)) {
      return json(
        { error: "GitHub 登录尚未配置：请设置 GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET 与 SESSION_SECRET。" },
        503,
      );
    }
    const state = randomHex(16);
    const redirectUri = `${url.origin}/api/auth/callback`;
    const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
    authorizeUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID ?? "");
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("scope", "read:user");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("allow_signup", "true");
    const loginCookies = [
      cookieHeader(request, STATE_COOKIE, state, { maxAge: OAUTH_STATE_TTL_SECONDS, path: "/api/auth" }),
      cookieHeader(request, NEXT_COOKIE, encodeURIComponent(next), {
        maxAge: OAUTH_STATE_TTL_SECONDS,
        path: "/api/auth",
      }),
    ];
    if (nativeLogin) {
      loginCookies.push(cookieHeader(request, NATIVE_COOKIE, "1", { maxAge: OAUTH_STATE_TTL_SECONDS, path: "/api/auth" }));
    }
    return redirect(authorizeUrl.toString(), loginCookies);
  }

  if (pathname === "/api/auth/callback") {
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    const cookies = parseCookies(request);
    let rawNext = "/";
    try {
      rawNext = cookies[NEXT_COOKIE] ? decodeURIComponent(cookies[NEXT_COOKIE]) : "/";
    } catch {
      rawNext = "/";
    }
    const next = sanitizeNext(rawNext);
    const nativeLogin = cookies[NATIVE_COOKIE] === "1";
    const clearList = [
      clearCookie(request, STATE_COOKIE, "/api/auth"),
      clearCookie(request, NEXT_COOKIE, "/api/auth"),
      clearCookie(request, NATIVE_COOKIE, "/api/auth"),
    ];
    const errorRedirect = (reason: string) => {
      const location = nativeLogin
        ? nativeLoginRedirect(env, { error: reason }).headers.get("Location")!
        : appendQueryParam(next, "auth_error", reason);
      const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
      for (const cookie of clearList) headers.append("Set-Cookie", cookie);
      return new Response(null, { status: 302, headers });
    };
    if (env.DEV_AUTH_USER) {
      const user: AuthUser = { id: 0, login: env.DEV_AUTH_USER, name: env.DEV_AUTH_USER, avatarUrl: "" };
      if (nativeLogin) {
        return nativeLoginRedirect(env, { token: await issueSessionToken(env, user), next }, clearList);
      }
      const cookie = await createSessionToken(request, env, user);
      return redirect(next, [...clearList, cookie]);
    }
    if (!githubOAuthConfigured(env)) return errorRedirect("not_configured");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state || !cookies[STATE_COOKIE] || !safeEqual(state, cookies[STATE_COOKIE])) {
      return errorRedirect("state");
    }
    let user: AuthUser | null = null;
    try {
      user = await exchangeGitHubCode(request, env, code, fetchImpl);
    } catch {
      user = null;
    }
    if (!user) return errorRedirect("github");
    if (nativeLogin) {
      return nativeLoginRedirect(env, { token: await issueSessionToken(env, user), next }, clearList);
    }
    const cookie = await createSessionToken(request, env, user);
    return redirect(next, [...clearList, cookie]);
  }

  if (pathname === "/api/auth/logout") {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie(request, SESSION_COOKIE, "/") });
  }

  return null;
}

export { json as jsonResponse };
