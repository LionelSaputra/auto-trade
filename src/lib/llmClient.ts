import {
  resolveAnthropicMessagesUrl,
  resolveOpenAiChatUrl,
  type ResolvedAiSettings,
} from "./aiSettings";

export interface LlmChatMessage {
  role: "user" | "assistant";
  content: string;
}

export type LlmTransportResult =
  | { ok: true; text: string; truncated: boolean }
  | {
      ok: false;
      kind: "http" | "timeout" | "network" | "invalid_json" | "empty";
      httpStatus?: number;
      truncated?: boolean;
      timedOut?: boolean;
      error: string;
    };

interface AnthropicMessagesResponse {
  stop_reason?: string | null;
  content?: Array<{
    type?: string;
    text?: string;
  }>;
}

interface OpenAiChatCompletionsResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?:
        | string
        | Array<{
            type?: string;
            text?: string;
          }>;
    };
  }>;
}

export function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

export function extractUrlSecrets(rawUrl: string): string[] {
  const secrets: string[] = [];
  try {
    const parsed = new URL(rawUrl);
    for (const [k, v] of parsed.searchParams.entries()) {
      if (v && (/key|token|secret|auth/i.test(k) || v.length >= 12)) {
        secrets.push(v);
      }
    }
  } catch {
    // ignore malformed URL
  }
  return secrets;
}

export function redactSecrets(text: string, secrets: string[]): string {
  let cleaned = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      cleaned = cleaned.split(trimmed).join("[REDACTED]");
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) {
        cleaned = cleaned.split(encoded).join("[REDACTED]");
      }
    }
  }
  return cleaned;
}

function extractOpenAiText(data: OpenAiChatCompletionsResponse): string {
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part?.text === "string")
      .map((part) => part.text ?? "")
      .join("\n")
      .trim();
  }
  return "";
}

function extractAnthropicText(data: AnthropicMessagesResponse): string {
  return (data.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
}

function formatDefaultTransportError(params: {
  httpStatus?: number;
  timedOut?: boolean;
  timeoutMs: number;
  baseUrlHost: string;
  secrets: string[];
}): string {
  const { httpStatus, timedOut, timeoutMs, baseUrlHost, secrets } = params;
  let msg: string;
  if (typeof httpStatus === "number") {
    if (httpStatus === 401 || httpStatus === 403) {
      msg = `Autentikasi API key AI ditolak (HTTP ${httpStatus}). Periksa API key di Pengaturan AI.`;
    } else if (httpStatus === 404) {
      msg =
        "Endpoint atau model AI tidak ditemukan (HTTP 404). Periksa Base URL, Provider, dan nama Model di Pengaturan AI.";
    } else if (httpStatus === 429) {
      msg =
        "Batas permintaan (rate limit / kuota) layanan AI tercapai (HTTP 429). Coba lagi beberapa saat.";
    } else if (httpStatus >= 500) {
      msg = `Layanan AI sedang mengalami gangguan server (HTTP ${httpStatus}).`;
    } else {
      msg = `Layanan AI mengembalikan respons error (HTTP ${httpStatus}).`;
    }
  } else if (timedOut) {
    msg = `Permintaan ke layanan AI timeout melebihi ${timeoutMs}ms.`;
  } else {
    const hostHint =
      baseUrlHost && baseUrlHost !== "invalid-url" ? ` (${baseUrlHost})` : "";
    msg = `Gagal terhubung ke layanan AI${hostHint}.`;
  }
  return redactSecrets(msg, secrets);
}

/**
 * Shared HTTP transport for Anthropic Messages and OpenAI-compatible Chat Completions.
 * Enforces `cache: "no-store"`, `redirect: "error"`, timeout across both fetch and
 * JSON body reading, non-2xx body cancellation, `<think>` stripping, and secret redaction.
 */
export async function callConfiguredLlm(params: {
  settings: ResolvedAiSettings;
  systemPrompt: string;
  messages: LlmChatMessage[];
  maxTokens: number;
  temperature?: number;
  timeoutMs?: number;
  secrets?: string[];
  fetchImpl?: typeof fetch;
}): Promise<LlmTransportResult> {
  const {
    settings,
    systemPrompt,
    messages,
    maxTokens,
    temperature = 0.2,
    fetchImpl,
  } = params;

  const fetcher = fetchImpl ?? fetch;
  const timeoutMs =
    typeof params.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? Math.round(params.timeoutMs)
      : settings.timeoutMs;
  const secrets = [
    settings.apiKey,
    ...extractUrlSecrets(settings.baseUrl),
    ...(params.secrets ?? []),
  ].filter(Boolean);

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let didTimeout = false;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      didTimeout = true;
      const err = new Error(`Timeout setelah ${timeoutMs}ms`);
      err.name = "AbortError";
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  timeoutPromise.catch(() => undefined);

  try {
    let endpoint: string;
    let init: RequestInit;

    if (settings.provider === "openai") {
      endpoint = resolveOpenAiChatUrl(settings.baseUrl);
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (settings.apiKey) {
        headers.Authorization = `Bearer ${settings.apiKey}`;
      }
      init = {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: settings.model,
          max_tokens: maxTokens,
          temperature,
          messages: [
            { role: "system", content: systemPrompt },
            ...messages,
          ],
        }),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      };
    } else {
      endpoint = resolveAnthropicMessagesUrl(settings.baseUrl);
      init = {
        method: "POST",
        headers: {
          "x-api-key": settings.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: settings.model,
          max_tokens: maxTokens,
          temperature,
          system: systemPrompt,
          messages,
        }),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      };
    }

    const fetchPromise = Promise.resolve().then(() => fetcher(endpoint, init));
    fetchPromise.catch(() => undefined);
    const res = await Promise.race([fetchPromise, timeoutPromise]);

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        kind: "http",
        httpStatus: res.status,
        error: formatDefaultTransportError({
          httpStatus: res.status,
          timeoutMs,
          baseUrlHost: settings.baseUrlHost,
          secrets,
        }),
      };
    }

    let rawData: unknown;
    try {
      const jsonPromise = res.json();
      jsonPromise.catch(() => undefined);
      rawData = await Promise.race([jsonPromise, timeoutPromise]);
    } catch (jsonErr) {
      const isAbort =
        didTimeout ||
        controller.signal.aborted ||
        (jsonErr instanceof Error &&
          (jsonErr.name === "AbortError" || jsonErr.name === "TimeoutError"));
      if (isAbort) {
        return {
          ok: false,
          kind: "timeout",
          timedOut: true,
          error: formatDefaultTransportError({
            timedOut: true,
            timeoutMs,
            baseUrlHost: settings.baseUrlHost,
            secrets,
          }),
        };
      }
      return {
        ok: false,
        kind: "invalid_json",
        error: "Respons server AI tidak dapat diurai sebagai JSON valid.",
      };
    }

    let text = "";
    let truncated = false;
    if (settings.provider === "openai") {
      const data = rawData as OpenAiChatCompletionsResponse;
      text = stripThinkingBlocks(extractOpenAiText(data));
      truncated = data.choices?.[0]?.finish_reason === "length";
    } else {
      const data = rawData as AnthropicMessagesResponse;
      text = stripThinkingBlocks(extractAnthropicText(data));
      truncated = data.stop_reason === "max_tokens";
    }

    if (!text) {
      return {
        ok: false,
        kind: "empty",
        truncated,
        error: truncated
          ? "Respons AI terpotong sebelum jawaban selesai (batas token)."
          : "Server AI mengembalikan jawaban kosong.",
      };
    }

    return { ok: true, text, truncated };
  } catch (err) {
    const isAbort =
      didTimeout ||
      controller.signal.aborted ||
      (err instanceof Error &&
        (err.name === "AbortError" || err.name === "TimeoutError"));
    return {
      ok: false,
      kind: isAbort ? "timeout" : "network",
      timedOut: isAbort,
      error: formatDefaultTransportError({
        timedOut: isAbort,
        timeoutMs,
        baseUrlHost: settings.baseUrlHost,
        secrets,
      }),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
