import {
  DEFAULT_DEX_API_TIMEOUT_MS,
  fetchDexScreenerLatestSolanaMints,
  fetchDexScreenerPairsBatch,
  KNOWN_AMM_PROGRAM_IDS,
  KNOWN_AMM_VAULT_OWNERS,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  USDC_MINT,
} from "../lib/dex/clients";
import { TokenBucketRateLimiter, TtlCache } from "../lib/dex/rateLimit";
import type {
  DexHeliusProgramId,
  DexPairSnapshot,
  DexScanSource,
  DexTriggerConfig,
} from "../lib/dex/types";

export const HELIUS_WS_PROGRAM_ADDRESSES: Record<DexHeliusProgramId, string> = {
  raydium: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  pumpswap: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  meteora: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
};

// Anchor logs PascalCase ("Instruction: InitializeLbPair" / "CreatePool"); Raydium V4 logs "initialize2:".
const POOL_INIT_LOG_RE =
  /\b(?:initialize2|initialize[a-z_]*lb_?pair|create_?pool)/i;

const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BASE58_SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

const IGNORED_SOLANA_ADDRESSES = new Set<string>([
  SOL_MINT,
  USDC_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  "11111111111111111111111111111111",
  "ComputeBudget111111111111111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  ...KNOWN_AMM_PROGRAM_IDS,
  ...KNOWN_AMM_VAULT_OWNERS,
  ...Object.values(HELIUS_WS_PROGRAM_ADDRESSES),
]);

const MAX_BATCH_MINTS = 30;
const MIN_POLL_SEC = 5;
const MAX_POLL_SEC = 30;
const DEFAULT_HELIUS_LOOKUPS_PER_MIN = 20;
const DEFAULT_HELIUS_STABILIZATION_MS = 15_000;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 60_000;
const WS_IDLE_CHECK_MS = 30_000;
const WS_IDLE_TIMEOUT_MS = 90_000;
const MAX_PENDING_WS_MINTS = 3_000;
const MAX_POOL_TX_LOOKUPS_IN_FLIGHT = 2;

export interface TriggerCandidate {
  pair: DexPairSnapshot;
  source: DexScanSource;
}

export interface TriggerManagerOptions {
  config: DexTriggerConfig;
  getHeliusWsUrl: () => string;
  onCandidates: (candidates: TriggerCandidate[]) => Promise<void> | void;
  onStatusChange?: (status: {
    running: boolean;
    heliusWsConnected: boolean;
  }) => void;
  onError?: (err: Error, context: string) => void;
  fetchImpl?: typeof fetch;
  fetchLatestMints?: typeof fetchDexScreenerLatestSolanaMints;
  fetchPairsBatch?: typeof fetchDexScreenerPairsBatch;
  webSocketCtor?: typeof WebSocket;
  maxHeliusLookupsPerMinute?: number;
  heliusStabilizationDelayMs?: number;
  /** Live WS stabilization delay; falls back to heliusStabilizationDelayMs when absent or invalid. */
  getStabilizationDelayMs?: () => number;
  disableRateLimiting?: boolean;
}

function clampPollMs(sec: number): number {
  const safeSec =
    typeof sec === "number" && Number.isFinite(sec)
      ? Math.min(MAX_POLL_SEC, Math.max(MIN_POLL_SEC, sec))
      : 8;
  return Math.round(safeSec * 1_000);
}

function clampDedupeMs(minutes: number): number {
  const safeMin =
    typeof minutes === "number" && Number.isFinite(minutes)
      ? Math.min(24 * 60, Math.max(1, minutes))
      : 15;
  return Math.round(safeMin * 60_000);
}

function nonNegativeMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : fallback;
}

function normalizePrograms(
  programs: DexHeliusProgramId[]
): DexHeliusProgramId[] {
  const valid: DexHeliusProgramId[] = [];
  const seen = new Set<DexHeliusProgramId>();
  for (const p of programs) {
    if (p in HELIUS_WS_PROGRAM_ADDRESSES && !seen.has(p)) {
      seen.add(p);
      valid.push(p);
    }
  }
  return valid;
}

/** True when `logsNotification` logs contain a DEX pool-creation instruction. */
export function hasPoolInitSignal(logs: unknown): boolean {
  return (
    Array.isArray(logs) &&
    logs.some((line) => typeof line === "string" && POOL_INIT_LOG_RE.test(line))
  );
}

/**
 * Candidate mints of a pool-init `getTransaction` result: its `meta.postTokenBalances`
 * mints minus SOL/USDC/USDT and program addresses. An LP mint may slip through; it
 * simply finds no DexScreener pair.
 */
export function extractPoolInitMintsFromTransaction(tx: unknown): string[] {
  const meta = (
    tx as { meta?: { err?: unknown; postTokenBalances?: unknown } } | null
  )?.meta;
  if (!meta || meta.err != null || !Array.isArray(meta.postTokenBalances)) {
    return [];
  }
  const found = new Set<string>();
  for (const balance of meta.postTokenBalances as Array<{ mint?: unknown } | null>) {
    const mint = typeof balance?.mint === "string" ? balance.mint.trim() : "";
    if (!BASE58_PUBKEY_RE.test(mint) || IGNORED_SOLANA_ADDRESSES.has(mint)) continue;
    found.add(mint);
    if (found.size >= 4) break;
  }
  return [...found];
}

/**
 * Stage 1 Hybrid Discovery Trigger Manager:
 * - Always-available DexScreener staggered polling (`/token-profiles/latest/v1` &
 *   `/token-boosts/latest/v1`) with `TokenBucketRateLimiter` + `TtlCache` mint deduplication
 *   and 30-mint batch pair lookup (`/tokens/v1/solana/{mints}`).
 * - Optional Helius WebSocket (`logsSubscribe` at `confirmed` commitment) for Raydium AMM V4,
 *   PumpSwap, and Meteora DLMM, default OFF, with exponential-backoff reconnect, an idle
 *   watchdog, and budgeted `getTransaction` lookups that turn pool-init logs into mints for a
 *   rate-limited candidate queue feeding into the exact same DexScreener batch lookup.
 */
export class TriggerManager {
  private config: DexTriggerConfig;
  private readonly getHeliusWsUrl: () => string;
  private readonly onCandidates: (
    candidates: TriggerCandidate[]
  ) => Promise<void> | void;
  private readonly onStatusChange?: (status: {
    running: boolean;
    heliusWsConnected: boolean;
  }) => void;
  private readonly onError?: (err: Error, context: string) => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly fetchLatestMints: typeof fetchDexScreenerLatestSolanaMints;
  private readonly fetchPairsBatch: typeof fetchDexScreenerPairsBatch;
  private readonly webSocketCtor: typeof WebSocket;
  private readonly heliusStabilizationDelayMs: number;
  private readonly getStabilizationDelayMs?: () => number;
  private readonly disableRateLimiting: boolean;
  private readonly maxHeliusLookupsPerMinute: number;

  private readonly pollLimiter = new TokenBucketRateLimiter(15, 60_000);
  private readonly heliusQueueLimiter: TokenBucketRateLimiter;
  private readonly dedupeCache = new TtlCache<true>(5_000);

  private running = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollAbort: AbortController | null = null;
  private pollInFlight = false;

  private ws: WebSocket | null = null;
  private wsConnected = false;
  private wsIdleTimer: ReturnType<typeof setInterval> | null = null;
  private wsLastMessageAt = 0;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsReconnectAttempt = 0;
  private wsRpcId = 1;
  private wsFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private wsPendingQueue: Array<{ mint: string; readyAtMs: number }> = [];
  private wsQueuedSet = new Set<string>();
  private poolTxLookupsInFlight = 0;
  private poolTxLookupTimes: number[] = [];

  constructor(options: TriggerManagerOptions) {
    this.config = {
      ...options.config,
      heliusPrograms: normalizePrograms(options.config.heliusPrograms),
    };
    this.getHeliusWsUrl = options.getHeliusWsUrl;
    this.onCandidates = options.onCandidates;
    this.onStatusChange = options.onStatusChange;
    this.onError = options.onError;
    this.fetchImpl = options.fetchImpl;
    this.fetchLatestMints =
      options.fetchLatestMints ?? fetchDexScreenerLatestSolanaMints;
    this.fetchPairsBatch =
      options.fetchPairsBatch ?? fetchDexScreenerPairsBatch;
    this.webSocketCtor = options.webSocketCtor ?? WebSocket;
    this.maxHeliusLookupsPerMinute =
      options.maxHeliusLookupsPerMinute ?? DEFAULT_HELIUS_LOOKUPS_PER_MIN;
    this.heliusQueueLimiter = new TokenBucketRateLimiter(
      this.maxHeliusLookupsPerMinute,
      60_000
    );
    this.heliusStabilizationDelayMs = nonNegativeMs(
      options.heliusStabilizationDelayMs,
      DEFAULT_HELIUS_STABILIZATION_MS
    );
    this.getStabilizationDelayMs = options.getStabilizationDelayMs;
    this.disableRateLimiting = Boolean(options.disableRateLimiting);
  }

  isRunning(): boolean {
    return this.running;
  }

  isHeliusWsConnected(): boolean {
    return this.wsConnected;
  }

  clearDedupeCache(): void {
    this.dedupeCache.clear();
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.pollAbort = new AbortController();
    this.emitStatus();

    // Start DexScreener polling immediately, then chain subsequent polls cleanly
    void this.runPollCycle();

    if (this.config.heliusWsEnabled) {
      this.connectHeliusWs();
    }
  }

  stop(): void {
    if (!this.running && !this.ws && !this.pollTimer) {
      return;
    }
    this.running = false;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
    this.disconnectHeliusWs();
    this.clearHeliusQueue();
    this.emitStatus();
  }

  updateConfig(nextConfig: DexTriggerConfig): void {
    const prevEnabled = this.config.heliusWsEnabled;
    const prevProgramsKey = [...this.config.heliusPrograms].sort().join(",");

    this.config = {
      ...nextConfig,
      heliusPrograms: normalizePrograms(nextConfig.heliusPrograms),
    };

    if (!this.running) {
      return;
    }

    const nextProgramsKey = [...this.config.heliusPrograms].sort().join(",");
    if (!this.config.heliusWsEnabled) {
      this.disconnectHeliusWs();
      this.clearHeliusQueue();
      this.emitStatus();
    } else if (!prevEnabled || prevProgramsKey !== nextProgramsKey) {
      this.disconnectHeliusWs();
      this.connectHeliusWs();
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.({
      running: this.running,
      heliusWsConnected: this.wsConnected,
    });
  }

  private scheduleNextPoll(): void {
    if (!this.running) return;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
    }
    const intervalMs = clampPollMs(this.config.dexScreenerPollSec);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runPollCycle();
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  private async runPollCycle(): Promise<void> {
    if (!this.running) return;
    try {
      await this.pollDexScreenerOnce();
    } catch (err) {
      if (this.running) {
        this.onError?.(
          err instanceof Error ? err : new Error(String(err)),
          "dexscreener_poll"
        );
      }
    } finally {
      if (this.running) {
        this.scheduleNextPoll();
      }
    }
  }

  /**
   * Executes one DexScreener discovery + dedupe + 30-mint batch pair lookup pass.
   * Exposed publicly so deterministic tests can drive discovery ticks directly.
   */
  async pollDexScreenerOnce(): Promise<TriggerCandidate[]> {
    if (this.pollInFlight) {
      return [];
    }
    this.pollInFlight = true;
    let unresolvedMints: string[] = [];
    try {
      if (!this.disableRateLimiting) {
        await this.pollLimiter.acquire(this.pollAbort?.signal);
      }

      const discovered = await this.fetchLatestMints(this.fetchImpl);
      if (discovered.length === 0) {
        return [];
      }

      const dedupeTtlMs = clampDedupeMs(this.config.mintDedupeMinutes);
      const freshItems = new Map<
        string,
        { source: DexScanSource; hasSocials: boolean }
      >();

      for (const item of discovered) {
        const mint = item.mint.trim();
        if (!mint || mint === SOL_MINT) continue;
        // wsQueuedSet too: its dedupe mark can be evicted from the capped cache while still queued.
        if (this.dedupeCache.has(mint) || this.wsQueuedSet.has(mint)) continue;
        if (!freshItems.has(mint)) {
          freshItems.set(mint, {
            source: item.source,
            hasSocials: item.hasSocials,
          });
        } else if (item.hasSocials) {
          freshItems.get(mint)!.hasSocials = true;
        }
      }

      const freshMints = Array.from(freshItems.keys());
      if (freshMints.length === 0) {
        return [];
      }

      for (const mint of freshMints) {
        this.dedupeCache.set(mint, true, dedupeTtlMs);
      }
      unresolvedMints = freshMints;

      const emitted: TriggerCandidate[] = [];
      for (let i = 0; i < freshMints.length; i += MAX_BATCH_MINTS) {
        const chunk = freshMints.slice(i, i + MAX_BATCH_MINTS);
        const pairMap = await this.fetchPairsBatch(chunk, this.fetchImpl);
        unresolvedMints = freshMints.slice(i + chunk.length);
        const batchCandidates: TriggerCandidate[] = [];

        for (const mint of chunk) {
          const snapshot = pairMap.get(mint);
          if (!snapshot) continue;
          const meta = freshItems.get(mint)!;
          const enriched: DexPairSnapshot = {
            ...snapshot,
            hasSocials: snapshot.hasSocials || meta.hasSocials,
            source: meta.source,
          };
          batchCandidates.push({ pair: enriched, source: meta.source });
        }

        if (batchCandidates.length > 0) {
          emitted.push(...batchCandidates);
          await this.onCandidates(batchCandidates);
        }
      }

      return emitted;
    } finally {
      // A failed pair lookup must not hide its mints for mintDedupeMinutes.
      for (const mint of unresolvedMints) {
        this.dedupeCache.delete(mint);
      }
      this.pollInFlight = false;
    }
  }

  /**
   * Queues candidate mints observed via Helius WebSocket `logsSubscribe` for delayed
   * DexScreener batch lookup. Exposed publicly for deterministic testing.
   */
  enqueueHeliusCandidateMints(mints: string[]): void {
    const delayMs = nonNegativeMs(
      this.getStabilizationDelayMs?.(),
      this.heliusStabilizationDelayMs
    );
    // The mark must outlive the wait, or polling could pick up a still-queued mint.
    const dedupeTtlMs = Math.max(
      clampDedupeMs(this.config.mintDedupeMinutes),
      delayMs + 60_000
    );
    const readyAtMs = Date.now() + delayMs;
    let added = false;

    for (const rawMint of mints) {
      const mint = rawMint.trim();
      if (!mint || IGNORED_SOLANA_ADDRESSES.has(mint)) continue;
      if (this.dedupeCache.has(mint) || this.wsQueuedSet.has(mint)) continue;
      // Refuse the newest (left unmarked for polling); the oldest entry is the next one due.
      if (this.wsPendingQueue.length >= MAX_PENDING_WS_MINTS) break;
      this.dedupeCache.set(mint, true, dedupeTtlMs);
      this.wsQueuedSet.add(mint);
      this.wsPendingQueue.push({ mint, readyAtMs });
      added = true;
    }

    if (added && this.wsFlushTimer === null) {
      this.scheduleHeliusQueueFlush();
    }
  }

  private scheduleHeliusQueueFlush(): void {
    if (!this.running || this.wsPendingQueue.length === 0) {
      return;
    }
    if (this.wsFlushTimer !== null) {
      clearTimeout(this.wsFlushTimer);
    }
    const nextReadyMs = this.wsPendingQueue[0].readyAtMs;
    const delayMs = Math.max(50, nextReadyMs - Date.now());
    this.wsFlushTimer = setTimeout(() => {
      this.wsFlushTimer = null;
      void this.flushHeliusQueue();
    }, delayMs);
    this.wsFlushTimer.unref?.();
  }

  private async flushHeliusQueue(): Promise<void> {
    if (!this.running || this.wsPendingQueue.length === 0) {
      return;
    }

    const now = Date.now();
    const readyMints: string[] = [];
    while (
      this.wsPendingQueue.length > 0 &&
      this.wsPendingQueue[0].readyAtMs <= now &&
      readyMints.length < MAX_BATCH_MINTS
    ) {
      const next = this.wsPendingQueue.shift()!;
      this.wsQueuedSet.delete(next.mint);
      readyMints.push(next.mint);
    }

    if (readyMints.length > 0) {
      let lookedUp = false;
      try {
        if (!this.disableRateLimiting) {
          await this.heliusQueueLimiter.acquire(this.pollAbort?.signal);
        }
        const pairMap = await this.fetchPairsBatch(readyMints, this.fetchImpl);
        lookedUp = true;
        const candidates: TriggerCandidate[] = [];
        for (const mint of readyMints) {
          const snapshot = pairMap.get(mint);
          if (!snapshot) continue;
          candidates.push({
            pair: { ...snapshot, source: "helius_ws" },
            source: "helius_ws",
          });
        }
        if (candidates.length > 0) {
          await this.onCandidates(candidates);
        }
      } catch (err) {
        if (!lookedUp) {
          for (const mint of readyMints) {
            this.dedupeCache.delete(mint);
          }
        }
        if (this.running) {
          this.onError?.(
            err instanceof Error ? err : new Error(String(err)),
            "helius_ws_batch"
          );
        }
      }
    }

    if (this.running && this.wsPendingQueue.length > 0) {
      this.scheduleHeliusQueueFlush();
    }
  }

  private connectHeliusWs(): void {
    if (!this.running || !this.config.heliusWsEnabled) {
      return;
    }
    const wsUrl = this.getHeliusWsUrl().trim();
    const programs = normalizePrograms(this.config.heliusPrograms);
    if (!wsUrl || programs.length === 0) {
      return;
    }

    this.disconnectHeliusWs();

    let socket: WebSocket;
    try {
      socket = new this.webSocketCtor(wsUrl);
    } catch (err) {
      this.onError?.(
        err instanceof Error ? err : new Error(String(err)),
        "helius_ws_connect"
      );
      this.scheduleHeliusReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || !this.running) {
        try {
          socket.close();
        } catch {
          // ignore
        }
        return;
      }
      this.wsConnected = true;
      this.wsReconnectAttempt = 0;
      this.wsLastMessageAt = Date.now();
      this.wsIdleTimer = setInterval(() => {
        if (Date.now() - this.wsLastMessageAt < WS_IDLE_TIMEOUT_MS) return;
        // Half-open sockets (sleep/wake, Wi-Fi/NAT change) never fire "close"; drop it here.
        this.disconnectHeliusWs();
        this.emitStatus();
        this.scheduleHeliusReconnect();
      }, WS_IDLE_CHECK_MS);
      this.wsIdleTimer.unref?.();
      this.emitStatus();

      for (const progId of programs) {
        const address = HELIUS_WS_PROGRAM_ADDRESSES[progId];
        const req = {
          jsonrpc: "2.0",
          id: this.wsRpcId++,
          method: "logsSubscribe",
          params: [
            { mentions: [address] },
            { commitment: "confirmed" },
          ],
        };
        try {
          socket.send(JSON.stringify(req));
        } catch (sendErr) {
          this.onError?.(
            sendErr instanceof Error ? sendErr : new Error(String(sendErr)),
            "helius_ws_subscribe"
          );
        }
      }
    });

    socket.addEventListener("message", (event) => {
      if (this.ws !== socket || !this.running) return;
      this.wsLastMessageAt = Date.now();
      try {
        const raw = typeof event.data === "string" ? event.data : "";
        if (!raw) return;
        const msg = JSON.parse(raw) as {
          method?: string;
          params?: {
            result?: {
              value?: {
                signature?: unknown;
                err?: unknown;
                logs?: unknown;
              };
            };
          };
        };
        if (msg.method !== "logsNotification") return;
        const value = msg.params?.result?.value;
        if (!value || value.err != null || !hasPoolInitSignal(value.logs)) return;
        if (
          typeof value.signature === "string" &&
          BASE58_SIGNATURE_RE.test(value.signature)
        ) {
          void this.lookupPoolInitMints(value.signature);
        }
      } catch {
        // Ignore malformed websocket frames
      }
    });

    socket.addEventListener("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.wsIdleTimer !== null) {
        clearInterval(this.wsIdleTimer);
        this.wsIdleTimer = null;
      }
      const wasConnected = this.wsConnected;
      this.wsConnected = false;
      if (wasConnected) {
        this.emitStatus();
      }
      if (this.running && this.config.heliusWsEnabled) {
        this.scheduleHeliusReconnect();
      }
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket) return;
      this.onError?.(
        new Error("Koneksi Helius WebSocket mengalami gangguan."),
        "helius_ws_error"
      );
    });
  }

  /**
   * Resolves a pool-init transaction's mints with one Helius `getTransaction` and queues them.
   * In-flight and per-minute caps protect Helius credits; any failure just skips the pool.
   */
  private async lookupPoolInitMints(signature: string): Promise<void> {
    const now = Date.now();
    this.poolTxLookupTimes = this.poolTxLookupTimes.filter((t) => now - t < 60_000);
    if (
      this.poolTxLookupsInFlight >= MAX_POOL_TX_LOOKUPS_IN_FLIGHT ||
      (!this.disableRateLimiting &&
        this.poolTxLookupTimes.length >= this.maxHeliusLookupsPerMinute)
    ) {
      return;
    }
    this.poolTxLookupTimes.push(now);
    this.poolTxLookupsInFlight += 1;
    try {
      // Settings build the WS URL by swapping the RPC URL's scheme, so swap it back.
      const rpcUrl = this.getHeliusWsUrl()
        .trim()
        .replace(/^ws(s?):\/\//i, "http$1://");
      if (!/^https?:\/\//i.test(rpcUrl)) return;
      const res = await (this.fetchImpl ?? fetch)(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getTransaction",
          params: [
            signature,
            {
              encoding: "jsonParsed",
              commitment: "confirmed",
              maxSupportedTransactionVersion: 0,
            },
          ],
        }),
        signal: AbortSignal.timeout(DEFAULT_DEX_API_TIMEOUT_MS),
      });
      const payload = (await res.json()) as { result?: unknown } | null;
      const mints = res.ok ? extractPoolInitMintsFromTransaction(payload?.result) : [];
      if (mints.length > 0 && this.running && this.config.heliusWsEnabled) {
        this.enqueueHeliusCandidateMints(mints);
      }
    } catch {
      // Fail safe: skip the pool. No retry (credits), no report (errors may echo the keyed URL).
    } finally {
      this.poolTxLookupsInFlight -= 1;
    }
  }

  private scheduleHeliusReconnect(): void {
    if (!this.running || !this.config.heliusWsEnabled) {
      return;
    }
    if (this.wsReconnectTimer !== null) {
      clearTimeout(this.wsReconnectTimer);
    }
    const delayMs = Math.min(
      WS_RECONNECT_MAX_MS,
      WS_RECONNECT_BASE_MS * 2 ** Math.min(this.wsReconnectAttempt, 6)
    );
    this.wsReconnectAttempt += 1;
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this.connectHeliusWs();
    }, delayMs);
    this.wsReconnectTimer.unref?.();
  }

  private disconnectHeliusWs(): void {
    if (this.wsReconnectTimer !== null) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsIdleTimer !== null) {
      clearInterval(this.wsIdleTimer);
      this.wsIdleTimer = null;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
    }
    this.wsConnected = false;
  }

  /** The queue outlives reconnects; only stop() and switching the WS off drop it. */
  private clearHeliusQueue(): void {
    if (this.wsFlushTimer !== null) {
      clearTimeout(this.wsFlushTimer);
      this.wsFlushTimer = null;
    }
    // Dropped queue entries were never looked up, so let them be rediscovered.
    for (const { mint } of this.wsPendingQueue) {
      this.dedupeCache.delete(mint);
    }
    this.wsPendingQueue = [];
    this.wsQueuedSet.clear();
  }
}
