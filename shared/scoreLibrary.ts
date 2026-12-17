/**
 * Shared contract for the online score library (frontend + Cloudflare Worker + Vite dev server).
 * Keep this file free of DOM and Node APIs so it can run in every runtime.
 */

export const SCORE_SECTIONS = [
  { id: "human", label: "乐谱", description: "用户整理与上传的曲谱" },
  { id: "ai", label: "AI 乐谱", description: "AI 生成或编配的曲谱" },
] as const;

export type ScoreSectionId = (typeof SCORE_SECTIONS)[number]["id"];

export const SCORE_CATEGORIES = [
  { id: "acg", label: "ACG" },
  { id: "etude", label: "练习曲" },
  { id: "classical", label: "古典" },
  { id: "pop", label: "流行" },
  { id: "other", label: "其他" },
] as const;

export type ScoreCategoryId = (typeof SCORE_CATEGORIES)[number]["id"];

export type ScoreFormat = "musicxml" | "xml" | "mxl";

export interface ScoreUploader {
  login: string;
  avatarUrl: string;
}

export interface LibraryScore {
  id: string;
  title: string;
  composer: string;
  section: ScoreSectionId;
  category: ScoreCategoryId;
  tags: string[];
  fileName: string;
  format: ScoreFormat;
  size: number;
  uploader: ScoreUploader;
  createdAt: string;
}

export interface LibraryOption {
  id: string;
  label: string;
  fileName?: string;
}

export interface LibraryFacets {
  sections: Record<ScoreSectionId, number>;
  categories: Record<ScoreSectionId, Record<ScoreCategoryId, number>>;
}

export interface LibraryListResponse {
  version: 2;
  items: LibraryScore[];
  total: number;
  limit: number;
  offset: number;
  facets: LibraryFacets;
}

export interface AuthUser {
  id: number;
  login: string;
  name: string;
  avatarUrl: string;
}

export interface AuthMeResponse {
  user: AuthUser | null;
  authEnabled: boolean;
  /** Local Vite dev server only: the login button signs in without GitHub. */
  devAuth?: boolean;
  /** Native app only: refreshed bearer token when the current one is close to expiring. */
  token?: string;
}

// Deep link the hosted OAuth callback redirects to when login starts from the native app.
export const NATIVE_AUTH_CALLBACK = "autofingering://auth/callback";

export const MAX_SCORE_BYTES = 20 * 1024 * 1024;
export const MAX_TITLE_LENGTH = 80;
export const MAX_COMPOSER_LENGTH = 60;
export const MAX_TAGS = 6;
export const MAX_TAG_LENGTH = 20;
export const MAX_FILE_NAME_LENGTH = 120;
export const DEFAULT_PAGE_SIZE = 60;
export const MAX_PAGE_SIZE = 200;

export const SCORE_FORMATS: ScoreFormat[] = ["musicxml", "xml", "mxl"];

export function isScoreSection(value: unknown): value is ScoreSectionId {
  return typeof value === "string" && SCORE_SECTIONS.some((section) => section.id === value);
}

export function isScoreCategory(value: unknown): value is ScoreCategoryId {
  return typeof value === "string" && SCORE_CATEGORIES.some((category) => category.id === value);
}

export function sectionLabel(id: ScoreSectionId): string {
  return SCORE_SECTIONS.find((section) => section.id === id)?.label ?? id;
}

export function categoryLabel(id: ScoreCategoryId): string {
  return SCORE_CATEGORIES.find((category) => category.id === id)?.label ?? id;
}

export function formatFromFileName(fileName: string): ScoreFormat | null {
  const match = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  const ext = match?.[1]?.toLowerCase();
  if (ext === "musicxml" || ext === "xml" || ext === "mxl") return ext;
  return null;
}

export function stripExtension(fileName: string): string {
  const base = fileName.trim().replace(/\.(musicxml|xml|mxl)$/i, "");
  return base || "未命名乐谱";
}

/** Validate that the bytes really look like the declared MusicXML / MXL format. */
export function isValidScoreContent(format: ScoreFormat, bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  if (format === "mxl") {
    // MXL is a ZIP container.
    return (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
    );
  }
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024));
  let text: string;
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    text = new TextDecoder("utf-16le").decode(head.subarray(2));
  } else if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
    text = new TextDecoder("utf-16be").decode(head.subarray(2));
  } else {
    text = new TextDecoder("utf-8").decode(head).replace(/^\uFEFF/, "");
  }
  return text.includes("<score-partwise") || text.includes("<score-timewise");
}

/** Remove control characters, trim and cap a single-line text field. */
export function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  let result = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      if (char === "\t" || char === "\n" || char === "\r") result += " ";
      continue;
    }
    result += char;
    if (result.length >= maxLength) break;
  }
  return result.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function normalizeTags(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.join(",") : typeof input === "string" ? input : "";
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of raw.split(/[,，;；\n]/)) {
    const tag = sanitizeText(part, MAX_TAG_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

export function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

export function matchesQuery(score: LibraryScore, query: string): boolean {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return true;
  const haystack = [
    score.title,
    score.composer,
    score.uploader.login,
    ...score.tags,
    sectionLabel(score.section),
    categoryLabel(score.category),
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function filterAndSortScores(
  scores: LibraryScore[],
  options: { section?: ScoreSectionId | null; category?: ScoreCategoryId | null; q?: string | null },
): LibraryScore[] {
  const query = options.q ?? "";
  return scores
    .filter(
      (score) =>
        (!options.section || score.section === options.section) &&
        (!options.category || score.category === options.category) &&
        matchesQuery(score, query),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function emptyFacets(): LibraryFacets {
  const sections = { human: 0, ai: 0 } as Record<ScoreSectionId, number>;
  const categories = { human: {}, ai: {} } as Record<
    ScoreSectionId,
    Record<ScoreCategoryId, number>
  >;
  for (const section of SCORE_SECTIONS) {
    sections[section.id] = 0;
    for (const category of SCORE_CATEGORIES) {
      categories[section.id][category.id] = 0;
    }
  }
  return { sections, categories };
}

export function buildFacets(scores: LibraryScore[]): LibraryFacets {
  const facets = emptyFacets();
  for (const score of scores) {
    if (!isScoreSection(score.section) || !isScoreCategory(score.category)) continue;
    facets.sections[score.section] += 1;
    facets.categories[score.section][score.category] += 1;
  }
  return facets;
}

export function formatScoreSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatScoreDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Best-effort metadata extraction from a MusicXML text file, for prefilling the upload form. */
export function guessScoreMetadata(xmlText: string): { title: string; composer: string } {
  const pick = (pattern: RegExp) => {
    const match = pattern.exec(xmlText);
    return match ? sanitizeText(decodeXmlEntities(match[1]), 80) : "";
  };
  const title = pick(/<work-title[^>]*>([\s\S]*?)<\/work-title>/i) || pick(/<movement-title[^>]*>([\s\S]*?)<\/movement-title>/i);
  const composer = pick(/<creator[^>]*type=["']composer["'][^>]*>([\s\S]*?)<\/creator>/i);
  return {
    title: sanitizeText(title, MAX_TITLE_LENGTH),
    composer: sanitizeText(composer, MAX_COMPOSER_LENGTH),
  };
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}
