import crypto from "node:crypto";
import {
  getResolvedAiSettings,
  isApiKeyOptional,
  isReasoningModelName,
  resolveAnthropicMessagesUrl,
  resolveOpenAiChatUrl,
  type ResolvedAiSettings,
} from "../aiSettings";
import type { DexDatabase } from "./db";
import {
  clampFilterConfig,
  DEX_FILTER_HARD_BOUNDS,
  DEX_FILTER_PRESETS,
} from "./presets";
import type {
  DexClosedTrade,
  DexConfig,
  DexEntrySnapshot,
  DexFilterConfig,
  DexLearningProposal,
  DexMode,
  DexPresetId,
} from "./types";

export const MIN_LEARNING_LOGICAL_TRADES = 10;
export const SMALL_SAMPLE_WARNING_THRESHOLD = 20;
export const MAX_PROPOSED_LESSONS = 3;
export const MAX_ENABLED_LESSONS = 10;

const MAX_LESSON_LENGTH = 240;
const MIN_TRADES_ERROR_MSG =
  "Minimal 10 trade tertutup untuk menjalankan analisis AI Self-Learning.";

const ALLOWED_FILTER_KEYS = Object.keys(
  DEX_FILTER_HARD_BOUNDS
) as Array<keyof DexFilterConfig>;
const ALLOWED_FILTER_KEY_SET = new Set<string>(ALLOWED_FILTER_KEYS);

const LIQUIDITY_BUCKETS = ["<25k", "25k-50k", "50k-150k", ">=150k"] as const;
const TOKEN_AGE_BUCKETS = ["<10m", "10m-30m", "30m-180m", ">=180m"] as const;
const BUY_RATIO_BUCKETS = ["<0.55", "0.55-0.65", ">=0.65"] as const;
const TOP10_HOLDER_BUCKETS = ["<=25%", "25%-35%", ">35%"] as const;
const LLM_VERDICT_BUCKETS = ["PASS", "CAUTION", "REJECT", "NONE"] as const;

export interface DexLearningBucketStat {
  bucket: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  totalPnlSol: number;
  avgPnlPct: number;
  expectancySol: number;
}

export interface DexLearningStatsReport {
  totalSlices: number;
  logicalTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  totalPnlSol: number;
  grossProfitSol: number;
  grossLossSol: number;
  expectancySol: number;
  expectancyPct: number;
  profitFactor: number | null;
  avgMaePct: number;
  avgMfePct: number;
  avgHoldMinutes: number;
  byExitReason: DexLearningBucketStat[];
  byLiquidityUsd: DexLearningBucketStat[];
  byTokenAgeMinutes: DexLearningBucketStat[];
  byBuyRatio5m: DexLearningBucketStat[];
  byTop10HolderPct: DexLearningBucketStat[];
  byLlmVerdict: DexLearningBucketStat[];
}

export type LearningStatsReport = DexLearningStatsReport;

interface LogicalTrade {
  positionId: string;
  mode: DexMode;
  symbol: string;
  sliceCount: number;
  entrySol: number;
  realizedPnlSol: number;
  realizedPnlPct: number;
  maePct: number;
  mfePct: number;
  holdMinutes: number;
  exitReason: string;
  openedAt: string;
  closedAt: string;
  entrySnapshot: DexEntrySnapshot | null;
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
  | { ok: false; error: string };

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function safeFinite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function compareSlicesChronologically(
  a: DexClosedTrade,
  b: DexClosedTrade
): number {
  const aMs = Date.parse(a.closedAt);
  const bMs = Date.parse(b.closedAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  if (a.closedAt !== b.closedAt) {
    return a.closedAt.localeCompare(b.closedAt);
  }
  const aPartial = a.isPartialSlice ? 0 : 1;
  const bPartial = b.isPartialSlice ? 0 : 1;
  if (aPartial !== bPartial) {
    return aPartial - bPartial;
  }
  return a.id.localeCompare(b.id);
}

function aggregateLogicalTrades(trades: DexClosedTrade[]): LogicalTrade[] {
  const groups = new Map<string, DexClosedTrade[]>();

  for (const trade of trades) {
    const key = trade.positionId?.trim() || trade.id;
    const list = groups.get(key);
    if (list) {
      list.push(trade);
    } else {
      groups.set(key, [trade]);
    }
  }

  const result: LogicalTrade[] = [];

  for (const [positionId, rawSlices] of groups.entries()) {
    const slices = [...rawSlices].sort(compareSlicesChronologically);
    const first = slices[0];
    const last = slices[slices.length - 1];

    let totalEntrySol = 0;
    let totalRealizedPnlSol = 0;
    let maePct = Number.POSITIVE_INFINITY;
    let mfePct = Number.NEGATIVE_INFINITY;
    let holdMinutes = 0;
    let snapshot: DexEntrySnapshot | null = null;

    for (const s of slices) {
      totalEntrySol += safeFinite(s.entrySol, 0);
      totalRealizedPnlSol += safeFinite(s.realizedPnlSol, 0);

      if (typeof s.maePct === "number" && Number.isFinite(s.maePct)) {
        maePct = Math.min(maePct, s.maePct);
      }
      if (typeof s.mfePct === "number" && Number.isFinite(s.mfePct)) {
        mfePct = Math.max(mfePct, s.mfePct);
      }
      if (typeof s.holdMinutes === "number" && Number.isFinite(s.holdMinutes)) {
        holdMinutes = Math.max(holdMinutes, Math.max(0, s.holdMinutes));
      }
      if (!snapshot && s.entrySnapshot) {
        snapshot = s.entrySnapshot;
      }
    }

    let realizedPnlPct: number;
    if (
      slices.length === 1 &&
      typeof first.realizedPnlPct === "number" &&
      Number.isFinite(first.realizedPnlPct)
    ) {
      realizedPnlPct = first.realizedPnlPct;
    } else if (totalEntrySol > 0) {
      realizedPnlPct = (totalRealizedPnlSol / totalEntrySol) * 100;
    } else {
      const pctSum = slices.reduce(
        (acc, s) => acc + safeFinite(s.realizedPnlPct, 0),
        0
      );
      realizedPnlPct = slices.length > 0 ? pctSum / slices.length : 0;
    }

    const exitReason = last.exitReason?.trim() || "UNKNOWN";

    result.push({
      positionId,
      mode: last.mode,
      symbol: last.symbol || first.symbol || "UNKNOWN",
      sliceCount: slices.length,
      entrySol: totalEntrySol,
      realizedPnlSol: totalRealizedPnlSol,
      realizedPnlPct,
      maePct: Number.isFinite(maePct) ? maePct : 0,
      mfePct: Number.isFinite(mfePct) ? mfePct : 0,
      holdMinutes,
      exitReason,
      openedAt: first.openedAt,
      closedAt: last.closedAt,
      entrySnapshot: snapshot,
    });
  }

  return result;
}

function getEntryLiquidityUsd(trade: LogicalTrade): number | null {
  const val = trade.entrySnapshot?.metrics?.liquidityUsd;
  return typeof val === "number" && Number.isFinite(val) && val >= 0
    ? val
    : null;
}

function getEntryTokenAgeMinutes(trade: LogicalTrade): number | null {
  const createdMs = trade.entrySnapshot?.metrics?.pairCreatedAtMs;
  if (
    typeof createdMs !== "number" ||
    !Number.isFinite(createdMs) ||
    createdMs <= 0
  ) {
    return null;
  }
  const openedMs = Date.parse(trade.openedAt);
  const refMs = Number.isFinite(openedMs)
    ? openedMs
    : Date.parse(trade.entrySnapshot?.metrics?.fetchedAt ?? "");
  if (!Number.isFinite(refMs) || refMs <= 0) {
    return null;
  }
  return Math.max(0, (refMs - createdMs) / 60_000);
}

function getEntryBuyRatio5m(trade: LogicalTrade): number | null {
  const metrics = trade.entrySnapshot?.metrics;
  if (!metrics) return null;
  const buys = safeFinite(metrics.buys5m, -1);
  const sells = safeFinite(metrics.sells5m, -1);
  if (buys < 0 || sells < 0) return null;
  const total = buys + sells;
  if (total <= 0) return null;
  return buys / total;
}

function getEntryTop10HolderPct(trade: LogicalTrade): number | null {
  const safety = trade.entrySnapshot?.safety;
  if (!safety) return null;
  const candidates = [
    safety.helius?.top10ExLpPct,
    safety.mobula?.top10HoldingsPct,
    safety.helius?.top10RawPct,
  ];
  for (const candidate of candidates) {
    if (
      typeof candidate === "number" &&
      Number.isFinite(candidate) &&
      candidate >= 0
    ) {
      return candidate;
    }
  }
  return null;
}

function getEntryLlmVerdict(
  trade: LogicalTrade
): (typeof LLM_VERDICT_BUCKETS)[number] {
  const verdict = trade.entrySnapshot?.llm?.verdict;
  if (verdict === "PASS" || verdict === "CAUTION" || verdict === "REJECT") {
    return verdict;
  }
  return "NONE";
}

function classifyLiquidityBucket(val: number | null): string {
  if (val === null) return "UNKNOWN";
  if (val < 25_000) return "<25k";
  if (val < 50_000) return "25k-50k";
  if (val < 150_000) return "50k-150k";
  return ">=150k";
}

function classifyTokenAgeBucket(ageMinutes: number | null): string {
  if (ageMinutes === null) return "UNKNOWN";
  if (ageMinutes < 10) return "<10m";
  if (ageMinutes < 30) return "10m-30m";
  if (ageMinutes < 180) return "30m-180m";
  return ">=180m";
}

function classifyBuyRatioBucket(ratio: number | null): string {
  if (ratio === null) return "UNKNOWN";
  if (ratio < 0.55) return "<0.55";
  if (ratio < 0.65) return "0.55-0.65";
  return ">=0.65";
}

function classifyTop10Bucket(pct: number | null): string {
  if (pct === null) return "UNKNOWN";
  if (pct <= 25) return "<=25%";
  if (pct <= 35) return "25%-35%";
  return ">35%";
}

function buildOrderedBuckets(
  trades: LogicalTrade[],
  orderedLabels: readonly string[],
  classifier: (trade: LogicalTrade) => string
): DexLearningBucketStat[] {
  const map = new Map<
    string,
    { trades: number; wins: number; losses: number; totalPnlSol: number; totalPnlPct: number }
  >();

  for (const label of orderedLabels) {
    map.set(label, {
      trades: 0,
      wins: 0,
      losses: 0,
      totalPnlSol: 0,
      totalPnlPct: 0,
    });
  }

  for (const t of trades) {
    const label = classifier(t);
    let acc = map.get(label);
    if (!acc) {
      acc = {
        trades: 0,
        wins: 0,
        losses: 0,
        totalPnlSol: 0,
        totalPnlPct: 0,
      };
      map.set(label, acc);
    }
    acc.trades += 1;
    if (t.realizedPnlSol > 0) acc.wins += 1;
    else if (t.realizedPnlSol < 0) acc.losses += 1;
    acc.totalPnlSol += t.realizedPnlSol;
    acc.totalPnlPct += t.realizedPnlPct;
  }

  const keys = [...orderedLabels];
  for (const extraKey of map.keys()) {
    if (!keys.includes(extraKey)) {
      keys.push(extraKey);
    }
  }

  return keys.map((bucket) => {
    const acc = map.get(bucket)!;
    const count = acc.trades;
    return {
      bucket,
      trades: count,
      wins: acc.wins,
      losses: acc.losses,
      winRatePct: count > 0 ? roundTo((acc.wins / count) * 100, 2) : 0,
      totalPnlSol: roundTo(acc.totalPnlSol, 6),
      avgPnlPct: count > 0 ? roundTo(acc.totalPnlPct / count, 2) : 0,
      expectancySol: count > 0 ? roundTo(acc.totalPnlSol / count, 6) : 0,
    };
  });
}

function buildDynamicExitReasonBuckets(
  trades: LogicalTrade[]
): DexLearningBucketStat[] {
  const map = new Map<
    string,
    { trades: number; wins: number; losses: number; totalPnlSol: number; totalPnlPct: number }
  >();

  for (const t of trades) {
    const label = t.exitReason;
    let acc = map.get(label);
    if (!acc) {
      acc = {
        trades: 0,
        wins: 0,
        losses: 0,
        totalPnlSol: 0,
        totalPnlPct: 0,
      };
      map.set(label, acc);
    }
    acc.trades += 1;
    if (t.realizedPnlSol > 0) acc.wins += 1;
    else if (t.realizedPnlSol < 0) acc.losses += 1;
    acc.totalPnlSol += t.realizedPnlSol;
    acc.totalPnlPct += t.realizedPnlPct;
  }

  return Array.from(map.entries())
    .map(([bucket, acc]) => {
      const count = acc.trades;
      return {
        bucket,
        trades: count,
        wins: acc.wins,
        losses: acc.losses,
        winRatePct: count > 0 ? roundTo((acc.wins / count) * 100, 2) : 0,
        totalPnlSol: roundTo(acc.totalPnlSol, 6),
        avgPnlPct: count > 0 ? roundTo(acc.totalPnlPct / count, 2) : 0,
        expectancySol: count > 0 ? roundTo(acc.totalPnlSol / count, 6) : 0,
      };
    })
    .sort((a, b) => b.trades - a.trades || a.bucket.localeCompare(b.bucket));
}

export function computeDeterministicLearningStats(
  trades: DexClosedTrade[]
): DexLearningStatsReport {
  const logical = aggregateLogicalTrades(trades);
  const count = logical.length;

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let totalPnlSol = 0;
  let grossProfitSol = 0;
  let grossLossSol = 0;
  let totalPnlPct = 0;
  let totalMaePct = 0;
  let totalMfePct = 0;
  let totalHoldMinutes = 0;

  for (const t of logical) {
    totalPnlSol += t.realizedPnlSol;
    totalPnlPct += t.realizedPnlPct;
    totalMaePct += t.maePct;
    totalMfePct += t.mfePct;
    totalHoldMinutes += t.holdMinutes;

    if (t.realizedPnlSol > 0) {
      wins += 1;
      grossProfitSol += t.realizedPnlSol;
    } else if (t.realizedPnlSol < 0) {
      losses += 1;
      grossLossSol += Math.abs(t.realizedPnlSol);
    } else {
      breakevens += 1;
    }
  }

  const profitFactor =
    grossLossSol > 0 ? roundTo(grossProfitSol / grossLossSol, 4) : null;

  return {
    totalSlices: trades.length,
    logicalTrades: count,
    wins,
    losses,
    breakevens,
    winRatePct: count > 0 ? roundTo((wins / count) * 100, 2) : 0,
    totalPnlSol: roundTo(totalPnlSol, 6),
    grossProfitSol: roundTo(grossProfitSol, 6),
    grossLossSol: roundTo(grossLossSol, 6),
    expectancySol: count > 0 ? roundTo(totalPnlSol / count, 6) : 0,
    expectancyPct: count > 0 ? roundTo(totalPnlPct / count, 2) : 0,
    profitFactor,
    avgMaePct: count > 0 ? roundTo(totalMaePct / count, 2) : 0,
    avgMfePct: count > 0 ? roundTo(totalMfePct / count, 2) : 0,
    avgHoldMinutes: count > 0 ? roundTo(totalHoldMinutes / count, 2) : 0,
    byExitReason: buildDynamicExitReasonBuckets(logical),
    byLiquidityUsd: buildOrderedBuckets(logical, LIQUIDITY_BUCKETS, (t) =>
      classifyLiquidityBucket(getEntryLiquidityUsd(t))
    ),
    byTokenAgeMinutes: buildOrderedBuckets(logical, TOKEN_AGE_BUCKETS, (t) =>
      classifyTokenAgeBucket(getEntryTokenAgeMinutes(t))
    ),
    byBuyRatio5m: buildOrderedBuckets(logical, BUY_RATIO_BUCKETS, (t) =>
      classifyBuyRatioBucket(getEntryBuyRatio5m(t))
    ),
    byTop10HolderPct: buildOrderedBuckets(logical, TOP10_HOLDER_BUCKETS, (t) =>
      classifyTop10Bucket(getEntryTop10HolderPct(t))
    ),
    byLlmVerdict: buildOrderedBuckets(logical, LLM_VERDICT_BUCKETS, (t) =>
      getEntryLlmVerdict(t)
    ),
  };
}

function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

function scrubSecret(text: string, secret: string): string {
  if (!secret) return text;
  let cleaned = text.split(secret).join("[REDACTED]");
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    cleaned = cleaned.split(encoded).join("[REDACTED]");
  }
  return cleaned;
}

function formatSafeLlmError(
  err: unknown,
  settings: ResolvedAiSettings,
  httpStatus?: number,
  aborted = false
): string {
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
  } else if (aborted || (err instanceof Error && err.name === "AbortError")) {
    const sec = Math.max(1, Math.round(settings.timeoutMs / 1000));
    msg = `Permintaan analisis AI Self-Learning timeout melebihi ${sec} detik.`;
  } else {
    const hostHint =
      settings.baseUrlHost && settings.baseUrlHost !== "invalid-url"
        ? ` (${settings.baseUrlHost})`
        : "";
    msg = `Gagal terhubung ke layanan AI${hostHint}. Periksa koneksi internet atau konfigurasi Pengaturan AI.`;
  }
  return scrubSecret(msg, settings.apiKey);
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

async function callSelfLearningLlm(params: {
  settings: ResolvedAiSettings;
  systemPrompt: string;
  userPrompt: string;
  fetchImpl: typeof fetch;
}): Promise<LlmCallResult> {
  const { settings, systemPrompt, userPrompt, fetchImpl } = params;
  const maxTokens = isReasoningModelName(settings.model) ? 4096 : 1800;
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
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: settings.model,
          max_tokens: maxTokens,
          temperature: 0.2,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      });
    } else {
      const endpoint = resolveAnthropicMessagesUrl(settings.baseUrl);
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "x-api-key": settings.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: settings.model,
          max_tokens: maxTokens,
          temperature: 0.2,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      });
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        error: formatSafeLlmError(null, settings, res.status),
      };
    }

    let rawData: unknown;
    try {
      rawData = await res.json();
    } catch (jsonErr) {
      if (
        controller.signal.aborted ||
        (jsonErr instanceof Error && jsonErr.name === "AbortError")
      ) {
        return {
          ok: false,
          error: formatSafeLlmError(jsonErr, settings, undefined, true),
        };
      }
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
          .filter(
            (block) => block.type === "text" && typeof block.text === "string"
          )
          .map((block) => block.text ?? "")
          .join("\n")
          .trim()
      );
      truncated = data.stop_reason === "max_tokens";
    }

    if (!text) {
      return {
        ok: false,
        error: truncated
          ? "Respons AI Self-Learning terpotong sebelum jawaban selesai (batas token)."
          : "Server AI mengembalikan jawaban kosong.",
      };
    }

    return { ok: true, text, truncated };
  } catch (err) {
    return {
      ok: false,
      error: formatSafeLlmError(err, settings, undefined, controller.signal.aborted),
    };
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeAllowedFilterDiff(raw: unknown): Partial<DexFilterConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const source = raw as Record<string, unknown>;
  const safe: Partial<DexFilterConfig> = {};

  for (const key of ALLOWED_FILTER_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      continue;
    }
    const val = source[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      safe[key] = val;
    }
  }

  return safe;
}

function sanitizeProposedLessons(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const lessons: string[] = [];

  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.replace(/\s+/g, " ").trim().slice(0, MAX_LESSON_LENGTH);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lessons.push(normalized);
    if (lessons.length >= MAX_PROPOSED_LESSONS) {
      break;
    }
  }

  return lessons;
}

function parseLlmProposalJson(rawText: string): {
  diagnosisId: string;
  rawFilterDiff: Partial<DexFilterConfig>;
  proposedLessons: string[];
} | null {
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
    const parsed = JSON.parse(
      cleaned.slice(firstBrace, lastBrace + 1)
    ) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const rawDiagnosis =
      typeof parsed.diagnosisId === "string" && parsed.diagnosisId.trim()
        ? parsed.diagnosisId.trim()
        : typeof parsed.diagnosis === "string" && parsed.diagnosis.trim()
          ? parsed.diagnosis.trim()
          : "";

    if (!rawDiagnosis) {
      return null;
    }

    const rawChanges =
      parsed.proposedFilterChanges !== undefined
        ? parsed.proposedFilterChanges
        : parsed.proposedFilterDiff;

    return {
      diagnosisId: rawDiagnosis.slice(0, 1_500),
      rawFilterDiff: sanitizeAllowedFilterDiff(rawChanges),
      proposedLessons: sanitizeProposedLessons(parsed.proposedLessons),
    };
  } catch {
    return null;
  }
}

function summarizeTradeForPrompt(trade: LogicalTrade): Record<string, unknown> {
  const liq = getEntryLiquidityUsd(trade);
  const age = getEntryTokenAgeMinutes(trade);
  const buyRatio = getEntryBuyRatio5m(trade);
  const top10 = getEntryTop10HolderPct(trade);
  return {
    symbol: trade.symbol,
    mode: trade.mode,
    realizedPnlSol: roundTo(trade.realizedPnlSol, 4),
    realizedPnlPct: roundTo(trade.realizedPnlPct, 2),
    maePct: roundTo(trade.maePct, 2),
    mfePct: roundTo(trade.mfePct, 2),
    holdMinutes: roundTo(trade.holdMinutes, 1),
    exitReason: trade.exitReason,
    liquidityUsd: liq !== null ? Math.round(liq) : null,
    tokenAgeMinutes: age !== null ? roundTo(age, 1) : null,
    buyRatio5m: buyRatio !== null ? roundTo(buyRatio, 3) : null,
    top10HolderPct: top10 !== null ? roundTo(top10, 2) : null,
    roundTripLossPct: trade.entrySnapshot?.safety?.roundTripLossPct ?? null,
    llmVerdict: getEntryLlmVerdict(trade),
  };
}

function buildClampedProposalDiff(
  rawAllowedDiff: Partial<DexFilterConfig>,
  currentFilter: DexFilterConfig
): { proposedFilterDiff: Partial<DexFilterConfig>; clampedFields: string[] } {
  const { config: clampedConfig, clampedFields } = clampFilterConfig(
    rawAllowedDiff,
    currentFilter
  );

  const clampedSet = new Set(clampedFields);
  const proposedFilterDiff: Partial<DexFilterConfig> = {};

  for (const key of ALLOWED_FILTER_KEYS) {
    if (!ALLOWED_FILTER_KEY_SET.has(key)) continue;
    const wasProposed = rawAllowedDiff[key] !== undefined;
    const valueChanged = clampedConfig[key] !== currentFilter[key];
    const wasClamped = wasProposed && clampedSet.has(key);

    if (valueChanged || wasClamped) {
      proposedFilterDiff[key] = clampedConfig[key];
    }
  }

  return {
    proposedFilterDiff,
    clampedFields,
  };
}

function detectMatchingPresetId(filter: DexFilterConfig): DexPresetId {
  const presetIds: Array<Exclude<DexPresetId, "custom">> = [
    "conservative",
    "balanced",
    "aggressive",
  ];
  for (const presetId of presetIds) {
    const preset = DEX_FILTER_PRESETS[presetId];
    const matches = ALLOWED_FILTER_KEYS.every((key) => filter[key] === preset[key]);
    if (matches) {
      return presetId;
    }
  }
  return "custom";
}

export async function generateLearningProposal(input: {
  db: DexDatabase;
  modeFilter: "paper" | "live" | "all";
  settingsFilePath?: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; proposal: DexLearningProposal; smallSampleWarning: boolean }
  | { ok: false; error: string }
> {
  const trades =
    input.modeFilter === "all"
      ? input.db.listClosedTrades()
      : input.db.listClosedTrades({ mode: input.modeFilter });

  const stats = computeDeterministicLearningStats(trades);
  const sampleSize = stats.logicalTrades;

  if (sampleSize < MIN_LEARNING_LOGICAL_TRADES) {
    return {
      ok: false,
      error: MIN_TRADES_ERROR_MSG,
    };
  }

  const smallSampleWarning = sampleSize < SMALL_SAMPLE_WARNING_THRESHOLD;
  const aiSettings = getResolvedAiSettings(input.settingsFilePath);
  const hasUsableAuth =
    Boolean(aiSettings.apiKey) ||
    isApiKeyOptional(aiSettings.provider, aiSettings.baseUrl);

  if (!aiSettings.enabled) {
    return {
      ok: false,
      error:
        "AI LLM sedang dinonaktifkan di Pengaturan AI. Aktifkan terlebih dahulu untuk menjalankan AI Self-Learning.",
    };
  }

  if (!hasUsableAuth) {
    return {
      ok: false,
      error:
        "API Key AI belum diatur. Buka Pengaturan AI untuk menghubungkan provider LLM Anda.",
    };
  }

  const currentConfig = input.db.getConfig();
  const activeLessons = input.db.listLessons(true);
  const logical = aggregateLogicalTrades(trades);
  const sortedByPnl = [...logical].sort(
    (a, b) => b.realizedPnlPct - a.realizedPnlPct
  );
  const bestTrades = sortedByPnl.slice(0, 3).map(summarizeTradeForPrompt);
  const worstTrades = [...sortedByPnl]
    .reverse()
    .slice(0, 3)
    .map(summarizeTradeForPrompt);

  const systemPrompt = [
    "Kamu adalah analis postmortem kuantitatif untuk bot trading DEX Solana (LiTrade) yang ramah pemula dalam Bahasa Indonesia.",
    "ATURAN KETAT:",
    "1. Analisis HANYA berdasarkan statistik deterministik dan sampel trade yang diberikan. JANGAN mengarang angka.",
    "2. Core Safety Checks (mintAuthority, freezeAuthority, Token-2022 malicious extensions, Jupiter round-trip) bersifat IMMUTABLE dan TIDAK BOLEH diubah atau dinonaktifkan.",
    `3. Untuk proposedFilterChanges, HANYA gunakan key numerik valid berikut: ${ALLOWED_FILTER_KEYS.join(", ")}. Sertakan hanya parameter yang memang perlu diubah, dalam batas hardBounds (catatan: minBuyRatio5m berupa fraksi 0.35-0.95, mis. 0.55 = 55%).`,
    "4. Usulkan maksimal 3 aturan singkat Bahasa Indonesia di proposedLessons.",
    '5. Balas HANYA JSON valid tanpa markdown: {"diagnosisId":"2-4 kalimat Bahasa Indonesia","proposedFilterChanges":{},"proposedLessons":["aturan 1","aturan 2"]}.',
  ].join("\n");

  const userPayload = {
    modeFilter: input.modeFilter,
    sampleSize,
    smallSampleWarning,
    stats,
    currentFilter: currentConfig.filter,
    hardBounds: DEX_FILTER_HARD_BOUNDS,
    activeLessons: activeLessons.map((l) => l.ruleText),
    bestTrades,
    worstTrades,
  };

  const llmRes = await callSelfLearningLlm({
    settings: aiSettings,
    systemPrompt,
    userPrompt: `Lakukan postmortem dan buat usulan perbaikan filter:\n${JSON.stringify(
      userPayload
    )}`,
    fetchImpl: input.fetchImpl ?? fetch,
  });

  if (!llmRes.ok) {
    return { ok: false, error: llmRes.error };
  }

  const parsed = parseLlmProposalJson(llmRes.text);
  if (!parsed) {
    return {
      ok: false,
      error: llmRes.truncated
        ? "Respons AI Self-Learning terpotong sebelum JSON selesai (batas token)."
        : "Respons AI Self-Learning tidak sesuai format JSON yang diharapkan.",
    };
  }

  const { proposedFilterDiff, clampedFields } = buildClampedProposalDiff(
    parsed.rawFilterDiff,
    currentConfig.filter
  );

  const proposal: DexLearningProposal = {
    id: crypto.randomUUID(),
    modeFilter: input.modeFilter,
    sampleSize,
    stats: stats as unknown as Record<string, unknown>,
    diagnosisId: parsed.diagnosisId,
    proposedFilterDiff,
    clampedFields,
    proposedLessons: parsed.proposedLessons,
    status: "PENDING",
    appliedVersionId: null,
    createdAt: new Date().toISOString(),
  };

  input.db.insertLearningProposal(proposal);

  return {
    ok: true,
    proposal,
    smallSampleWarning,
  };
}

export function applyLearningProposal(
  db: DexDatabase,
  proposalId: string
): { ok: true; config: DexConfig; versionId: string } | { ok: false; error: string } {
  const proposals = db.listLearningProposals(10_000);
  const proposal = proposals.find((p) => p.id === proposalId);

  if (!proposal) {
    return {
      ok: false,
      error: "Proposal AI Self-Learning tidak ditemukan.",
    };
  }

  if (proposal.status !== "PENDING") {
    return {
      ok: false,
      error: `Proposal tidak dapat diterapkan karena sudah berstatus ${proposal.status}.`,
    };
  }

  const currentConfig = db.getConfig();

  // 1. Snapshot exact pre-proposal config for 1-click Rollback
  db.saveFilterVersion({
    label: `Backup sebelum AI Proposal (${proposal.id.slice(0, 8)})`,
    source: currentConfig.activePresetId === "custom" ? "manual" : "preset",
    filter: currentConfig.filter,
    exitConfig: currentConfig.exit,
    note: `Snapshot otomatis sebelum menerapkan proposal ${proposal.id}.`,
  });

  // 2. Re-sanitize & clamp proposed filter changes (defense-in-depth)
  const safeDiff = sanitizeAllowedFilterDiff(proposal.proposedFilterDiff);
  const { config: clampedFilter } = clampFilterConfig(
    safeDiff,
    currentConfig.filter
  );

  // 3. Persist updated config with activePresetId = "custom"
  const updatedConfig = db.saveConfig({
    ...currentConfig,
    activePresetId: "custom",
    filter: clampedFilter,
  });

  // 4. Add proposed lessons (up to 3) & enforce max 10 enabled lessons (auto-disable oldest)
  const existingEnabled = db.listLessons(true);
  const existingEnabledSet = new Set(
    existingEnabled.map((l) => l.ruleText.trim().toLowerCase())
  );
  const lessonsToAdd = sanitizeProposedLessons(proposal.proposedLessons);

  for (const ruleText of lessonsToAdd) {
    const norm = ruleText.toLowerCase();
    if (existingEnabledSet.has(norm)) {
      continue;
    }
    db.addLesson(ruleText, proposal.id);
    existingEnabledSet.add(norm);
  }

  // listLessons(true) is ordered newest-first (created_at DESC, rowid DESC)
  const enabledAfterAdd = db.listLessons(true);
  if (enabledAfterAdd.length > MAX_ENABLED_LESSONS) {
    for (const staleLesson of enabledAfterAdd.slice(MAX_ENABLED_LESSONS)) {
      db.setLessonEnabled(staleLesson.id, false);
    }
  }

  // 5. Record applied filter version & mark proposal APPLIED
  const appliedVersion = db.saveFilterVersion({
    label: `AI Proposal (${proposal.id.slice(0, 8)})`,
    source: "ai_proposal",
    filter: updatedConfig.filter,
    exitConfig: updatedConfig.exit,
    note: proposal.diagnosisId.slice(0, 300),
  });

  db.updateLearningProposalStatus(proposal.id, "APPLIED", appliedVersion.id);

  return {
    ok: true,
    config: updatedConfig,
    versionId: appliedVersion.id,
  };
}

export function rollbackFilterVersion(
  db: DexDatabase,
  versionId: string
): { ok: true; config: DexConfig } | { ok: false; error: string } {
  const targetVersion = db.getFilterVersion(versionId);
  if (!targetVersion) {
    return {
      ok: false,
      error: "Versi filter target untuk rollback tidak ditemukan.",
    };
  }

  const currentConfig = db.getConfig();
  const { config: clampedFilter } = clampFilterConfig(
    targetVersion.filter,
    targetVersion.filter
  );
  const matchedPresetId = detectMatchingPresetId(clampedFilter);

  const restoredConfig = db.saveConfig({
    ...currentConfig,
    activePresetId: matchedPresetId,
    filter: clampedFilter,
    exit: { ...targetVersion.exitConfig },
  });

  db.saveFilterVersion({
    label: `Rollback ke ${targetVersion.label}`,
    source: "rollback",
    filter: restoredConfig.filter,
    exitConfig: restoredConfig.exit,
    note: `Dikembalikan ke snapshot ${targetVersion.id} (${targetVersion.label}).`,
  });

  return {
    ok: true,
    config: restoredConfig,
  };
}

export type LearningDbOpResult = { ok: true } | { ok: false; error: string };

export function dismissLearningProposal(
  db: DexDatabase,
  proposalId: string
): LearningDbOpResult {
  const proposal = db
    .listLearningProposals(10_000)
    .find((p) => p.id === proposalId);
  if (!proposal) {
    return { ok: false, error: "Proposal AI Self-Learning tidak ditemukan." };
  }
  if (proposal.status !== "PENDING") {
    return {
      ok: false,
      error: `Proposal tidak dapat ditolak karena sudah berstatus ${proposal.status}.`,
    };
  }
  db.updateLearningProposalStatus(proposalId, "DISMISSED");
  return { ok: true };
}

export function setLessonEnabled(
  db: DexDatabase,
  lessonId: string,
  enabled: boolean
): LearningDbOpResult {
  const lessons = db.listLessons(false);
  const lesson = lessons.find((l) => l.id === lessonId);
  if (!lesson) {
    return { ok: false, error: "Lesson tidak ditemukan." };
  }
  if (
    enabled &&
    !lesson.enabled &&
    lessons.filter((l) => l.enabled).length >= MAX_ENABLED_LESSONS
  ) {
    return {
      ok: false,
      error: `Maksimal ${MAX_ENABLED_LESSONS} lesson aktif. Nonaktifkan lesson lain terlebih dahulu.`,
    };
  }
  db.setLessonEnabled(lessonId, enabled);
  return { ok: true };
}

export function deleteLesson(
  db: DexDatabase,
  lessonId: string
): LearningDbOpResult {
  if (!db.listLessons(false).some((l) => l.id === lessonId)) {
    return { ok: false, error: "Lesson tidak ditemukan." };
  }
  db.deleteLesson(lessonId);
  return { ok: true };
}
