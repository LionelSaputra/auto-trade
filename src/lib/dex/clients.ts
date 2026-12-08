import { PublicKey } from "@solana/web3.js";
import {
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "./presets";
import { TokenBucketRateLimiter, TtlCache } from "./rateLimit";
import type {
  DexPairSnapshot,
  DexResolvedSettings,
  HeliusOnChainCheckResult,
  JupiterQuoteResponse,
  MobulaSecurityResult,
} from "./types";

export { SOL_MINT, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "./presets";
export type {
  DexPairSnapshot,
  DexResolvedSettings,
  HeliusOnChainCheckResult,
  JupiterQuoteResponse,
  MobulaSecurityResult,
} from "./types";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const DEFAULT_DEX_API_TIMEOUT_MS = 6_000;

const DEXSCREENER_BASE_URL = "https://api.dexscreener.com";
const DEXSCREENER_BATCH_SIZE = 30;
const MOBULA_TOKEN_DETAILS_URL = "https://api.mobula.io/api/2/token/details";
const JUPITER_SWAP_V1_BASE_URL = "https://api.jup.ag/swap/v1";
const SOL_USD_CACHE_TTL_MS = 60_000;
const SOL_USD_CACHE_KEY = "sol_usd";

/**
 * Canonical Solana DEX AMM program IDs used to safely identify off-curve pool PDAs.
 */
export const KNOWN_AMM_PROGRAM_IDS = new Set<string>([
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM V4
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // Raydium CLMM
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // Raydium CPMM
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // PumpSwap AMM
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // Pump.fun Bonding Curve
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", // Meteora DLMM
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", // Meteora Dynamic AMM
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", // Meteora DAMM v2
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // Orca Whirlpool
]);

/**
 * Canonical Solana AMM authority / burn addresses that own LP or burned vaults directly.
 */
export const KNOWN_AMM_VAULT_OWNERS = new Set<string>([
  ...KNOWN_AMM_PROGRAM_IDS,
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", // Raydium AMM V4 Authority
  "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", // Raydium CPMM Authority
  "WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh", // Raydium LaunchLab Authority
  "1nc1nerator11111111111111111111111111111111", // Solana Burn Incinerator
]);

// Free-tier rate limiters (applied automatically for real network calls when fetchImpl is omitted).
export const dexScreenerDiscoveryLimiter = new TokenBucketRateLimiter(50, 60_000);
export const dexScreenerTokensLimiter = new TokenBucketRateLimiter(240, 60_000);
export const heliusRpcLimiter = new TokenBucketRateLimiter(8, 1_000);
export const mobulaLimiter = new TokenBucketRateLimiter(2, 1_000);
export const jupiterLimiter = new TokenBucketRateLimiter(1, 1_000);

const solUsdPriceCache = new TtlCache<number>(4);

export function clearDexClientCaches(): void {
  solUsdPriceCache.clear();
}

export interface DexScreenerDiscoveredMint {
  mint: string;
  source: "dexscreener_profile" | "dexscreener_boost";
  hasSocials: boolean;
}

export interface JupiterQuoteParams {
  inputMint: string;
  outputMint: string;
  amount: string;
  slippageBps: number;
  apiKey?: string;
}

export interface JupiterSwapTxParams {
  quoteResponse: JupiterQuoteResponse;
  userPublicKey: string;
  maxPriorityFeeLamports: number;
  apiKey?: string;
}

export interface JupiterSwapTxResponse {
  swapTransaction: string;
  lastValidBlockHeight: number;
}

export type DexProviderId = "dexscreener" | "helius" | "mobula" | "jupiter";

export interface DexProviderTestResult {
  ok: boolean;
  latencyMs: number;
  detail?: string;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function toOptionalFiniteNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

function isDecimalIntString(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

export function sanitizeErrorText(raw: string, secrets: string[] = []): string {
  let cleaned = raw;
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
  cleaned = cleaned.replace(
    /([?&](?:api[-_]?key|key|token|secret|auth)=)[^&\s"'<>]+/gi,
    "$1[REDACTED]"
  );
  return cleaned;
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
    const segments = parsed.pathname.split("/").filter(Boolean);
    for (const seg of segments) {
      if (seg.length >= 16) {
        secrets.push(seg);
      }
    }
  } catch {
    // ignore malformed URL during secret extraction
  }
  return secrets;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal: string | null, fallbackMs: number): number {
  if (!headerVal) return fallbackMs;
  const seconds = Number(headerVal.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(1_000, Math.max(100, Math.round(seconds * 1_000)));
  }
  return fallbackMs;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  options: {
    fetchImpl?: typeof fetch;
    limiter?: TokenBucketRateLimiter;
    timeoutMs?: number;
    retry429Max?: number;
    secretsToRedact?: string[];
  }
): Promise<Response> {
  const fetcher = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DEX_API_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.retry429Max ?? 0);
  const secrets = [...(options.secretsToRedact ?? []), ...extractUrlSecrets(url)];

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (!options.fetchImpl && options.limiter) {
      await options.limiter.acquire();
    }

    const signal = AbortSignal.timeout(timeoutMs);

    try {
      const response = await fetcher(url, {
        ...init,
        signal,
      });

      if (response.status === 429 && attempt < maxRetries) {
        const delayMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          200 * 2 ** attempt
        );
        await response.body?.cancel().catch(() => undefined);
        await sleepMs(delayMs);
        continue;
      }

      return response;
    } catch (err) {
      const isTimeout =
        signal.aborted ||
        (err instanceof Error &&
          (err.name === "TimeoutError" || err.name === "AbortError"));
      const rawMsg =
        err instanceof Error ? err.message : String(err ?? "Unknown fetch error");
      const safeMsg = sanitizeErrorText(rawMsg, secrets);
      if (isTimeout) {
        throw new Error(`Permintaan timeout (${timeoutMs}ms): ${safeMsg}`);
      }
      throw new Error(safeMsg);
    }
  }

  throw new Error("Permintaan gagal setelah batas percobaan.");
}

async function readErrorSnippet(
  res: Response,
  secrets: string[] = []
): Promise<string> {
  try {
    const text = (await res.text()).trim();
    if (!text) return "";
    return sanitizeErrorText(text.slice(0, 220), secrets);
  } catch {
    return "";
  }
}

function detectDexScreenerItemSocials(item: Record<string, unknown>): boolean {
  const links = item.links;
  if (
    Array.isArray(links) &&
    links.some(
      (entry) =>
        isRecord(entry) &&
        ((typeof entry.url === "string" && entry.url.trim().length > 0) ||
          (typeof entry.type === "string" && entry.type.trim().length > 0))
    )
  ) {
    return true;
  }
  const socials = item.socials;
  if (Array.isArray(socials) && socials.length > 0) return true;
  const websites = item.websites;
  if (Array.isArray(websites) && websites.length > 0) return true;
  return false;
}

async function fetchDexScreenerDiscoveryEndpoint(
  path: string,
  source: DexScreenerDiscoveredMint["source"],
  fetchImpl?: typeof fetch
): Promise<DexScreenerDiscoveredMint[]> {
  const res = await fetchWithTimeout(
    `${DEXSCREENER_BASE_URL}${path}`,
    {
      method: "GET",
      headers: { Accept: "application/json" },
    },
    {
      fetchImpl,
      limiter: dexScreenerDiscoveryLimiter,
      retry429Max: 1,
    }
  );

  if (!res.ok) {
    const snippet = await readErrorSnippet(res);
    throw new Error(
      `DexScreener ${path} gagal (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`
    );
  }

  const raw: unknown = await res.json();
  const rows = Array.isArray(raw) ? raw : [];
  const results: DexScreenerDiscoveredMint[] = [];

  for (const row of rows) {
    if (!isRecord(row)) continue;
    const chainId =
      typeof row.chainId === "string" ? row.chainId.trim().toLowerCase() : "";
    if (chainId !== "solana") continue;

    const mint =
      typeof row.tokenAddress === "string" ? row.tokenAddress.trim() : "";
    if (!mint) continue;

    results.push({
      mint,
      source,
      hasSocials: detectDexScreenerItemSocials(row),
    });
  }

  return results;
}

/**
 * Polls DexScreener `/token-profiles/latest/v1` and `/token-boosts/latest/v1`,
 * filters to Solana mints, and deduplicates while preserving `hasSocials`.
 */
export async function fetchDexScreenerLatestSolanaMints(
  fetchImpl?: typeof fetch
): Promise<DexScreenerDiscoveredMint[]> {
  const [profilesRes, boostsRes] = await Promise.allSettled([
    fetchDexScreenerDiscoveryEndpoint(
      "/token-profiles/latest/v1",
      "dexscreener_profile",
      fetchImpl
    ),
    fetchDexScreenerDiscoveryEndpoint(
      "/token-boosts/latest/v1",
      "dexscreener_boost",
      fetchImpl
    ),
  ]);

  if (profilesRes.status === "rejected" && boostsRes.status === "rejected") {
    const msgA =
      profilesRes.reason instanceof Error
        ? profilesRes.reason.message
        : String(profilesRes.reason);
    const msgB =
      boostsRes.reason instanceof Error
        ? boostsRes.reason.message
        : String(boostsRes.reason);
    throw new Error(`DexScreener discovery gagal: ${msgA}; ${msgB}`);
  }

  const merged = new Map<string, DexScreenerDiscoveredMint>();
  const combined = [
    ...(profilesRes.status === "fulfilled" ? profilesRes.value : []),
    ...(boostsRes.status === "fulfilled" ? boostsRes.value : []),
  ];

  for (const item of combined) {
    const existing = merged.get(item.mint);
    if (!existing) {
      merged.set(item.mint, { ...item });
    } else if (item.hasSocials && !existing.hasSocials) {
      existing.hasSocials = true;
    }
  }

  return Array.from(merged.values());
}

function normalizePairCreatedAtMs(value: unknown): number | null {
  const n = toOptionalFiniteNumber(value);
  if (n === undefined || n <= 0) return null;
  // DexScreener sends epoch ms; guard against seconds if a mock sends 10-digit unix timestamp
  return n < 1_000_000_000_000 ? Math.round(n * 1_000) : Math.round(n);
}

function parseDexScreenerPair(
  raw: Record<string, unknown>,
  fetchedAt: string
): DexPairSnapshot | null {
  const chainId =
    typeof raw.chainId === "string" ? raw.chainId.trim().toLowerCase() : "";
  if (chainId !== "solana") return null;

  const baseToken = isRecord(raw.baseToken) ? raw.baseToken : null;
  const mint =
    typeof baseToken?.address === "string" ? baseToken.address.trim() : "";
  if (!mint) return null;

  const symbol =
    typeof baseToken?.symbol === "string" && baseToken.symbol.trim()
      ? baseToken.symbol.trim()
      : "UNKNOWN";
  const name =
    typeof baseToken?.name === "string" && baseToken.name.trim()
      ? baseToken.name.trim()
      : symbol;
  const pairAddress =
    typeof raw.pairAddress === "string" ? raw.pairAddress.trim() : "";
  const dexId =
    typeof raw.dexId === "string" && raw.dexId.trim()
      ? raw.dexId.trim()
      : "unknown";
  const url = parseSafeHttpUrl(raw.url);
  const quoteToken = isRecord(raw.quoteToken) ? raw.quoteToken : null;
  const quoteTokenAddress =
    typeof quoteToken?.address === "string" ? quoteToken.address.trim() : "";

  const liquidity = isRecord(raw.liquidity) ? raw.liquidity : null;
  const volume = isRecord(raw.volume) ? raw.volume : null;
  const txns = isRecord(raw.txns) ? raw.txns : null;
  const txnsM5 = isRecord(txns?.m5) ? txns.m5 : null;
  const txnsH1 = isRecord(txns?.h1) ? txns.h1 : null;
  const priceChange = isRecord(raw.priceChange) ? raw.priceChange : null;
  const info = isRecord(raw.info) ? raw.info : null;

  const rawFdv = toOptionalFiniteNumber(raw.fdv);
  const rawMcap = toOptionalFiniteNumber(raw.marketCap);
  const fdvUsd = Math.max(0, rawFdv ?? rawMcap ?? 0);
  const marketCapUsd = Math.max(0, rawMcap ?? rawFdv ?? 0);

  const hasSocials =
    (Array.isArray(info?.socials) && info.socials.length > 0) ||
    (Array.isArray(info?.websites) && info.websites.length > 0);

  return {
    mint,
    symbol,
    name,
    pairAddress,
    dexId,
    ...(url !== undefined ? { url } : {}),
    priceUsd: Math.max(0, toFiniteNumber(raw.priceUsd, 0)),
    priceNative: toOptionalFiniteNumber(raw.priceNative),
    ...(quoteTokenAddress ? { quoteTokenAddress } : {}),
    liquidityUsd: Math.max(0, toFiniteNumber(liquidity?.usd, 0)),
    volume5mUsd: Math.max(0, toFiniteNumber(volume?.m5, 0)),
    volume1hUsd: Math.max(0, toFiniteNumber(volume?.h1, 0)),
    volume24hUsd: Math.max(0, toFiniteNumber(volume?.h24, 0)),
    fdvUsd,
    marketCapUsd,
    buys5m: Math.max(0, Math.trunc(toFiniteNumber(txnsM5?.buys, 0))),
    sells5m: Math.max(0, Math.trunc(toFiniteNumber(txnsM5?.sells, 0))),
    buys1h: Math.max(0, Math.trunc(toFiniteNumber(txnsH1?.buys, 0))),
    sells1h: Math.max(0, Math.trunc(toFiniteNumber(txnsH1?.sells, 0))),
    priceChange5mPct: toFiniteNumber(priceChange?.m5, 0),
    priceChange1hPct: toFiniteNumber(priceChange?.h1, 0),
    priceChange24hPct: toOptionalFiniteNumber(priceChange?.h24),
    pairCreatedAtMs: normalizePairCreatedAtMs(raw.pairCreatedAt),
    hasSocials,
    fetchedAt,
  };
}

/**
 * Chunks Solana mints by 30 into DexScreener `/tokens/v1/solana/{mints}` and returns
 * the highest-liquidity Solana pair snapshot per mint.
 */
export async function fetchDexScreenerPairsBatch(
  mints: string[],
  fetchImpl?: typeof fetch
): Promise<Map<string, DexPairSnapshot>> {
  const uniqueMints: string[] = [];
  const seen = new Set<string>();
  for (const rawMint of mints) {
    const trimmed = typeof rawMint === "string" ? rawMint.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueMints.push(trimmed);
  }

  const bestByMint = new Map<string, DexPairSnapshot>();
  if (uniqueMints.length === 0) {
    return bestByMint;
  }

  const fetchedAt = new Date().toISOString();

  for (let i = 0; i < uniqueMints.length; i += DEXSCREENER_BATCH_SIZE) {
    const chunk = uniqueMints.slice(i, i + DEXSCREENER_BATCH_SIZE);
    const chunkSet = new Set(chunk);
    const encodedMints = chunk.map((m) => encodeURIComponent(m)).join(",");
    const url = `${DEXSCREENER_BASE_URL}/tokens/v1/solana/${encodedMints}`;

    const res = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: { Accept: "application/json" },
      },
      {
        fetchImpl,
        limiter: dexScreenerTokensLimiter,
        retry429Max: 1,
      }
    );

    if (!res.ok) {
      const snippet = await readErrorSnippet(res);
      throw new Error(
        `DexScreener batch pairs gagal (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`
      );
    }

    const payload: unknown = await res.json();
    const pairRows: unknown[] = Array.isArray(payload)
      ? payload
      : isRecord(payload) && Array.isArray(payload.pairs)
        ? payload.pairs
        : [];

    for (const entry of pairRows) {
      if (!isRecord(entry)) continue;
      const snapshot = parseDexScreenerPair(entry, fetchedAt);
      if (!snapshot || !chunkSet.has(snapshot.mint)) continue;

      const current = bestByMint.get(snapshot.mint);
      if (
        !current ||
        snapshot.liquidityUsd > current.liquidityUsd ||
        (snapshot.liquidityUsd === current.liquidityUsd &&
          snapshot.volume24hUsd > current.volume24hUsd)
      ) {
        bestByMint.set(snapshot.mint, snapshot);
      }
    }
  }

  return bestByMint;
}

async function callHeliusRpc<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl?: typeof fetch
): Promise<T> {
  const cleanedUrl = rpcUrl.trim();
  if (!cleanedUrl) {
    throw new Error("Helius RPC URL belum dikonfigurasi.");
  }

  const secrets = extractUrlSecrets(cleanedUrl);
  const res = await fetchWithTimeout(
    cleanedUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    },
    {
      fetchImpl,
      limiter: heliusRpcLimiter,
      retry429Max: 0,
      secretsToRedact: secrets,
    }
  );

  if (!res.ok) {
    const snippet = await readErrorSnippet(res, secrets);
    throw new Error(
      `Helius RPC ${method} gagal (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`
    );
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new Error(`Helius RPC ${method} mengembalikan JSON tidak valid.`);
  }

  if (!isRecord(parsed)) {
    throw new Error(`Helius RPC ${method} mengembalikan respons tidak valid.`);
  }

  if (parsed.error !== undefined && parsed.error !== null) {
    const rpcErr = isRecord(parsed.error) ? parsed.error : {};
    const code = rpcErr.code !== undefined ? String(rpcErr.code) : "unknown";
    const message = sanitizeErrorText(
      typeof rpcErr.message === "string"
        ? rpcErr.message
        : JSON.stringify(parsed.error),
      secrets
    );
    throw new Error(`Helius RPC ${method} error (${code}): ${message}`);
  }

  if (parsed.result === undefined) {
    throw new Error(`Helius RPC ${method} tidak mengembalikan field result.`);
  }

  return parsed.result as T;
}

function ratioToPct(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n || numerator <= 0n) return 0;
  const scaled = (numerator * 1_000_000n) / denominator;
  const pct = Number(scaled) / 10_000;
  return Math.min(100, Math.round(pct * 100) / 100);
}

function isOffCurveSolanaPublicKey(address: string): boolean {
  try {
    const pk = new PublicKey(address);
    return !PublicKey.isOnCurve(pk.toBytes());
  } catch {
    return false;
  }
}

interface ParsedToken2022Extensions {
  extensions: string[];
  hasPermanentDelegate: boolean;
  isNonTransferable: boolean;
  hasTransferHook: boolean;
  transferFeePct: number;
}

function parseToken2022Extensions(rawExtensions: unknown): ParsedToken2022Extensions {
  const extensions: string[] = [];
  let hasPermanentDelegate = false;
  let isNonTransferable = false;
  let hasTransferHook = false;
  let maxTransferFeeBps = 0;

  if (!Array.isArray(rawExtensions)) {
    return {
      extensions,
      hasPermanentDelegate,
      isNonTransferable,
      hasTransferHook,
      transferFeePct: 0,
    };
  }

  for (const item of rawExtensions) {
    const extName =
      typeof item === "string"
        ? item.trim()
        : isRecord(item) && typeof item.extension === "string"
          ? item.extension.trim()
          : "";
    if (!extName) continue;
    extensions.push(extName);

    const state = isRecord(item) && isRecord(item.state) ? item.state : null;

    if (extName === "permanentDelegate") {
      // Only consider revoked if delegate is explicitly null
      if (!(state && "delegate" in state && state.delegate === null)) {
        hasPermanentDelegate = true;
      }
    } else if (extName === "nonTransferable") {
      isNonTransferable = true;
    } else if (extName === "transferHook") {
      // Only consider inert if both programId and authority are explicitly null
      if (
        !(
          state &&
          "programId" in state &&
          state.programId === null &&
          "authority" in state &&
          state.authority === null
        )
      ) {
        hasTransferHook = true;
      }
    } else if (extName === "transferFeeConfig" && state) {
      const newer = isRecord(state.newerTransferFee)
        ? state.newerTransferFee
        : null;
      const older = isRecord(state.olderTransferFee)
        ? state.olderTransferFee
        : null;
      const candidates = [
        toOptionalFiniteNumber(newer?.transferFeeBasisPoints),
        toOptionalFiniteNumber(older?.transferFeeBasisPoints),
        toOptionalFiniteNumber(state.transferFeeBasisPoints),
      ];
      for (const bps of candidates) {
        if (bps !== undefined && bps > maxTransferFeeBps) {
          maxTransferFeeBps = bps;
        }
      }
    }
  }

  return {
    extensions,
    hasPermanentDelegate,
    isNonTransferable,
    hasTransferHook,
    transferFeePct: Math.round((maxTransferFeeBps / 100) * 10_000) / 10_000,
  };
}

/**
 * Inspects Solana mint account (`getAccountInfo` jsonParsed), supply (`getTokenSupply`),
 * and largest token accounts (`getTokenLargestAccounts` + `getMultipleAccounts` LP vault exclusion).
 * Never swallows RPC errors so Stage 3 Safety Gate stays strictly fail-closed.
 */
export async function fetchHeliusMintAndHolders(
  rpcUrl: string,
  mint: string,
  pairAddress?: string,
  fetchImpl?: typeof fetch
): Promise<HeliusOnChainCheckResult> {
  const cleanMint = mint.trim();
  if (!cleanMint) {
    throw new Error("Alamat mint Solana tidak boleh kosong.");
  }
  const cleanPair =
    typeof pairAddress === "string" && pairAddress.trim()
      ? pairAddress.trim()
      : undefined;

  const [accountInfoRes, supplyRes, largestRes] = await Promise.all([
    callHeliusRpc<unknown>(
      rpcUrl,
      "getAccountInfo",
      [cleanMint, { encoding: "jsonParsed" }],
      fetchImpl
    ),
    callHeliusRpc<unknown>(rpcUrl, "getTokenSupply", [cleanMint], fetchImpl),
    callHeliusRpc<unknown>(
      rpcUrl,
      "getTokenLargestAccounts",
      [cleanMint],
      fetchImpl
    ),
  ]);

  const accountValue =
    isRecord(accountInfoRes) && isRecord(accountInfoRes.value)
      ? accountInfoRes.value
      : null;
  if (!accountValue) {
    throw new Error(`Akun mint ${cleanMint} tidak ditemukan di Solana.`);
  }

  const tokenProgramId =
    typeof accountValue.owner === "string" ? accountValue.owner.trim() : "";
  if (
    tokenProgramId !== SPL_TOKEN_PROGRAM_ID &&
    tokenProgramId !== TOKEN_2022_PROGRAM_ID
  ) {
    throw new Error(
      `Program pemilik akun bukan SPL Token atau Token-2022 (${tokenProgramId || "unknown"}).`
    );
  }

  const accountData = isRecord(accountValue.data) ? accountValue.data : null;
  const parsed = isRecord(accountData?.parsed) ? accountData.parsed : null;
  const mintInfo = isRecord(parsed?.info) ? parsed.info : null;
  if (parsed?.type !== "mint" || !mintInfo) {
    throw new Error(`Akun ${cleanMint} bukan akun mint SPL yang valid.`);
  }

  const supplyValue =
    isRecord(supplyRes) && isRecord(supplyRes.value) ? supplyRes.value : null;
  const supplyRawCandidate = isDecimalIntString(supplyValue?.amount)
    ? supplyValue.amount
    : isDecimalIntString(mintInfo.supply)
      ? mintInfo.supply
      : null;

  if (!supplyRawCandidate) {
    throw new Error(`Total supply token ${cleanMint} tidak valid.`);
  }
  const supplyBigInt = BigInt(supplyRawCandidate);
  if (supplyBigInt <= 0n) {
    throw new Error(`Total supply token ${cleanMint} bernilai nol.`);
  }

  const rawDecimals =
    toOptionalFiniteNumber(mintInfo.decimals) ??
    toOptionalFiniteNumber(supplyValue?.decimals);
  if (rawDecimals === undefined || rawDecimals < 0 || !Number.isInteger(rawDecimals)) {
    throw new Error(`Decimals token ${cleanMint} tidak valid.`);
  }

  const mintAuthority =
    typeof mintInfo.mintAuthority === "string" && mintInfo.mintAuthority.trim()
      ? mintInfo.mintAuthority.trim()
      : null;
  const freezeAuthority =
    typeof mintInfo.freezeAuthority === "string" &&
    mintInfo.freezeAuthority.trim()
      ? mintInfo.freezeAuthority.trim()
      : null;

  const isToken2022 = tokenProgramId === TOKEN_2022_PROGRAM_ID;
  const extInfo = isToken2022
    ? parseToken2022Extensions(mintInfo.extensions)
    : {
        extensions: [],
        hasPermanentDelegate: false,
        isNonTransferable: false,
        hasTransferHook: false,
        transferFeePct: 0,
      };

  const largestValue =
    isRecord(largestRes) && Array.isArray(largestRes.value)
      ? largestRes.value
      : null;
  if (!largestValue) {
    throw new Error(
      `Helius RPC getTokenLargestAccounts tidak mengembalikan daftar holder untuk ${cleanMint}.`
    );
  }

  const largestAccounts: Array<{ address: string; amount: bigint }> = [];
  for (const row of largestValue.slice(0, 20)) {
    if (!isRecord(row)) continue;
    const address =
      typeof row.address === "string" ? row.address.trim() : "";
    if (!address || !isDecimalIntString(row.amount)) continue;
    largestAccounts.push({
      address,
      amount: BigInt(row.amount),
    });
  }

  const ownerByTokenAccount = new Map<string, string>();
  if (largestAccounts.length > 0) {
    const multiRes = await callHeliusRpc<unknown>(
      rpcUrl,
      "getMultipleAccounts",
      [largestAccounts.map((a) => a.address), { encoding: "jsonParsed" }],
      fetchImpl
    );
    const multiValue =
      isRecord(multiRes) && Array.isArray(multiRes.value)
        ? multiRes.value
        : null;
    if (!multiValue) {
      throw new Error(
        `Helius RPC getMultipleAccounts mengembalikan format tidak valid untuk ${cleanMint}.`
      );
    }

    for (let i = 0; i < largestAccounts.length; i += 1) {
      const acct = multiValue[i];
      if (!isRecord(acct)) continue;
      const acctData = isRecord(acct.data) ? acct.data : null;
      const acctParsed = isRecord(acctData?.parsed) ? acctData.parsed : null;
      const acctInfo = isRecord(acctParsed?.info) ? acctParsed.info : null;
      if (typeof acctInfo?.owner === "string" && acctInfo.owner.trim()) {
        ownerByTokenAccount.set(largestAccounts[i].address, acctInfo.owner.trim());
      }
    }
  }

  // Optional fail-closed verification of off-curve PDA owners: only exclude if on-chain owner is a known AMM program.
  const offCurveCandidates: string[] = [];
  const offCurveSeen = new Set<string>();
  for (const acct of largestAccounts) {
    const owner = ownerByTokenAccount.get(acct.address);
    if (!owner) continue;
    if (
      (cleanPair && owner === cleanPair) ||
      KNOWN_AMM_VAULT_OWNERS.has(owner) ||
      offCurveSeen.has(owner)
    ) {
      continue;
    }
    if (isOffCurveSolanaPublicKey(owner)) {
      offCurveSeen.add(owner);
      offCurveCandidates.push(owner);
    }
  }

  const verifiedAmmPdaOwners = new Set<string>();
  if (offCurveCandidates.length > 0) {
    try {
      const pdaRes = await callHeliusRpc<unknown>(
        rpcUrl,
        "getMultipleAccounts",
        [offCurveCandidates, { encoding: "base64" }],
        fetchImpl
      );
      const pdaValues =
        isRecord(pdaRes) && Array.isArray(pdaRes.value) ? pdaRes.value : [];
      for (let i = 0; i < offCurveCandidates.length; i += 1) {
        const acct = pdaValues[i];
        if (!isRecord(acct)) continue;
        const programOwner =
          typeof acct.owner === "string" ? acct.owner.trim() : "";
        if (KNOWN_AMM_PROGRAM_IDS.has(programOwner)) {
          verifiedAmmPdaOwners.add(offCurveCandidates[i]);
        }
      }
    } catch {
      // Conservative fail-closed fallback: unverified off-curve owners stay included in top10ExLpPct
    }
  }

  let top10RawSum = 0n;
  for (const acct of largestAccounts.slice(0, 10)) {
    top10RawSum += acct.amount;
  }

  const nonLpAccounts: Array<{ address: string; amount: bigint }> = [];
  let excludedLpVaultCount = 0;
  for (const acct of largestAccounts) {
    const owner = ownerByTokenAccount.get(acct.address);
    const isLpVault =
      (cleanPair !== undefined &&
        (acct.address === cleanPair || owner === cleanPair)) ||
      (owner !== undefined &&
        (KNOWN_AMM_VAULT_OWNERS.has(owner) || verifiedAmmPdaOwners.has(owner)));

    if (isLpVault) {
      excludedLpVaultCount += 1;
    } else {
      nonLpAccounts.push(acct);
    }
  }

  let top10ExLpSum = 0n;
  for (const acct of nonLpAccounts.slice(0, 10)) {
    top10ExLpSum += acct.amount;
  }

  const largestHolderPct =
    nonLpAccounts.length > 0
      ? ratioToPct(nonLpAccounts[0].amount, supplyBigInt)
      : 0;

  return {
    mint: cleanMint,
    tokenProgramId,
    isToken2022,
    decimals: rawDecimals,
    supplyRaw: supplyRawCandidate,
    mintAuthority,
    freezeAuthority,
    extensions: extInfo.extensions,
    hasPermanentDelegate: extInfo.hasPermanentDelegate,
    isNonTransferable: extInfo.isNonTransferable,
    hasTransferHook: extInfo.hasTransferHook,
    transferFeePct: extInfo.transferFeePct,
    top10RawPct: ratioToPct(top10RawSum, supplyBigInt),
    top10ExLpPct: ratioToPct(top10ExLpSum, supplyBigInt),
    excludedLpVaultCount,
    largestHolderPct,
  };
}

function unavailableMobula(reason: string): MobulaSecurityResult {
  return {
    available: false,
    reason,
    isHoneypot: null,
    devHoldingsPct: null,
    insidersHoldingsPct: null,
    bundlersHoldingsPct: null,
    snipersHoldingsPct: null,
    top10HoldingsPct: null,
    buyTaxPct: null,
    sellTaxPct: null,
    lpLockedPct: null,
    holdersCount: null,
  };
}

function pickNullableNumber(
  sources: Array<Record<string, unknown> | null>,
  keys: string[]
): number | null {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const n = toOptionalFiniteNumber(src[key]);
      if (n !== undefined) return n;
    }
  }
  return null;
}

function pickNullableBoolean(
  sources: Array<Record<string, unknown> | null>,
  keys: string[]
): boolean | null {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const val = src[key];
      if (typeof val === "boolean") return val;
    }
  }
  return null;
}

/**
 * Fetches secondary holder/honeypot enrichment from Mobula v2 token details.
 * Always degrades cleanly to `{ available: false, reason }` on missing key, 429, timeout, or HTTP error.
 */
export async function fetchMobulaTokenSecurity(
  mint: string,
  apiKey: string,
  fetchImpl?: typeof fetch
): Promise<MobulaSecurityResult> {
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!cleanKey) {
    return unavailableMobula("Mobula API key belum dikonfigurasi");
  }

  const cleanMint = typeof mint === "string" ? mint.trim() : "";
  if (!cleanMint) {
    return unavailableMobula("Alamat mint Solana tidak valid");
  }

  const url = `${MOBULA_TOKEN_DETAILS_URL}?blockchain=solana&address=${encodeURIComponent(cleanMint)}`;

  let res: Response;
  try {
    res = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: {
          Authorization: cleanKey,
          Accept: "application/json",
        },
      },
      {
        fetchImpl,
        limiter: mobulaLimiter,
        retry429Max: 0,
        secretsToRedact: [cleanKey],
      }
    );
  } catch (err) {
    const msg =
      err instanceof Error
        ? sanitizeErrorText(err.message, [cleanKey])
        : "Mobula API gagal dihubungi";
    return unavailableMobula(msg);
  }

  if (res.status === 429) {
    return unavailableMobula("Mobula API rate-limited (HTTP 429)");
  }
  if (res.status === 401 || res.status === 403) {
    return unavailableMobula(
      `Mobula API key tidak valid atau tidak berizin (HTTP ${res.status})`
    );
  }
  if (!res.ok) {
    return unavailableMobula(`Mobula API mengembalikan HTTP ${res.status}`);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return unavailableMobula("Respons Mobula API bukan JSON yang valid");
  }

  if (!isRecord(payload)) {
    return unavailableMobula("Respons Mobula API kosong atau tidak valid");
  }

  if ("error" in payload && payload.error) {
    const errText =
      typeof payload.error === "string"
        ? sanitizeErrorText(payload.error, [cleanKey])
        : "Mobula API mengembalikan error";
    return unavailableMobula(errText);
  }

  if ("data" in payload && !isRecord(payload.data)) {
    return unavailableMobula("Data keamanan token tidak ditemukan di Mobula");
  }

  const root = isRecord(payload.data) ? payload.data : payload;
  if (Object.keys(root).length === 0) {
    return unavailableMobula("Data keamanan token Mobula kosong");
  }
  const security = isRecord(root.security) ? root.security : null;
  const flatFirst = [root, security];
  const securityFirst = [security, root];

  return {
    available: true,
    isHoneypot: pickNullableBoolean(securityFirst, [
      "isHoneypot",
      "is_honeypot",
      "honeypot",
    ]),
    devHoldingsPct: pickNullableNumber(flatFirst, [
      "devHoldingsPercentage",
      "devHoldingsPct",
      "dev_holdings_percentage",
    ]),
    insidersHoldingsPct: pickNullableNumber(flatFirst, [
      "insidersHoldingsPercentage",
      "insidersHoldingsPct",
      "insiders_holdings_percentage",
    ]),
    bundlersHoldingsPct: pickNullableNumber(flatFirst, [
      "bundlersHoldingsPercentage",
      "bundlersHoldingsPct",
      "bundlers_holdings_percentage",
    ]),
    snipersHoldingsPct: pickNullableNumber(flatFirst, [
      "snipersHoldingsPercentage",
      "snipersHoldingsPct",
      "snipers_holdings_percentage",
    ]),
    top10HoldingsPct: pickNullableNumber(flatFirst, [
      "top10HoldingsPercentage",
      "top10HoldingsPct",
      "top10_holdings_percentage",
    ]),
    buyTaxPct: pickNullableNumber(securityFirst, [
      "buyTax",
      "buyTaxPct",
      "buy_tax",
    ]),
    sellTaxPct: pickNullableNumber(securityFirst, [
      "sellTax",
      "sellTaxPct",
      "sell_tax",
    ]),
    lpLockedPct: pickNullableNumber(flatFirst, [
      "lpLockedPercentage",
      "lpLockedPct",
      "lp_locked_percentage",
    ]),
    holdersCount: pickNullableNumber(flatFirst, [
      "holdersCount",
      "holders_count",
      "holders",
    ]),
  };
}

/**
 * Fetches an executable swap quote from Jupiter Swap API v1 (`GET /swap/v1/quote`).
 * Validates `outAmount` as a positive decimal integer string and `priceImpactPct` as finite.
 */
export async function fetchJupiterQuote(
  params: JupiterQuoteParams,
  fetchImpl?: typeof fetch
): Promise<JupiterQuoteResponse> {
  const inputMint = params.inputMint.trim();
  const outputMint = params.outputMint.trim();
  const amount = params.amount.trim();
  const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : "";

  if (!inputMint || !outputMint) {
    throw new Error("inputMint dan outputMint wajib diisi untuk Jupiter quote.");
  }
  if (!isDecimalIntString(amount) || BigInt(amount) <= 0n) {
    throw new Error("Parameter amount Jupiter harus berupa string bilangan bulat positif.");
  }
  if (!Number.isFinite(params.slippageBps) || params.slippageBps < 0) {
    throw new Error("Parameter slippageBps Jupiter tidak valid.");
  }

  const slippageBps = Math.round(params.slippageBps);
  const query = new URLSearchParams({
    inputMint,
    outputMint,
    amount,
    slippageBps: String(slippageBps),
  });
  const url = `${JUPITER_SWAP_V1_BASE_URL}/quote?${query.toString()}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }

  const res = await fetchWithTimeout(
    url,
    {
      method: "GET",
      headers,
    },
    {
      fetchImpl,
      limiter: jupiterLimiter,
      retry429Max: 0,
      secretsToRedact: apiKey ? [apiKey] : [],
    }
  );

  if (!res.ok) {
    const snippet = await readErrorSnippet(res, apiKey ? [apiKey] : []);
    throw new Error(
      `Jupiter quote gagal (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`
    );
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("Jupiter quote mengembalikan JSON tidak valid.");
  }

  if (!isRecord(data)) {
    throw new Error("Respons Jupiter quote tidak valid.");
  }

  // Distinct texts: the engine reads only "outAmount nol" (a real zero) as a no-route signal.
  if (!isDecimalIntString(data.outAmount)) {
    throw new Error("Jupiter quote mengembalikan outAmount tidak valid.");
  }
  if (BigInt(data.outAmount) <= 0n) {
    throw new Error("Jupiter quote mengembalikan outAmount nol (tidak ada rute/likuiditas).");
  }

  const resolvedInAmount =
    data.inAmount === undefined
      ? amount
      : isDecimalIntString(data.inAmount) && BigInt(data.inAmount) > 0n
        ? data.inAmount
        : null;
  if (!resolvedInAmount) {
    throw new Error("Jupiter quote mengembalikan inAmount tidak valid.");
  }

  const priceImpactNum = toOptionalFiniteNumber(data.priceImpactPct);
  if (priceImpactNum === undefined) {
    throw new Error("Jupiter quote mengembalikan priceImpactPct tidak valid.");
  }

  const otherAmountThreshold = isDecimalIntString(data.otherAmountThreshold)
    ? data.otherAmountThreshold
    : data.outAmount;

  return {
    ...data,
    inputMint:
      typeof data.inputMint === "string" && data.inputMint.trim()
        ? data.inputMint.trim()
        : inputMint,
    inAmount: resolvedInAmount,
    outputMint:
      typeof data.outputMint === "string" && data.outputMint.trim()
        ? data.outputMint.trim()
        : outputMint,
    outAmount: data.outAmount,
    otherAmountThreshold,
    swapMode:
      typeof data.swapMode === "string" && data.swapMode.trim()
        ? data.swapMode.trim()
        : "ExactIn",
    slippageBps: toFiniteNumber(data.slippageBps, slippageBps),
    priceImpactPct: String(data.priceImpactPct),
    routePlan: Array.isArray(data.routePlan)
      ? (data.routePlan.filter(isRecord) as Array<Record<string, unknown>>)
      : [],
  };
}

/**
 * Builds an unsigned serialized VersionedTransaction from Jupiter Swap API v1 (`POST /swap/v1/swap`)
 * with dynamic compute unit limit and capped priority fee lamports.
 */
export async function fetchJupiterSwapTx(
  params: JupiterSwapTxParams,
  fetchImpl?: typeof fetch
): Promise<JupiterSwapTxResponse> {
  const userPublicKey = params.userPublicKey.trim();
  const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : "";

  if (!userPublicKey) {
    throw new Error("userPublicKey wajib diisi untuk membangun transaksi Jupiter swap.");
  }
  if (
    !isRecord(params.quoteResponse) ||
    !isDecimalIntString(params.quoteResponse.outAmount)
  ) {
    throw new Error("quoteResponse tidak valid untuk Jupiter swap.");
  }
  if (
    !Number.isFinite(params.maxPriorityFeeLamports) ||
    params.maxPriorityFeeLamports <= 0
  ) {
    throw new Error("maxPriorityFeeLamports harus bernilai positif.");
  }

  const maxLamports = Math.max(1, Math.trunc(params.maxPriorityFeeLamports));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }

  const res = await fetchWithTimeout(
    `${JUPITER_SWAP_V1_BASE_URL}/swap`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        quoteResponse: params.quoteResponse,
        userPublicKey,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: {
          priorityLevelWithMaxLamports: {
            maxLamports,
            priorityLevel: "high",
          },
        },
      }),
    },
    {
      fetchImpl,
      limiter: jupiterLimiter,
      retry429Max: 0,
      secretsToRedact: apiKey ? [apiKey] : [],
    }
  );

  if (!res.ok) {
    const snippet = await readErrorSnippet(res, apiKey ? [apiKey] : []);
    throw new Error(
      `Jupiter swap build gagal (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`
    );
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("Jupiter swap mengembalikan JSON tidak valid.");
  }

  if (!isRecord(data)) {
    throw new Error("Respons Jupiter swap tidak valid.");
  }

  const swapTransaction =
    typeof data.swapTransaction === "string" ? data.swapTransaction.trim() : "";
  if (!swapTransaction) {
    throw new Error("Jupiter swap tidak mengembalikan swapTransaction base64.");
  }

  const lastValidBlockHeight = toOptionalFiniteNumber(data.lastValidBlockHeight);
  if (
    lastValidBlockHeight === undefined ||
    lastValidBlockHeight <= 0 ||
    !Number.isInteger(lastValidBlockHeight)
  ) {
    throw new Error("Jupiter swap tidak mengembalikan lastValidBlockHeight yang valid.");
  }

  return {
    swapTransaction,
    lastValidBlockHeight,
  };
}

/**
 * Fetches and caches (60s TTL) an informational SOL/USD price via DexScreener SOL/USDC pair.
 * Never throws; returns `null` if unavailable.
 */
export async function fetchSolUsdPrice(
  fetchImpl?: typeof fetch
): Promise<number | null> {
  const cached = solUsdPriceCache.get(SOL_USD_CACHE_KEY);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const res = await fetchWithTimeout(
      `${DEXSCREENER_BASE_URL}/tokens/v1/solana/${encodeURIComponent(SOL_MINT)}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
      },
      {
        fetchImpl,
        limiter: dexScreenerTokensLimiter,
        retry429Max: 1,
      }
    );

    if (!res.ok) return null;

    const payload: unknown = await res.json();
    const rows: unknown[] = Array.isArray(payload)
      ? payload
      : isRecord(payload) && Array.isArray(payload.pairs)
        ? payload.pairs
        : [];

    let bestStablePrice: number | null = null;
    let bestStableLiq = -1;
    let bestAnyPrice: number | null = null;
    let bestAnyLiq = -1;

    for (const row of rows) {
      if (!isRecord(row)) continue;
      const chainId =
        typeof row.chainId === "string" ? row.chainId.trim().toLowerCase() : "";
      if (chainId !== "solana") continue;

      const base = isRecord(row.baseToken) ? row.baseToken : null;
      if (base?.address !== SOL_MINT) continue;

      const priceUsd = toOptionalFiniteNumber(row.priceUsd);
      if (priceUsd === undefined || priceUsd <= 0) continue;

      const liq = isRecord(row.liquidity)
        ? toFiniteNumber(row.liquidity.usd, 0)
        : 0;
      const quote = isRecord(row.quoteToken) ? row.quoteToken : null;
      const quoteAddr =
        typeof quote?.address === "string" ? quote.address.trim() : "";
      const quoteSym =
        typeof quote?.symbol === "string"
          ? quote.symbol.trim().toUpperCase()
          : "";
      const isStableQuote =
        quoteAddr === USDC_MINT || quoteSym === "USDC" || quoteSym === "USDT";

      if (isStableQuote && liq > bestStableLiq) {
        bestStableLiq = liq;
        bestStablePrice = priceUsd;
      }
      if (liq > bestAnyLiq) {
        bestAnyLiq = liq;
        bestAnyPrice = priceUsd;
      }
    }

    const chosen = bestStablePrice ?? bestAnyPrice;
    if (chosen !== null && Number.isFinite(chosen) && chosen > 0) {
      solUsdPriceCache.set(SOL_USD_CACHE_KEY, chosen, SOL_USD_CACHE_TTL_MS);
      return chosen;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Tests connectivity and latency for a configured DEX provider without throwing or leaking keys.
 */
export async function testDexProviderConnection(
  provider: DexProviderId,
  settings: DexResolvedSettings,
  fetchImpl?: typeof fetch
): Promise<DexProviderTestResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const secrets = [
    settings.heliusApiKey,
    settings.mobulaApiKey,
    settings.jupiterApiKey,
    ...extractUrlSecrets(settings.heliusRpcUrl),
  ].filter(Boolean);

  try {
    if (provider === "dexscreener") {
      const pairs = await fetchDexScreenerPairsBatch([SOL_MINT], fetchImpl);
      const solPair = pairs.get(SOL_MINT);
      if (solPair && solPair.priceUsd > 0) {
        return {
          ok: true,
          latencyMs: elapsed(),
          detail: `DexScreener terhubung · SOL $${solPair.priceUsd.toFixed(2)}`,
        };
      }
      return {
        ok: false,
        latencyMs: elapsed(),
        error: "DexScreener merespons tanpa data pair SOL yang valid.",
      };
    }

    if (provider === "helius") {
      if (!settings.heliusRpcUrl.trim()) {
        return {
          ok: false,
          latencyMs: 0,
          error: "Helius API key atau Custom RPC URL belum diisi.",
        };
      }
      const slot = await callHeliusRpc<unknown>(
        settings.heliusRpcUrl,
        "getSlot",
        [],
        fetchImpl
      );
      if (typeof slot === "number" && Number.isFinite(slot) && slot > 0) {
        return {
          ok: true,
          latencyMs: elapsed(),
          detail: `Helius RPC terhubung · Slot #${slot}`,
        };
      }
      return {
        ok: false,
        latencyMs: elapsed(),
        error: "Helius RPC mengembalikan respons slot tidak valid.",
      };
    }

    if (provider === "mobula") {
      if (!settings.mobulaApiKey.trim()) {
        return {
          ok: false,
          latencyMs: 0,
          error: "Mobula API key belum diisi.",
        };
      }
      const result = await fetchMobulaTokenSecurity(
        SOL_MINT,
        settings.mobulaApiKey,
        fetchImpl
      );
      if (result.available) {
        return {
          ok: true,
          latencyMs: elapsed(),
          detail: "Mobula API v2 terhubung.",
        };
      }
      return {
        ok: false,
        latencyMs: elapsed(),
        error: result.reason ?? "Mobula API gagal dihubungi.",
      };
    }

    if (provider === "jupiter") {
      if (!settings.jupiterApiKey.trim()) {
        return {
          ok: false,
          latencyMs: 0,
          error: "Jupiter API key belum diisi.",
        };
      }
      const quote = await fetchJupiterQuote(
        {
          inputMint: SOL_MINT,
          outputMint: USDC_MINT,
          amount: "10000000", // 0.01 SOL
          slippageBps: 50,
          apiKey: settings.jupiterApiKey,
        },
        fetchImpl
      );
      const usdcOut = Number(BigInt(quote.outAmount)) / 1_000_000;
      return {
        ok: true,
        latencyMs: elapsed(),
        detail: `Jupiter Swap v1 terhubung · 0.01 SOL ≈ ${usdcOut.toFixed(2)} USDC`,
      };
    }

    return {
      ok: false,
      latencyMs: elapsed(),
      error: `Provider DEX tidak dikenal: ${String(provider)}`,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      latencyMs: elapsed(),
      error: sanitizeErrorText(rawMsg, secrets),
    };
  }
}
