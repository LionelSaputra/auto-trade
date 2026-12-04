import {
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

const POOL_INIT_LOG_RE =
  /\b(initialize2|initialize_lb_pair|initialize_pool|initializepool|create_pool|createpool|init_pool|initializemint)\b/i;

const BASE58_PUBKEY_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;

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
const MAX_PENDING_WS_MINTS = 120;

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

export function extractCandidateMintsFromHeliusLogs(logs: string[]): string[] {
  if (!Array.isArray(logs) || logs.length === 0) {
    return [];
  }
  const hasPoolInitSignal = logs.some(
    (line) => typeof line === "string" && POOL_INIT_LOG_RE.test(line)
  );
  if (!hasPoolInitSignal) {
    return [];
  }

  const found: string[] = [];
  const seen = new Set<string>();
  for (const line of logs) {
    if (typeof line !== "string") continue;
    const matches = line.match(BASE58_PUBKEY_RE);
    if (!matches) continue;
    for (const candidate of matches) {
      if (IGNORED_SOLANA_ADDRESSES.has(candidate) || seen.has(candidate)) {
        continue;
      }
      seen.add(candidate);
      found.push(candidate);
      if (found.length >= 4) {
        return found;
      }
    }
  }
  return found;
}

/**
 * Stage 1 Hybrid Discovery Trigger Manager:
 * - Always-available DexScreener staggered polling (`/token-profiles/latest/v1` &
 *   `/token-boosts/latest/v1`) with `TokenBucketRateLimiter` + `TtlCache` mint deduplication
 *   and 30-mint batch pair lookup (`/tokens/v1/solana/{mints}`).
 * - Optional Helius WebSocket (`logsSubscribe` at `confirmed` commitment) for Raydium AMM V4,
 *   PumpSwap, and Meteora DLMM, default OFF, with exponential-backoff reconnect and a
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
  private readonly disableRateLimiting: boolean;

  private readonly pollLimiter = new TokenBucketRateLimiter(15, 60_000);
  private readonly heliusQueueLimiter: TokenBucketRateLimiter;
  private readonly dedupeCache = new TtlCache<true>(5_000);

  private running = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollAbort: AbortController | null = null;
  private pollInFlight = false;

  private ws: WebSocket | null = null;
  private wsConnected = false;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsReconnectAttempt = 0;
  private wsRpcId = 1;
  private wsFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private wsPendingQueue: Array<{ mint: string; readyAtMs: number }> = [];
  private wsQueuedSet = new Set<string>();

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
    this.heliusQueueLimiter = new TokenBucketRateLimiter(
      options.maxHeliusLookupsPerMinute ?? DEFAULT_HELIUS_LOOKUPS_PER_MIN,
      60_000
    );
    this.heliusStabilizationDelayMs =
      typeof options.heliusStabilizationDelayMs === "number" &&
      Number.isFinite(options.heliusStabilizationDelayMs) &&
      options.heliusStabilizationDelayMs >= 0
        ? Math.round(options.heliusStabilizationDelayMs)
        : DEFAULT_HELIUS_STABILIZATION_MS;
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
        if (this.dedupeCache.has(mint)) continue;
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

      const emitted: TriggerCandidate[] = [];
      for (let i = 0; i < freshMints.length; i += MAX_BATCH_MINTS) {
        const chunk = freshMints.slice(i, i + MAX_BATCH_MINTS);
        const pairMap = await this.fetchPairsBatch(chunk, this.fetchImpl);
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
      this.pollInFlight = false;
    }
  }

  /**
   * Queues candidate mints observed via Helius WebSocket `logsSubscribe` for delayed
   * DexScreener batch lookup. Exposed publicly for deterministic testing.
   */
  enqueueHeliusCandidateMints(mints: string[]): void {
    const dedupeTtlMs = clampDedupeMs(this.config.mintDedupeMinutes);
    const readyAtMs = Date.now() + this.heliusStabilizationDelayMs;
    let added = false;

    for (const rawMint of mints) {
      const mint = rawMint.trim();
      if (!mint || IGNORED_SOLANA_ADDRESSES.has(mint)) continue;
      if (this.dedupeCache.has(mint) || this.wsQueuedSet.has(mint)) continue;
      if (this.wsPendingQueue.length >= MAX_PENDING_WS_MINTS) {
        const dropped = this.wsPendingQueue.shift();
        if (dropped) {
          this.wsQueuedSet.delete(dropped.mint);
        }
      }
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
      try {
        if (!this.disableRateLimiting) {
          await this.heliusQueueLimiter.acquire(this.pollAbort?.signal);
        }
        const pairMap = await this.fetchPairsBatch(readyMints, this.fetchImpl);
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
      try {
        const raw = typeof event.data === "string" ? event.data : "";
        if (!raw) return;
        const msg = JSON.parse(raw) as {
          method?: string;
          params?: {
            result?: {
              value?: {
                err?: unknown;
                logs?: string[];
              };
            };
          };
        };
        if (msg.method !== "logsNotification") return;
        const value = msg.params?.result?.value;
        if (!value || value.err != null || !Array.isArray(value.logs)) return;
        const candidateMints = extractCandidateMintsFromHeliusLogs(value.logs);
        if (candidateMints.length > 0) {
          this.enqueueHeliusCandidateMints(candidateMints);
        }
      } catch {
        // Ignore malformed websocket frames
      }
    });

    socket.addEventListener("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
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
    if (this.wsFlushTimer !== null) {
      clearTimeout(this.wsFlushTimer);
      this.wsFlushTimer = null;
    }
    this.wsPendingQueue = [];
    this.wsQueuedSet.clear();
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
}
