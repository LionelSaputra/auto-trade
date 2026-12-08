import {
  getResolvedAiSettings,
  isApiKeyOptional,
  isReasoningModelName,
  type ResolvedAiSettings,
} from "../aiSettings";
import {
  callConfiguredLlm,
  extractUrlSecrets,
  redactSecrets,
  stripThinkingBlocks,
} from "../llmClient";
import type {
  DexLessonMemory,
  DexLlmGateConfig,
  DexLlmVerdict,
  DexMode,
  DexPairSnapshot,
  DexSafetyReport,
} from "./types";

const DEFAULT_LLM_GATE_TIMEOUT_MS = 8_000;
const MAX_ACTIVE_LESSONS = 10;
const MAX_LESSON_CHARS = 220;
const MAX_RISK_FLAGS = 8;
const MAX_SUMMARY_CHARS = 600;

export interface RunDexLlmGateInput {
  mode: DexMode;
  config: DexLlmGateConfig;
  pair: DexPairSnapshot;
  safety: DexSafetyReport;
  lessons: DexLessonMemory[];
  settingsFilePath?: string;
  fetchImpl?: typeof fetch;
}

export interface RunDexLlmGateResult {
  allowed: boolean;
  verdict: DexLlmVerdict | null;
  warning?: string;
  blockedReason?: string;
}

function formatSafeLlmGateError(params: {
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
        "Endpoint atau model AI tidak ditemukan (HTTP 404). Periksa Base URL dan nama Model di Pengaturan AI.";
    } else if (httpStatus === 429) {
      msg = "Batas permintaan (rate limit) layanan AI tercapai (HTTP 429).";
    } else if (httpStatus >= 500) {
      msg = `Layanan AI sedang mengalami gangguan server (HTTP ${httpStatus}).`;
    } else {
      msg = `Layanan AI mengembalikan respons error (HTTP ${httpStatus}).`;
    }
  } else if (timedOut) {
    msg = `Permintaan LLM Gate timeout melebihi ${timeoutMs}ms.`;
  } else {
    const hostHint =
      baseUrlHost && baseUrlHost !== "invalid-url" ? ` (${baseUrlHost})` : "";
    msg = `Gagal terhubung ke layanan AI${hostHint}.`;
  }

  return redactSecrets(msg, secrets);
}

/**
 * Strips `<think>` blocks and optional markdown fences, then parses and strictly
 * validates the DEX LLM Gate JSON schema `{ verdict, confidence, riskFlags, summaryId }`.
 */
export function parseDexLlmVerdictJson(
  rawText: string
): Omit<DexLlmVerdict, "model" | "latencyMs" | "evaluatedAt"> | null {
  const cleaned = stripThinkingBlocks(rawText)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;

  // verdict: strictly "PASS" | "CAUTION" | "REJECT"
  if (typeof obj.verdict !== "string") {
    return null;
  }
  const upperVerdict = obj.verdict.trim().toUpperCase();
  if (
    upperVerdict !== "PASS" &&
    upperVerdict !== "CAUTION" &&
    upperVerdict !== "REJECT"
  ) {
    return null;
  }

  // confidence: finite 0..100
  const rawConfidence =
    typeof obj.confidence === "number"
      ? obj.confidence
      : typeof obj.confidence === "string" && obj.confidence.trim() !== ""
        ? Number(obj.confidence.trim())
        : Number.NaN;
  if (!Number.isFinite(rawConfidence)) {
    return null;
  }
  const confidence = Math.round(Math.min(100, Math.max(0, rawConfidence)));

  // riskFlags: string[] (optional -> [] if omitted, reject if non-array)
  if (obj.riskFlags !== undefined && !Array.isArray(obj.riskFlags)) {
    return null;
  }
  const riskFlags = Array.isArray(obj.riskFlags)
    ? obj.riskFlags
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().slice(0, 180))
        .filter(Boolean)
        .slice(0, MAX_RISK_FLAGS)
    : [];

  // summaryId: non-empty Bahasa Indonesia summary
  const summaryId =
    typeof obj.summaryId === "string"
      ? obj.summaryId.trim().slice(0, MAX_SUMMARY_CHARS)
      : "";
  if (!summaryId) {
    return null;
  }

  return {
    verdict: upperVerdict,
    confidence,
    riskFlags,
    summaryId,
  };
}

function buildCompactDexLlmPayload(
  pair: DexPairSnapshot,
  safety: DexSafetyReport,
  lessons: DexLessonMemory[]
): Record<string, unknown> {
  const nowMs = Date.now();
  const ageMinutes =
    typeof pair.pairCreatedAtMs === "number" &&
    Number.isFinite(pair.pairCreatedAtMs) &&
    pair.pairCreatedAtMs > 0 &&
    pair.pairCreatedAtMs <= nowMs
      ? Math.round(((nowMs - pair.pairCreatedAtMs) / 60_000) * 10) / 10
      : null;

  const txns5m = Math.max(0, pair.buys5m) + Math.max(0, pair.sells5m);
  const buyRatio5mPct =
    txns5m > 0 ? Math.round((pair.buys5m / txns5m) * 1000) / 10 : 0;

  const denomMcap = Math.max(
    Number.isFinite(pair.marketCapUsd) && pair.marketCapUsd > 0
      ? pair.marketCapUsd
      : 0,
    Number.isFinite(pair.fdvUsd) && pair.fdvUsd > 0 ? pair.fdvUsd : 0
  );
  const liqToMcapPct =
    denomMcap > 0 && Number.isFinite(pair.liquidityUsd)
      ? Math.round((pair.liquidityUsd / denomMcap) * 10000) / 100
      : null;

  const activeLessons = lessons
    .filter(
      (lesson) =>
        lesson.enabled === true &&
        typeof lesson.ruleText === "string" &&
        lesson.ruleText.trim().length > 0
    )
    .slice(0, MAX_ACTIVE_LESSONS)
    .map((lesson) => lesson.ruleText.trim().slice(0, MAX_LESSON_CHARS));

  return {
    token: {
      mint: pair.mint,
      symbol: pair.symbol,
      name: pair.name.slice(0, 80),
      dexId: pair.dexId,
      ageMinutes,
      hasSocials: pair.hasSocials,
      source: pair.source ?? null,
    },
    market: {
      priceUsd: pair.priceUsd,
      liquidityUsd: Math.round(pair.liquidityUsd),
      volume5mUsd: Math.round(pair.volume5mUsd),
      volume1hUsd: Math.round(pair.volume1hUsd),
      volume24hUsd: Math.round(pair.volume24hUsd),
      marketCapUsd: Math.round(pair.marketCapUsd),
      fdvUsd: Math.round(pair.fdvUsd),
      liqToMcapPct,
      buys5m: pair.buys5m,
      sells5m: pair.sells5m,
      buyRatio5mPct,
      priceChange5mPct: pair.priceChange5mPct,
      priceChange1hPct: pair.priceChange1hPct,
    },
    safety: {
      corePassed: safety.corePassed,
      warnings: safety.warnings,
      roundTripLossPct: safety.roundTripLossPct,
      buyPriceImpactPct: safety.buyPriceImpactPct,
      sellPriceImpactPct: safety.sellPriceImpactPct,
      helius: safety.helius
        ? {
            isToken2022: safety.helius.isToken2022,
            mintAuthorityRevoked: safety.helius.mintAuthority === null,
            freezeAuthorityRevoked: safety.helius.freezeAuthority === null,
            transferFeePct: safety.helius.transferFeePct,
            top10RawPct: safety.helius.top10RawPct,
            top10ExLpPct: safety.helius.top10ExLpPct,
            largestHolderPct: safety.helius.largestHolderPct,
            excludedLpVaultCount: safety.helius.excludedLpVaultCount,
          }
        : null,
      mobula: safety.mobula
        ? {
            available: safety.mobula.available,
            isHoneypot: safety.mobula.isHoneypot,
            devHoldingsPct: safety.mobula.devHoldingsPct,
            insidersHoldingsPct: safety.mobula.insidersHoldingsPct,
            bundlersHoldingsPct: safety.mobula.bundlersHoldingsPct,
            snipersHoldingsPct: safety.mobula.snipersHoldingsPct,
            buyTaxPct: safety.mobula.buyTaxPct,
            sellTaxPct: safety.mobula.sellTaxPct,
            lpLockedPct: safety.mobula.lpLockedPct,
            holdersCount: safety.mobula.holdersCount,
          }
        : null,
    },
    lessons: activeLessons,
  };
}

function handleGateFailure(params: {
  mode: DexMode;
  config: DexLlmGateConfig;
  reason: string;
  secrets: string[];
}): RunDexLlmGateResult {
  const safeReason = redactSecrets(params.reason, params.secrets);

  if (params.config.mode === "advisory") {
    return {
      allowed: true,
      verdict: null,
      warning: safeReason,
    };
  }

  // Veto mode: Live is strictly fail-closed; Paper follows failClosedPaper
  if (params.mode === "live" || params.config.failClosedPaper) {
    return {
      allowed: false,
      verdict: null,
      blockedReason: `LLM Gate (Veto) memblokir entry (fail-closed): ${safeReason}`,
    };
  }

  return {
    allowed: true,
    verdict: null,
    warning: `LLM Gate (Veto Paper) dilewati dengan peringatan: ${safeReason}`,
  };
}

async function callDexLlmEndpoint(params: {
  settings: ResolvedAiSettings;
  timeoutMs: number;
  systemPrompt: string;
  userPrompt: string;
  secrets: string[];
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const { settings, timeoutMs, systemPrompt, userPrompt, secrets, fetchImpl } =
    params;
  const maxTokens = isReasoningModelName(settings.model) ? 2048 : 1024;

  const res = await callConfiguredLlm({
    settings,
    systemPrompt,
    messages: [{ role: "user", content: userPrompt }],
    maxTokens,
    temperature: 0.2,
    timeoutMs,
    secrets,
    fetchImpl,
  });

  if (res.ok) {
    return { ok: true, text: res.text };
  }
  if (res.kind === "http") {
    return {
      ok: false,
      error: formatSafeLlmGateError({
        httpStatus: res.httpStatus,
        timeoutMs,
        baseUrlHost: settings.baseUrlHost,
        secrets,
      }),
    };
  }
  if (res.kind === "timeout") {
    return {
      ok: false,
      error: formatSafeLlmGateError({
        timedOut: true,
        timeoutMs,
        baseUrlHost: settings.baseUrlHost,
        secrets,
      }),
    };
  }
  if (res.kind === "invalid_json" || res.kind === "empty") {
    return {
      ok: false,
      error:
        res.kind === "empty"
          ? "Server AI mengembalikan jawaban kosong."
          : res.error,
    };
  }
  return {
    ok: false,
    error: formatSafeLlmGateError({
      timeoutMs,
      baseUrlHost: settings.baseUrlHost,
      secrets,
    }),
  };
}

/**
 * Stage 4 Optional LLM Second-Opinion Gate.
 * Reuses LiTrade's configured Anthropic or OpenAI-compatible provider with a dedicated
 * fast timeout (default 8s), injects up to 10 enabled Lesson Memory notes, strips `<think>`
 * blocks before strict JSON extraction, and never leaks API keys in warnings or errors.
 */
export async function runDexLlmGate(
  input: RunDexLlmGateInput
): Promise<RunDexLlmGateResult> {
  const { mode, config, pair, safety, lessons, settingsFilePath, fetchImpl } =
    input;

  if (config.mode === "off") {
    return { allowed: true, verdict: null };
  }

  const settings = getResolvedAiSettings(settingsFilePath);
  const secrets = [
    settings.apiKey,
    ...extractUrlSecrets(settings.baseUrl),
  ].filter(Boolean);

  const hasUsableAuth =
    Boolean(settings.apiKey) ||
    isApiKeyOptional(settings.provider, settings.baseUrl);
  if (!settings.enabled || !hasUsableAuth) {
    const reason = !settings.enabled
      ? "AI LLM sedang dinonaktifkan di Pengaturan AI."
      : "API Key AI LLM belum dikonfigurasi di Pengaturan AI.";
    return handleGateFailure({ mode, config, reason, secrets });
  }

  const timeoutMs =
    typeof config.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs > 0
      ? Math.round(config.timeoutMs)
      : DEFAULT_LLM_GATE_TIMEOUT_MS;

  const systemPrompt = [
    "Kamu adalah analis risiko DEX Solana yang ringkas, objektif, dan ramah pemula dalam Bahasa Indonesia.",
    "ATURAN KETAT:",
    "1. Evaluasi kandidat token HANYA berdasarkan data JSON di bawah dan daftar lessons aktif. Jangan mengarang metrik.",
    "2. Perhatikan risiko likuiditas tipis, lonjakan harga FOMO, konsentrasi holder/dev/bundler, biaya/impact swap, dan peringatan keamanan.",
    '3. Balas HANYA JSON valid tanpa markdown atau teks tambahan: {"verdict":"PASS"|"CAUTION"|"REJECT","confidence":0-100,"riskFlags":["string Bahasa Indonesia"],"summaryId":"2-3 kalimat ringkas Bahasa Indonesia untuk pemula"}.',
  ].join("\n");

  const payload = buildCompactDexLlmPayload(pair, safety, lessons);
  const userPrompt = `Evaluasi kandidat DEX Solana berikut:\n${JSON.stringify(payload)}`;

  const startedAt = Date.now();
  const llmRes = await callDexLlmEndpoint({
    settings,
    timeoutMs,
    systemPrompt,
    userPrompt,
    secrets,
    fetchImpl,
  });
  const latencyMs = Math.max(0, Date.now() - startedAt);

  if (!llmRes.ok) {
    return handleGateFailure({
      mode,
      config,
      reason: llmRes.error,
      secrets,
    });
  }

  const parsed = parseDexLlmVerdictJson(llmRes.text);
  if (!parsed) {
    return handleGateFailure({
      mode,
      config,
      reason: "Respons LLM Gate tidak sesuai format JSON verdict yang valid.",
      secrets,
    });
  }

  const verdict: DexLlmVerdict = {
    verdict: parsed.verdict,
    confidence: parsed.confidence,
    riskFlags: parsed.riskFlags.map((flag) => redactSecrets(flag, secrets)),
    summaryId: redactSecrets(parsed.summaryId, secrets),
    model: settings.model,
    latencyMs,
    evaluatedAt: new Date().toISOString(),
  };

  if (config.mode === "advisory") {
    return {
      allowed: true,
      verdict,
    };
  }

  // Veto mode decision
  if (verdict.verdict === "REJECT") {
    return {
      allowed: false,
      verdict,
      blockedReason: `LLM Gate (Veto) menolak token (${verdict.confidence}%): ${verdict.summaryId}`,
    };
  }

  if (verdict.verdict === "CAUTION") {
    if (config.blockOnCaution) {
      return {
        allowed: false,
        verdict,
        blockedReason: `LLM Gate (Veto) memblokir status CAUTION (${verdict.confidence}%): ${verdict.summaryId}`,
      };
    }
    return {
      allowed: true,
      verdict,
      warning: `LLM Gate memberi peringatan CAUTION (${verdict.confidence}%): ${verdict.summaryId}`,
    };
  }

  return {
    allowed: true,
    verdict,
  };
}
