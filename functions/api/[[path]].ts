import { handleApi } from "../../worker/index.ts";
import type { LibraryEnv } from "../../worker/types.ts";

interface PagesContext {
  request: Request;
  env: LibraryEnv;
}

/** Cloudflare Pages Functions catch-all for /api and /api/*. */
export const onRequest = (context: PagesContext): Promise<Response> => handleApi(context.request, context.env);
