import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { handleApi } from "../worker/index.ts";
import type { LibraryEnv } from "../worker/types.ts";
import { createDiskR2 } from "./diskR2.ts";

const MAX_REQUEST_BYTES = 25 * 1024 * 1024;

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Vite dev/preview bridge for the online score library.
 *
 * It feeds Node requests into the same Web-standard `handleApi` used by the Cloudflare
 * Pages Function, backed by a local disk "R2" bucket. `DEV_AUTH_USER` lets the login
 * button sign in locally without a GitHub OAuth App; production never sets it.
 */
export function scoreLibraryPlugin(dir = path.resolve(process.cwd(), "uploaded-scores")): Plugin {
  const bucket = createDiskR2(path.join(dir, ".r2"));
  const env: LibraryEnv = {
    SCORES: bucket,
    DEV_AUTH_USER: process.env.SCORE_DEV_USER || "local-dev",
  };

  const handler = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const requestUrl = req.url ?? "/";
    const routePath = new URL(requestUrl, "http://x").pathname;
    // Online library owns only its own routes; leave /api/physics and
    // /api/fingering for the upstream proxies registered after this plugin.
    const isLibraryRoute =
      routePath === "/api/health" ||
      routePath === "/api" ||
      routePath.startsWith("/api/scores") ||
      routePath.startsWith("/api/auth");
    if (!isLibraryRoute) {
      return next();
    }
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        // HTTP/2 pseudo-headers (":method", ":path", ...) are not valid Fetch header names.
        if (!key || key.startsWith(":")) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }
      const encrypted = Boolean((req.socket as { encrypted?: boolean }).encrypted);
      const protocol = encrypted ? "https" : "http";
      const host = req.headers.host || "localhost";
      const method = req.method || "GET";
      const hasBody = method !== "GET" && method !== "HEAD";
      const body = hasBody ? await readRequestBody(req) : undefined;
      const request = new Request(`${protocol}://${host}${requestUrl}`, {
        method,
        headers,
        ...(body && body.byteLength > 0 ? { body: new Uint8Array(body) } : {}),
      });
      const response = await handleApi(request, env);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        res.setHeader(key, value);
      });
      const withCookies = response.headers as Headers & { getSetCookie?: () => string[] };
      const cookies = typeof withCookies.getSetCookie === "function" ? withCookies.getSetCookie() : [];
      if (cookies.length > 0) res.setHeader("Set-Cookie", cookies);
      const buffer = Buffer.from(await response.arrayBuffer());
      res.end(buffer);
    } catch (error) {
      console.error("[score-library] dev bridge error", error);
      if (!res.headersSent) {
        res.statusCode = error instanceof Error && error.message === "request body too large" ? 413 : 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
      }
      res.end(JSON.stringify({ error: "本地曲谱服务处理失败" }));
    }
  };

  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    void handler(req, res, next);
  };

  return {
    name: "score-library",
    configureServer: (s) => void s.middlewares.use(middleware),
    configurePreviewServer: (s) => void s.middlewares.use(middleware),
  };
}
