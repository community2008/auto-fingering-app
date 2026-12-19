import { authEnabled, githubOAuthConfigured, handleAuthRequest, jsonResponse, type FetchLike } from "./auth.ts";
import { handleScoresRequest } from "./scores.ts";
import type { LibraryEnv } from "./types.ts";

export interface HandleApiOptions {
  fetchImpl?: FetchLike;
}

/** Origins of the packaged Capacitor WebView (Android uses https://localhost). */
const DEFAULT_NATIVE_ORIGINS = ["https://localhost", "http://localhost", "capacitor://localhost"];

function allowedCorsOrigin(request: Request, env: LibraryEnv): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  const configured = env.NATIVE_APP_ORIGINS
    ? env.NATIVE_APP_ORIGINS.split(",").map((item) => item.trim().replace(/\/+$/, "")).filter(Boolean)
    : DEFAULT_NATIVE_ORIGINS;
  return configured.includes(origin) ? origin : null;
}

function withCors(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Share-Key");
  headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  headers.set("Access-Control-Max-Age", "600");
  headers.append("Vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Entry point shared by Cloudflare Pages Functions (functions/api/[[path]].ts)
 * and the local Vite dev bridge (server/scoreLibrary.ts).
 *
 * Browsers call the API same-origin with the session cookie. The native app
 * calls the deployed Worker origin from its WebView and authenticates with
 * `Authorization: Bearer <token>` (obtained through the GitHub OAuth deep link).
 */
export async function handleApi(request: Request, env: LibraryEnv, options: HandleApiOptions = {}): Promise<Response> {
  const corsOrigin = allowedCorsOrigin(request, env);
  const finish = (response: Response) => (corsOrigin ? withCors(response, corsOrigin) : response);

  if (request.method === "OPTIONS") {
    if (!corsOrigin) return new Response(null, { status: 403 });
    return finish(new Response(null, { status: 204 }));
  }

  try {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/api/health") {
      return finish(
        jsonResponse({
          ok: true,
          storage: Boolean(env.SCORES),
          authEnabled: authEnabled(env),
          githubConfigured: githubOAuthConfigured(env),
        }),
      );
    }

    const authResponse = await handleAuthRequest(request, env, pathname, options.fetchImpl);
    if (authResponse) return finish(authResponse);

    const scoresResponse = await handleScoresRequest(request, env, pathname);
    if (scoresResponse) return finish(scoresResponse);

    if (pathname.startsWith("/api/")) return finish(jsonResponse({ error: "接口不存在" }, 404));
    return finish(jsonResponse({ error: "not found" }, 404));
  } catch (error) {
    console.error("[score-library] unhandled error", error);
    return finish(jsonResponse({ error: "服务器内部错误，请稍后再试" }, 500));
  }
}

export default {
  fetch(request: Request, env: LibraryEnv): Promise<Response> {
    return handleApi(request, env);
  },
};
