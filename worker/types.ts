/**
 * Minimal structural types for the Cloudflare bindings we use.
 * Declared locally so the repo does not need @cloudflare/workers-types (which would
 * clash with the DOM lib used by the React frontend).
 */

export interface R2ObjectLike {
  key: string;
  size?: number;
  uploaded?: Date;
  etag?: string;
  customMetadata?: Record<string, string>;
  httpMetadata?: { contentType?: string; cacheControl?: string; contentDisposition?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface R2PutOptionsLike {
  httpMetadata?: { contentType?: string; cacheControl?: string; contentDisposition?: string };
  customMetadata?: Record<string, string>;
}

export interface R2ListOptionsLike {
  prefix?: string;
  cursor?: string;
  limit?: number;
  include?: string[];
}

export interface R2ListResultLike {
  objects: R2ObjectLike[];
  truncated: boolean;
  cursor?: string;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: R2PutOptionsLike): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: R2ListOptionsLike): Promise<R2ListResultLike>;
}

export interface LibraryEnv {
  SCORES?: R2BucketLike;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  /** Local development only: signs in without GitHub. Never set this in production. */
  DEV_AUTH_USER?: string;
  /** Deep link used by native app logins (defaults to autofingering://auth/callback). */
  NATIVE_AUTH_REDIRECT?: string;
  /** Comma-separated WebView origins allowed to call the API cross-origin (defaults to Capacitor local origins). */
  NATIVE_APP_ORIGINS?: string;
}
