import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import {
  formatFromFileName,
  stripExtension,
  type ScoreCategoryId,
  type ScoreFormat,
  type ScoreSectionId,
} from "../../shared/scoreLibrary";
import { base64ToBytes, bytesToBase64 } from "./base64";

/**
 * Local "my scores" shelf inside the packaged app.
 *
 * - Native (Capacitor/Android): the scores are written to the app's own
 *   internal data directory (`Directory.Data`, e.g. `/data/user/0/<pkg>/files/scores`),
 *   with an `index.json` metadata file and one binary file per score. Users can
 *   re-open them offline and export them to another location (share sheet).
 * - Browser: falls back to IndexedDB (`auto-fingering-local-scores`).
 * - Older WebViews / private browsing: in-memory fallback for the session.
 */

export const LOCAL_LIBRARY_EVENT = "af-local-library";

const DB_NAME = "auto-fingering-local-scores";
const DB_VERSION = 1;
const STORE_NAME = "scores";

/** Internal app path root (relative to `Directory.Data`). */
export const NATIVE_SCORE_DIR = "scores";
const NATIVE_INDEX_PATH = `${NATIVE_SCORE_DIR}/index.json`;
const NATIVE_FILES_DIR = `${NATIVE_SCORE_DIR}/files`;

export type LocalScoreSource = "online" | "import";

export interface LocalScoreMeta {
  id: string;
  remoteId?: string;
  title: string;
  composer: string;
  fileName: string;
  format: ScoreFormat;
  size: number;
  section?: ScoreSectionId;
  category?: ScoreCategoryId;
  source: LocalScoreSource;
  savedAt: number;
}

export interface LocalScoreRecord extends LocalScoreMeta {
  bytes: ArrayBuffer;
}

export interface SaveLocalScoreInput {
  id?: string;
  remoteId?: string;
  title: string;
  composer?: string;
  section?: ScoreSectionId;
  category?: ScoreCategoryId;
  source: LocalScoreSource;
  file: File | { name: string; arrayBuffer(): Promise<ArrayBuffer> };
  savedAt?: number;
}

/** In-memory fallback for runtimes without IndexedDB (older WebViews, unit tests). */
const memoryStore = new Map<string, LocalScoreRecord>();

function idbAvailable(): boolean {
  try {
    return typeof indexedDB !== "undefined" && indexedDB !== null;
  } catch {
    return false;
  }
}

function nativeAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Browser (IndexedDB) backend                                        */
/* ------------------------------------------------------------------ */

let opening: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const table = db.createObjectStore(STORE_NAME, { keyPath: "id" });
          table.createIndex("bySavedAt", "savedAt");
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("无法打开本地乐谱库"));
      request.onblocked = () => reject(new Error("本地乐谱库暂时被占用"));
    }).catch((error: unknown) => {
      opening = null;
      throw error;
    });
  }
  return opening;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("本地乐谱库操作失败"));
  });
}

function notifyLocalLibraryChanged(): void {
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_LIBRARY_EVENT));
  } catch {
    // Non-DOM runtimes.
  }
}

async function readBytes(file: SaveLocalScoreInput["file"]): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  const text = await (file as Blob).text();
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function toMeta(record: LocalScoreRecord): LocalScoreMeta {
  const { bytes: _bytes, ...meta } = record;
  return meta;
}

function normalizeStoredRecord(value: LocalScoreRecord | undefined): LocalScoreRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (!(value.bytes instanceof ArrayBuffer)) {
    if (value.bytes && typeof (value.bytes as ArrayBuffer).byteLength === "number") return value;
  }
  return value;
}

function isValidMeta(value: unknown): value is LocalScoreMeta {
  if (!value || typeof value !== "object") return false;
  const meta = value as Partial<LocalScoreMeta>;
  return typeof meta.id === "string" && meta.id.length > 0 && typeof meta.fileName === "string";
}

async function readIdbRecords(): Promise<LocalScoreRecord[]> {
  if (!idbAvailable()) return [];
  try {
    const db = await openDatabase();
    const tx = db.transaction(STORE_NAME, "readonly");
    const all = await requestResult(tx.objectStore(STORE_NAME).getAll() as IDBRequest<LocalScoreRecord[]>);
    return all
      .map((item) => normalizeStoredRecord(item))
      .filter((item): item is LocalScoreRecord => Boolean(item));
  } catch {
    return [];
  }
}

async function writeIdbRecord(record: LocalScoreRecord): Promise<void> {
  if (!idbAvailable()) {
    memoryStore.set(record.id, record);
    return;
  }
  try {
    const db = await openDatabase();
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    await requestResult(store.put(record));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("无法保存到本地乐谱库"));
      tx.onerror = () => reject(tx.error ?? new Error("无法保存到本地乐谱库"));
    });
  } catch {
    // Private browsing / storage quota: keep the score in memory for this session.
    memoryStore.set(record.id, record);
  }
}

/* ------------------------------------------------------------------ */
/* Native internal-path backend (Capacitor Filesystem, Directory.Data) */
/* ------------------------------------------------------------------ */

interface NativeIndex {
  version: 1;
  migratedFromIndexedDb: boolean;
  items: LocalScoreMeta[];
}

function nativeScoreFileName(id: string): string {
  // Keep a deterministic, filesystem-safe name for every score id.
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "score";
  return `${NATIVE_FILES_DIR}/${safe}.bin`;
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    const result = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 });
    if (typeof result.data === "string") return result.data;
    return await (result.data as Blob).text();
  } catch {
    return null;
  }
}

async function readBinaryFile(path: string): Promise<ArrayBuffer | null> {
  try {
    const result = await Filesystem.readFile({ path, directory: Directory.Data });
    const base64 = typeof result.data === "string" ? result.data : await (result.data as Blob).text();
    const bytes = base64ToBytes(base64);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } catch {
    return null;
  }
}

async function writeNativeIndex(index: NativeIndex): Promise<void> {
  await Filesystem.writeFile({
    path: NATIVE_INDEX_PATH,
    data: JSON.stringify(index),
    directory: Directory.Data,
    encoding: Encoding.UTF8,
    recursive: true,
  });
}

async function readNativeIndex(): Promise<NativeIndex> {
  const text = await readTextFile(NATIVE_INDEX_PATH);
  if (text) {
    try {
      const parsed = JSON.parse(text) as Partial<NativeIndex> | null;
      if (parsed && Array.isArray(parsed.items)) {
        return {
          version: 1,
          migratedFromIndexedDb: Boolean(parsed.migratedFromIndexedDb),
          items: parsed.items.filter(isValidMeta),
        };
      }
    } catch {
      // Corrupt index: rebuild below.
    }
  }
  return { version: 1, migratedFromIndexedDb: false, items: [] };
}

/** Read index; on first native launch import any scores left in the old IndexedDB shelf. */
async function ensureNativeIndex(): Promise<NativeIndex> {
  const index = await readNativeIndex();
  if (index.migratedFromIndexedDb) return index;
  index.migratedFromIndexedDb = true;
  if (index.items.length === 0 && idbAvailable()) {
    try {
      const legacy = await readIdbRecords();
      for (const record of legacy) {
        const bytes = new Uint8Array(record.bytes);
        await Filesystem.writeFile({
          path: nativeScoreFileName(record.id),
          data: bytesToBase64(bytes),
          directory: Directory.Data,
          recursive: true,
        });
        index.items.push(toMeta(record));
      }
    } catch {
      // Best-effort migration; keep the empty index usable.
    }
  }
  await writeNativeIndex(index).catch(() => undefined);
  return index;
}

async function nativeListScores(): Promise<LocalScoreMeta[]> {
  const index = await ensureNativeIndex();
  return [...index.items].sort((a, b) => b.savedAt - a.savedAt);
}

async function nativeGetScore(id: string): Promise<LocalScoreRecord | undefined> {
  const index = await ensureNativeIndex();
  const meta = index.items.find((item) => item.id === id);
  if (!meta) return undefined;
  const bytes = await readBinaryFile(nativeScoreFileName(id));
  if (!bytes) return undefined;
  return { ...meta, bytes };
}

async function nativeSaveScore(record: LocalScoreRecord): Promise<void> {
  const index = await ensureNativeIndex();
  await Filesystem.writeFile({
    path: nativeScoreFileName(record.id),
    data: bytesToBase64(new Uint8Array(record.bytes)),
    directory: Directory.Data,
    recursive: true,
  });
  index.items = index.items.filter((item) => item.id !== record.id);
  index.items.push(toMeta(record));
  index.migratedFromIndexedDb = true;
  await writeNativeIndex(index);
}

async function nativeDeleteScore(id: string): Promise<void> {
  const index = await ensureNativeIndex();
  try {
    await Filesystem.deleteFile({ path: nativeScoreFileName(id), directory: Directory.Data });
  } catch {
    // Missing file is fine; still drop the metadata entry.
  }
  index.items = index.items.filter((item) => item.id !== id);
  await writeNativeIndex(index);
}

/* ------------------------------------------------------------------ */
/* Public API                                                         */
/* ------------------------------------------------------------------ */

function memoryMetas(): LocalScoreMeta[] {
  return [...memoryStore.values()]
    .map(toMeta)
    .sort((a, b) => b.savedAt - a.savedAt);
}

export async function listLocalScores(): Promise<LocalScoreMeta[]> {
  if (nativeAvailable()) {
    try {
      return await nativeListScores();
    } catch {
      return memoryMetas();
    }
  }
  let records: LocalScoreRecord[] = await readIdbRecords();
  if (!idbAvailable()) records = [];
  const byId = new Map<string, LocalScoreRecord>();
  for (const record of records) byId.set(record.id, record);
  for (const [id, record] of memoryStore) {
    if (!byId.has(id)) byId.set(id, record);
  }
  return [...byId.values()]
    .map(toMeta)
    .sort((a, b) => b.savedAt - a.savedAt);
}

export async function getLocalScore(id: string): Promise<LocalScoreRecord | undefined> {
  if (nativeAvailable()) {
    try {
      const found = await nativeGetScore(id);
      if (found) return found;
    } catch {
      // Fall through to the in-memory copy.
    }
    return memoryStore.get(id);
  }
  if (idbAvailable()) {
    try {
      const db = await openDatabase();
      const tx = db.transaction(STORE_NAME, "readonly");
      const found = normalizeStoredRecord(
        await requestResult(tx.objectStore(STORE_NAME).get(id) as IDBRequest<LocalScoreRecord | undefined>),
      );
      if (found) return found;
    } catch {
      // Fall through to the in-memory copy.
    }
  }
  return memoryStore.get(id);
}

export async function saveLocalScore(input: SaveLocalScoreInput): Promise<LocalScoreMeta> {
  const bytes = await readBytes(input.file);
  const rawName = (input.file.name || "").trim();
  const fileName = rawName || "score.musicxml";
  const format: ScoreFormat = formatFromFileName(fileName) ?? "musicxml";
  const remoteId = input.remoteId?.trim() || undefined;
  const id =
    input.id ??
    (remoteId
      ? `online:${remoteId}`
      : `local:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  const title =
    (input.title || "").trim().slice(0, 80) ||
    stripExtension(fileName).slice(0, 80) ||
    "未命名乐谱";
  const record: LocalScoreRecord = {
    id,
    remoteId,
    title,
    composer: (input.composer ?? "").trim(),
    fileName,
    format,
    size: bytes.byteLength,
    section: input.section,
    category: input.category,
    source: input.source,
    savedAt: input.savedAt ?? Date.now(),
    bytes,
  };
  if (nativeAvailable()) {
    try {
      await nativeSaveScore(record);
    } catch {
      memoryStore.set(record.id, record);
    }
  } else {
    await writeIdbRecord(record);
  }
  notifyLocalLibraryChanged();
  return toMeta(record);
}

export async function deleteLocalScore(id: string): Promise<void> {
  memoryStore.delete(id);
  if (nativeAvailable()) {
    try {
      await nativeDeleteScore(id);
    } catch {
      // The in-memory delete above already succeeded; nothing else to do.
    }
    notifyLocalLibraryChanged();
    return;
  }
  if (idbAvailable()) {
    try {
      const db = await openDatabase();
      const tx = db.transaction(STORE_NAME, "readwrite");
      await requestResult(tx.objectStore(STORE_NAME).delete(id));
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("无法删除本地乐谱"));
        tx.onerror = () => reject(tx.error ?? new Error("无法删除本地乐谱"));
      });
    } catch {
      // The in-memory delete above already succeeded; nothing else to do.
    }
  }
  notifyLocalLibraryChanged();
}

/** Absolute-free URI of the internal storage root (for display/diagnostics on native). */
export async function getNativeScoreDirectoryUri(): Promise<string | null> {
  if (!nativeAvailable()) return null;
  try {
    const { uri } = await Filesystem.getUri({ path: NATIVE_SCORE_DIR, directory: Directory.Data });
    return uri;
  } catch {
    return null;
  }
}
