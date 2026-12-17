import type { CoachProviderId, CoachSettings } from "./types";

export const DEFAULT_COACH_TIMEOUT_MS = 8000;

export const PROVIDER_DEFAULTS: Record<
  CoachProviderId,
  { label: string; endpoint: string; defaultModel: string; requiresKey: boolean }
> = {
  openai: { label: "OpenAI（OpenAI 兼容 API）", endpoint: "https://api.openai.com/v1/chat/completions", defaultModel: "gpt-4o-mini", requiresKey: true },
  ollama: { label: "本地 Ollama / llama.cpp", endpoint: "http://localhost:11434/v1/chat/completions", defaultModel: "qwen2.5:7b", requiresKey: false },
  custom: { label: "自定义兼容 Base URL", endpoint: "", defaultModel: "gpt-4o-mini", requiresKey: false },
};

export interface CoachAdapterRequest {
  settings: CoachSettings;
  apiKey?: string;
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  schema: Record<string, unknown>;
  coachFetch?: typeof fetch;
  timeoutMs?: number;
  refererOrigin?: string;
}

export class CoachHttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = "CoachHttpError";
  }
}

function stripKeyQueryParams(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  for (const param of ["key", "api_key", "apikey", "token", "access_token"]) {
    parsed.searchParams.delete(param);
  }
  return parsed.toString();
}

function resolveCustomChatEndpoint(base: string): string {
  const clean = stripKeyQueryParams(base).replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean) || /\/openai$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export function resolveOpenAICompatEndpoint(provider: CoachProviderId, customBaseUrl: string): string {
  const base = customBaseUrl.trim().replace(/\/+$/, "");
  if (provider !== "custom") {
    return base ? resolveCustomChatEndpoint(base) : PROVIDER_DEFAULTS[provider].endpoint;
  }
  if (!base) throw new Error("请填写自定义兼容 Base URL");
  return resolveCustomChatEndpoint(base);
}

function parseJsonPayload<T>(rawText: string): T {
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  return JSON.parse(cleaned) as T;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  coachFetch: typeof fetch,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await coachFetch(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/** Thin native-fetch adapter for OpenAI-compatible, Ollama, and custom Base URLs. */
export const OpenAICompatibleAdapter = {
  async completeJson<T = Record<string, unknown>>(req: CoachAdapterRequest): Promise<T> {
    const url = resolveOpenAICompatEndpoint(req.settings.provider, req.settings.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (req.apiKey?.trim()) headers.Authorization = `Bearer ${req.apiKey.trim()}`;
    const resp = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: req.settings.model || PROVIDER_DEFAULTS[req.settings.provider].defaultModel,
          temperature: 0.3,
          messages: [
            { role: "system", content: req.systemPrompt },
            { role: "user", content: req.userPrompt },
          ],
          response_format: { type: "json_schema", json_schema: { name: req.schemaName, strict: true, schema: req.schema } },
        }),
      },
      req.coachFetch ?? globalThis.fetch,
      req.timeoutMs ?? DEFAULT_COACH_TIMEOUT_MS,
    );
    if (!resp.ok) throw new CoachHttpError(resp.status, `HTTP ${resp.status}`);
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("Empty model response");
    return parseJsonPayload<T>(content);
  },
};
