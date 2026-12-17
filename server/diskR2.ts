import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  R2BucketLike,
  R2ListOptionsLike,
  R2ListResultLike,
  R2ObjectLike,
  R2PutOptionsLike,
} from "../worker/types.ts";

interface StoredEntry {
  key: string;
  size: number;
  uploaded: string;
  etag: string;
  httpMetadata?: R2ObjectLike["httpMetadata"];
  customMetadata?: Record<string, string>;
}

interface IndexFile {
  objects: Record<string, StoredEntry>;
}

/**
 * Local, disk-backed stand-in for an R2 bucket. Used only by the Vite dev server so
 * `npm run dev` can exercise the exact same Worker code as Cloudflare Pages.
 */
export function createDiskR2(rootDir: string): R2BucketLike {
  const blobsDir = path.join(rootDir, "blobs");
  const indexPath = path.join(rootDir, "index.json");

  const readIndex = (): IndexFile => {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as IndexFile;
      if (parsed && typeof parsed.objects === "object" && parsed.objects) return parsed;
    } catch {
      // Missing or unreadable index starts empty.
    }
    return { objects: {} };
  };

  const writeIndex = (index: IndexFile) => {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));
  };

  const blobPath = (key: string) => path.join(blobsDir, createHash("sha256").update(key).digest("hex"));

  const toR2Object = (entry: StoredEntry, include?: string[]): R2ObjectLike => {
    const data = fs.readFileSync(blobPath(entry.key));
    const object: R2ObjectLike = {
      key: entry.key,
      size: entry.size,
      uploaded: new Date(entry.uploaded),
      etag: entry.etag,
      arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
      text: async () => data.toString("utf8"),
    };
    if (!include || include.includes("customMetadata")) object.customMetadata = entry.customMetadata ?? {};
    if (!include || include.includes("httpMetadata")) object.httpMetadata = entry.httpMetadata ?? {};
    return object;
  };

  return {
    async get(key: string) {
      const index = readIndex();
      const entry = index.objects[key];
      if (!entry || !fs.existsSync(blobPath(key))) return null;
      return { ...toR2Object(entry), customMetadata: entry.customMetadata ?? {}, httpMetadata: entry.httpMetadata ?? {} };
    },

    async put(key: string, value: ArrayBuffer | Uint8Array | string, options?: R2PutOptionsLike) {
      const data = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value));
      fs.mkdirSync(blobsDir, { recursive: true });
      fs.writeFileSync(blobPath(key), data);
      const index = readIndex();
      const etag = `"${createHash("md5").update(data).digest("hex")}"`;
      const entry: StoredEntry = {
        key,
        size: data.byteLength,
        uploaded: new Date().toISOString(),
        etag,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      };
      index.objects[key] = entry;
      writeIndex(index);
      return { key, size: entry.size, etag, uploaded: new Date(entry.uploaded) };
    },

    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      const index = readIndex();
      for (const key of list) {
        if (!index.objects[key]) continue;
        delete index.objects[key];
        fs.rmSync(blobPath(key), { force: true });
      }
      writeIndex(index);
    },

    async list(options: R2ListOptionsLike = {}): Promise<R2ListResultLike> {
      const index = readIndex();
      const prefix = options.prefix ?? "";
      const allKeys = Object.keys(index.objects)
        .filter((key) => key.startsWith(prefix))
        .sort();
      const start = options.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
      const limit = Math.min(Math.max(options.limit ?? 1000, 1), 1000);
      const slice = allKeys.slice(start, start + limit);
      const objects = slice.map((key) => {
        const entry = index.objects[key];
        const data = fs.readFileSync(blobPath(key));
        const object: R2ObjectLike = {
          key,
          size: entry.size,
          uploaded: new Date(entry.uploaded),
          etag: entry.etag,
          arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
          text: async () => data.toString("utf8"),
        };
        if (!options.include || options.include.includes("customMetadata")) {
          object.customMetadata = entry.customMetadata ?? {};
        }
        if (options.include?.includes("httpMetadata")) object.httpMetadata = entry.httpMetadata ?? {};
        return object;
      });
      const next = start + slice.length;
      const truncated = next < allKeys.length;
      return { objects, truncated, ...(truncated ? { cursor: String(next) } : {}) };
    },
  };
}
