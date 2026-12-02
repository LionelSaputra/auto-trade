import {
  clampTimeoutMs,
  extractBaseUrlHost,
  extractBaseUrlOrigin,
  getResolvedAiSettings,
  isApiKeyOptional,
  resolveAnthropicMessagesUrl,
  resolveOpenAiChatUrl,
  validateBaseUrl,
  validateModel,
  validateProvider,
  type ResolvedAiSettings,
} from "./aiSettings";
import { resolvePlaybook } from "./tradingSkills";
import type {
  AiAnalystOpinion,
  AiChatContext,
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AiOpinionResponse,
  AiPlaybookId,
  AiSettingsUpdateInput,
  AiTestConnectionResult,
  AssetFundamentals,
  CatalystSentiment,
  LlmStatusResponse,
  NewsItem,
  RecommendationResult,
  Signal,
} from "./types";

const MAX_CHAT_MESSAGE_LENGTH = 1_000;
const MAX_HISTORY_TURNS = 8;
const NARRATIVE_CACHE_TTL_MS = 60_000;
const MAX_NARRATIVE_CACHE_ENTRIES = 100;

export class InvalidChatRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidChatRequestError";
  }
}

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

type LlmCallResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; error: string; truncated?: boolean; timedOut?: boolean };

// shortcut: in-memory Map cache, upgrade to Redis if deployed multi-instance
const opinionCache = new Map<
  string,
  { value: AiAnalystOpinion; expiresAt: number }
>();

function pruneCacheIfNeeded<T extends { expiresAt: number }>(
  cache: Map<string, T>
): void {
  if (cache.size < MAX_NARRATIVE_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAt <= now) {
      cache.delete(key);
    }
  }
  if (cache.size >= MAX_NARRATIVE_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
}

function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

export function getLlmStatus(filePath?: string): LlmStatusResponse {
  const settings = getResolvedAiSettings(filePath);
  const hasUsableAuth =
    Boolean(settings.apiKey) ||
    isApiKeyOptional(settings.provider, settings.baseUrl);
  return {
    configured: settings.enabled && hasUsableAuth,
    model: settings.model,
    baseUrlHost: settings.baseUrlHost,
    provider: settings.provider,
    enabled: settings.enabled,
  };
}

function formatSafeAiError(
  err: unknown,
  httpStatus?: number,
  baseUrlHost?: string,
  timeoutMs?: number,
  model?: string
): string {
  if (typeof httpStatus === "number") {
    if (httpStatus === 401 || httpStatus === 403) {
      return `Autentikasi API key AI ditolak (HTTP ${httpStatus}). Periksa API key di Pengaturan AI atau .env.local.`;
    }
    if (httpStatus === 404) {
      return "Endpoint atau model AI tidak ditemukan (HTTP 404). Periksa Base URL, Provider, dan nama Model di Pengaturan AI.";
    }
    if (httpStatus === 429) {
      return "Batas permintaan (rate limit / kuota) layanan AI tercapai (HTTP 429). Coba lagi beberapa saat.";
    }
    if (httpStatus >= 500) {
      return `Layanan AI sedang mengalami gangguan server (HTTP ${httpStatus}).`;
    }
    return `Layanan AI mengembalikan respons error (HTTP ${httpStatus}).`;
  }

  if (err instanceof Error && err.name === "AbortError") {
    const secLabel =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
        ? `${Math.max(1, Math.round(timeoutMs / 1000))} detik`
        : "batas waktu";
    const modelHint = model ? ` (model ${model})` : "";
    return `Permintaan ke layanan AI timeout melebihi ${secLabel}${modelHint}. Model reasoning/Opus umumnya membutuhkan 30–60 detik — naikkan Timeout di Pengaturan AI.`;
  }

  const hostHint =
    baseUrlHost && baseUrlHost !== "invalid-url" ? ` (${baseUrlHost})` : "";
  return `Gagal terhubung ke layanan AI${hostHint}. Periksa koneksi internet atau Base URL di Pengaturan AI.`;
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

async function callLlm(params: {
  settings: ResolvedAiSettings;
  systemPrompt: string;
  messages: AiChatMessage[];
  maxTokens: number;
  temperature?: number;
}): Promise<LlmCallResult> {
  const { settings, systemPrompt, messages, maxTokens, temperature = 0.2 } =
    params;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), settings.timeoutMs);

  try {
    let res: Response;

    if (settings.provider === "openai") {
      const endpoint = resolveOpenAiChatUrl(settings.baseUrl);
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (settings.apiKey) {
        headers.Authorization = `Bearer ${settings.apiKey}`;
      }
      res = await fetch(endpoint, {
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
      });
    } else {
      const endpoint = resolveAnthropicMessagesUrl(settings.baseUrl);
      res = await fetch(endpoint, {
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
      });
    }

    if (!res.ok) {
      return {
        ok: false,
        error: formatSafeAiError(null, res.status, settings.baseUrlHost),
      };
    }

    let rawData: unknown;
    try {
      rawData = await res.json();
    } catch {
      return {
        ok: false,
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
      text = stripThinkingBlocks(
        (data.content ?? [])
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text ?? "")
          .join("\n")
          .trim()
      );
      truncated = data.stop_reason === "max_tokens";
    }

    if (!text) {
      return {
        ok: false,
        truncated,
        error: truncated
          ? "Respons AI terpotong sebelum jawaban selesai (batas token). Coba lagi atau gunakan model yang lebih ringkas."
          : "Server AI mengembalikan jawaban kosong.",
      };
    }

    return { ok: true, text, truncated };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      timedOut: isAbort,
      error: formatSafeAiError(
        err,
        undefined,
        settings.baseUrlHost,
        settings.timeoutMs,
        settings.model
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6);
}

function formatContextPrice(price?: number, currency?: string): string | null {
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  if (currency === "IDR") {
    return `Rp ${Math.round(price).toLocaleString("id-ID")}`;
  }
  const decimals = price >= 1 ? 2 : 5;
  return `$${price.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function normalizeChatHistory(
  history: AiChatMessage[] | undefined
): AiChatMessage[] {
  if (!Array.isArray(history)) return [];

  const cleaned: AiChatMessage[] = [];
  for (const turn of history) {
    if (
      turn &&
      (turn.role === "user" || turn.role === "assistant") &&
      typeof turn.content === "string"
    ) {
      const text = turn.content.trim().slice(0, 1_500);
      if (text) {
        cleaned.push({ role: turn.role, content: text });
      }
    }
  }

  return cleaned.slice(-MAX_HISTORY_TURNS);
}

function buildAlternatingMessages(
  history: AiChatMessage[],
  latestUserMessage: string
): AiChatMessage[] {
  // Ensures alternating user/assistant messages starting with user (required by Anthropic, clean for OpenAI too)
  const combined: AiChatMessage[] = [
    ...history,
    { role: "user", content: latestUserMessage },
  ];

  const merged: AiChatMessage[] = [];
  for (const msg of combined) {
    if (merged.length === 0 && msg.role !== "user") {
      continue;
    }
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`;
    } else {
      merged.push({ role: msg.role, content: msg.content });
    }
  }

  return merged;
}

function buildDeterministicChatReply(
  message: string,
  context: AiChatContext | undefined,
  configuredFailed: boolean
): string {
  const lower = message.toLowerCase();
  const assetLabel = context?.symbol
    ? context.name
      ? `${context.name} (${context.symbol})`
      : context.symbol
    : "aset yang sedang dipilih";

  const priceStr = formatContextPrice(context?.price, context?.currency);
  const slStr = formatContextPrice(context?.stopLoss, context?.currency);
  const tpStr = formatContextPrice(context?.target1, context?.currency);
  const signalText =
    context?.signalLabelId ??
    (context?.signal === "BUY"
      ? "BELI"
      : context?.signal === "AVOID"
        ? "WASPADA"
        : context?.signal === "HOLD"
          ? "TUNGGU"
          : null);
  const horizonText =
    context?.horizon === "long_term"
      ? "Jangka Panjang (Investasi)"
      : context?.horizon === "short_term"
        ? "Jangka Pendek (Swing)"
        : null;

  const lines: string[] = [];

  if (context?.symbol) {
    const parts: string[] = [`Ringkasan konteks ${assetLabel}`];
    if (horizonText) parts.push(`horizon ${horizonText}`);
    if (signalText) parts.push(`sinyal **${signalText}**`);
    if (priceStr) parts.push(`harga terakhir ${priceStr}`);
    lines.push(`${parts.join(" • ")}.`);
  } else {
    lines.push(
      "Pilih salah satu aset di dashboard terlebih dahulu agar penjelasan mengacu langsung pada sinyal, indikator, dan level risikonya."
    );
  }

  if (/(risiko|risk|stop|sl|rugi|bahaya|aman)/i.test(lower)) {
    const riskPoints: string[] = [];
    if (slStr) {
      riskPoints.push(
        `Level Stop-Loss referensi berada di **${slStr}**${
          tpStr ? ` dengan Target 1 di **${tpStr}**` : ""
        }. Jangan pernah entry tanpa batas cut-loss yang jelas.`
      );
    }
    if (context?.regimeZone) {
      const regimeDesc =
        context.regimeZone === "RISK_OFF"
          ? "RISK-OFF (defensif, prioritas kas maks eksposur 20%)"
          : context.regimeZone === "NEUTRAL"
            ? "NETRAL (selektif, maks eksposur 50%)"
            : "RISK-ON (kondusif, maks eksposur 85%)";
      riskPoints.push(
        `Kondisi Regime Gate pasar saat ini **${regimeDesc}**${
          typeof context.regimeScore === "number"
            ? ` dengan skor ${context.regimeScore}/100`
            : ""
        }.`
      );
    }
    if (typeof context?.rsi14 === "number" && Number.isFinite(context.rsi14)) {
      const rsiNote =
        context.rsi14 > 70
          ? "sudah tinggi / jenuh beli (rawan koreksi jangka pendek)"
          : context.rsi14 < 30
            ? "oversold dalam (tekanan jual masih kuat)"
            : "berada di area moderat";
      riskPoints.push(`RSI(14) di angka **${context.rsi14.toFixed(1)}** (${rsiNote}).`);
    }
    riskPoints.push(
      "Gunakan Position Sizer dengan batas risiko ideal **1%–2% dari modal** per transaksi."
    );
    lines.push(riskPoints.map((p) => `- ${p}`).join("\n"));
  } else if (/(dca|cicil|nabung|jangka panjang|investasi|hold)/i.test(lower)) {
    const dcaPoints: string[] = [];
    if (signalText === "WASPADA") {
      dcaPoints.push(
        `Saat ini sinyal ${assetLabel} adalah **WASPADA** — untuk strategi cicil (DCA), lebih bijak menunggu stabilisasi tren atau memperkecil porsi bertahap.`
      );
    } else if (signalText === "BELI") {
      dcaPoints.push(
        `Sinyal ${assetLabel} saat ini **BELI**, sehingga cocok dipertimbangkan untuk akumulasi bertahap (DCA) sesuai profil risiko dan batas Regime Gate.`
      );
    } else if (signalText) {
      dcaPoints.push(
        `Dengan sinyal **${signalText}**, pendekatan cicil bertahap (DCA) lebih aman dibanding masuk sekaligus (lump-sum) sambil memantau area support.`
      );
    }
    if (context?.fundamentals?.available) {
      const fundParts: string[] = [];
      if (
        typeof context.fundamentals.peRatio === "number" &&
        Number.isFinite(context.fundamentals.peRatio)
      ) {
        fundParts.push(`PER ${context.fundamentals.peRatio.toFixed(1)}x`);
      }
      if (
        typeof context.fundamentals.priceToBook === "number" &&
        Number.isFinite(context.fundamentals.priceToBook)
      ) {
        fundParts.push(`PBV ${context.fundamentals.priceToBook.toFixed(2)}x`);
      }
      if (
        typeof context.fundamentals.dividendYieldPct === "number" &&
        Number.isFinite(context.fundamentals.dividendYieldPct)
      ) {
        fundParts.push(
          `Dividen ${context.fundamentals.dividendYieldPct.toFixed(2)}%`
        );
      }
      if (fundParts.length > 0) {
        dcaPoints.push(`Data fundamental terpantau: ${fundParts.join(", ")}.`);
      }
    }
    if (slStr && tpStr) {
      dcaPoints.push(
        `Acuan manajemen risiko: Stop-Loss **${slStr}** dan Target 1 **${tpStr}**.`
      );
    }
    lines.push(dcaPoints.map((p) => `- ${p}`).join("\n"));
  } else {
    if (context?.summary) {
      lines.push(context.summary);
    }
    const bullets: string[] = [];
    if (typeof context?.rsi14 === "number" && Number.isFinite(context.rsi14)) {
      bullets.push(
        `RSI(14): **${context.rsi14.toFixed(1)}** (${
          context.rsi14 > 70
            ? "jenuh beli / hindari FOMO"
            : context.rsi14 < 30
              ? "jenuh jual / tunggu pembalikan"
              : "momentum masih terjaga"
        })`
      );
    }
    if (slStr || tpStr) {
      bullets.push(
        `Level acuan: ${slStr ? `Stop-Loss **${slStr}**` : ""}${
          slStr && tpStr ? " • " : ""
        }${tpStr ? `Target 1 **${tpStr}**` : ""}`
      );
    }
    if (context?.regimeZone) {
      bullets.push(
        `Regime Gate: **${context.regimeZone}**${
          typeof context.regimeScore === "number"
            ? ` (skor ${context.regimeScore}/100)`
            : ""
        }`
      );
    }
    if (context?.newsTitles && context.newsTitles.length > 0) {
      bullets.push(`Berita terkait terbaru: "${context.newsTitles[0]}"`);
    }
    if (typeof context?.openPositionsCount === "number") {
      bullets.push(
        `Posisi paper trading terbuka saat ini: ${context.openPositionsCount} posisi.`
      );
    }
    if (bullets.length > 0) {
      lines.push(bullets.map((b) => `- ${b}`).join("\n"));
    }
  }

  if (configuredFailed) {
    lines.push(
      "_Catatan: Koneksi AI LLM sedang terkendala, sehingga jawaban ini disusun otomatis dari mode Kuantitatif Lokal (edukasi & simulasi, bukan nasihat keuangan)._"
    );
  } else {
    lines.push(
      "_Mode Kuantitatif Lokal aktif. Untuk jawaban AI interaktif yang lebih mendalam, atur API key di menu Pengaturan AI atau tambahkan `ANTHROPIC_API_KEY` di file `.env.local`. Edukasi & simulasi — bukan nasihat keuangan._"
    );
  }

  return lines.join("\n\n");
}

const MAX_CHAT_CONTEXT_CHARS = 8_000;

function serializeBoundedChatContext(context: AiChatRequest["context"]): string {
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    return "{}";
  }
  const src = context as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  const strFields = [
    "symbol",
    "name",
    "currency",
    "horizon",
    "signal",
    "signalLabelId",
    "regimeZone",
    "summary",
    "backtestSummary",
  ] as const;
  for (const key of strFields) {
    const val = src[key];
    if (typeof val === "string") {
      safe[key] = val.slice(0, key === "summary" || key === "backtestSummary" ? 600 : 120);
    }
  }
  const numFields = [
    "price",
    "rsi14",
    "stopLoss",
    "target1",
    "regimeScore",
    "openPositionsCount",
  ] as const;
  for (const key of numFields) {
    const val = src[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      safe[key] = val;
    }
  }
  if (Array.isArray(context.newsTitles)) {
    safe.newsTitles = context.newsTitles
      .filter((t): t is string => typeof t === "string")
      .slice(0, 5)
      .map((t) => t.slice(0, 180));
  }
  if (Array.isArray(context.skillSignals)) {
    safe.skillSignals = context.skillSignals.slice(0, 6).map((s) => ({
      skillId: typeof s?.skillId === "string" ? s.skillId.slice(0, 40) : "",
      status: typeof s?.status === "string" ? s.status.slice(0, 16) : "",
      detail: typeof s?.detail === "string" ? s.detail.slice(0, 160) : "",
    }));
  }
  if (context.fundamentals && typeof context.fundamentals === "object") {
    const f = context.fundamentals;
    const cleanFund: Record<string, unknown> = {};
    if (typeof f.available === "boolean") cleanFund.available = f.available;
    if (typeof f.sector === "string") cleanFund.sector = f.sector.slice(0, 80);
    for (const fk of [
      "peRatio",
      "priceToBook",
      "dividendYieldPct",
      "marketCap",
      "roePct",
      "revenueGrowthPct",
      "debtToEquity",
    ] as const) {
      const fv = f[fk];
      if (typeof fv === "number" && Number.isFinite(fv)) cleanFund[fk] = fv;
    }
    if (Object.keys(cleanFund).length > 0) safe.fundamentals = cleanFund;
  }
  const serialized = JSON.stringify(safe);
  return serialized.length > MAX_CHAT_CONTEXT_CHARS
    ? serialized.slice(0, MAX_CHAT_CONTEXT_CHARS)
    : serialized;
}

export async function chatWithAi(
  req: AiChatRequest,
  filePath?: string
): Promise<AiChatResponse> {
  if (!req || typeof req.message !== "string") {
    throw new InvalidChatRequestError("Pesan pertanyaan wajib berupa teks.");
  }

  const trimmedMessage = req.message.trim();
  if (!trimmedMessage) {
    throw new InvalidChatRequestError("Pesan pertanyaan tidak boleh kosong.");
  }
  if (trimmedMessage.length > MAX_CHAT_MESSAGE_LENGTH) {
    throw new InvalidChatRequestError(
      `Pesan terlalu panjang (maksimal ${MAX_CHAT_MESSAGE_LENGTH} karakter).`
    );
  }

  const trimmedHistory = normalizeChatHistory(req.history);
  const settings = getResolvedAiSettings(filePath);
  const hasUsableAuth =
    Boolean(settings.apiKey) ||
    isApiKeyOptional(settings.provider, settings.baseUrl);

  if (!settings.enabled || !hasUsableAuth) {
    return {
      reply: buildDeterministicChatReply(trimmedMessage, req.context, false),
      aiMode: "rule_based",
    };
  }

  const systemPrompt = [
    "Kamu adalah asisten edukasi trading LiTrade yang tenang, objektif, dan ramah pemula dalam Bahasa Indonesia.",
    "ATURAN KETAT:",
    "1. Jawab HANYA berdasarkan data konteks JSON yang diberikan di bawah ini dan prinsip dasar manajemen risiko. JANGAN pernah mengarang harga, angka indikator, rasio fundamental, atau berita yang tidak ada di konteks.",
    "2. Jika informasi tidak tersedia di konteks, katakan secara jujur bahwa data tersebut tidak tersedia.",
    "3. Berikan jawaban edukatif yang ringkas (maksimal 5–6 kalimat atau poin pendek), tekankan disiplin stop-loss & ukuran posisi bila relevan, dan jangan pernah menjanjikan keuntungan atau memberi nasihat keuangan personal.",
    `KONTEKS ASET SAAT INI:\n${serializeBoundedChatContext(req.context)}`,
  ].join("\n");

  const messages = buildAlternatingMessages(trimmedHistory, trimmedMessage);

  const llmRes = await callLlm({
    settings,
    systemPrompt,
    messages,
    maxTokens: 2048,
    temperature: 0.3,
  });

  if (!llmRes.ok) {
    return {
      reply: buildDeterministicChatReply(trimmedMessage, req.context, true),
      aiMode: "rule_based",
      model: settings.model,
      error: llmRes.error,
      timedOut: llmRes.timedOut,
      timeoutSec: Math.round(settings.timeoutMs / 1000),
    };
  }

  return {
    reply: llmRes.text,
    aiMode: "anthropic_llm",
    model: settings.model,
  };
}

export async function testAiConnection(
  override?: AiSettingsUpdateInput,
  filePath?: string
): Promise<AiTestConnectionResult> {
  const saved = getResolvedAiSettings(filePath);

  const provider =
    override?.provider !== undefined
      ? validateProvider(override.provider)
      : saved.provider;

  const baseUrl =
    override?.baseUrl !== undefined
      ? validateBaseUrl(override.baseUrl)
      : validateBaseUrl(saved.baseUrl);

  const baseUrlHost = extractBaseUrlHost(baseUrl);

  const model =
    override?.model !== undefined ? validateModel(override.model) : saved.model;

  const timeoutMs =
    override?.timeoutMs !== undefined
      ? clampTimeoutMs(override.timeoutMs)
      : saved.timeoutMs;

  const originChanged =
    override?.baseUrl !== undefined &&
    extractBaseUrlOrigin(baseUrl) !== extractBaseUrlOrigin(saved.baseUrl);
  const hasOverrideKey =
    typeof override?.apiKey === "string" && override.apiKey.trim().length > 0;

  let apiKey: string;
  if (override?.clearApiKey === true) {
    apiKey = "";
  } else if (hasOverrideKey) {
    apiKey = override!.apiKey!.trim();
  } else if (originChanged) {
    if (isApiKeyOptional(provider, baseUrl)) {
      apiKey = "";
    } else if (saved.apiKey) {
      return {
        ok: false,
        provider,
        model,
        baseUrlHost,
        latencyMs: 0,
        error:
          "Demi keamanan, masukkan API key secara eksplisit saat mengetes origin Endpoint Base URL yang berbeda.",
      };
    } else {
      apiKey = "";
    }
  } else {
    apiKey = saved.apiKey;
  }

  const hasUsableAuth = Boolean(apiKey) || isApiKeyOptional(provider, baseUrl);
  if (!hasUsableAuth) {
    return {
      ok: false,
      provider,
      model,
      baseUrlHost,
      latencyMs: 0,
      error:
        "API key belum diisi. Masukkan API key di kolom konfigurasi atau simpan terlebih dahulu.",
    };
  }

  const mergedSettings: ResolvedAiSettings = {
    enabled: true,
    provider,
    baseUrl,
    baseUrlHost,
    apiKey,
    model,
    timeoutMs,
    source: saved.source,
  };

  const startedAt = Date.now();
  const llmRes = await callLlm({
    settings: mergedSettings,
    systemPrompt: "Kamu adalah asisten tes koneksi AI. Balas sangat singkat.",
    messages: [{ role: "user", content: "Balas singkat: OK" }],
    maxTokens: 256,
    temperature: 0,
  });
  const latencyMs = Math.max(0, Date.now() - startedAt);

  if (!llmRes.ok) {
    return {
      ok: false,
      provider,
      model,
      baseUrlHost,
      latencyMs,
      error: llmRes.error,
    };
  }

  return {
    ok: true,
    provider,
    model,
    baseUrlHost,
    latencyMs,
    replyPreview: llmRes.text.slice(0, 120),
  };
}

const OPINION_SIGNAL_LABEL_ID: Record<Signal, string> = {
  BUY: "BELI",
  HOLD: "TUNGGU",
  AVOID: "WASPADA",
};

function normalizeOpinionVerdict(raw: unknown): Signal {
  if (typeof raw !== "string") return "HOLD";
  const upper = raw.trim().toUpperCase();
  if (upper === "BUY" || upper === "BELI") return "BUY";
  if (
    upper === "AVOID" ||
    upper === "WASPADA" ||
    upper === "HINDARI" ||
    upper === "SELL" ||
    upper === "JUAL"
  ) {
    return "AVOID";
  }
  return "HOLD";
}

function normalizeCatalystSentiment(raw: unknown): CatalystSentiment {
  if (typeof raw !== "string") return "NETRAL";
  const upper = raw.trim().toUpperCase();
  if (upper.includes("POSITIF") || upper.includes("POSITIVE") || upper.includes("BULL")) {
    return "POSITIF";
  }
  if (upper.includes("NEGATIF") || upper.includes("NEGATIVE") || upper.includes("BEAR")) {
    return "NEGATIF";
  }
  if (upper.includes("TIDAK") || upper.includes("NONE") || upper.includes("NO_NEWS")) {
    return "TIDAK_ADA_BERITA";
  }
  return "NETRAL";
}

export function extractOpinionJson(
  rawText: string
): Omit<
  AiAnalystOpinion,
  "verdictLabelId" | "agreesWithQuant" | "model" | "generatedAt"
> | null {
  const cleaned = stripThinkingBlocks(rawText)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  try {
    const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as {
      verdict?: unknown;
      sinyal?: unknown;
      confidence?: unknown;
      keyakinan?: unknown;
      summary?: unknown;
      ringkasan?: unknown;
      bullCase?: unknown;
      alasanBeli?: unknown;
      bearCase?: unknown;
      risikoUtama?: unknown;
      catalystSentiment?: unknown;
      sentimenBerita?: unknown;
      catalystNote?: unknown;
      catatanBerita?: unknown;
      actionPlan?: unknown;
      rencanaAksi?: unknown;
    };

    const rawSummary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : typeof parsed.ringkasan === "string" && parsed.ringkasan.trim()
          ? parsed.ringkasan.trim()
          : "";

    if (!rawSummary) {
      return null;
    }

    const verdict = normalizeOpinionVerdict(parsed.verdict ?? parsed.sinyal);
    const rawConf = Number(parsed.confidence ?? parsed.keyakinan);
    const confidence = Number.isFinite(rawConf)
      ? Math.round(Math.min(95, Math.max(15, rawConf)))
      : 60;

    const bullCase = (
      parseStringArray(parsed.bullCase).length > 0
        ? parseStringArray(parsed.bullCase)
        : parseStringArray(parsed.alasanBeli)
    ).slice(0, 3);

    const bearCase = (
      parseStringArray(parsed.bearCase).length > 0
        ? parseStringArray(parsed.bearCase)
        : parseStringArray(parsed.risikoUtama)
    ).slice(0, 3);

    const catalystSentiment = normalizeCatalystSentiment(
      parsed.catalystSentiment ?? parsed.sentimenBerita
    );

    const rawCatalystNote =
      typeof parsed.catalystNote === "string" && parsed.catalystNote.trim()
        ? parsed.catalystNote.trim()
        : typeof parsed.catatanBerita === "string" && parsed.catatanBerita.trim()
          ? parsed.catatanBerita.trim()
          : "Pantau rilis laporan keuangan dan sentimen pasar terkini.";

    const rawActionPlan =
      typeof parsed.actionPlan === "string" && parsed.actionPlan.trim()
        ? parsed.actionPlan.trim()
        : typeof parsed.rencanaAksi === "string" && parsed.rencanaAksi.trim()
          ? parsed.rencanaAksi.trim()
          : "Gunakan batas risiko 0,5%–1,5% modal per transaksi dan patuhi level stop-loss.";

    return {
      verdict,
      confidence,
      summary: rawSummary,
      bullCase,
      bearCase,
      catalystSentiment,
      catalystNote: rawCatalystNote,
      actionPlan: rawActionPlan,
    };
  } catch {
    return null;
  }
}

export async function generateAiAnalystOpinion(
  input: {
    rec: RecommendationResult;
    fundamentals: AssetFundamentals;
    news: NewsItem[];
    playbook?: AiPlaybookId;
  },
  filePath?: string
): Promise<AiOpinionResponse> {
  const { rec, fundamentals, news, playbook = "auto" } = input;
  const resolvedPlaybook = resolvePlaybook(
    playbook,
    rec.horizon,
    rec.meta.category
  );
  const settings = getResolvedAiSettings(filePath);
  const hasUsableAuth =
    Boolean(settings.apiKey) ||
    isApiKeyOptional(settings.provider, settings.baseUrl);

  if (!settings.enabled || !hasUsableAuth) {
    return {
      ok: false,
      quantSignal: rec.signal,
      quantSignalLabelId: rec.signalLabelId,
      needsConfig: true,
      error: !settings.enabled
        ? "AI LLM sedang dinonaktifkan di Pengaturan AI. Aktifkan terlebih dahulu untuk menjalankan Opini AI Analis."
        : "API Key AI belum diatur. Buka Pengaturan AI untuk menghubungkan provider LLM Anda.",
    };
  }

  const useCache = filePath === undefined;
  const cacheKey = `${rec.symbol}|${rec.horizon}|${rec.regimeMode ?? "adaptive"}|${resolvedPlaybook.id}|${rec.indicators.price}|${news.length}|${settings.provider}|${settings.baseUrlHost}|${settings.model}`;
  if (useCache) {
    const cached = opinionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        ok: true,
        opinion: cached.value,
        quantSignal: rec.signal,
        quantSignalLabelId: rec.signalLabelId,
      };
    }
  }

  // Compact grounded payload so reasoning models finish quickly with minimal latency
  const compactFund: Record<string, unknown> = {};
  if (fundamentals.available) {
    if (fundamentals.marketCap !== null) compactFund.mcap = fundamentals.marketCap;
    if (fundamentals.peRatio !== null) compactFund.pe = fundamentals.peRatio;
    if (fundamentals.priceToBook !== null) compactFund.pbv = fundamentals.priceToBook;
    if (fundamentals.dividendYieldPct !== null) compactFund.divPct = fundamentals.dividendYieldPct;
    if (fundamentals.roePct !== null && fundamentals.roePct !== undefined) compactFund.roePct = fundamentals.roePct;
    if (fundamentals.revenueGrowthPct !== null && fundamentals.revenueGrowthPct !== undefined) compactFund.revGrowthPct = fundamentals.revenueGrowthPct;
    if (fundamentals.epsGrowthPct !== null && fundamentals.epsGrowthPct !== undefined) compactFund.epsGrowthPct = fundamentals.epsGrowthPct;
    if (fundamentals.profitMarginPct !== null && fundamentals.profitMarginPct !== undefined) compactFund.marginPct = fundamentals.profitMarginPct;
    if (fundamentals.freeCashflow !== null && fundamentals.freeCashflow !== undefined) compactFund.fcf = fundamentals.freeCashflow;
    if (fundamentals.payoutRatioPct !== null && fundamentals.payoutRatioPct !== undefined) compactFund.payoutPct = fundamentals.payoutRatioPct;
    if (fundamentals.debtToEquity !== null && fundamentals.debtToEquity !== undefined) compactFund.der = fundamentals.debtToEquity;
    if (fundamentals.upcomingEarningsDate !== null && fundamentals.upcomingEarningsDate !== undefined) compactFund.earningsDate = fundamentals.upcomingEarningsDate;
    if (fundamentals.daysToEarnings !== null && fundamentals.daysToEarnings !== undefined) compactFund.daysToEarnings = fundamentals.daysToEarnings;
    if (fundamentals.sector) compactFund.sector = fundamentals.sector;
    if (fundamentals.businessSummary) compactFund.bio = fundamentals.businessSummary.slice(0, 200);
  }

  const groundedPayload = {
    asset: {
      symbol: rec.symbol,
      name: rec.meta.name,
      category: rec.meta.category,
      currency: rec.meta.currency,
      horizon: rec.horizon,
    },
    quant: {
      signal: rec.signal,
      label: rec.signalLabelId,
      score: rec.score ?? null,
      setup: rec.setupLabel ?? null,
      price: rec.indicators.price,
      chg1dPct: rec.indicators.changePct,
      rsi14: rec.indicators.rsi14,
      rsi2: rec.indicators.rsi2 ?? null,
      sma20: rec.indicators.sma20,
      sma50: rec.indicators.sma50,
      sma200: rec.indicators.sma200,
      rs20dPct: rec.indicators.relativeStrength20dPct ?? null,
      bench: rec.indicators.benchmarkSymbol ?? null,
      sl: rec.levels.stopLoss,
      tp1: rec.levels.target1,
      rr: rec.levels.riskRewardRatio,
    },
    regime: {
      zone: rec.regimeUsed.zone,
      score: rec.regimeUsed.score,
      maxExpPct: rec.regimeUsed.maxExposurePct,
      mode: rec.regimeMode ?? "adaptive",
      spyDD: rec.regimeUsed.marketCycle?.spyDistribution?.riskLevel ?? null,
      jkseDD: rec.regimeUsed.marketCycle?.jkseDistribution?.riskLevel ?? null,
      spyFtd: rec.regimeUsed.marketCycle?.spyFtd?.state ?? null,
      jkseFtd: rec.regimeUsed.marketCycle?.jkseFtd?.state ?? null,
    },
    officialSkillChecks: (rec.skillSignals ?? []).map(
      (s) => `${s.skillId}:${s.status}(${s.detail})`
    ),
    backtest: rec.backtest
      ? {
          strategy: rec.backtest.strategyLabel ?? null,
          years: rec.backtest.periodYears ?? null,
          trades: rec.backtest.totalTrades,
          winRate: rec.backtest.winRatePct,
          pf: rec.backtest.profitFactor,
          expPct: rec.backtest.expectancyPct,
          stressOk: rec.backtest.survivesStressTest ?? false,
          maxDdPct: rec.backtest.maxDrawdownPct,
          bhMaxDdPct: rec.backtest.buyAndHoldMaxDrawdownPct ?? null,
          timeInMarketPct: rec.backtest.timeInMarketPct ?? null,
          oosWr: rec.backtest.oosWinRatePct ?? null,
          oosExp: rec.backtest.oosExpectancyPct ?? null,
        }
      : null,
    fundamentals: Object.keys(compactFund).length > 0 ? compactFund : null,
    news: news.slice(0, 4).map((item) => `${item.title} (${item.publisher})`),
  };

  const systemPrompt = [
    "Kamu adalah analis riset saham/crypto senior dalam Bahasa Indonesia yang memberikan SECOND OPINION INDEPENDEN.",
    `PLAYBOOK RESMI AKTIF (${resolvedPlaybook.label} · ${resolvedPlaybook.officialSkills.join(", ")}): ${resolvedPlaybook.rubricPrompt}`,
    "ATURAN KETAT:",
    "1. Nilai data teknikal, officialSkillChecks, backtest (termasuk stressOk), fundamental, regime/IBD DD/FTD, dan berita secara objektif sesuai playbook resmi di atas.",
    "2. Kamu BOLEH berbeda pendapat dari sinyal kuantitatif (quant.signal) bila rubrik playbook, valuasi, stress-test backtest, atau berita mendukung keputusan berbeda.",
    "3. JANGAN mengarang angka/berita di luar JSON. Jika news kosong, wajib isi catalystSentiment = \"TIDAK_ADA_BERITA\".",
    '4. Balas SINGKAT & HANYA JSON valid tanpa markdown: {"verdict":"BUY"|"HOLD"|"AVOID","confidence":0-100,"summary":"2 kalimat ringkas","bullCase":["maks 3 poin singkat"],"bearCase":["maks 3 poin singkat"],"catalystSentiment":"POSITIF"|"NETRAL"|"NEGATIF"|"TIDAK_ADA_BERITA","catalystNote":"1 kalimat","actionPlan":"1-2 kalimat taktis"}.',
  ].join("\n");

  const userPrompt = `Analisis dengan playbook ${resolvedPlaybook.label}:\n${JSON.stringify(
    groundedPayload
  )}`;

  const llmRes = await callLlm({
    settings,
    systemPrompt,
    messages: [{ role: "user", content: userPrompt }],
    maxTokens: 2048,
    temperature: 0.25,
  });

  if (!llmRes.ok) {
    return {
      ok: false,
      quantSignal: rec.signal,
      quantSignalLabelId: rec.signalLabelId,
      timedOut: llmRes.timedOut,
      timeoutSec: Math.round(settings.timeoutMs / 1000),
      error: llmRes.truncated
        ? "Respons AI Analis terpotong sebelum JSON selesai (batas token). Coba lagi atau gunakan model yang lebih ringkas."
        : llmRes.error,
    };
  }

  const parsed = extractOpinionJson(llmRes.text);
  if (!parsed) {
    return {
      ok: false,
      quantSignal: rec.signal,
      quantSignalLabelId: rec.signalLabelId,
      error: llmRes.truncated
        ? "Respons AI Analis terpotong sebelum JSON selesai (batas token)."
        : "Respons AI Analis tidak sesuai format JSON yang diharapkan.",
    };
  }

  const catalystSentiment: CatalystSentiment =
    news.length === 0 ? "TIDAK_ADA_BERITA" : parsed.catalystSentiment;

  const opinion: AiAnalystOpinion = {
    ...parsed,
    catalystSentiment,
    verdictLabelId: OPINION_SIGNAL_LABEL_ID[parsed.verdict],
    agreesWithQuant: parsed.verdict === rec.signal,
    playbookId: resolvedPlaybook.id,
    playbookLabel: resolvedPlaybook.label,
    officialSkills: [...resolvedPlaybook.officialSkills],
    model: settings.model,
    generatedAt: new Date().toISOString(),
  };

  if (useCache) {
    pruneCacheIfNeeded(opinionCache);
    opinionCache.set(cacheKey, {
      value: opinion,
      expiresAt: Date.now() + NARRATIVE_CACHE_TTL_MS,
    });
  }

  return {
    ok: true,
    opinion,
    quantSignal: rec.signal,
    quantSignalLabelId: rec.signalLabelId,
  };
}
