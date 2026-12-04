import fs from "node:fs";
import path from "node:path";
import type {
  DexResolvedSettings,
  DexSettingsPublic,
  DexSettingsUpdateInput,
} from "./dex/types";
import type {
  AiSettingsPublic,
  AiSettingsUpdateInput,
  LlmProvider,
  MarketDataProvider,
} from "./types";

export const DEFAULT_AI_PROVIDER: LlmProvider = "anthropic";
export const DEFAULT_AI_BASE_URL = "https://api.anthropic.com";
export const DEFAULT_AI_MODEL = "claude-3-5-sonnet-latest";
export const DEFAULT_AI_TIMEOUT_MS = 45_000;
export const MIN_AI_TIMEOUT_MS = 3_000;
export const MAX_AI_TIMEOUT_MS = 120_000;
export const MAX_AI_MODEL_LENGTH = 120;

export function isReasoningModelName(model: string): boolean {
  return /(opus|reason|r1|\bo1\b|\bo3\b|\bo4\b|think|qwq)/i.test(model);
}

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

interface StoredDexSettings {
  heliusApiKey?: string;
  heliusRpcUrl?: string;
  mobulaApiKey?: string;
  jupiterApiKey?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  discordWebhookUrl?: string;
}

interface StoredAiSettings {
  enabled?: boolean;
  provider?: LlmProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  marketDataProvider?: MarketDataProvider;
  marketDataApiKey?: string;
  dex?: StoredDexSettings;
  updatedAt?: string;
}

export interface ResolvedMarketDataSettings {
  provider: MarketDataProvider;
  apiKey: string;
}

export interface ResolvedAiSettings {
  enabled: boolean;
  provider: LlmProvider;
  baseUrl: string;
  baseUrlHost: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  source: "file" | "env" | "none";
}

export function getSettingsFilePath(filePath?: string): string {
  return filePath ?? path.join(process.cwd(), ".litrade.settings.json");
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length < 16) return "••••";
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isBlockedPrivateOrMetadataHost(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  if (!h) return true;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return false;
  if (h === "0.0.0.0" || h === "::" || h === "metadata.google.internal") {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // cloud metadata & link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.includes(":")) {
    // Block IPv6 link-local (fe80::), ULA (fc00::/fd00::), and IPv4-mapped (::ffff:)
    if (
      h.startsWith("fe8") ||
      h.startsWith("fe9") ||
      h.startsWith("fea") ||
      h.startsWith("feb") ||
      h.startsWith("fc") ||
      h.startsWith("fd") ||
      h.startsWith("::ffff:")
    ) {
      return true;
    }
  }
  return false;
}

export function validateBaseUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new SettingsValidationError("Base URL AI harus berupa teks.");
  }

  const cleaned = raw.trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new SettingsValidationError("Base URL AI wajib diisi.");
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new SettingsValidationError(
      "Format Base URL AI tidak valid. Gunakan URL lengkap seperti https://api.anthropic.com atau http://localhost:11434/v1."
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SettingsValidationError(
      "Protokol Base URL AI harus menggunakan http:// atau https://."
    );
  }

  if (!parsed.host || isBlockedPrivateOrMetadataHost(parsed.hostname)) {
    throw new SettingsValidationError(
      "Base URL AI tidak mengizinkan alamat jaringan privat atau metadata internal (gunakan domain publik atau localhost)."
    );
  }

  return cleaned;
}

export function extractBaseUrlHost(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || "invalid-url";
  } catch {
    return "invalid-url";
  }
}

export function extractBaseUrlOrigin(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return parsed.origin.toLowerCase();
  } catch {
    return "invalid-url";
  }
}

export function isLocalhostBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const hostname = normalizeHostname(parsed.hostname);
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1"
    );
  } catch {
    return false;
  }
}

export function isApiKeyOptional(
  provider: LlmProvider,
  baseUrl: string
): boolean {
  return provider === "openai" && isLocalhostBaseUrl(baseUrl);
}

export function validateProvider(provider: unknown): LlmProvider {
  if (provider === "anthropic" || provider === "openai") {
    return provider;
  }
  throw new SettingsValidationError(
    'Provider AI tidak valid. Pilih "anthropic" atau "openai".'
  );
}

export function validateMarketDataProvider(
  provider: unknown
): MarketDataProvider {
  if (provider === "none" || provider === "finnhub" || provider === "fmp") {
    return provider;
  }
  throw new SettingsValidationError(
    'Provider Data Pasar tidak valid. Pilih "none", "finnhub", atau "fmp".'
  );
}

export function validateModel(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SettingsValidationError("Nama model AI harus berupa teks.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SettingsValidationError("Nama model AI tidak boleh kosong.");
  }
  if (trimmed.length > MAX_AI_MODEL_LENGTH) {
    throw new SettingsValidationError(
      `Nama model AI maksimal ${MAX_AI_MODEL_LENGTH} karakter.`
    );
  }
  return trimmed;
}

export function clampTimeoutMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new SettingsValidationError(
      `Timeout AI harus berupa angka antara ${MIN_AI_TIMEOUT_MS} hingga ${MAX_AI_TIMEOUT_MS} ms.`
    );
  }
  return Math.round(
    Math.min(MAX_AI_TIMEOUT_MS, Math.max(MIN_AI_TIMEOUT_MS, raw))
  );
}

export function resolveOpenAiChatUrl(baseUrl: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(cleaned)) {
    return cleaned;
  }
  if (/\/v\d+$/i.test(cleaned)) {
    return `${cleaned}/chat/completions`;
  }
  return `${cleaned}/v1/chat/completions`;
}

export function resolveAnthropicMessagesUrl(baseUrl: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, "");
  if (/\/v1\/messages$/i.test(cleaned)) {
    return cleaned;
  }
  if (/\/v1$/i.test(cleaned)) {
    return `${cleaned}/messages`;
  }
  return `${cleaned}/v1/messages`;
}

function readStoredSettings(filePath?: string): StoredAiSettings | null {
  const targetPath = getSettingsFilePath(filePath);
  try {
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const raw = fs.readFileSync(targetPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as StoredAiSettings;
  } catch {
    return null;
  }
}

function resolveAiSettingsFromStored(
  stored: StoredAiSettings | null
): ResolvedAiSettings {
  const envApiKey = process.env.ANTHROPIC_API_KEY?.trim() || "";
  const envBaseUrl = process.env.ANTHROPIC_BASE_URL?.trim() || "";
  const envModel = process.env.ANTHROPIC_MODEL?.trim() || "";

  const enabled =
    typeof stored?.enabled === "boolean" ? stored.enabled : true;

  const provider: LlmProvider =
    stored?.provider === "openai" || stored?.provider === "anthropic"
      ? stored.provider
      : DEFAULT_AI_PROVIDER;

  const rawBaseUrl = (
    (typeof stored?.baseUrl === "string" && stored.baseUrl.trim()) ||
    envBaseUrl ||
    DEFAULT_AI_BASE_URL
  ).replace(/\/+$/, "");

  const model =
    (typeof stored?.model === "string" && stored.model.trim()) ||
    envModel ||
    DEFAULT_AI_MODEL;

  const timeoutMs =
    typeof stored?.timeoutMs === "number" && Number.isFinite(stored.timeoutMs)
      ? Math.round(
          Math.min(
            MAX_AI_TIMEOUT_MS,
            Math.max(MIN_AI_TIMEOUT_MS, stored.timeoutMs)
          )
        )
      : DEFAULT_AI_TIMEOUT_MS;

  const storedApiKey =
    typeof stored?.apiKey === "string" ? stored.apiKey.trim() : "";

  const envAllowedOrigin = extractBaseUrlOrigin(
    envBaseUrl || DEFAULT_AI_BASE_URL
  );
  const canUseEnvKey =
    Boolean(envApiKey) &&
    provider === "anthropic" &&
    extractBaseUrlOrigin(rawBaseUrl) === envAllowedOrigin;

  let apiKey = "";
  let source: "file" | "env" | "none" = "none";

  if (storedApiKey) {
    apiKey = storedApiKey;
    source = "file";
  } else if (stored && stored.apiKey === "") {
    // Explicitly cleared in saved settings file; do not silently resurrect env key
    apiKey = "";
    source = "none";
  } else if (canUseEnvKey) {
    apiKey = envApiKey;
    source = "env";
  }

  return {
    enabled,
    provider,
    baseUrl: rawBaseUrl,
    baseUrlHost: extractBaseUrlHost(rawBaseUrl),
    apiKey,
    model,
    timeoutMs,
    source,
  };
}

export function getResolvedAiSettings(filePath?: string): ResolvedAiSettings {
  return resolveAiSettingsFromStored(readStoredSettings(filePath));
}

function resolveMarketDataSettingsFromStored(
  stored: StoredAiSettings | null
): ResolvedMarketDataSettings {
  const provider: MarketDataProvider =
    stored?.marketDataProvider === "finnhub" ||
    stored?.marketDataProvider === "fmp" ||
    stored?.marketDataProvider === "none"
      ? stored.marketDataProvider
      : "none";

  if (provider === "none") {
    return { provider: "none", apiKey: "" };
  }

  const storedKey =
    typeof stored?.marketDataApiKey === "string"
      ? stored.marketDataApiKey.trim()
      : "";

  let apiKey = "";
  if (storedKey) {
    apiKey = storedKey;
  } else if (stored && stored.marketDataApiKey === "") {
    apiKey = "";
  } else if (provider === "finnhub") {
    apiKey = process.env.FINNHUB_API_KEY?.trim() || "";
  } else if (provider === "fmp") {
    apiKey = process.env.FMP_API_KEY?.trim() || "";
  }

  return { provider, apiKey };
}

export function getResolvedMarketDataSettings(
  filePath?: string
): ResolvedMarketDataSettings {
  return resolveMarketDataSettingsFromStored(readStoredSettings(filePath));
}

function writeStoredSettingsAtomic(
  toSave: StoredAiSettings,
  filePath?: string
): void {
  // Atomic temp-file write + rename prevents partial/corrupt JSON reads under concurrent saves
  const targetPath = getSettingsFilePath(filePath);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(toSave, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, targetPath);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // chmod may be a no-op on Windows
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

const FORBIDDEN_PRIVATE_KEY_FIELD_RE =
  /private_?key|seed_?phrase|mnemonic|solana_?bot_?private/i;

function assertNoForbiddenDexSecretFields(input: Record<string, unknown>): void {
  for (const [key, val] of Object.entries(input)) {
    if (val !== undefined && FORBIDDEN_PRIVATE_KEY_FIELD_RE.test(key)) {
      throw new SettingsValidationError(
        "SOLANA_BOT_PRIVATE_KEY tidak boleh dikirim atau disimpan ke .litrade.settings.json. Atur hanya di .env.local."
      );
    }
  }
}

export function validateWebhookUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new SettingsValidationError("URL webhook harus berupa teks.");
  }

  const cleaned = raw.trim();
  if (!cleaned) {
    throw new SettingsValidationError("URL webhook wajib diisi.");
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new SettingsValidationError(
      "Format URL webhook tidak valid. Gunakan URL HTTPS publik yang lengkap."
    );
  }

  if (parsed.protocol !== "https:") {
    throw new SettingsValidationError(
      "URL webhook wajib menggunakan protokol https://."
    );
  }

  if (parsed.username || parsed.password) {
    throw new SettingsValidationError(
      "URL webhook tidak boleh menyertakan kredensial user:password."
    );
  }

  const hostLower = normalizeHostname(parsed.hostname);
  if (
    !parsed.host ||
    !hostLower ||
    !hostLower.includes(".") ||
    hostLower === "localhost" ||
    hostLower.endsWith(".localhost") ||
    hostLower.endsWith(".local") ||
    hostLower.endsWith(".internal") ||
    isLocalhostBaseUrl(cleaned) ||
    isBlockedPrivateOrMetadataHost(hostLower)
  ) {
    throw new SettingsValidationError(
      "URL webhook tidak mengizinkan localhost, alamat jaringan privat, atau metadata internal."
    );
  }

  return cleaned;
}

function validateHeliusRpcUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new SettingsValidationError("URL Helius RPC harus berupa teks.");
  }

  const cleaned = raw.trim();
  if (!cleaned) {
    throw new SettingsValidationError("URL Helius RPC tidak boleh kosong.");
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new SettingsValidationError(
      "Format URL Helius RPC tidak valid. Gunakan URL https:// yang lengkap."
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SettingsValidationError(
      "Protokol URL Helius RPC harus menggunakan https:// atau http://."
    );
  }

  if (parsed.protocol === "http:" && !isLocalhostBaseUrl(cleaned)) {
    throw new SettingsValidationError(
      "URL Helius RPC publik wajib menggunakan protokol https://."
    );
  }

  if (parsed.username || parsed.password) {
    throw new SettingsValidationError(
      "URL Helius RPC tidak boleh menyertakan kredensial user:password."
    );
  }

  const hostLower = normalizeHostname(parsed.hostname);
  if (
    !parsed.host ||
    !hostLower ||
    hostLower.endsWith(".local") ||
    hostLower.endsWith(".internal") ||
    isBlockedPrivateOrMetadataHost(hostLower)
  ) {
    throw new SettingsValidationError(
      "URL Helius RPC tidak mengizinkan alamat jaringan privat atau metadata internal."
    );
  }

  return cleaned;
}

function maskSecretUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const lastSeg = segments[segments.length - 1] ?? "";
    const suffix = lastSeg.length >= 16 ? lastSeg.slice(-4) : "";
    return `${parsed.origin}/••••${suffix}`;
  } catch {
    return "••••";
  }
}

function maskCustomRpcUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const hasNonRootPath = parsed.pathname.split("/").some(Boolean);
    const base = hasNonRootPath ? `${parsed.origin}/••••` : parsed.origin;
    const entries = Array.from(parsed.searchParams.entries());
    if (entries.length === 0) return base;
    const formattedQuery = entries
      .map(([k, v]) => {
        const encKey = encodeURIComponent(k);
        if (/key|token|secret|auth/i.test(k) || v.length >= 16) {
          return `${encKey}=••••`;
        }
        return `${encKey}=${encodeURIComponent(v)}`;
      })
      .join("&");
    return `${base}?${formattedQuery}`;
  } catch {
    return "••••";
  }
}

function deriveWsUrlFromRpcUrl(rpcUrl: string): string {
  if (rpcUrl.startsWith("https://")) {
    return `wss://${rpcUrl.slice("https://".length)}`;
  }
  if (rpcUrl.startsWith("http://")) {
    return `ws://${rpcUrl.slice("http://".length)}`;
  }
  return "";
}

function resolveDexSettingsFromStored(
  stored: StoredAiSettings | null
): DexResolvedSettings {
  const dex = stored?.dex;
  const heliusApiKey =
    typeof dex?.heliusApiKey === "string" ? dex.heliusApiKey.trim() : "";
  const customRpcUrl =
    typeof dex?.heliusRpcUrl === "string" ? dex.heliusRpcUrl.trim() : "";
  const mobulaApiKey =
    typeof dex?.mobulaApiKey === "string" ? dex.mobulaApiKey.trim() : "";
  const jupiterApiKey =
    typeof dex?.jupiterApiKey === "string" ? dex.jupiterApiKey.trim() : "";
  const telegramBotToken =
    typeof dex?.telegramBotToken === "string"
      ? dex.telegramBotToken.trim()
      : "";
  const telegramChatId =
    typeof dex?.telegramChatId === "string" ? dex.telegramChatId.trim() : "";
  const discordWebhookUrl =
    typeof dex?.discordWebhookUrl === "string"
      ? dex.discordWebhookUrl.trim()
      : "";

  const encodedHeliusKey = heliusApiKey ? encodeURIComponent(heliusApiKey) : "";
  const heliusRpcUrl = customRpcUrl
    ? customRpcUrl
    : encodedHeliusKey
      ? `https://mainnet.helius-rpc.com/?api-key=${encodedHeliusKey}`
      : "";

  const heliusWsUrl = customRpcUrl
    ? deriveWsUrlFromRpcUrl(customRpcUrl)
    : encodedHeliusKey
      ? `wss://mainnet.helius-rpc.com/?api-key=${encodedHeliusKey}`
      : "";

  return {
    heliusApiKey,
    heliusRpcUrl,
    heliusWsUrl,
    mobulaApiKey,
    jupiterApiKey,
    telegramBotToken,
    telegramChatId,
    discordWebhookUrl,
  };
}

export function getResolvedDexSettings(filePath?: string): DexResolvedSettings {
  return resolveDexSettingsFromStored(readStoredSettings(filePath));
}

/** Resolves DEX settings with an unsaved form draft applied in memory (for "Tes Koneksi"). */
export function resolveDexSettingsWithDraft(
  draft: DexSettingsUpdateInput,
  filePath?: string
): DexResolvedSettings {
  const stored = readStoredSettings(filePath);
  return resolveDexSettingsFromStored({
    ...(stored ?? {}),
    dex: mergeStoredDexSettings(stored?.dex, draft),
  } as StoredAiSettings);
}

function buildPublicDexSettings(
  stored: StoredAiSettings | null
): DexSettingsPublic {
  const resolved = resolveDexSettingsFromStored(stored);
  const customRpcUrl =
    typeof stored?.dex?.heliusRpcUrl === "string"
      ? stored.dex.heliusRpcUrl.trim()
      : "";

  return {
    hasHeliusApiKey: Boolean(resolved.heliusApiKey),
    heliusApiKeyMasked: maskApiKey(resolved.heliusApiKey),
    heliusRpcUrlCustom: maskCustomRpcUrl(customRpcUrl),
    hasMobulaApiKey: Boolean(resolved.mobulaApiKey),
    mobulaApiKeyMasked: maskApiKey(resolved.mobulaApiKey),
    hasJupiterApiKey: Boolean(resolved.jupiterApiKey),
    jupiterApiKeyMasked: maskApiKey(resolved.jupiterApiKey),
    hasTelegramBotToken: Boolean(resolved.telegramBotToken),
    telegramBotTokenMasked: maskApiKey(resolved.telegramBotToken),
    telegramChatId: resolved.telegramChatId,
    hasDiscordWebhook: Boolean(resolved.discordWebhookUrl),
    discordWebhookUrlMasked: maskSecretUrl(resolved.discordWebhookUrl),
  };
}

export function getPublicDexSettings(filePath?: string): DexSettingsPublic {
  return buildPublicDexSettings(readStoredSettings(filePath));
}

function resolveSecretFieldUpdate(
  existing: string | undefined,
  supplied: unknown,
  clearFlag: boolean | undefined,
  label: string
): string {
  if (clearFlag === true) {
    return "";
  }
  if (supplied !== undefined) {
    if (typeof supplied !== "string") {
      throw new SettingsValidationError(`${label} harus berupa teks.`);
    }
    const trimmed = supplied.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return typeof existing === "string" ? existing.trim() : "";
}

function mergeStoredDexSettings(
  existing: StoredDexSettings | undefined,
  input: DexSettingsUpdateInput
): StoredDexSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SettingsValidationError("Payload pengaturan DEX tidak valid.");
  }

  assertNoForbiddenDexSecretFields(input as Record<string, unknown>);

  const heliusApiKey = resolveSecretFieldUpdate(
    existing?.heliusApiKey,
    input.heliusApiKey,
    input.clearHeliusApiKey,
    "Helius API Key"
  );
  const mobulaApiKey = resolveSecretFieldUpdate(
    existing?.mobulaApiKey,
    input.mobulaApiKey,
    input.clearMobulaApiKey,
    "Mobula API Key"
  );
  const jupiterApiKey = resolveSecretFieldUpdate(
    existing?.jupiterApiKey,
    input.jupiterApiKey,
    input.clearJupiterApiKey,
    "Jupiter API Key"
  );
  const telegramBotToken = resolveSecretFieldUpdate(
    existing?.telegramBotToken,
    input.telegramBotToken,
    input.clearTelegramBotToken,
    "Telegram Bot Token"
  );

  let heliusRpcUrl =
    typeof existing?.heliusRpcUrl === "string"
      ? existing.heliusRpcUrl.trim()
      : "";
  if (input.clearHeliusRpcUrl === true) {
    heliusRpcUrl = "";
  } else if (input.heliusRpcUrl !== undefined) {
    if (typeof input.heliusRpcUrl !== "string") {
      throw new SettingsValidationError("URL Helius RPC harus berupa teks.");
    }
    const trimmed = input.heliusRpcUrl.trim();
    if (trimmed.length > 0) {
      heliusRpcUrl = validateHeliusRpcUrl(trimmed);
    }
  }

  let discordWebhookUrl =
    typeof existing?.discordWebhookUrl === "string"
      ? existing.discordWebhookUrl.trim()
      : "";
  if (input.clearDiscordWebhookUrl === true) {
    discordWebhookUrl = "";
  } else if (input.discordWebhookUrl !== undefined) {
    if (typeof input.discordWebhookUrl !== "string") {
      throw new SettingsValidationError(
        "Discord Webhook URL harus berupa teks."
      );
    }
    const trimmed = input.discordWebhookUrl.trim();
    if (trimmed.length > 0) {
      discordWebhookUrl = validateWebhookUrl(trimmed);
    }
  }

  let telegramChatId =
    typeof existing?.telegramChatId === "string"
      ? existing.telegramChatId.trim()
      : "";
  if (input.telegramChatId !== undefined) {
    if (typeof input.telegramChatId !== "string") {
      throw new SettingsValidationError("Telegram Chat ID harus berupa teks.");
    }
    const trimmed = input.telegramChatId.trim();
    if (trimmed.length > 64) {
      throw new SettingsValidationError(
        "Telegram Chat ID maksimal 64 karakter."
      );
    }
    telegramChatId = trimmed;
  }

  return {
    heliusApiKey,
    heliusRpcUrl,
    mobulaApiKey,
    jupiterApiKey,
    telegramBotToken,
    telegramChatId,
    discordWebhookUrl,
  };
}

export function saveDexSettings(
  input: DexSettingsUpdateInput,
  filePath?: string
): DexSettingsPublic {
  const stored = readStoredSettings(filePath);
  const nextDex = mergeStoredDexSettings(stored?.dex, input);

  const toSave: StoredAiSettings = {
    ...(stored ?? {}),
    dex: nextDex,
    updatedAt: new Date().toISOString(),
  };

  writeStoredSettingsAtomic(toSave, filePath);
  return buildPublicDexSettings(toSave);
}

function buildPublicSettings(stored: StoredAiSettings | null): AiSettingsPublic {
  const resolved = resolveAiSettingsFromStored(stored);
  const marketData = resolveMarketDataSettingsFromStored(stored);
  return {
    enabled: resolved.enabled,
    provider: resolved.provider,
    baseUrl: resolved.baseUrl,
    model: resolved.model,
    timeoutMs: resolved.timeoutMs,
    hasApiKey: Boolean(resolved.apiKey),
    apiKeyMasked: maskApiKey(resolved.apiKey),
    source: resolved.source,
    marketDataProvider: marketData.provider,
    hasMarketDataApiKey: Boolean(marketData.apiKey),
    marketDataApiKeyMasked: maskApiKey(marketData.apiKey),
    dex: buildPublicDexSettings(stored),
  };
}

export function getPublicAiSettings(filePath?: string): AiSettingsPublic {
  return buildPublicSettings(readStoredSettings(filePath));
}

export function saveAiSettings(
  input: AiSettingsUpdateInput,
  filePath?: string
): AiSettingsPublic {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SettingsValidationError("Payload pengaturan AI tidak valid.");
  }

  assertNoForbiddenDexSecretFields(input as Record<string, unknown>);

  const stored = readStoredSettings(filePath);
  const current = resolveAiSettingsFromStored(stored);

  const enabled =
    input.enabled !== undefined
      ? typeof input.enabled === "boolean"
        ? input.enabled
        : (() => {
            throw new SettingsValidationError(
              "Status aktif AI (enabled) harus berupa boolean."
            );
          })()
      : current.enabled;

  const provider =
    input.provider !== undefined
      ? validateProvider(input.provider)
      : current.provider;

  const baseUrl =
    input.baseUrl !== undefined
      ? validateBaseUrl(input.baseUrl)
      : validateBaseUrl(current.baseUrl);

  const model =
    input.model !== undefined ? validateModel(input.model) : current.model;

  const timeoutMs =
    input.timeoutMs !== undefined
      ? clampTimeoutMs(input.timeoutMs)
      : current.timeoutMs;

  const originChanged =
    extractBaseUrlOrigin(baseUrl) !== extractBaseUrlOrigin(current.baseUrl);
  const hasSuppliedApiKey =
    typeof input.apiKey === "string" && input.apiKey.trim().length > 0;

  let nextApiKey: string | undefined;
  if (input.clearApiKey === true) {
    nextApiKey = "";
  } else if (hasSuppliedApiKey) {
    nextApiKey = input.apiKey!.trim();
  } else if (originChanged && Boolean(current.apiKey)) {
    if (isApiKeyOptional(provider, baseUrl)) {
      nextApiKey = "";
    } else {
      throw new SettingsValidationError(
        "Demi keamanan, masukkan ulang API key (atau pilih Hapus Key) saat mengganti origin Endpoint Base URL."
      );
    }
  } else if (typeof stored?.apiKey === "string") {
    nextApiKey = stored.apiKey.trim();
  }

  const currentMarket = resolveMarketDataSettingsFromStored(stored);
  const marketDataProvider =
    input.marketDataProvider !== undefined
      ? validateMarketDataProvider(input.marketDataProvider)
      : currentMarket.provider;

  const marketProviderChanged =
    marketDataProvider !== "none" &&
    currentMarket.provider !== "none" &&
    marketDataProvider !== currentMarket.provider;
  const hasSuppliedMarketKey =
    typeof input.marketDataApiKey === "string" &&
    input.marketDataApiKey.trim().length > 0;

  let nextMarketDataApiKey: string | undefined;
  if (input.clearMarketDataApiKey === true) {
    nextMarketDataApiKey = "";
  } else if (marketDataProvider === "none") {
    nextMarketDataApiKey = "";
  } else if (hasSuppliedMarketKey) {
    nextMarketDataApiKey = input.marketDataApiKey!.trim();
  } else if (marketProviderChanged && Boolean(currentMarket.apiKey)) {
    throw new SettingsValidationError(
      "Demi keamanan, masukkan ulang API key Data Pasar (atau pilih Hapus Key) saat mengganti provider Data Pasar."
    );
  } else if (
    marketDataProvider === currentMarket.provider &&
    typeof stored?.marketDataApiKey === "string"
  ) {
    nextMarketDataApiKey = stored.marketDataApiKey.trim();
  }

  const nextDex =
    input.dex !== undefined
      ? mergeStoredDexSettings(stored?.dex, input.dex)
      : stored?.dex;

  const toSave: StoredAiSettings = {
    enabled,
    provider,
    baseUrl,
    model,
    timeoutMs,
    ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : {}),
    marketDataProvider,
    ...(nextMarketDataApiKey !== undefined
      ? { marketDataApiKey: nextMarketDataApiKey }
      : {}),
    ...(nextDex !== undefined ? { dex: nextDex } : {}),
    updatedAt: new Date().toISOString(),
  };

  writeStoredSettingsAtomic(toSave, filePath);

  return buildPublicSettings(toSave);
}
