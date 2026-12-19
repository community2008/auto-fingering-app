/**
 * Private-host gate for the score-sharing backend.
 *
 * The hosted site is NOT a public website: it exists only so the packaged app
 * can share scores through the R2 bucket. This middleware blocks all browser
 * browsing of the static site and gates every API call behind a shared key.
 *
 * Exemptions:
 *  - /api/health            -> deployment diagnostic (no sensitive data)
 *  - /api/auth/login        -> native GitHub OAuth start (opened in the system
 *                              browser via Custom Tabs, which cannot attach a
 *                              custom header; only redirects to GitHub with the
 *                              one-time `state` cookie)
 *  - /api/auth/callback     -> GitHub OAuth browser redirect; cannot carry a
 *                              custom header, and is protected by the OAuth
 *                              `state` cookie check in worker/auth.ts.
 *
 * Everything else (static assets, "/", and all /api/* calls) requires the
 * `X-Share-Key` header to match the SHARE_KEY Pages secret. When SHARE_KEY is
 * not configured the host fails CLOSED (all non-exempt requests are blocked),
 * so an unconfigured deployment can never accidentally go public.
 */

interface PagesContext {
  request: Request;
  env: { SHARE_KEY?: string };
  next: () => Promise<Response>;
}

const EXEMPT_PATHS = new Set(["/api/health", "/api/auth/login", "/api/auth/callback"]);

function deny(message: string, status = 403): Response {
  return new Response(
    JSON.stringify({ error: message }),
    { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const onRequest: (context: PagesContext) => Promise<Response> = async (context) => {
  const { request, env } = context;
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return deny("Forbidden", 400);
  }

  // CORS preflight never carries custom headers; let it reach handleApi(), which
  // validates the requesting origin against NATIVE_APP_ORIGINS.
  if (request.method === "OPTIONS") return context.next();
  if (EXEMPT_PATHS.has(pathname)) return context.next();

  const expected = typeof env.SHARE_KEY === "string" ? env.SHARE_KEY : "";
  const provided = request.headers.get("X-Share-Key") ?? "";
  if (!expected || !provided || !safeEqual(provided, expected)) {
    // No key configured -> fail closed. Do not distinguish in the response.
    return deny("此托管服务为私有乐谱共享后端，不提供公开访问");
  }

  return context.next();
};
