import {
  DEFAULT_PAGE_SIZE,
  MAX_COMPOSER_LENGTH,
  MAX_FILE_NAME_LENGTH,
  MAX_PAGE_SIZE,
  MAX_SCORE_BYTES,
  MAX_TITLE_LENGTH,
  buildFacets,
  stripExtension,
  filterAndSortScores,
  formatFromFileName,
  isScoreCategory,
  isScoreSection,
  isValidScoreContent,
  normalizeTags,
  sanitizeText,
  type LibraryListResponse,
  type LibraryScore,
  type ScoreCategoryId,
  type ScoreSectionId,
} from "../shared/scoreLibrary.ts";
import { jsonResponse, readSessionUser } from "./auth.ts";
import type { LibraryEnv, R2BucketLike, R2ObjectLike } from "./types.ts";

const SCORE_PREFIX = "scores/";
const SCORE_ID_PATTERN = /^[0-9a-f]{16}$/;
/** R2 custom metadata is capped at 2 KiB per object; leave some headroom. */
const MAX_METADATA_BYTES = 1800;

const CONTENT_TYPES: Record<LibraryScore["format"], string> = {
  musicxml: "application/vnd.recordare.musicxml+xml; charset=utf-8",
  xml: "application/vnd.recordare.musicxml+xml; charset=utf-8",
  mxl: "application/zip",
};

function storageMissing(): Response {
  return jsonResponse({ error: "曲谱存储桶尚未绑定（缺少 SCORES 绑定）" }, 503);
}

function newScoreId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseMeta(object: R2ObjectLike): LibraryScore | null {
  const raw = object.customMetadata?.meta;
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as LibraryScore;
    if (
      !meta ||
      typeof meta.id !== "string" ||
      typeof meta.title !== "string" ||
      !isScoreSection(meta.section) ||
      !isScoreCategory(meta.category) ||
      typeof meta.createdAt !== "string"
    ) {
      return null;
    }
    return meta;
  } catch {
    return null;
  }
}

async function listAllScoreObjects(bucket: R2BucketLike): Promise<R2ObjectLike[]> {
  const objects: R2ObjectLike[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({
      prefix: SCORE_PREFIX,
      cursor,
      limit: 500,
      include: ["customMetadata"],
    });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

async function loadAllScores(bucket: R2BucketLike): Promise<LibraryScore[]> {
  const objects = await listAllScoreObjects(bucket);
  const scores: LibraryScore[] = [];
  for (const object of objects) {
    const meta = parseMeta(object);
    if (meta && !scores.some((score) => score.id === meta.id)) scores.push(meta);
  }
  return scores;
}

function serializeMetaForR2(meta: LibraryScore): string {
  const encoder = new TextEncoder();
  let candidate = { ...meta, tags: [...meta.tags] };
  let serialized = JSON.stringify(candidate);
  while (encoder.encode(serialized).byteLength > MAX_METADATA_BYTES && candidate.tags.length > 0) {
    candidate = { ...candidate, tags: candidate.tags.slice(0, -1) };
    serialized = JSON.stringify(candidate);
  }
  return serialized;
}

function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function contentTypeFor(object: R2ObjectLike, fallback: string): string {
  return object.httpMetadata?.contentType || fallback;
}

async function handleList(request: Request, bucket: R2BucketLike): Promise<Response> {
  const url = new URL(request.url);
  const sectionParam = url.searchParams.get("section");
  const categoryParam = url.searchParams.get("category");
  if (sectionParam && !isScoreSection(sectionParam)) {
    return jsonResponse({ error: "无效的曲谱分区" }, 400);
  }
  if (categoryParam && !isScoreCategory(categoryParam)) {
    return jsonResponse({ error: "无效的曲谱分类" }, 400);
  }
  const q = sanitizeText(url.searchParams.get("q") ?? "", 80);
  const limitRaw = Number(url.searchParams.get("limit") ?? DEFAULT_PAGE_SIZE);
  const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.trunc(limitRaw), 1), MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE;
  const offset = Number.isFinite(offsetRaw) ? Math.max(Math.trunc(offsetRaw), 0) : 0;

  const allScores = await loadAllScores(bucket);
  const filtered = filterAndSortScores(allScores, {
    section: (sectionParam as ScoreSectionId) || null,
    category: (categoryParam as ScoreCategoryId) || null,
    q,
  });
  const body: LibraryListResponse = {
    version: 2,
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    limit,
    offset,
    facets: buildFacets(allScores),
  };
  return jsonResponse(body);
}

async function handleDownload(bucket: R2BucketLike, id: string): Promise<Response> {
  if (!SCORE_ID_PATTERN.test(id)) return jsonResponse({ error: "曲谱不存在" }, 404);
  const object = await bucket.get(`${SCORE_PREFIX}${id}`);
  if (!object) return jsonResponse({ error: "曲谱不存在" }, 404);
  const meta = parseMeta(object);
  const bytes = new Uint8Array(await object.arrayBuffer());
  const fileName = meta?.fileName || `${id}.musicxml`;
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const headers = new Headers({
    "Content-Type": contentTypeFor(object, meta ? CONTENT_TYPES[meta.format] : "application/octet-stream"),
    "Content-Length": String(bytes.byteLength),
    "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRFC5987(fileName)}`,
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  if (object.etag) headers.set("ETag", object.etag);
  return new Response(bytes, { status: 200, headers });
}

async function handleUpload(request: Request, env: LibraryEnv, bucket: R2BucketLike): Promise<Response> {
  const user = await readSessionUser(request, env);
  if (!user) return jsonResponse({ error: "请先使用 GitHub 登录后再上传曲谱" }, 401);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse({ error: "上传请求格式无效" }, 400);
  }
  const file = form.get("file");
  if (!file || typeof file === "string" || typeof (file as Blob).arrayBuffer !== "function") {
    return jsonResponse({ error: "请选择要上传的乐谱文件" }, 400);
  }
  const uploadedFile = file as File;
  const fileName = sanitizeText(uploadedFile.name || "", MAX_FILE_NAME_LENGTH) || "score.musicxml";
  const format = formatFromFileName(fileName);
  if (!format) {
    return jsonResponse({ error: "仅支持 .musicxml、.xml 或 .mxl 格式的乐谱" }, 400);
  }
  if (uploadedFile.size > MAX_SCORE_BYTES) {
    const limitMb = Math.round(MAX_SCORE_BYTES / (1024 * 1024));
    return jsonResponse({ error: `乐谱文件不能超过 ${limitMb} MB` }, 413);
  }
  const bytes = new Uint8Array(await uploadedFile.arrayBuffer());
  if (bytes.byteLength > MAX_SCORE_BYTES) {
    const limitMb = Math.round(MAX_SCORE_BYTES / (1024 * 1024));
    return jsonResponse({ error: `乐谱文件不能超过 ${limitMb} MB` }, 413);
  }
  if (!isValidScoreContent(format, bytes)) {
    const expected = format === "mxl" ? "有效的 MXL（ZIP）压缩乐谱" : "有效的 MusicXML 乐谱（包含 score-partwise 或 score-timewise）";
    return jsonResponse({ error: `文件内容不是${expected}` }, 400);
  }

  const section = form.get("section");
  const category = form.get("category");
  if (!isScoreSection(section)) return jsonResponse({ error: "请选择曲谱分区（乐谱 / AI 乐谱）" }, 400);
  if (!isScoreCategory(category)) return jsonResponse({ error: "请选择曲谱子分类" }, 400);

  const title = sanitizeText(form.get("title"), MAX_TITLE_LENGTH) || stripExtension(fileName).slice(0, MAX_TITLE_LENGTH);
  if (!title) return jsonResponse({ error: "请填写曲谱标题" }, 400);
  const composer = sanitizeText(form.get("composer"), MAX_COMPOSER_LENGTH);
  const tags = normalizeTags(form.get("tags"));

  const meta: LibraryScore = {
    id: newScoreId(),
    title,
    composer,
    section,
    category,
    tags,
    fileName,
    format,
    size: bytes.byteLength,
    uploader: { login: user.login, avatarUrl: user.avatarUrl },
    createdAt: new Date().toISOString(),
  };
  const serializedMeta = serializeMetaForR2(meta);
  const key = `${SCORE_PREFIX}${meta.id}`;
  await bucket.put(key, bytes.buffer as ArrayBuffer, {
    httpMetadata: {
      contentType: CONTENT_TYPES[format],
      cacheControl: "public, max-age=3600",
    },
    customMetadata: { meta: serializedMeta },
  });
  return jsonResponse(JSON.parse(serializedMeta), 201);
}

async function handleDelete(request: Request, env: LibraryEnv, bucket: R2BucketLike, id: string): Promise<Response> {
  const user = await readSessionUser(request, env);
  if (!user) return jsonResponse({ error: "请先使用 GitHub 登录" }, 401);
  if (!SCORE_ID_PATTERN.test(id)) return jsonResponse({ error: "曲谱不存在" }, 404);
  const key = `${SCORE_PREFIX}${id}`;
  const object = await bucket.get(key);
  if (!object) return jsonResponse({ error: "曲谱不存在" }, 404);
  const meta = parseMeta(object);
  if (!meta) return jsonResponse({ error: "曲谱元数据损坏，无法删除" }, 500);
  if (meta.uploader.login.toLowerCase() !== user.login.toLowerCase()) {
    return jsonResponse({ error: "只能删除自己上传的曲谱" }, 403);
  }
  await bucket.delete(key);
  return jsonResponse({ ok: true, id });
}

/**
 * Handles /api/scores routes. Returns null when the path is not a score route.
 */
export async function handleScoresRequest(
  request: Request,
  env: LibraryEnv,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== "/api/scores" && !pathname.startsWith("/api/scores/")) return null;
  const bucket = env.SCORES;
  if (!bucket) return storageMissing();

  const rest = pathname.slice("/api/scores".length).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!rest) {
    if (request.method === "GET") return handleList(request, bucket);
    if (request.method === "POST") return handleUpload(request, env, bucket);
    return jsonResponse({ error: "method not allowed" }, 405, { Allow: "GET, POST" });
  }

  let id: string;
  try {
    id = decodeURIComponent(rest);
  } catch {
    return jsonResponse({ error: "曲谱不存在" }, 404);
  }
  if (rest.includes("/")) return jsonResponse({ error: "曲谱不存在" }, 404);
  if (request.method === "GET") return handleDownload(bucket, id);
  if (request.method === "DELETE") return handleDelete(request, env, bucket, id);
  return jsonResponse({ error: "method not allowed" }, 405, { Allow: "GET, DELETE" });
}

