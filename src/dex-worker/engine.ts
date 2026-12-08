import crypto from "node:crypto";
import { getResolvedDexSettings } from "../lib/aiSettings";
import {
  extractUrlSecrets,
  fetchDexScreenerLatestSolanaMints,
  fetchDexScreenerPairsBatch,
  fetchHeliusMintAndHolders,
  fetchJupiterQuote,
  fetchJupiterSwapTx,
  fetchMobulaTokenSecurity,
  fetchSolUsdPrice,
  sanitizeErrorText,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
} from "../lib/dex/clients";
import {
  applyDexConfigPatchToDb,
  applyDexPresetToDb,
  resetPaperWalletInDb,
  type DexConfigPatch,
} from "../lib/dex/configOps";
import { DexDatabase } from "../lib/dex/db";
import { evaluatePreFilter } from "../lib/dex/filter";
import { runDexLlmGate } from "../lib/dex/llmGate";
import { sendDexNotification } from "../lib/dex/notifier";
import { buildDexSnapshotFromDb, listTodayClosedTrades } from "../lib/dex/snapshot";
import {
  computeApprovalDriftPct,
  computeModeDailyPnlSol,
  computeRemainingEntrySol,
  evaluateKillSwitch,
  evaluatePositionExit,
  evaluatePreEntryRisk,
  getLocalDayKey,
} from "../lib/dex/riskAndExit";
import { evaluateSafetyGate } from "../lib/dex/safety";
import {
  applyLearningProposal as applyLearningProposalFn,
  deleteLesson as deleteLessonFn,
  dismissLearningProposal as dismissLearningProposalFn,
  generateLearningProposal,
  rollbackFilterVersion as rollbackFilterVersionFn,
  setLessonEnabled as setLessonEnabledFn,
} from "../lib/dex/selfLearning";
import {
  buildSignedCloseAtaTransaction,
  canSafelyCloseAta,
  fetchWalletEmptyClosableAtas,
  loadBurnerKeypairFromEnv,
  parseConfirmedSwapBalances,
  reconcileLivePositionsOnChain,
  signJupiterVersionedTransaction,
  type AtaExtensionEntry,
  type BurnerKeypairLoadResult,
  type ConfirmedSwapTxResult,
  type ParsedSwapBalances,
} from "../lib/dex/solanaWallet";
import type {
  DexClosedTrade,
  DexDashboardSnapshot,
  DexEntrySnapshot,
  DexLearningProposal,
  DexMode,
  DexPairSnapshot,
  DexPendingApproval,
  DexPosition,
  DexPresetId,
  DexRiskConfig,
  DexScanEvent,
  DexScanSource,
  DexSseMessage,
  HeliusOnChainCheckResult,
  JupiterQuoteResponse,
  MobulaSecurityResult,
} from "../lib/dex/types";
import { TriggerManager } from "./triggerManager";

const LAMPORTS_PER_SOL = 1_000_000_000;
const FALLBACK_ATA_RENT_SOL = 0.00203928;
const MAX_EXIT_RETRIES = 3;
const DEFAULT_CONFIRM_POLL_MS = 1_000;
// Long enough to outlive the ~60-90s blockhash window, so a "timeout" is rare.
const DEFAULT_CONFIRM_MAX_ATTEMPTS = 90;
// A sell still not_found this long after it was persisted is past its ~60-90s blockhash window.
const PENDING_EXIT_EXPIRY_MS = 150_000;
// A fresh buy's ATA can still read as empty on a lagging RPC node: never write it off this early.
const EXTERNAL_CLOSE_GRACE_MS = 60_000;
const EXIT_BLOCKED_ALERT_INTERVAL_MS = 5 * 60_000;
// A rug's sell quote stays no-route: park only after this many monitor ticks so one Jupiter blip never parks.
const NO_ROUTE_PARK_TICKS = 3;
// ...and only once no-route lasted this long, so a Jupiter routing incident never parks (and charges -100% for) healthy rows.
const NO_ROUTE_PARK_MIN_MS = 180_000;
// A parked UNSELLABLE row is re-quoted at most this often; a real quote puts it back under TP/SL.
const NO_ROUTE_REPROBE_MS = 60_000;
const UNSELLABLE_RECHECK_NOTE =
  "TP/SL dijeda; rute jual dicek ulang tiap menit dan posisi dibuka lagi otomatis bila rute kembali. Atau gunakan Coba Jual Lagi / Tandai Rug (-100%).";
const SCAN_EVENT_PRUNE_INTERVAL_MS = 60 * 60_000;
const SOL_USD_REFRESH_MS = 5 * 60_000;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_DRAIN_MS = 8_000;
const SHUTTING_DOWN_ERROR = "Worker DEX sedang dimatikan.";
// Note an APPROVING row gets right before its buy is sent: boot alerts on such a buy that was never recorded.
const BUY_SENT_NOTE = "Tx beli terkirim: ";
const PARKED_EXIT_STATUSES: ReadonlySet<DexPosition["status"]> = new Set([
  "EXIT_FAILED",
  "UNSELLABLE",
]);
const NO_ROUTE_ERROR_RE =
  /no[\s_-]*route|could not find any route|route not found|not[\s_-]*tradable|zero[\s_-]*liq|insufficient[\s_-]*liq|outAmount nol|unsellable|token_not_tradable/i;

export interface SignatureStatusResult {
  status: "confirmed" | "finalized" | "failed" | "not_found";
  err?: unknown;
}

/** landed = sell booked; not_landed = nothing pending (row free to sell); unknown = row left untouched. */
type PendingExitOutcome = "landed" | "not_landed" | "unknown";

export interface TokenAccountBalanceInfo {
  amountRaw: string;
  mint: string;
  tokenProgramId: string;
  extensions?: AtaExtensionEntry[];
}

export interface DexEngineClients {
  fetchDexScreenerLatestSolanaMints: typeof fetchDexScreenerLatestSolanaMints;
  fetchDexScreenerPairsBatch: typeof fetchDexScreenerPairsBatch;
  fetchHeliusMintAndHolders: typeof fetchHeliusMintAndHolders;
  fetchMobulaTokenSecurity: typeof fetchMobulaTokenSecurity;
  fetchJupiterQuote: typeof fetchJupiterQuote;
  fetchJupiterSwapTx: typeof fetchJupiterSwapTx;
  fetchSolUsdPrice: typeof fetchSolUsdPrice;
  runDexLlmGate: typeof runDexLlmGate;
  sendDexNotification: typeof sendDexNotification;
  reconcileLivePositionsOnChain: typeof reconcileLivePositionsOnChain;
  fetchWalletEmptyClosableAtas: typeof fetchWalletEmptyClosableAtas;
  signJupiterVersionedTransaction: typeof signJupiterVersionedTransaction;
  buildSignedCloseAtaTransaction: typeof buildSignedCloseAtaTransaction;
  parseConfirmedSwapBalances: typeof parseConfirmedSwapBalances;
  getWalletSolBalance: (rpcUrl: string, walletPubkey: string) => Promise<number>;
  simulateTransaction: (
    rpcUrl: string,
    signedBase64: string
  ) => Promise<{ ok: boolean; error?: string }>;
  sendTransaction: (rpcUrl: string, signedBase64: string) => Promise<string>;
  getSignatureStatus: (
    rpcUrl: string,
    signature: string
  ) => Promise<SignatureStatusResult>;
  getTransaction: (
    rpcUrl: string,
    signature: string
  ) => Promise<ConfirmedSwapTxResult | null>;
  getLatestBlockhash: (
    rpcUrl: string
  ) => Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getBlockHeight: (rpcUrl: string) => Promise<number>;
  getTokenAccountInfo: (
    rpcUrl: string,
    ataAddress: string
  ) => Promise<TokenAccountBalanceInfo | null>;
}

export interface DexBotEngineOptions {
  db?: DexDatabase;
  dbPath?: string;
  clients?: Partial<DexEngineClients>;
  fetchImpl?: typeof fetch;
  settingsFilePath?: string;
  env?: Partial<NodeJS.ProcessEnv> | Record<string, string | undefined>;
  now?: () => number;
  confirmPollIntervalMs?: number;
  confirmMaxAttempts?: number;
  disableBackgroundTimers?: boolean;
}

export interface DexActionResult {
  ok: boolean;
  error?: string;
  positionId?: string;
  txSig?: string;
  versionId?: string;
  proposal?: DexLearningProposal;
  smallSampleWarning?: boolean;
  closedCount?: number;
  reclaimedSol?: number;
  clampedFields?: string[];
}

function solToLamportsString(sol: number): string {
  if (!Number.isFinite(sol) || sol <= 0) {
    return "0";
  }
  return BigInt(Math.max(1, Math.round(sol * LAMPORTS_PER_SOL))).toString();
}

function roundSol(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 1e9) / 1e9;
}

function roundPct(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 1e4) / 1e4;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactRpcUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "[rpc]";
  }
}

/** JSON-RPC error payload: the node answered and rejected the request (e.g. preflight), so nothing was forwarded. */
export class RpcResponseError extends Error {}

async function rpcPost<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch
): Promise<T> {
  const cleaned = rpcUrl.trim();
  if (!cleaned) {
    throw new Error("Helius RPC URL belum dikonfigurasi.");
  }
  const safeHost = redactRpcUrl(cleaned);
  const secrets = extractUrlSecrets(cleaned);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_RPC_TIMEOUT_MS);
  try {
    const res = await fetchImpl(cleaned, {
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
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`RPC ${method} (${safeHost}) gagal (HTTP ${res.status}).`);
    }
    const payload = (await res.json()) as {
      result?: T;
      error?: { code?: number; message?: string };
    };
    if (payload.error) {
      const safeErr = sanitizeErrorText(
        payload.error.message ?? "gagal",
        secrets
      );
      throw new RpcResponseError(
        `RPC ${method} error (${payload.error.code ?? "unknown"}): ${safeErr}`
      );
    }
    return payload.result as T;
  } catch (err) {
    if (
      controller.signal.aborted ||
      (err instanceof Error &&
        (err.name === "AbortError" || err.name === "TimeoutError"))
    ) {
      throw new Error(`RPC ${method} (${safeHost}) timeout.`);
    }
    if (err instanceof RpcResponseError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizeErrorText(rawMsg, secrets));
  } finally {
    clearTimeout(timer);
  }
}

export function createDefaultRpcClients(
  fetchImpl: typeof fetch
): Pick<
  DexEngineClients,
  | "getWalletSolBalance"
  | "simulateTransaction"
  | "sendTransaction"
  | "getSignatureStatus"
  | "getTransaction"
  | "getLatestBlockhash"
  | "getBlockHeight"
  | "getTokenAccountInfo"
> {
  return {
    async getWalletSolBalance(rpcUrl: string, walletPubkey: string): Promise<number> {
      const res = await rpcPost<{ value?: number }>(
        rpcUrl,
        "getBalance",
        [walletPubkey, { commitment: "confirmed" }],
        fetchImpl
      );
      if (
        typeof res?.value !== "number" ||
        !Number.isFinite(res.value) ||
        res.value < 0
      ) {
        throw new Error("Respons RPC getBalance tidak valid.");
      }
      return roundSol(res.value / LAMPORTS_PER_SOL);
    },

    async simulateTransaction(
      rpcUrl: string,
      signedBase64: string
    ): Promise<{ ok: boolean; error?: string }> {
      const res = await rpcPost<{ value?: { err?: unknown; logs?: string[] } }>(
        rpcUrl,
        "simulateTransaction",
        [
          signedBase64,
          {
            encoding: "base64",
            commitment: "confirmed",
            replaceRecentBlockhash: true,
          },
        ],
        fetchImpl
      );
      const err = res?.value?.err;
      if (err !== null && err !== undefined) {
        return {
          ok: false,
          error: `Simulasi transaksi Solana gagal: ${JSON.stringify(err)}`,
        };
      }
      return { ok: true };
    },

    async sendTransaction(rpcUrl: string, signedBase64: string): Promise<string> {
      const sig = await rpcPost<string>(
        rpcUrl,
        "sendTransaction",
        [
          signedBase64,
          {
            encoding: "base64",
            skipPreflight: false,
            preflightCommitment: "confirmed",
            maxRetries: 2,
          },
        ],
        fetchImpl
      );
      if (typeof sig !== "string" || !sig.trim()) {
        throw new Error("RPC sendTransaction tidak mengembalikan signature.");
      }
      return sig.trim();
    },

    async getSignatureStatus(
      rpcUrl: string,
      signature: string
    ): Promise<SignatureStatusResult> {
      const res = await rpcPost<{
        value?: Array<{
          confirmationStatus?: string | null;
          err?: unknown;
        } | null>;
      }>(
        rpcUrl,
        "getSignatureStatuses",
        [[signature], { searchTransactionHistory: true }],
        fetchImpl
      );
      const entry = res?.value?.[0];
      if (!entry) {
        return { status: "not_found" };
      }
      if (entry.err !== null && entry.err !== undefined) {
        return { status: "failed", err: entry.err };
      }
      if (entry.confirmationStatus === "finalized") {
        return { status: "finalized" };
      }
      if (entry.confirmationStatus === "confirmed") {
        return { status: "confirmed" };
      }
      return { status: "not_found" };
    },

    async getTransaction(
      rpcUrl: string,
      signature: string
    ): Promise<ConfirmedSwapTxResult | null> {
      const res = await rpcPost<ConfirmedSwapTxResult | null>(
        rpcUrl,
        "getTransaction",
        [
          signature,
          {
            encoding: "jsonParsed",
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          },
        ],
        fetchImpl
      );
      return res ?? null;
    },

    async getLatestBlockhash(
      rpcUrl: string
    ): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
      const res = await rpcPost<{
        value?: { blockhash?: string; lastValidBlockHeight?: number };
      }>(
        rpcUrl,
        "getLatestBlockhash",
        [{ commitment: "confirmed" }],
        fetchImpl
      );
      const blockhash = res?.value?.blockhash?.trim() ?? "";
      const lastValidBlockHeight = res?.value?.lastValidBlockHeight ?? 0;
      if (!blockhash) {
        throw new Error("RPC getLatestBlockhash tidak mengembalikan blockhash.");
      }
      return { blockhash, lastValidBlockHeight };
    },

    async getBlockHeight(rpcUrl: string): Promise<number> {
      const height = await rpcPost<number>(
        rpcUrl,
        "getBlockHeight",
        [{ commitment: "confirmed" }],
        fetchImpl
      );
      return typeof height === "number" && Number.isFinite(height) ? height : 0;
    },

    async getTokenAccountInfo(
      rpcUrl: string,
      ataAddress: string
    ): Promise<TokenAccountBalanceInfo | null> {
      const res = await rpcPost<{
        value?: {
          owner?: string;
          data?: {
            parsed?: {
              info?: {
                mint?: string;
                tokenAmount?: { amount?: string };
                extensions?: AtaExtensionEntry[];
              };
            };
          };
        } | null;
      }>(
        rpcUrl,
        "getAccountInfo",
        [ataAddress, { encoding: "jsonParsed", commitment: "confirmed" }],
        fetchImpl
      );
      const val = res?.value;
      if (!val) return null;
      const info = val.data?.parsed?.info;
      const mint = typeof info?.mint === "string" ? info.mint.trim() : "";
      const amountRaw =
        typeof info?.tokenAmount?.amount === "string"
          ? info.tokenAmount.amount.trim()
          : "";
      const tokenProgramId =
        typeof val.owner === "string" ? val.owner.trim() : "";
      if (!mint || !amountRaw || !tokenProgramId) {
        return null;
      }
      return {
        mint,
        amountRaw,
        tokenProgramId,
        extensions: Array.isArray(info?.extensions) ? info.extensions : [],
      };
    },
  };
}

function isNoRouteError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return NO_ROUTE_ERROR_RE.test(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DexBotEngine {
  public readonly db: DexDatabase;
  private readonly ownsDb: boolean;
  private readonly fetchImpl?: typeof fetch;
  private readonly settingsFilePath?: string;
  private readonly env: Partial<NodeJS.ProcessEnv> | Record<string, string | undefined>;
  private readonly nowFn: () => number;
  private readonly clients: DexEngineClients;
  private readonly confirmPollIntervalMs: number;
  private readonly confirmMaxAttempts: number;
  private readonly disableBackgroundTimers: boolean;

  private triggerManager: TriggerManager;
  private scannerRunning = false;
  private positionMonitorActive = false;
  private monitorTimer: ReturnType<typeof setTimeout> | null = null;
  private monitorInFlight = false;
  private shutdownCalled = false;

  private walletLoaded: BurnerKeypairLoadResult = {
    configured: false,
    keypair: null,
    publicKey: null,
  };
  private cachedWalletBalanceSol: number | null = null;
  private cachedSolUsdPrice: number | null = null;
  private solUsdRefreshedAtMs = 0;
  private scanEventsPrunedAtMs = 0;

  private readonly sseSubscribers = new Set<(msg: DexSseMessage) => void>();
  private readonly inflightCandidateMints = new Set<string>();
  private readonly inflightPositionExits = new Set<string>();
  private readonly exitBlockedAlertAt = new Map<string, number>();
  /** Consecutive monitor ticks whose sell quote said "no route" (and when that began), per OPEN position. */
  private readonly noRouteTicks = new Map<string, { ticks: number; sinceMs: number }>();
  /** Last sell-route probe of each parked UNSELLABLE position (first sighting counts as one). */
  private readonly unsellableProbeAt = new Map<string, number>();
  /** Async operations (buys, exits, monitor ticks) that shutdown() must let finish before closing the DB. */
  private readonly pendingOps = new Set<Promise<unknown>>();
  /** Tail of the live-buy queue: one live buy at a time, from its risk re-check to its position insert. */
  private liveEntryChain: Promise<void> = Promise.resolve();

  constructor(options: DexBotEngineOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = new DexDatabase(options.dbPath);
      this.ownsDb = true;
    }

    this.fetchImpl = options.fetchImpl;
    this.settingsFilePath = options.settingsFilePath;
    this.env = options.env ?? process.env;
    this.nowFn = options.now ?? (() => Date.now());
    this.confirmPollIntervalMs =
      options.confirmPollIntervalMs ?? DEFAULT_CONFIRM_POLL_MS;
    this.confirmMaxAttempts =
      options.confirmMaxAttempts ?? DEFAULT_CONFIRM_MAX_ATTEMPTS;
    this.disableBackgroundTimers = Boolean(options.disableBackgroundTimers);

    const rpcDefaults = createDefaultRpcClients(this.fetchImpl ?? fetch);
    this.clients = {
      fetchDexScreenerLatestSolanaMints,
      fetchDexScreenerPairsBatch,
      fetchHeliusMintAndHolders,
      fetchMobulaTokenSecurity,
      fetchJupiterQuote,
      fetchJupiterSwapTx,
      fetchSolUsdPrice,
      runDexLlmGate,
      sendDexNotification,
      reconcileLivePositionsOnChain,
      fetchWalletEmptyClosableAtas,
      signJupiterVersionedTransaction,
      buildSignedCloseAtaTransaction,
      parseConfirmedSwapBalances,
      ...rpcDefaults,
      ...options.clients,
    };

    const initialConfig = this.db.getConfig();
    this.triggerManager = new TriggerManager({
      config: initialConfig.trigger,
      // WS pools are brand new: hold them until they can pass the live minTokenAgeMinutes filter.
      getStabilizationDelayMs: () =>
        Math.max(15_000, this.db.getConfig().filter.minTokenAgeMinutes * 60_000 + 5_000),
      getHeliusWsUrl: () =>
        getResolvedDexSettings(this.settingsFilePath).heliusWsUrl,
      onCandidates: async (candidates) => {
        for (const item of candidates) {
          if (!this.scannerRunning || this.shutdownCalled) {
            break;
          }
          await this.processCandidatePair(item.pair, item.source);
        }
      },
      onStatusChange: () => {
        this.broadcastSnapshot();
      },
      onError: (err, context) => {
        this.emitSse({
          type: "alert",
          payload: {
            level: "warning",
            title: `Gangguan Trigger (${context})`,
            message: err.message,
          },
          timestamp: this.nowIso(),
        });
      },
      fetchImpl: this.fetchImpl,
      fetchLatestMints: this.clients.fetchDexScreenerLatestSolanaMints,
      fetchPairsBatch: this.clients.fetchDexScreenerPairsBatch,
    });
  }

  private now(): number {
    return this.nowFn();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private todayKey(): string {
    return getLocalDayKey(new Date(this.now()));
  }

  private getSettings() {
    return getResolvedDexSettings(this.settingsFilePath);
  }

  private emitSse(msg: DexSseMessage): void {
    for (const listener of this.sseSubscribers) {
      try {
        listener(msg);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private broadcastSnapshot(): void {
    if (this.sseSubscribers.size === 0) return;
    this.emitSse({
      type: "snapshot",
      payload: this.getSnapshot(),
      timestamp: this.nowIso(),
    });
  }

  private notifyAsync(event: {
    kind: "APPROVAL_NEEDED" | "ORDER_EXECUTED" | "KILL_SWITCH" | "UNSELLABLE" | "TEST";
    title: string;
    lines: string[];
  }): void {
    const settings = this.getSettings();
    void this.clients
      .sendDexNotification(settings, event, this.fetchImpl)
      .catch(() => undefined);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pendingOps.add(promise);
    const done = () => {
      this.pendingOps.delete(promise);
    };
    promise.then(done, done);
    return promise;
  }

  subscribeSse(listener: (msg: DexSseMessage) => void): () => void {
    this.sseSubscribers.add(listener);
    return () => {
      this.sseSubscribers.delete(listener);
    };
  }

  isScannerRunning(): boolean {
    return this.scannerRunning;
  }

  isPositionMonitorActive(): boolean {
    return this.positionMonitorActive;
  }

  // ===========================================================================
  // Boot, Lifecycle & Reconciliation
  // ===========================================================================

  boot(): Promise<void> {
    this.shutdownCalled = false;
    return this.track(this.bootInternal());
  }

  private async bootInternal(): Promise<void> {
    // Always reset ephemeral liveAutoBuy = false and keep scanner STOPPED on boot
    this.db.resetBootEphemeralFlags();
    this.scannerRunning = false;
    this.triggerManager.stop();

    // Expire stale pending approvals & prune scan_events (20,000 rows / 14 days)
    this.db.expireStaleApprovals(this.nowIso());
    this.db.pruneScanEvents(20_000, 14);
    this.scanEventsPrunedAtMs = this.now();

    // Load burner wallet strictly from env (never persisted)
    this.walletLoaded = loadBurnerKeypairFromEnv(this.env);

    const settings = this.getSettings();
    // Before reconcile, so positions are exactly as the previous worker left them.
    await this.recoverInterruptedBuys(settings.heliusRpcUrl);
    if (
      this.walletLoaded.configured &&
      this.walletLoaded.publicKey &&
      settings.heliusRpcUrl
    ) {
      try {
        this.cachedWalletBalanceSol = await this.clients.getWalletSolBalance(
          settings.heliusRpcUrl,
          this.walletLoaded.publicKey
        );
      } catch {
        // Non-fatal on boot
      }

      // On-chain startup reconciliation for Live positions
      const livePositions = this.db.listPositions({ mode: "live" });
      if (livePositions.length > 0) {
        await this.reconcileLivePositionsInternal(
          livePositions,
          settings.heliusRpcUrl,
          this.walletLoaded.publicKey
        );
      }
    }

    await this.refreshSolUsdPrice();

    // Ensure both mode states exist for today and evaluate kill-switches
    this.refreshModeKillSwitch("paper");
    this.refreshModeKillSwitch("live");

    // Immediately start 24/7 PositionMonitor across ALL open Paper & Live positions
    this.startPositionMonitor();
    this.broadcastSnapshot();
  }

  /** Best-effort informational SOL/USD price (display only, never in the kill-switch path). */
  private async refreshSolUsdPrice(): Promise<void> {
    this.solUsdRefreshedAtMs = this.now();
    try {
      const solUsd = await this.clients.fetchSolUsdPrice(this.fetchImpl);
      if (solUsd !== null && Number.isFinite(solUsd) && solUsd > 0) {
        this.cachedSolUsdPrice = solUsd;
      }
    } catch {
      // Non-fatal
    }
  }

  /** Boot: every APPROVING row is a live buy the last worker never finished. Alert-only: never buys or sells. */
  private async recoverInterruptedBuys(rpcUrl: string): Promise<void> {
    for (const item of this.db.listPendingApprovals("APPROVING")) {
      const sig = item.note?.startsWith(BUY_SENT_NOTE)
        ? item.note.slice(BUY_SENT_NOTE.length)
        : "";
      if (!sig) {
        this.db.resolvePendingApproval(
          item.id,
          "FAILED",
          "Worker berhenti sebelum transaksi beli dikirim."
        );
        continue;
      }
      if (
        this.db.listPositions({ mode: "live" }).some((p) => p.entryTxSig === sig)
      ) {
        this.db.resolvePendingApproval(item.id, "APPROVED", `Terkonfirmasi (tx: ${sig})`);
        continue;
      }
      let status: SignatureStatusResult["status"] | null = null;
      try {
        status = (await this.clients.getSignatureStatus(rpcUrl, sig)).status;
      } catch {
        // Unknown outcome: alerted below like a landed one
      }
      if (status === "failed") {
        this.db.resolvePendingApproval(
          item.id,
          "FAILED",
          `Transaksi beli gagal on-chain (tx: ${sig}).`
        );
        continue;
      }
      const message =
        status === "confirmed" || status === "finalized"
          ? `Beli Live ${item.symbol} terkonfirmasi on-chain (tx: ${sig}), tetapi worker berhenti sebelum posisinya tercatat: token ada di burner wallet TANPA SL/TP. Jual manual.`
          : `Status beli Live ${item.symbol} (tx: ${sig}) tidak diketahui karena worker berhenti. Cek Solscan: jika terisi, token ada di burner wallet TANPA SL/TP. Jual manual.`;
      this.db.resolvePendingApproval(item.id, "FAILED", message);
      const title = `Beli Live ${item.symbol} tidak dilacak bot`;
      // Boot runs before any SSE subscriber exists: also leave it in the Live Feed and the worker log.
      console.error(`[dex-worker] ${title}: ${message}`);
      this.recordScanEvent({
        mint: item.mint,
        symbol: item.symbol,
        name: item.name,
        source: item.metrics.source ?? "dexscreener_profile",
        stage: "EXECUTED",
        mode: "live",
        reasons: [message],
        metrics: item.metrics,
        safety: item.safety,
        llm: item.llm,
      });
      this.emitSse({
        type: "alert",
        payload: { level: "error", title, message },
        timestamp: this.nowIso(),
      });
      this.notifyAsync({
        kind: "UNSELLABLE",
        title,
        lines: [`Mint: ${item.mint}`, message],
      });
    }
  }

  private async reconcileLivePositionsInternal(
    positions: DexPosition[],
    rpcUrl: string,
    walletPubkey: string
  ): Promise<void> {
    try {
      const results = await this.clients.reconcileLivePositionsOnChain({
        positions,
        rpcUrl,
        walletPubkey,
        fetchImpl: this.fetchImpl,
      });

      const posMap = new Map(positions.map((p) => [p.id, p]));
      for (const rec of results) {
        const pos = posMap.get(rec.positionId);
        if (!pos) continue;

        // A row holding a sell signature (EXITING or parked) is settled by that tx, never by its balance.
        if (pos.pendingTxSig || pos.status === "EXITING") {
          await this.settlePendingExitTx(pos, rpcUrl, walletPubkey);
          continue;
        }

        if (rec.action === "MARK_EXTERNALLY_CLOSED") {
          if (this.isWithinExternalCloseGrace(pos)) continue;
          const remainingEntrySol = computeRemainingEntrySol(pos);
          const closedAt = this.nowIso();
          const holdMinutes = Math.max(
            0,
            (Date.parse(closedAt) - Date.parse(pos.openedAt)) / 60_000
          );
          const closed: DexClosedTrade = {
            id: crypto.randomUUID(),
            positionId: pos.id,
            mode: "live",
            mint: pos.mint,
            symbol: pos.symbol,
            name: pos.name,
            isPartialSlice: false,
            soldTokenAmount: pos.remainingTokenAmount,
            entrySol: remainingEntrySol,
            grossExitSol: 0,
            feesSol: 0,
            rentRecoveredSol: 0,
            exitSol: 0,
            realizedPnlSol: roundSol(-remainingEntrySol),
            realizedPnlPct: -100,
            maePct: pos.lowestPnlPct,
            mfePct: pos.peakPnlPct,
            holdMinutes: roundPct(holdMinutes),
            exitReason: "External/Manual Close (Reconciled On-Chain)",
            entryTxSig: pos.entryTxSig,
            exitTxSig: null,
            ataClosed: false,
            entrySnapshot: pos.entrySnapshot,
            openedAt: pos.openedAt,
            closedAt,
          };
          this.db.insertClosedTrade(closed);
          this.db.deletePosition(pos.id);
          this.emitSse({
            type: "trade_closed",
            payload: closed,
            timestamp: closedAt,
          });
          continue;
        }

        if (rec.action === "UPDATE_BALANCE" && rec.onChainAmountRaw) {
          this.db.upsertPosition({
            ...pos,
            remainingTokenAmount: rec.onChainAmountRaw,
            ataAddress: rec.ataAddress ?? pos.ataAddress,
            tokenProgramId: rec.tokenProgramId ?? pos.tokenProgramId,
            updatedAt: this.nowIso(),
          });
          continue;
        }

        if (
          rec.action === "UNCHANGED" &&
          ((rec.ataAddress && rec.ataAddress !== pos.ataAddress) ||
            (rec.tokenProgramId && rec.tokenProgramId !== pos.tokenProgramId))
        ) {
          this.db.upsertPosition({
            ...pos,
            ataAddress: rec.ataAddress ?? pos.ataAddress,
            tokenProgramId: rec.tokenProgramId ?? pos.tokenProgramId,
            updatedAt: this.nowIso(),
          });
        }
      }
    } catch {
      // Never prevent boot if RPC reconciliation fails transiently
    }
  }

  /** Monitor contract: never sends; books a landed sell, reopens a provably dead one, else leaves the row untouched. */
  private async resumePendingExitTx(
    positionId: string
  ): Promise<PendingExitOutcome> {
    const rpcUrl = this.getSettings().heliusRpcUrl;
    const walletPubkey = this.walletLoaded.publicKey;
    if (!rpcUrl || !walletPubkey || this.inflightPositionExits.has(positionId)) {
      return "unknown";
    }
    this.inflightPositionExits.add(positionId);
    try {
      const pos = this.db.getPosition(positionId);
      return pos
        ? await this.settlePendingExitTx(pos, rpcUrl, walletPubkey)
        : "unknown";
    } finally {
      this.inflightPositionExits.delete(positionId);
    }
  }

  /** Caller holds the position's exit lock (or is booting). Clears pendingTxSig only once it provably cannot land. */
  private async settlePendingExitTx(
    pos: DexPosition,
    rpcUrl: string,
    walletPubkey: string
  ): Promise<PendingExitOutcome> {
    const sig = pos.pendingTxSig;
    if (sig) {
      let status: SignatureStatusResult["status"];
      try {
        status = (await this.clients.getSignatureStatus(rpcUrl, sig)).status;
      } catch {
        return "unknown";
      }
      // updatedAt is written when the signature is persisted; a NaN age stays "young" (fail-safe).
      const sigIsOld =
        this.now() - Date.parse(pos.updatedAt) >= PENDING_EXIT_EXPIRY_MS;
      if (status === "confirmed" || status === "finalized") {
        return (await this.bookResumedExit(pos, sig, rpcUrl, walletPubkey, sigIsOld))
          ? "landed"
          : "unknown";
      }
      if (status !== "failed" && !sigIsOld) {
        return "unknown";
      }
    }
    if (sig || pos.status === "EXITING") {
      this.db.upsertPosition({
        ...pos,
        status: pos.status === "EXITING" ? "OPEN" : pos.status,
        pendingTxSig: null,
        updatedAt: this.nowIso(),
      });
    }
    return "not_landed";
  }

  /** Books a confirmed pending sell; false = fill not readable yet, so the caller leaves the row untouched. */
  private async bookResumedExit(
    pos: DexPosition,
    sig: string,
    rpcUrl: string,
    walletPubkey: string,
    allowEstimate: boolean
  ): Promise<boolean> {
    const remainingBefore = BigInt(pos.remainingTokenAmount || "0");
    const fill = await this.readConfirmedFill(rpcUrl, sig, walletPubkey, pos.mint);
    let soldRaw = fill ? -BigInt(fill.tokenDeltaRaw) : 0n;
    let netSolDeltaSol = fill?.netSolDeltaSol ?? 0;
    let feeSol = fill?.feeSol ?? 0;
    let postTokenAmountRaw = fill?.postTokenAmountRaw ?? "0";
    let reason = "Exit Confirmed On-Chain (Resumed Pending Tx)";
    if (soldRaw <= 0n) {
      // Tx still unreadable: wait while young, then size the sell from the wallet balance at the last quote value.
      if (!allowEstimate) return false;
      let onChainRaw: bigint | null = null;
      try {
        const [rec] = await this.clients.reconcileLivePositionsOnChain({
          positions: [{ ...pos, status: "OPEN", pendingTxSig: null }],
          rpcUrl,
          walletPubkey,
          fetchImpl: this.fetchImpl,
        });
        if (rec?.onChainAmountRaw !== undefined) {
          onChainRaw = BigInt(rec.onChainAmountRaw);
        }
      } catch {
        // Balance unreadable too: a later pass retries.
      }
      if (onChainRaw === null || onChainRaw >= remainingBefore) return false;
      soldRaw = remainingBefore - onChainRaw;
      postTokenAmountRaw = onChainRaw.toString();
      netSolDeltaSol =
        (pos.currentValueSol * Number(soldRaw)) / Number(remainingBefore);
      feeSol = 0;
      reason =
        "Exit Confirmed On-Chain (Resumed Pending Tx, estimated from balance)";
    }
    if (soldRaw > remainingBefore) soldRaw = remainingBefore;
    const config = this.db.getConfig();
    await this.bookConfirmedLiveExit({
      pos,
      txSig: sig,
      soldRaw,
      isFullClose: soldRaw === remainingBefore,
      netSolDeltaSol,
      feeSol,
      postTokenAmountRaw,
      reason,
      // Only TP1 sells part of a live position: mirror its breakeven SL and trailing arm.
      nextStopLossPct: Math.max(pos.stopLossPct, config.exit.breakevenOffsetPct),
      nextTrailingActive: config.exit.trailingStopEnabled,
      rpcUrl,
      walletPubkey,
    });
    return true;
  }

  /** Parsed fill of a confirmed swap, or null when the tx is not readable (the sell landed: never resend). */
  private async readConfirmedFill(
    rpcUrl: string,
    sig: string,
    walletPubkey: string,
    mint: string
  ): Promise<ParsedSwapBalances | null> {
    try {
      const tx = await this.clients.getTransaction(rpcUrl, sig);
      return tx
        ? this.clients.parseConfirmedSwapBalances(tx, walletPubkey, mint)
        : null;
    } catch {
      return null;
    }
  }

  private startPositionMonitor(): void {
    if (this.shutdownCalled) return;
    this.positionMonitorActive = true;
    if (this.disableBackgroundTimers) {
      return;
    }
    this.scheduleNextMonitorTick();
  }

  private scheduleNextMonitorTick(): void {
    if (!this.positionMonitorActive || this.shutdownCalled) {
      return;
    }
    if (this.monitorTimer !== null) {
      clearTimeout(this.monitorTimer);
    }
    const cfg = this.db.getConfig();
    const intervalSec = Math.min(
      15,
      Math.max(3, Math.round(cfg.exit.monitorIntervalSec || 5))
    );
    this.monitorTimer = setTimeout(() => {
      this.monitorTimer = null;
      void this.monitorTick().finally(() => {
        if (this.positionMonitorActive && !this.shutdownCalled) {
          this.scheduleNextMonitorTick();
        }
      });
    }, intervalSec * 1_000);
    this.monitorTimer.unref?.();
  }

  startScanner(): void {
    if (this.scannerRunning || this.shutdownCalled) return;
    const cfg = this.db.getConfig();
    this.triggerManager.updateConfig(cfg.trigger);
    this.scannerRunning = true;
    this.triggerManager.start();
    this.broadcastSnapshot();
  }

  stopScanner(): void {
    // Strictly halts scanner/new entries ONLY; PositionMonitor remains active 24/7!
    this.scannerRunning = false;
    this.triggerManager.stop();
    this.broadcastSnapshot();
  }

  /**
   * Stops scanner + monitor, refuses new operations, then waits (bounded) for
   * in-flight buys/exits so a sent transaction is never left unrecorded.
   */
  async shutdown(drainTimeoutMs = DEFAULT_SHUTDOWN_DRAIN_MS): Promise<void> {
    this.shutdownCalled = true;
    this.scannerRunning = false;
    this.triggerManager.stop();
    this.positionMonitorActive = false;
    if (this.monitorTimer !== null) {
      clearTimeout(this.monitorTimer);
      this.monitorTimer = null;
    }
    if (this.pendingOps.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.pendingOps]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, drainTimeoutMs);
        }),
      ]);
      clearTimeout(timer);
    }
    this.sseSubscribers.clear();
    if (this.ownsDb) {
      this.db.close();
    }
  }

  // ===========================================================================
  // 5-Stage Candidate Pipeline (Stages 2 -> 3 -> 4 -> 5)
  // ===========================================================================

  processCandidatePair(
    pair: DexPairSnapshot,
    source: DexScanSource
  ): Promise<DexScanEvent | null> {
    if (this.shutdownCalled) return Promise.resolve(null);
    return this.track(this.processCandidatePairInternal(pair, source));
  }

  private async processCandidatePairInternal(
    pair: DexPairSnapshot,
    source: DexScanSource
  ): Promise<DexScanEvent | null> {
    const mint = pair.mint?.trim();
    if (!mint || this.inflightCandidateMints.has(mint)) {
      return null;
    }

    this.inflightCandidateMints.add(mint);
    try {
      const config = this.db.getConfig();
      const mode = config.mode;
      const settings = this.getSettings();
      // Shutdown, Stop or a mode switch during the Stage 3/4 awaits cancels the entry (only a Stop after start counts).
      const scannerWasRunning = this.scannerRunning;
      const entryStale = () =>
        this.shutdownCalled ||
        (scannerWasRunning && !this.scannerRunning) ||
        this.db.getConfig().mode !== mode;

      // Stage 2: Fast in-memory DexScreener Pre-Filter (zero downstream API calls on fail)
      const preFilter = evaluatePreFilter(pair, config.filter, this.now());
      if (!preFilter.passed) {
        return this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "FILTER_REJECTED",
          mode,
          reasons: preFilter.failedRules,
          metrics: pair,
          safety: null,
          llm: null,
        });
      }

      // Cheap local guardrails before the paid Stage 3/4 calls (the live balance needs RPC: Stage 5 reads it).
      const earlyRiskReason =
        mode === "live" && !this.walletLoaded.publicKey
          ? "Burner wallet SOLANA_BOT_PRIVATE_KEY belum dikonfigurasi di .env.local."
          : this.entryRiskReason(
              mode,
              mint,
              config.risk,
              mode === "live" ? Number.MAX_VALUE : config.paperBalanceSol
            );
      if (earlyRiskReason) {
        return this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "SKIPPED_RISK",
          mode,
          reasons: [earlyRiskReason],
          metrics: pair,
          safety: null,
          llm: null,
        });
      }

      // Stage 3: Parallel Helius + Jupiter Buy/Sell Round-Trip + Mobula Enrichment
      const tradeSizeSol =
        mode === "live"
          ? config.risk.liveTradeSizeSol
          : config.risk.paperTradeSizeSol;
      const buyInLamports = solToLamportsString(tradeSizeSol);

      const heliusPromise = (async (): Promise<{
        data: HeliusOnChainCheckResult | null;
        error?: string;
      }> => {
        try {
          const data = await this.clients.fetchHeliusMintAndHolders(
            settings.heliusRpcUrl,
            mint,
            pair.pairAddress,
            this.fetchImpl
          );
          return { data };
        } catch (err) {
          return {
            data: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })();

      const jupiterPromise = (async (): Promise<{
        buyQuote: JupiterQuoteResponse | null;
        sellQuote: JupiterQuoteResponse | null;
        error?: string;
      }> => {
        try {
          const buyQuote = await this.clients.fetchJupiterQuote(
            {
              inputMint: SOL_MINT,
              outputMint: mint,
              amount: buyInLamports,
              slippageBps: config.exit.buySlippageBps,
              apiKey: settings.jupiterApiKey,
            },
            this.fetchImpl
          );
          const sellQuote = await this.clients.fetchJupiterQuote(
            {
              inputMint: mint,
              outputMint: SOL_MINT,
              amount: buyQuote.outAmount,
              slippageBps: config.exit.sellSlippageBps,
              apiKey: settings.jupiterApiKey,
            },
            this.fetchImpl
          );
          return { buyQuote, sellQuote };
        } catch (err) {
          return {
            buyQuote: null,
            sellQuote: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })();

      const mobulaPromise = (async (): Promise<MobulaSecurityResult> => {
        try {
          return await this.clients.fetchMobulaTokenSecurity(
            mint,
            settings.mobulaApiKey,
            this.fetchImpl
          );
        } catch (err) {
          return {
            available: false,
            reason: err instanceof Error ? err.message : String(err),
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
      })();

      const [heliusRes, jupiterRes, mobulaRes] = await Promise.all([
        heliusPromise,
        jupiterPromise,
        mobulaPromise,
      ]);

      const safety = evaluateSafetyGate({
        mode,
        filter: config.filter,
        strictMobulaInPaper: config.strictMobulaInPaper,
        helius: heliusRes.data,
        heliusError: heliusRes.error,
        buyQuote: jupiterRes.buyQuote,
        sellQuote: jupiterRes.sellQuote,
        buyInLamports,
        jupiterError: jupiterRes.error,
        mobula: mobulaRes,
        nowIso: this.nowIso(),
      });

      if (!safety.passed || !jupiterRes.buyQuote) {
        return this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "SAFETY_REJECTED",
          mode,
          reasons:
            safety.failedReasons.length > 0
              ? safety.failedReasons
              : ["Safety gate menolak kandidat (fail-closed)."],
          metrics: pair,
          safety,
          llm: null,
        });
      }

      // Stage 4: Optional LLM Second-Opinion Gate (with active Lesson Memory)
      const activeLessons = this.db.listLessons(true);
      const llmRes = await this.clients.runDexLlmGate({
        mode,
        config: config.llmGate,
        pair,
        safety,
        lessons: activeLessons,
        settingsFilePath: this.settingsFilePath,
        fetchImpl: this.fetchImpl,
      });

      if (!llmRes.allowed) {
        return this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "LLM_REJECTED",
          mode,
          reasons: [
            llmRes.blockedReason ?? "Ditolak oleh LLM Gate (Veto mode).",
          ],
          metrics: pair,
          safety,
          llm: llmRes.verdict,
        });
      }

      // Stage 5: Pre-Entry Risk Guardrails (strictly isolated per mode) on config and balances as they are now
      const latest = this.db.getConfig();
      let riskReason: string | null;
      if (entryStale()) {
        riskReason = "Scanner dihentikan / mode berubah sebelum entry.";
      } else if (mode === "paper") {
        // Fresh balance at the size actually bought, in the same synchronous step as the debit below.
        riskReason = this.entryRiskReason(
          "paper",
          mint,
          { ...latest.risk, paperTradeSizeSol: tradeSizeSol },
          latest.paperBalanceSol
        );
      } else if (!this.walletLoaded.publicKey) {
        riskReason =
          "Burner wallet SOLANA_BOT_PRIVATE_KEY belum dikonfigurasi di .env.local.";
      } else {
        riskReason = await this.liveEntryRiskReason(
          mint,
          tradeSizeSol,
          settings.heliusRpcUrl,
          this.walletLoaded.publicKey
        );
        if (!riskReason && entryStale()) {
          riskReason = "Scanner dihentikan / mode berubah sebelum entry.";
        }
      }

      if (riskReason) {
        return this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "SKIPPED_RISK",
          mode,
          reasons: [riskReason],
          metrics: pair,
          safety,
          llm: llmRes.verdict,
        });
      }

      // Entry Execution Branch
      const entrySnapshot: DexEntrySnapshot = {
        metrics: pair,
        safety,
        llm: llmRes.verdict,
      };

      if (mode === "paper") {
        // Paper Mode: Full-Auto immediately opens virtual position at exact Jupiter Buy Quote outAmount
        // No await since Stage 5 checked this balance: never clamp (a clamp would mint virtual SOL).
        const latestCfg = this.db.getConfig();
        const nextPaperBalance = roundSol(latestCfg.paperBalanceSol - tradeSizeSol);
        this.db.saveConfig({
          ...latestCfg,
          paperBalanceSol: nextPaperBalance,
        });

        const openedAt = this.nowIso();
        const position: DexPosition = {
          id: crypto.randomUUID(),
          mode: "paper",
          status: "OPEN",
          mint,
          symbol: pair.symbol,
          name: pair.name,
          pairAddress: pair.pairAddress,
          decimals: safety.helius?.decimals ?? 9,
          tokenProgramId:
            safety.helius?.tokenProgramId ?? SPL_TOKEN_PROGRAM_ID,
          ataAddress: null,
          entryPriceUsd: pair.priceUsd,
          entrySol: tradeSizeSol,
          entryFeesSol: 0,
          initialTokenAmount: jupiterRes.buyQuote.outAmount,
          remainingTokenAmount: jupiterRes.buyQuote.outAmount,
          currentValueSol: tradeSizeSol,
          unrealizedPnlPct: 0,
          peakPnlPct: 0,
          lowestPnlPct: 0,
          stopLossPct: latestCfg.exit.stopLossPct,
          tp1Hit: false,
          trailingActive: false,
          entryTxSig: null,
          pendingTxSig: null,
          exitRetryCount: 0,
          lastExitError: null,
          entrySnapshot,
          openedAt,
          updatedAt: openedAt,
        };

        this.db.upsertPosition(position);

        const ev = this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "EXECUTED",
          mode: "paper",
          reasons: [
            `Paper Buy otomatis ${tradeSizeSol} SOL → ${jupiterRes.buyQuote.outAmount} unit raw`,
            ...(llmRes.warning ? [llmRes.warning] : []),
          ],
          metrics: pair,
          safety,
          llm: llmRes.verdict,
        });

        this.emitSse({
          type: "positions_update",
          payload: this.db.listPositions(),
          timestamp: openedAt,
        });
        this.broadcastSnapshot();
        this.notifyAsync({
          kind: "ORDER_EXECUTED",
          title: `Paper Buy ${pair.symbol} (${tradeSizeSol} SOL)`,
          lines: [
            `Mint: ${mint}`,
            `Likuiditas: $${Math.round(pair.liquidityUsd).toLocaleString("en-US")}`,
            ...(llmRes.verdict ? [`AI: ${llmRes.verdict.summaryId}`] : []),
          ],
        });
        return ev;
      }

      // Live Mode: Semi-Auto default vs opt-in Full-Auto (reset to false on boot!)
      if (latest.liveAutoBuy === true) {
        // Journal row (hidden: the queue lists PENDING only) so boot can catch a buy a crash left unrecorded.
        const journal = this.db.createPendingApproval({
          id: crypto.randomUUID(),
          mint,
          symbol: pair.symbol,
          name: pair.name,
          pairAddress: pair.pairAddress,
          tradeSizeSol,
          quote: jupiterRes.buyQuote,
          metrics: pair,
          safety,
          llm: llmRes.verdict,
          status: "APPROVING",
          note: "Full-Auto",
          expiresAt: this.nowIso(),
        });
        const execRes = await this.executeLiveBuyInternal({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          pairAddress: pair.pairAddress,
          tradeSizeSol,
          quote: jupiterRes.buyQuote,
          entrySnapshot,
          approvalId: journal.id,
          abortReason: () =>
            entryStale() || this.db.getConfig().liveAutoBuy !== true
              ? "Scanner dihentikan / mode atau Full-Auto berubah sebelum entry."
              : null,
        });
        this.db.resolvePendingApproval(
          journal.id,
          execRes.ok ? "APPROVED" : "FAILED",
          execRes.ok
            ? `Full-Auto terkonfirmasi (tx: ${execRes.txSig ?? "-"})`
            : (execRes.error ?? "Eksekusi Live Auto-Buy gagal.")
        );

        if (!execRes.ok) {
          return this.recordScanEvent({
            mint,
            symbol: pair.symbol,
            name: pair.name,
            source,
            stage: "SKIPPED_RISK",
            mode: "live",
            reasons: [execRes.error ?? "Eksekusi Live Auto-Buy gagal."],
            metrics: pair,
            safety,
            llm: llmRes.verdict,
          });
        }

        return this.recordScanEvent({
          mint,
          symbol: pair.symbol,
          name: pair.name,
          source,
          stage: "EXECUTED",
          mode: "live",
          reasons: [
            `Live Auto-Buy terkonfirmasi (${tradeSizeSol} SOL, tx: ${execRes.txSig ?? "-"})`,
          ],
          metrics: pair,
          safety,
          llm: llmRes.verdict,
        });
      }

      // Live Semi-Auto: one approval per mint, counting one whose buy is still executing (APPROVING)
      const activePending = [
        ...this.db.listPendingApprovals("PENDING"),
        ...this.db.listPendingApprovals("APPROVING"),
      ].find(
        (p) =>
          p.mint === mint &&
          (p.status === "APPROVING" || Date.parse(p.expiresAt) > this.now())
      );
      if (activePending) {
        return null;
      }

      const ttlSec = Math.min(300, Math.max(30, config.risk.approvalTtlSec || 90));
      const expiresAt = new Date(this.now() + ttlSec * 1_000).toISOString();
      const approval = this.db.createPendingApproval({
        id: crypto.randomUUID(),
        mint,
        symbol: pair.symbol,
        name: pair.name,
        pairAddress: pair.pairAddress,
        tradeSizeSol,
        quote: jupiterRes.buyQuote,
        metrics: pair,
        safety,
        llm: llmRes.verdict,
        status: "PENDING",
        note: llmRes.warning ?? null,
        expiresAt,
      });

      const ev = this.recordScanEvent({
        mint,
        symbol: pair.symbol,
        name: pair.name,
        source,
        stage: "PENDING_APPROVAL",
        mode: "live",
        reasons: [
          `Menunggu persetujuan Live Semi-Auto (${tradeSizeSol} SOL, TTL ${ttlSec}d)`,
        ],
        metrics: pair,
        safety,
        llm: llmRes.verdict,
      });

      this.emitSse({
        type: "pending_approval",
        payload: approval,
        timestamp: this.nowIso(),
      });
      this.broadcastSnapshot();
      this.notifyAsync({
        kind: "APPROVAL_NEEDED",
        title: `Approve Beli Live: ${pair.symbol} (${tradeSizeSol} SOL)`,
        lines: [
          `Mint: ${mint}`,
          `Likuiditas: $${Math.round(pair.liquidityUsd).toLocaleString("en-US")} | TTL: ${ttlSec} detik`,
          `Round-Trip Loss: ${safety.roundTripLossPct?.toFixed(2) ?? "-"}%`,
          ...(llmRes.verdict ? [`AI: ${llmRes.verdict.summaryId}`] : []),
        ],
      });
      return ev;
    } finally {
      this.inflightCandidateMints.delete(mint);
    }
  }

  private recordScanEvent(
    ev: Omit<DexScanEvent, "id" | "createdAt">
  ): DexScanEvent {
    const saved = this.db.insertScanEvent(ev);
    this.emitSse({
      type: "scan_event",
      payload: saved,
      timestamp: saved.createdAt,
    });
    return saved;
  }

  // ===========================================================================
  // Live Semi-Auto Approval & Live Buy Execution
  // ===========================================================================

  approvePendingBuy(approvalId: string): Promise<DexActionResult> {
    if (this.shutdownCalled) {
      return Promise.resolve({ ok: false, error: SHUTTING_DOWN_ERROR });
    }
    return this.track(this.approvePendingBuyInternal(approvalId));
  }

  private async approvePendingBuyInternal(
    approvalId: string
  ): Promise<DexActionResult> {
    const nowIso = this.nowIso();
    // Atomic DB lock: PENDING -> APPROVING prevents concurrent double-click race (Review Focus #4)
    const claim = this.db.claimApprovalForExecution(approvalId, nowIso);
    if (!claim.ok) {
      if (claim.reason === "EXPIRED") {
        this.db.expireStaleApprovals(nowIso);
        this.broadcastSnapshot();
        return {
          ok: false,
          error: "Persetujuan sudah kedaluwarsa (TTL habis).",
        };
      }
      if (claim.reason === "NOT_FOUND") {
        return {
          ok: false,
          error: "Data persetujuan tidak ditemukan.",
        };
      }
      return {
        ok: false,
        error: "Persetujuan sudah diproses atau sedang dieksekusi.",
      };
    }

    const item = claim.item;
    const config = this.db.getConfig();
    const settings = this.getSettings();

    if (
      !this.walletLoaded.configured ||
      !this.walletLoaded.keypair ||
      !this.walletLoaded.publicKey
    ) {
      const msg =
        "Burner wallet SOLANA_BOT_PRIVATE_KEY belum dikonfigurasi di .env.local.";
      this.db.resolvePendingApproval(item.id, "FAILED", msg);
      this.broadcastSnapshot();
      return { ok: false, error: msg };
    }

    if (!settings.heliusRpcUrl) {
      const msg = "Helius RPC URL belum dikonfigurasi di Pengaturan DEX.";
      this.db.resolvePendingApproval(item.id, "FAILED", msg);
      this.broadcastSnapshot();
      return { ok: false, error: msg };
    }

    // Re-check Live risk guardrails (at the approved size) before fetching a quote; the buy re-checks under its lock
    const riskReason = await this.liveEntryRiskReason(
      item.mint,
      item.tradeSizeSol,
      settings.heliusRpcUrl,
      this.walletLoaded.publicKey
    );
    if (riskReason) {
      this.db.resolvePendingApproval(item.id, "FAILED", riskReason);
      this.broadcastSnapshot();
      return { ok: false, error: riskReason };
    }

    // Fetch fresh Jupiter Buy Quote and check price drift (> maxApproveDriftPct, default 8%)
    let freshQuote: JupiterQuoteResponse;
    try {
      freshQuote = await this.clients.fetchJupiterQuote(
        {
          inputMint: SOL_MINT,
          outputMint: item.mint,
          amount: solToLamportsString(item.tradeSizeSol),
          slippageBps: config.exit.buySlippageBps,
          apiKey: settings.jupiterApiKey,
        },
        this.fetchImpl
      );
    } catch (err) {
      const msg = `Gagal mengambil quote Jupiter terbaru: ${
        err instanceof Error ? err.message : String(err)
      }`;
      this.db.resolvePendingApproval(item.id, "FAILED", msg);
      this.broadcastSnapshot();
      return { ok: false, error: msg };
    }

    const driftPct = computeApprovalDriftPct(
      item.quote.outAmount,
      freshQuote.outAmount
    );
    const maxDriftPct = config.risk.maxApproveDriftPct;
    if (!Number.isFinite(driftPct) || driftPct > maxDriftPct) {
      const msg = `Harga bergerak +${
        Number.isFinite(driftPct) ? driftPct.toFixed(2) : "∞"
      }% melebihi batas drift maksimum (${maxDriftPct}%) — transaksi dibatalkan sebelum signing.`;
      this.db.resolvePendingApproval(item.id, "FAILED", msg);
      this.broadcastSnapshot();
      return { ok: false, error: msg };
    }

    const execRes = await this.executeLiveBuyInternal({
      mint: item.mint,
      symbol: item.symbol,
      name: item.name,
      pairAddress: item.pairAddress,
      tradeSizeSol: item.tradeSizeSol,
      quote: freshQuote,
      entrySnapshot: {
        metrics: item.metrics,
        safety: item.safety,
        llm: item.llm,
      },
      approvalId: item.id,
    });

    if (!execRes.ok) {
      this.db.resolvePendingApproval(
        item.id,
        "FAILED",
        execRes.error ?? "Eksekusi Live swap gagal."
      );
      this.broadcastSnapshot();
      return execRes;
    }

    this.db.resolvePendingApproval(
      item.id,
      "APPROVED",
      `Terkonfirmasi (tx: ${execRes.txSig ?? "-"})`
    );
    this.recordScanEvent({
      mint: item.mint,
      symbol: item.symbol,
      name: item.name,
      source: item.metrics.source ?? "dexscreener_profile",
      stage: "EXECUTED",
      mode: "live",
      reasons: [
        `Live Semi-Auto Buy disetujui & terkonfirmasi (${item.tradeSizeSol} SOL, tx: ${execRes.txSig ?? "-"})`,
      ],
      metrics: item.metrics,
      safety: item.safety,
      llm: item.llm,
    });
    this.broadcastSnapshot();
    return execRes;
  }

  /** Pre-entry guardrails of one mode on fresh DB state; null = entry allowed. */
  private entryRiskReason(
    mode: DexMode,
    mint: string,
    risk: DexRiskConfig,
    availableSol: number
  ): string | null {
    this.refreshModeKillSwitch(mode);
    const res = evaluatePreEntryRisk({
      mode,
      mint,
      state: this.db.getModeState(mode, this.todayKey()),
      risk,
      modePositions: this.db.listPositions({ mode }),
      lastTradedAtIso: this.db.getLastTradedAt(mode, mint),
      availableSol,
      nowMs: this.now(),
    });
    return res.allowed ? null : (res.reason ?? "Ditolak oleh guardrail risiko.");
  }

  /** Live guardrails at the size actually bought, on a fresh wallet balance (unreadable = refused, never the cache). */
  private async liveEntryRiskReason(
    mint: string,
    tradeSizeSol: number,
    rpcUrl: string,
    walletPubkey: string
  ): Promise<string | null> {
    let availableSol: number;
    try {
      availableSol = await this.clients.getWalletSolBalance(rpcUrl, walletPubkey);
      this.cachedWalletBalanceSol = availableSol;
    } catch {
      return "Saldo SOL Live tidak dapat diverifikasi (RPC getBalance gagal); beli dibatalkan.";
    }
    const { risk } = this.db.getConfig();
    if (tradeSizeSol > risk.liveTradeSizeSol) {
      return `Ukuran trade ${tradeSizeSol} SOL melebihi ukuran trade Live saat ini (${risk.liveTradeSizeSol} SOL); beli dibatalkan.`;
    }
    return this.entryRiskReason(
      "live",
      mint,
      { ...risk, liveTradeSizeSol: tradeSizeSol },
      availableSol
    );
  }

  private async executeLiveBuyInternal(params: {
    mint: string;
    symbol: string;
    name: string;
    pairAddress: string;
    tradeSizeSol: number;
    quote: JupiterQuoteResponse;
    entrySnapshot: DexEntrySnapshot;
    /** APPROVING row journaling this buy: it gets the signature before send. */
    approvalId: string;
    /** Caller's reason to drop the buy, re-checked once it holds the live-entry lock. */
    abortReason?: () => string | null;
  }): Promise<DexActionResult> {
    const settings = this.getSettings();

    if (
      !this.walletLoaded.configured ||
      !this.walletLoaded.keypair ||
      !this.walletLoaded.publicKey
    ) {
      return {
        ok: false,
        error:
          "Burner wallet SOLANA_BOT_PRIVATE_KEY belum dikonfigurasi di .env.local.",
      };
    }
    if (!settings.heliusRpcUrl) {
      return { ok: false, error: "Helius RPC URL belum dikonfigurasi." };
    }

    const walletPubkey = this.walletLoaded.publicKey;
    const keypair = this.walletLoaded.keypair;

    // One live buy at a time, from risk re-check to position insert: concurrent entries cannot overrun slots or the reserve.
    const previousEntry = this.liveEntryChain;
    let releaseEntry!: () => void;
    this.liveEntryChain = new Promise<void>((resolve) => {
      releaseEntry = resolve;
    });
    await previousEntry;

    try {
      const blockedReason = this.shutdownCalled
        ? SHUTTING_DOWN_ERROR
        : (params.abortReason?.() ??
          (await this.liveEntryRiskReason(
            params.mint,
            params.tradeSizeSol,
            settings.heliusRpcUrl,
            walletPubkey
          )));
      if (blockedReason) {
        return { ok: false, error: blockedReason };
      }
      const config = this.db.getConfig();

      const swapTx = await this.clients.fetchJupiterSwapTx(
        {
          quoteResponse: params.quote,
          userPublicKey: walletPubkey,
          maxPriorityFeeLamports: config.exit.maxPriorityFeeLamports,
          apiKey: settings.jupiterApiKey,
        },
        this.fetchImpl
      );

      const signed = this.clients.signJupiterVersionedTransaction(
        swapTx.swapTransaction,
        keypair
      );

      const sim = await this.clients.simulateTransaction(
        settings.heliusRpcUrl,
        signed.signedBase64
      );
      if (!sim.ok) {
        return {
          ok: false,
          error: sim.error ?? "Simulasi transaksi Live buy gagal.",
        };
      }

      // Journal before send: if this worker dies before the position insert, boot alerts on the fill.
      this.db.resolvePendingApproval(
        params.approvalId,
        "APPROVING",
        `${BUY_SENT_NOTE}${signed.signature}`
      );

      let txSig = signed.signature;
      try {
        txSig = await this.clients.sendTransaction(
          settings.heliusRpcUrl,
          signed.signedBase64
        );
      } catch (sendErr) {
        if (sendErr instanceof RpcResponseError) throw sendErr;
        // Network/timeout: the RPC may still have forwarded it — resolve by signature.
      }

      const confirmed = await this.confirmSignature(
        settings.heliusRpcUrl,
        txSig,
        swapTx.lastValidBlockHeight
      );
      if (!confirmed.ok) {
        return {
          ok: false,
          error: confirmed.mayStillLand
            ? `${confirmed.error} Cek tx di Solscan: jika terisi, token ada di burner wallet TANPA SL/TP (tidak dilacak bot). Jual manual.`
            : confirmed.error ?? "Konfirmasi transaksi Live buy gagal.",
        };
      }

      // Confirmed: readConfirmedFill never throws, so this buy always reaches upsertPosition (quote fallbacks).
      const parsed = await this.readConfirmedFill(
        settings.heliusRpcUrl,
        txSig,
        walletPubkey,
        params.mint
      );
      let entrySol = params.tradeSizeSol;
      let entryFeesSol = 0;
      let filledTokensRaw = params.quote.outAmount;

      if (parsed) {
        if (parsed.netSolDeltaSol < 0) {
          entrySol = roundSol(-parsed.netSolDeltaSol);
        }
        entryFeesSol = roundSol(parsed.feeSol);
        const tokenDelta = BigInt(parsed.tokenDeltaRaw);
        if (tokenDelta > 0n) {
          filledTokensRaw = tokenDelta.toString();
        }
      }

      // Discover ATA address best-effort via reconciliation helper
      let ataAddress: string | null = null;
      let tokenProgramId =
        params.entrySnapshot.safety.helius?.tokenProgramId ??
        SPL_TOKEN_PROGRAM_ID;
      try {
        const openedAt = this.nowIso();
        const probePos: DexPosition = {
          id: "probe",
          mode: "live",
          status: "OPEN",
          mint: params.mint,
          symbol: params.symbol,
          name: params.name,
          pairAddress: params.pairAddress,
          decimals: params.entrySnapshot.safety.helius?.decimals ?? 9,
          tokenProgramId,
          ataAddress: null,
          entryPriceUsd: params.entrySnapshot.metrics.priceUsd,
          entrySol,
          entryFeesSol,
          initialTokenAmount: filledTokensRaw,
          remainingTokenAmount: filledTokensRaw,
          currentValueSol: entrySol,
          unrealizedPnlPct: 0,
          peakPnlPct: 0,
          lowestPnlPct: 0,
          stopLossPct: config.exit.stopLossPct,
          tp1Hit: false,
          trailingActive: false,
          entryTxSig: txSig,
          pendingTxSig: null,
          exitRetryCount: 0,
          lastExitError: null,
          entrySnapshot: params.entrySnapshot,
          openedAt,
          updatedAt: openedAt,
        };
        const rec = await this.clients.reconcileLivePositionsOnChain({
          positions: [probePos],
          rpcUrl: settings.heliusRpcUrl,
          walletPubkey,
          fetchImpl: this.fetchImpl,
        });
        if (rec[0]?.ataAddress) {
          ataAddress = rec[0].ataAddress;
        }
        if (rec[0]?.tokenProgramId) {
          tokenProgramId = rec[0].tokenProgramId;
        }
        // Fill unreadable: a wallet balance below the quote is the real (slipped) fill; it can only lower the size.
        const onChainRaw = rec[0]?.onChainAmountRaw;
        if (
          !parsed &&
          onChainRaw &&
          BigInt(onChainRaw) > 0n &&
          BigInt(onChainRaw) < BigInt(filledTokensRaw)
        ) {
          filledTokensRaw = onChainRaw;
        }
      } catch {
        // Non-fatal; ATA will be resolved again before exit
      }

      const openedAt = this.nowIso();
      const position: DexPosition = {
        id: crypto.randomUUID(),
        mode: "live",
        status: "OPEN",
        mint: params.mint,
        symbol: params.symbol,
        name: params.name,
        pairAddress: params.pairAddress,
        decimals: params.entrySnapshot.safety.helius?.decimals ?? 9,
        tokenProgramId,
        ataAddress,
        entryPriceUsd: params.entrySnapshot.metrics.priceUsd,
        entrySol,
        entryFeesSol,
        initialTokenAmount: filledTokensRaw,
        remainingTokenAmount: filledTokensRaw,
        currentValueSol: entrySol,
        unrealizedPnlPct: 0,
        peakPnlPct: 0,
        lowestPnlPct: 0,
        stopLossPct: config.exit.stopLossPct,
        tp1Hit: false,
        trailingActive: false,
        entryTxSig: txSig,
        pendingTxSig: null,
        exitRetryCount: 0,
        lastExitError: null,
        entrySnapshot: params.entrySnapshot,
        openedAt,
        updatedAt: openedAt,
      };

      this.db.upsertPosition(position);

      try {
        this.cachedWalletBalanceSol = await this.clients.getWalletSolBalance(
          settings.heliusRpcUrl,
          walletPubkey
        );
      } catch {
        // Non-fatal
      }

      this.emitSse({
        type: "positions_update",
        payload: this.db.listPositions(),
        timestamp: openedAt,
      });
      this.notifyAsync({
        kind: "ORDER_EXECUTED",
        title: `Live Buy ${params.symbol} (${entrySol.toFixed(4)} SOL)`,
        lines: [
          `Mint: ${params.mint}`,
          `Filled: ${filledTokensRaw} raw | Fee: ${entryFeesSol.toFixed(6)} SOL`,
          `Tx: ${txSig}`,
        ],
      });

      return { ok: true, positionId: position.id, txSig };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      releaseEntry();
    }
  }

  /**
   * Polls until the signature is confirmed/failed or its blockhash has provably
   * expired. `mayStillLand` = outcome unknown, so the tx must NOT be re-sent.
   */
  private async confirmSignature(
    rpcUrl: string,
    signature: string,
    lastValidBlockHeight?: number
  ): Promise<{ ok: boolean; error?: string; mayStillLand?: boolean }> {
    const readStatus = async (): Promise<SignatureStatusResult | null> => {
      try {
        return await this.clients.getSignatureStatus(rpcUrl, signature);
      } catch {
        return null; // transient RPC error is not a failed transaction
      }
    };
    const settled = (
      status: SignatureStatusResult | null
    ): { ok: boolean; error?: string } | null => {
      if (status?.status === "confirmed" || status?.status === "finalized") {
        return { ok: true };
      }
      if (status?.status === "failed") {
        return {
          ok: false,
          error: `Transaksi gagal on-chain: ${JSON.stringify(status.err ?? "unknown")}`,
        };
      }
      return null;
    };

    for (let attempt = 0; attempt < this.confirmMaxAttempts; attempt += 1) {
      const outcome = settled(await readStatus());
      if (outcome) return outcome;
      if (lastValidBlockHeight && lastValidBlockHeight > 0 && attempt > 0) {
        let expired = false;
        try {
          expired =
            (await this.clients.getBlockHeight(rpcUrl)) > lastValidBlockHeight;
        } catch {
          // Ignore transient blockHeight read error
        }
        if (expired) {
          // Confirmed tip is past the blockhash window: one more read is definitive.
          const finalStatus = await readStatus();
          const finalOutcome = settled(finalStatus);
          if (finalOutcome) return finalOutcome;
          if (finalStatus) {
            return {
              ok: false,
              error: "Blockhash transaksi kedaluwarsa sebelum terkonfirmasi.",
            };
          }
        }
      }
      if (attempt < this.confirmMaxAttempts - 1) {
        await sleep(this.confirmPollIntervalMs);
      }
    }
    return {
      ok: false,
      error: `Status transaksi ${signature} belum pasti (timeout konfirmasi).`,
      mayStillLand: true,
    };
  }

  rejectPendingBuy(approvalId: string, note?: string): DexActionResult {
    const existing = this.db
      .listPendingApprovals()
      .find((item) => item.id === approvalId);
    if (!existing) {
      return { ok: false, error: "Data persetujuan tidak ditemukan." };
    }
    if (existing.status !== "PENDING") {
      return {
        ok: false,
        error: `Persetujuan tidak dapat ditolak karena berstatus ${existing.status}.`,
      };
    }
    this.db.resolvePendingApproval(
      approvalId,
      "REJECTED",
      note ?? "Ditolak manual oleh pengguna."
    );
    this.broadcastSnapshot();
    return { ok: true };
  }

  // ===========================================================================
  // 24/7 Position Monitor & Exit Execution (Paper + Live)
  // ===========================================================================

  monitorTick(): Promise<void> {
    if (this.monitorInFlight || this.shutdownCalled) {
      return Promise.resolve();
    }
    return this.track(this.monitorTickInternal());
  }

  private async monitorTickInternal(): Promise<void> {
    this.monitorInFlight = true;
    let changed = false;

    try {
      // 1. Expire stale pending approvals
      const expiredCount = this.db.expireStaleApprovals(this.nowIso());
      if (expiredCount > 0) {
        changed = true;
      }

      const config = this.db.getConfig();
      const settings = this.getSettings();

      if (this.now() - this.solUsdRefreshedAtMs >= SOL_USD_REFRESH_MS) {
        void this.refreshSolUsdPrice();
      }

      // 2. Re-drive sells that a crash or a failed boot reconcile left unresolved (resume never sends a sell)
      for (const stuck of this.db.listPositions({
        statuses: ["EXITING", "EXIT_FAILED", "UNSELLABLE"],
      })) {
        if (this.inflightPositionExits.has(stuck.id)) {
          continue;
        }
        if (stuck.pendingTxSig) {
          if (stuck.mode === "live") {
            void this.track(this.resumePendingExitTx(stuck.id));
          }
        } else if (stuck.status === "EXITING") {
          // No signature left = its last attempt provably failed before the worker stopped: back under TP/SL.
          this.db.upsertPosition({
            ...stuck,
            status: "OPEN",
            updatedAt: this.nowIso(),
          });
          changed = true;
        }
      }

      // 3. Evaluate OPEN positions across BOTH Paper & Live modes, plus a throttled sell-route probe of
      // parked UNSELLABLE rows with no sell outstanding. EXIT_FAILED / in-flight EXITING rows are skipped!
      const openPositions = this.db.listPositions({ statuses: ["OPEN"] });
      const parkedRows = this.db.listPositions({ statuses: ["UNSELLABLE"] });
      for (const id of this.noRouteTicks.keys()) {
        if (!openPositions.some((p) => p.id === id)) this.noRouteTicks.delete(id);
      }
      for (const id of this.unsellableProbeAt.keys()) {
        if (!parkedRows.some((p) => p.id === id)) this.unsellableProbeAt.delete(id);
      }
      const probeRows = parkedRows.filter((p) => {
        const lastProbeMs = this.unsellableProbeAt.get(p.id);
        if (lastProbeMs === undefined) this.unsellableProbeAt.set(p.id, this.now());
        return (
          !p.pendingTxSig &&
          lastProbeMs !== undefined &&
          this.now() - lastProbeMs >= NO_ROUTE_REPROBE_MS
        );
      });

      for (const listed of [...openPositions, ...probeRows]) {
        if (this.shutdownCalled) {
          break;
        }
        if (this.inflightPositionExits.has(listed.id)) {
          continue;
        }
        const remainingRaw = BigInt(listed.remainingTokenAmount || "0");
        if (remainingRaw <= 0n) {
          continue;
        }
        const probing = listed.status === "UNSELLABLE";
        if (probing) {
          this.unsellableProbeAt.set(listed.id, this.now());
        }

        let sellQuote: JupiterQuoteResponse | null = null;
        try {
          sellQuote = await this.clients.fetchJupiterQuote(
            {
              inputMint: listed.mint,
              outputMint: SOL_MINT,
              amount: listed.remainingTokenAmount,
              slippageBps: config.exit.sellSlippageBps,
              apiKey: settings.jupiterApiKey,
            },
            this.fetchImpl
          );
        } catch (err) {
          if (this.shutdownCalled) {
            break;
          }
          // A parked row stays parked until a real sell quote returns (no display fallback).
          if (probing) {
            continue;
          }
          changed = true;
          if (isNoRouteError(err)) {
            const prev = this.noRouteTicks.get(listed.id);
            const streak = {
              ticks: (prev?.ticks ?? 0) + 1,
              sinceMs: prev?.sinceMs ?? this.now(),
            };
            this.noRouteTicks.set(listed.id, streak);
            const fresh =
              streak.ticks >= NO_ROUTE_PARK_TICKS &&
              this.now() - streak.sinceMs >= NO_ROUTE_PARK_MIN_MS
                ? this.freshOpenPosition(listed)
                : null;
            if (fresh) {
              this.parkUnsellable(
                fresh,
                err instanceof Error ? err.message : String(err)
              );
              continue;
            }
          }
          // Transient quote failure: fall back to DexScreener price ONLY for display, never auto-exit on stale display price
          await this.refreshDisplayValueFromDexScreener(listed);
          continue;
        }
        // Shutdown began during the quote: the drain never waits for an exit started now.
        if (this.shutdownCalled) {
          break;
        }
        this.noRouteTicks.delete(listed.id);

        // The quote await may have raced a manual exit: act on the row as it is now, never resurrect it.
        const pos = probing
          ? this.reopenParkedPosition(listed)
          : this.freshOpenPosition(listed);
        if (!pos) {
          continue;
        }

        const currentValueSol = roundSol(
          Number(BigInt(sellQuote.outAmount)) / LAMPORTS_PER_SOL
        );

        const evalRes = evaluatePositionExit({
          position: pos,
          currentValueSol,
          exitConfig: config.exit,
          nowMs: this.now(),
        });

        const updatedPos: DexPosition = {
          ...pos,
          currentValueSol,
          unrealizedPnlPct: evalRes.unrealizedPnlPct,
          peakPnlPct: evalRes.updatedPeakPnlPct,
          lowestPnlPct: evalRes.updatedLowestPnlPct,
          trailingActive: evalRes.nextTrailingActive,
          updatedAt: this.nowIso(),
        };
        this.db.upsertPosition(updatedPos);
        changed = true;

        if (evalRes.action === "PARTIAL_TP1" && evalRes.sellAmountRaw) {
          if (pos.mode === "paper") {
            await this.executePaperExit({
              position: updatedPos,
              sellAmountRaw: evalRes.sellAmountRaw,
              isPartial: true,
              reason: evalRes.reason ?? "Partial TP1",
              nextStopLossPct: evalRes.nextStopLossPct,
              nextTrailingActive: evalRes.nextTrailingActive,
              fullPositionSellQuote: sellQuote,
            });
          } else {
            // Detached: a live sell can take minutes to confirm; its row stays locked in inflightPositionExits.
            void this.track(
              this.executeLiveExit({
                position: updatedPos,
                sellAmountRaw: evalRes.sellAmountRaw,
                isPartial: true,
                reason: evalRes.reason ?? "Partial TP1",
                nextStopLossPct: evalRes.nextStopLossPct,
                nextTrailingActive: evalRes.nextTrailingActive,
                isEmergency: false,
              })
            );
          }
        } else if (evalRes.action === "SELL_ALL") {
          if (pos.mode === "paper") {
            await this.executePaperExit({
              position: updatedPos,
              sellAmountRaw: updatedPos.remainingTokenAmount,
              isPartial: false,
              reason: evalRes.reason ?? "Exit",
              nextStopLossPct: evalRes.nextStopLossPct,
              nextTrailingActive: evalRes.nextTrailingActive,
              fullPositionSellQuote: sellQuote,
            });
          } else {
            void this.track(
              this.executeLiveExit({
                position: updatedPos,
                sellAmountRaw: updatedPos.remainingTokenAmount,
                isPartial: false,
                reason: evalRes.reason ?? "Exit",
                nextStopLossPct: evalRes.nextStopLossPct,
                nextTrailingActive: evalRes.nextTrailingActive,
                isEmergency: false,
              })
            );
          }
        }
      }

      // 4. Evaluate Daily Kill-Switch independently per mode
      const paperTripped = this.refreshModeKillSwitch("paper");
      const liveTripped = this.refreshModeKillSwitch("live");
      if (paperTripped || liveTripped) {
        changed = true;
      }

      if (changed) {
        this.emitSse({
          type: "positions_update",
          payload: this.db.listPositions(),
          timestamp: this.nowIso(),
        });
        this.broadcastSnapshot();
      }

      // 5. Keep scan_events bounded on a 24/7 worker (20,000 rows / 14 days), at most hourly
      if (this.now() - this.scanEventsPrunedAtMs >= SCAN_EVENT_PRUNE_INTERVAL_MS) {
        this.scanEventsPrunedAtMs = this.now();
        try {
          this.db.pruneScanEvents(20_000, 14);
        } catch {
          // Retention only: retried next hour
        }
      }
    } finally {
      this.monitorInFlight = false;
    }
  }

  private async refreshDisplayValueFromDexScreener(
    pos: DexPosition
  ): Promise<void> {
    try {
      const pairs = await this.clients.fetchDexScreenerPairsBatch(
        [pos.mint],
        this.fetchImpl
      );
      const pair = pairs.get(pos.mint);
      // currentValueSol feeds the kill switch: only a SOL-quoted priceNative is SOL per token (never USDC or USD).
      if (pair?.quoteTokenAddress !== SOL_MINT) return;
      const priceSol = pair.priceNative;
      if (typeof priceSol !== "number" || !Number.isFinite(priceSol) || priceSol <= 0) {
        return;
      }
      const fresh = this.freshOpenPosition(pos);
      if (!fresh) return;
      const tokenUnits =
        Number(BigInt(fresh.remainingTokenAmount)) / 10 ** fresh.decimals;
      if (!Number.isFinite(tokenUnits) || tokenUnits < 0) return;
      const estValueSol = roundSol(tokenUnits * priceSol);
      const remainingEntry = computeRemainingEntrySol(fresh);
      const pnlPct =
        remainingEntry > 0
          ? roundPct(((estValueSol - remainingEntry) / remainingEntry) * 100)
          : 0;
      this.db.upsertPosition({
        ...fresh,
        currentValueSol: estValueSol,
        unrealizedPnlPct: pnlPct,
        updatedAt: this.nowIso(),
      });
    } catch {
      // Non-fatal display refresh
    }
  }

  /** The row as it is after an await, or null once it was closed, parked, resized or taken by an exit meanwhile. */
  private freshOpenPosition(seen: DexPosition): DexPosition | null {
    const fresh = this.db.getPosition(seen.id);
    return fresh &&
      fresh.status === "OPEN" &&
      fresh.remainingTokenAmount === seen.remainingTokenAmount &&
      !this.inflightPositionExits.has(seen.id)
      ? fresh
      : null;
  }

  /** A probed UNSELLABLE row got a sell quote: OPEN again under TP/SL, unless it changed or a sell may be outstanding. */
  private reopenParkedPosition(seen: DexPosition): DexPosition | null {
    const fresh = this.db.getPosition(seen.id);
    if (
      fresh?.status !== "UNSELLABLE" ||
      fresh.remainingTokenAmount !== seen.remainingTokenAmount ||
      fresh.pendingTxSig ||
      this.inflightPositionExits.has(seen.id)
    ) {
      return null;
    }
    const reopened: DexPosition = {
      ...fresh,
      status: "OPEN",
      lastExitError: null,
      exitRetryCount: 0,
      updatedAt: this.nowIso(),
    };
    this.db.upsertPosition(reopened);
    this.unsellableProbeAt.delete(seen.id);
    this.emitSse({
      type: "alert",
      payload: {
        level: "warning",
        title: `Rute jual kembali: ${fresh.symbol}`,
        message: `Jupiter kembali memberi quote jual untuk ${fresh.symbol}: posisi ${fresh.mode === "live" ? "Live" : "Paper"} dibuka lagi (OPEN) dan monitoring TP/SL aktif kembali.`,
      },
      timestamp: this.nowIso(),
    });
    return reopened;
  }

  /** No route to sell (rug): park UNSELLABLE so auto-quoting stops and -100% counts in its kill switch, then alert. */
  private parkUnsellable(pos: DexPosition, error: string): void {
    this.noRouteTicks.delete(pos.id);
    this.db.upsertPosition({
      ...pos,
      status: "UNSELLABLE",
      lastExitError: error,
      updatedAt: this.nowIso(),
    });
    this.refreshModeKillSwitch(pos.mode);
    const title = `Posisi ${pos.mode === "live" ? "Live" : "Paper"} UNSELLABLE: ${pos.symbol}`;
    this.emitSse({
      type: "alert",
      payload: {
        level: "error",
        title,
        message: `Tidak ada rute jual Jupiter untuk ${pos.symbol} (${error}). ${UNSELLABLE_RECHECK_NOTE}`,
      },
      timestamp: this.nowIso(),
    });
    this.notifyAsync({
      kind: "UNSELLABLE",
      title,
      lines: [
        `Mint: ${pos.mint}`,
        `Error terakhir: ${error}`,
        "Posisi diparkir (-100% dihitung ke Kill-Switch & masih memakai 1 slot sampai Retry Sell / Write-Off).",
      ],
    });
  }

  private async executePaperExit(params: {
    position: DexPosition;
    sellAmountRaw: string;
    isPartial: boolean;
    reason: string;
    nextStopLossPct: number;
    nextTrailingActive: boolean;
    fullPositionSellQuote: JupiterQuoteResponse | null;
  }): Promise<DexActionResult> {
    const pos = params.position;
    if (this.inflightPositionExits.has(pos.id)) {
      return { ok: false, error: "Exit posisi sedang diproses." };
    }
    this.inflightPositionExits.add(pos.id);
    try {
      const config = this.db.getConfig();
      const settings = this.getSettings();
      const remainingBefore = BigInt(pos.remainingTokenAmount);
      const sellBig = BigInt(params.sellAmountRaw);
      if (sellBig <= 0n || remainingBefore <= 0n) {
        return { ok: false, error: "Jumlah token yang dijual tidak valid." };
      }

      const actualSellBig =
        sellBig >= remainingBefore ? remainingBefore : sellBig;
      const remainingAfter = remainingBefore - actualSellBig;
      const isFullClose = !params.isPartial || remainingAfter === 0n;

      let exitLamports: bigint;
      if (isFullClose && params.fullPositionSellQuote) {
        exitLamports = BigInt(params.fullPositionSellQuote.outAmount);
      } else {
        try {
          const sliceQuote = await this.clients.fetchJupiterQuote(
            {
              inputMint: pos.mint,
              outputMint: SOL_MINT,
              amount: actualSellBig.toString(),
              slippageBps: config.exit.sellSlippageBps,
              apiKey: settings.jupiterApiKey,
            },
            this.fetchImpl
          );
          exitLamports = BigInt(sliceQuote.outAmount);
        } catch (err) {
          if (params.fullPositionSellQuote && remainingBefore > 0n) {
            exitLamports =
              (BigInt(params.fullPositionSellQuote.outAmount) * actualSellBig) /
              remainingBefore;
          } else {
            const fresh = isNoRouteError(err) ? this.db.getPosition(pos.id) : null;
            if (fresh) {
              // A rugged Paper token never gets a route: park it so Tandai Rug (and a wallet reset) stay possible.
              this.parkUnsellable(fresh, err instanceof Error ? err.message : String(err));
              this.broadcastSnapshot();
              return {
                ok: false,
                error:
                  "Tidak ada rute jual Jupiter: posisi Paper diparkir UNSELLABLE — gunakan Coba Jual Lagi atau Tandai Rug (-100%).",
              };
            }
            return {
              ok: false,
              error: "Gagal mendapatkan quote jual Jupiter untuk Paper exit.",
            };
          }
        }
      }

      const exitSol = roundSol(Number(exitLamports) / LAMPORTS_PER_SOL);
      const sliceEntrySol = computeRemainingEntrySol({
        entrySol: pos.entrySol,
        initialTokenAmount: pos.initialTokenAmount,
        remainingTokenAmount: actualSellBig.toString(),
      });
      const realizedPnlSol = roundSol(exitSol - sliceEntrySol);
      const realizedPnlPct =
        sliceEntrySol > 0
          ? roundPct((realizedPnlSol / sliceEntrySol) * 100)
          : 0;

      const closedAt = this.nowIso();
      const holdMinutes = Math.max(
        0,
        (Date.parse(closedAt) - Date.parse(pos.openedAt)) / 60_000
      );

      // Credit virtual SOL back to Paper balance
      const latestCfg = this.db.getConfig();
      this.db.saveConfig({
        ...latestCfg,
        paperBalanceSol: roundSol(latestCfg.paperBalanceSol + exitSol),
      });

      const closedTrade: DexClosedTrade = {
        id: crypto.randomUUID(),
        positionId: pos.id,
        mode: "paper",
        mint: pos.mint,
        symbol: pos.symbol,
        name: pos.name,
        isPartialSlice: !isFullClose,
        soldTokenAmount: actualSellBig.toString(),
        entrySol: sliceEntrySol,
        grossExitSol: exitSol,
        feesSol: 0,
        rentRecoveredSol: 0,
        exitSol,
        realizedPnlSol,
        realizedPnlPct,
        maePct: pos.lowestPnlPct,
        mfePct: pos.peakPnlPct,
        holdMinutes: roundPct(holdMinutes),
        exitReason: params.reason,
        entryTxSig: null,
        exitTxSig: null,
        ataClosed: false,
        entrySnapshot: pos.entrySnapshot,
        openedAt: pos.openedAt,
        closedAt,
      };
      this.db.insertClosedTrade(closedTrade);

      if (isFullClose) {
        this.db.deletePosition(pos.id);
        this.recordClosedOutcomeStreak("paper", pos.id);
      } else {
        const remainingValueSol =
          params.fullPositionSellQuote && remainingBefore > 0n
            ? roundSol(
                Number(
                  (BigInt(params.fullPositionSellQuote.outAmount) *
                    remainingAfter) /
                    remainingBefore
                ) / LAMPORTS_PER_SOL
              )
            : roundSol(
                pos.currentValueSol *
                  (Number(remainingAfter) / Number(remainingBefore))
              );

        this.db.upsertPosition({
          ...pos,
          remainingTokenAmount: remainingAfter.toString(),
          currentValueSol: remainingValueSol,
          stopLossPct: params.nextStopLossPct,
          tp1Hit: true,
          trailingActive: params.nextTrailingActive,
          updatedAt: closedAt,
        });
      }

      this.refreshModeKillSwitch("paper");
      this.emitSse({
        type: "trade_closed",
        payload: closedTrade,
        timestamp: closedAt,
      });
      this.emitSse({
        type: "positions_update",
        payload: this.db.listPositions(),
        timestamp: closedAt,
      });
      this.broadcastSnapshot();
      this.notifyAsync({
        kind: "ORDER_EXECUTED",
        title: `Paper ${isFullClose ? "Exit" : "Partial TP1"} ${pos.symbol}`,
        lines: [
          `Alasan: ${params.reason}`,
          `PnL: ${realizedPnlSol >= 0 ? "+" : ""}${realizedPnlSol.toFixed(4)} SOL (${realizedPnlPct.toFixed(2)}%)`,
        ],
      });

      return { ok: true, positionId: pos.id };
    } finally {
      this.inflightPositionExits.delete(pos.id);
    }
  }

  private async executeLiveExit(params: {
    position: DexPosition;
    sellAmountRaw: string;
    isPartial: boolean;
    reason: string;
    nextStopLossPct: number;
    nextTrailingActive: boolean;
    isEmergency: boolean;
  }): Promise<DexActionResult> {
    let pos = params.position;
    if (this.inflightPositionExits.has(pos.id)) {
      return { ok: false, error: "Exit posisi Live sedang diproses." };
    }
    this.inflightPositionExits.add(pos.id);

    try {
      const config = this.db.getConfig();
      const settings = this.getSettings();

      if (
        !this.walletLoaded.configured ||
        !this.walletLoaded.keypair ||
        !this.walletLoaded.publicKey
      ) {
        return this.reportLiveExitBlocked(
          pos,
          "Burner wallet SOLANA_BOT_PRIVATE_KEY belum dikonfigurasi di .env.local."
        );
      }
      if (!settings.heliusRpcUrl) {
        return this.reportLiveExitBlocked(
          pos,
          "Helius RPC URL belum dikonfigurasi."
        );
      }

      const walletPubkey = this.walletLoaded.publicKey;
      const keypair = this.walletLoaded.keypair;

      // 0. Settle an earlier sell first: quoting a new one while it may still land could sell twice.
      if (pos.pendingTxSig || pos.status === "EXITING") {
        const pendingSig = pos.pendingTxSig ?? "";
        const outcome = await this.settlePendingExitTx(
          pos,
          settings.heliusRpcUrl,
          walletPubkey
        );
        if (outcome === "landed") {
          return { ok: true, positionId: pos.id, txSig: pendingSig };
        }
        if (outcome === "unknown") {
          return {
            ok: false,
            error: `Transaksi jual sebelumnya (${pendingSig.slice(0, 12)}...) masih menunggu konfirmasi on-chain; jual baru tidak dikirim agar tidak menjual dua kali. Coba lagi dalam ~2 menit.`,
          };
        }
        pos = this.db.getPosition(pos.id) ?? pos;
      }

      // 1. Pre-exit on-chain ATA reconciliation (prevent duplicate/phantom sells)
      let sellBig = BigInt(params.sellAmountRaw);
      try {
        const recList = await this.clients.reconcileLivePositionsOnChain({
          positions: [pos],
          rpcUrl: settings.heliusRpcUrl,
          walletPubkey,
          fetchImpl: this.fetchImpl,
        });
        const rec = recList[0];
        if (
          rec?.action === "MARK_EXTERNALLY_CLOSED" &&
          !this.isWithinExternalCloseGrace(pos)
        ) {
          await this.reconcileLivePositionsInternal(
            [pos],
            settings.heliusRpcUrl,
            walletPubkey
          );
          this.refreshModeKillSwitch("live");
          this.broadcastSnapshot();
          return { ok: true, positionId: pos.id };
        }
        if (rec?.action === "UPDATE_BALANCE" && rec.onChainAmountRaw) {
          pos = {
            ...pos,
            remainingTokenAmount: rec.onChainAmountRaw,
            ataAddress: rec.ataAddress ?? pos.ataAddress,
            tokenProgramId: rec.tokenProgramId ?? pos.tokenProgramId,
            updatedAt: this.nowIso(),
          };
          this.db.upsertPosition(pos);
          const onChainBig = BigInt(rec.onChainAmountRaw);
          if (sellBig > onChainBig) {
            sellBig = onChainBig;
          }
        } else if (rec?.ataAddress || rec?.tokenProgramId) {
          pos = {
            ...pos,
            ataAddress: rec.ataAddress ?? pos.ataAddress,
            tokenProgramId: rec.tokenProgramId ?? pos.tokenProgramId,
            updatedAt: this.nowIso(),
          };
          this.db.upsertPosition(pos);
        }
      } catch {
        // Proceed using stored SQLite balance if pre-exit RPC balance probe fails transiently
      }

      const remainingBefore = BigInt(pos.remainingTokenAmount);
      if (sellBig <= 0n || remainingBefore <= 0n) {
        return { ok: false, error: "Jumlah token Live untuk dijual bernilai 0." };
      }
      const actualSellBig =
        sellBig >= remainingBefore ? remainingBefore : sellBig;
      const isFullClose = !params.isPartial || actualSellBig === remainingBefore;

      // 2. Retry up to 3 times, escalating to emergencySlippageBps (default 500 bps) on retry/emergency
      let lastError = "Exit Live gagal.";
      let sawNoRoute = false;
      let uncertainTxSig: string | null = null;
      let landed: { txSig: string; quoteOutAmount: string } | null = null;

      for (let attempt = 1; attempt <= MAX_EXIT_RETRIES; attempt += 1) {
        const slippageBps =
          params.isEmergency || attempt > 1
            ? config.exit.emergencySlippageBps
            : config.exit.sellSlippageBps;

        try {
          const freshSellQuote = await this.clients.fetchJupiterQuote(
            {
              inputMint: pos.mint,
              outputMint: SOL_MINT,
              amount: actualSellBig.toString(),
              slippageBps,
              apiKey: settings.jupiterApiKey,
            },
            this.fetchImpl
          );

          const swapTx = await this.clients.fetchJupiterSwapTx(
            {
              quoteResponse: freshSellQuote,
              userPublicKey: walletPubkey,
              maxPriorityFeeLamports: config.exit.maxPriorityFeeLamports,
              apiKey: settings.jupiterApiKey,
            },
            this.fetchImpl
          );

          const signed = this.clients.signJupiterVersionedTransaction(
            swapTx.swapTransaction,
            keypair
          );

          // CRITICAL INVARIANT: Persist status = 'EXITING' + pendingTxSig BEFORE sendTransaction!
          pos = {
            ...pos,
            status: "EXITING",
            pendingTxSig: signed.signature,
            exitRetryCount: attempt,
            lastExitError: null,
            updatedAt: this.nowIso(),
          };
          this.db.upsertPosition(pos);

          let txSig = signed.signature;
          try {
            txSig = await this.clients.sendTransaction(
              settings.heliusRpcUrl,
              signed.signedBase64
            );
          } catch (sendErr) {
            if (sendErr instanceof RpcResponseError) throw sendErr;
            // Network/timeout: the RPC may still have forwarded it — resolve by signature.
          }

          if (txSig !== signed.signature) {
            pos = {
              ...pos,
              pendingTxSig: txSig,
              updatedAt: this.nowIso(),
            };
            this.db.upsertPosition(pos);
          }

          const confirmed = await this.confirmSignature(
            settings.heliusRpcUrl,
            txSig,
            swapTx.lastValidBlockHeight
          );
          if (!confirmed.ok) {
            if (confirmed.mayStillLand) {
              uncertainTxSig = txSig;
            }
            throw new Error(
              confirmed.error ?? "Transaksi Live exit tidak terkonfirmasi."
            );
          }

          landed = { txSig, quoteOutAmount: freshSellQuote.outAmount };
          break;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          if (isNoRouteError(err)) {
            sawNoRoute = true;
          }
          pos = {
            ...pos,
            exitRetryCount: attempt,
            lastExitError: lastError,
            pendingTxSig: uncertainTxSig,
            updatedAt: this.nowIso(),
          };
          this.db.upsertPosition(pos);
          if (uncertainTxSig) {
            // Re-sending could sell twice once the first tx lands: park for manual review.
            lastError = `${lastError} Penjualan mungkin tetap masuk — cek Solscan sebelum Coba Jual Lagi.`;
            break;
          }
        }
      }

      if (landed) {
        // Booked outside the retry catch: a confirmed signature must never lead to a second sell.
        const fill = await this.readConfirmedFill(
          settings.heliusRpcUrl,
          landed.txSig,
          walletPubkey,
          pos.mint
        );
        return await this.bookConfirmedLiveExit({
          pos,
          txSig: landed.txSig,
          soldRaw: actualSellBig,
          isFullClose,
          netSolDeltaSol:
            fill?.netSolDeltaSol ??
            Number(BigInt(landed.quoteOutAmount)) / LAMPORTS_PER_SOL,
          feeSol: fill?.feeSol ?? 0,
          postTokenAmountRaw:
            fill?.postTokenAmountRaw ??
            (isFullClose ? "0" : (remainingBefore - actualSellBig).toString()),
          reason: params.reason,
          nextStopLossPct: params.nextStopLossPct,
          nextTrailingActive: params.nextTrailingActive,
          rpcUrl: settings.heliusRpcUrl,
          walletPubkey,
        });
      }

      // 3 retries exhausted -> park into UNSELLABLE (no-route/zero-liq) or EXIT_FAILED
      const parkedStatus = sawNoRoute ? "UNSELLABLE" : "EXIT_FAILED";
      const parkedPos: DexPosition = {
        ...pos,
        status: parkedStatus,
        pendingTxSig: uncertainTxSig,
        exitRetryCount: MAX_EXIT_RETRIES,
        lastExitError: lastError,
        updatedAt: this.nowIso(),
      };
      this.db.upsertPosition(parkedPos);

      // Immediately reflect -100% unrealized loss in Live Kill-Switch!
      this.refreshModeKillSwitch("live");

      const alertMsg = `Exit Live ${pos.symbol} gagal 3x (${parkedStatus}): ${lastError}. ${
        sawNoRoute
          ? UNSELLABLE_RECHECK_NOTE
          : "Monitoring otomatis dihentikan untuk posisi ini — gunakan Coba Jual Lagi atau Tandai Rug (-100%)."
      }`;
      this.emitSse({
        type: "alert",
        payload: {
          level: "error",
          title: `Posisi ${parkedStatus}: ${pos.symbol}`,
          message: alertMsg,
        },
        timestamp: this.nowIso(),
      });
      this.emitSse({
        type: "positions_update",
        payload: this.db.listPositions(),
        timestamp: this.nowIso(),
      });
      this.broadcastSnapshot();
      this.notifyAsync({
        kind: "UNSELLABLE",
        title: `Posisi Live ${parkedStatus}: ${pos.symbol}`,
        lines: [
          `Mint: ${pos.mint}`,
          `Error terakhir: ${lastError}`,
          "Posisi diparkir (-100% dihitung ke Kill-Switch & masih memakai 1 slot sampai Retry Sell / Write-Off).",
        ],
      });

      return { ok: false, error: lastError };
    } finally {
      this.inflightPositionExits.delete(pos.id);
    }
  }

  /** Journals a confirmed live sell: full = delete the row (+ ATA rent), partial = reopen it with TP1 state. */
  private async bookConfirmedLiveExit(p: {
    pos: DexPosition;
    txSig: string;
    soldRaw: bigint;
    isFullClose: boolean;
    netSolDeltaSol: number;
    feeSol: number;
    postTokenAmountRaw: string;
    reason: string;
    nextStopLossPct: number;
    nextTrailingActive: boolean;
    rpcUrl: string;
    walletPubkey: string;
  }): Promise<DexActionResult> {
    const { pos, txSig, soldRaw, isFullClose, postTokenAmountRaw } = p;
    const remainingBefore = BigInt(pos.remainingTokenAmount);
    const netSolDeltaSol = roundSol(p.netSolDeltaSol);
    const feeSol = roundSol(p.feeSol);
    const grossExitSol = roundSol(Math.max(0, netSolDeltaSol + feeSol));
    const closedAt = this.nowIso();
    const holdMinutes = Math.max(
      0,
      (Date.parse(closedAt) - Date.parse(pos.openedAt)) / 60_000
    );

    const isFullySoldOnChain =
      isFullClose && BigInt(postTokenAmountRaw || "0") === 0n;

    // After confirmed 100% sell, auto-close empty ATA to reclaim ~0.00204 SOL rent
    let rentRecoveredSol = 0;
    let ataClosed = false;
    if (isFullySoldOnChain) {
      const closeRes = await this.tryAutoCloseEmptyAta(
        pos,
        p.rpcUrl,
        p.walletPubkey
      );
      rentRecoveredSol = closeRes.rentRecoveredSol;
      ataClosed = closeRes.ataClosed;
    }

    const exitSol = roundSol(netSolDeltaSol + rentRecoveredSol);
    const sliceEntrySol = computeRemainingEntrySol({
      entrySol: pos.entrySol,
      initialTokenAmount: pos.initialTokenAmount,
      remainingTokenAmount: soldRaw.toString(),
    });
    const realizedPnlSol = roundSol(exitSol - sliceEntrySol);
    const realizedPnlPct =
      sliceEntrySol > 0 ? roundPct((realizedPnlSol / sliceEntrySol) * 100) : 0;

    const closedTrade: DexClosedTrade = {
      id: crypto.randomUUID(),
      positionId: pos.id,
      mode: "live",
      mint: pos.mint,
      symbol: pos.symbol,
      name: pos.name,
      isPartialSlice: !isFullClose,
      soldTokenAmount: soldRaw.toString(),
      entrySol: sliceEntrySol,
      grossExitSol,
      feesSol: feeSol,
      rentRecoveredSol,
      exitSol,
      realizedPnlSol,
      realizedPnlPct,
      maePct: pos.lowestPnlPct,
      mfePct: pos.peakPnlPct,
      holdMinutes: roundPct(holdMinutes),
      exitReason: p.reason,
      entryTxSig: pos.entryTxSig,
      exitTxSig: txSig,
      ataClosed,
      entrySnapshot: pos.entrySnapshot,
      openedAt: pos.openedAt,
      closedAt,
    };

    this.db.insertClosedTrade(closedTrade);

    if (isFullClose) {
      this.db.deletePosition(pos.id);
      this.recordClosedOutcomeStreak("live", pos.id);
    } else {
      const remainingAfter =
        BigInt(postTokenAmountRaw) > 0n
          ? postTokenAmountRaw
          : (remainingBefore - soldRaw).toString();
      this.db.upsertPosition({
        ...pos,
        status: "OPEN",
        pendingTxSig: null,
        exitRetryCount: 0,
        lastExitError: null,
        remainingTokenAmount: remainingAfter,
        stopLossPct: p.nextStopLossPct,
        tp1Hit: true,
        trailingActive: p.nextTrailingActive,
        updatedAt: closedAt,
      });
    }

    try {
      this.cachedWalletBalanceSol = await this.clients.getWalletSolBalance(
        p.rpcUrl,
        p.walletPubkey
      );
    } catch {
      // Non-fatal
    }

    this.refreshModeKillSwitch("live");
    this.emitSse({
      type: "trade_closed",
      payload: closedTrade,
      timestamp: closedAt,
    });
    this.emitSse({
      type: "positions_update",
      payload: this.db.listPositions(),
      timestamp: closedAt,
    });
    this.broadcastSnapshot();
    this.notifyAsync({
      kind: "ORDER_EXECUTED",
      title: `Live ${isFullClose ? "Exit" : "Partial TP1"} ${pos.symbol}`,
      lines: [
        `Alasan: ${p.reason}`,
        `Net PnL: ${realizedPnlSol >= 0 ? "+" : ""}${realizedPnlSol.toFixed(4)} SOL (${realizedPnlPct.toFixed(2)}%)`,
        ...(ataClosed
          ? [`ATA ditutup · Rent kembali +${rentRecoveredSol.toFixed(5)} SOL`]
          : []),
        `Tx: ${txSig}`,
      ],
    });

    return { ok: true, positionId: pos.id, txSig };
  }

  /** Config gap blocks a live exit: keep the row sellable, record the error, alert at most every 5 min per position. */
  private reportLiveExitBlocked(pos: DexPosition, error: string): DexActionResult {
    if (pos.lastExitError !== error) {
      // updatedAt is kept on purpose: it dates any pendingTxSig on the row.
      this.db.upsertPosition({ ...pos, lastExitError: error });
    }
    const nowMs = this.now();
    const lastAlertMs = this.exitBlockedAlertAt.get(pos.id);
    if (
      lastAlertMs === undefined ||
      nowMs - lastAlertMs >= EXIT_BLOCKED_ALERT_INTERVAL_MS
    ) {
      this.exitBlockedAlertAt.set(pos.id, nowMs);
      const title = `Exit Live ${pos.symbol} tertahan`;
      this.emitSse({
        type: "alert",
        payload: {
          level: "error",
          title,
          message: `${error} TP/SL posisi ini tidak bisa dieksekusi sampai konfigurasi diperbaiki; posisi tetap OPEN.`,
        },
        timestamp: this.nowIso(),
      });
      this.notifyAsync({
        kind: "UNSELLABLE",
        title,
        lines: [
          `Mint: ${pos.mint}`,
          `Error: ${error}`,
          "Posisi tetap OPEN; perbaiki konfigurasi agar exit bisa berjalan.",
        ],
      });
    }
    return { ok: false, error };
  }

  private isWithinExternalCloseGrace(pos: DexPosition): boolean {
    // NaN openedAt stays inside the grace (fail-safe: never write off on a bad timestamp).
    return !(this.now() - Date.parse(pos.openedAt) >= EXTERNAL_CLOSE_GRACE_MS);
  }

  private async tryAutoCloseEmptyAta(
    pos: DexPosition,
    rpcUrl: string,
    walletPubkey: string
  ): Promise<{ ataClosed: boolean; rentRecoveredSol: number }> {
    if (!pos.ataAddress || !this.walletLoaded.keypair) {
      return { ataClosed: false, rentRecoveredSol: 0 };
    }

    try {
      let amountRaw = "0";
      let tokenProgramId = pos.tokenProgramId;
      let extensions: AtaExtensionEntry[] | undefined =
        pos.entrySnapshot?.safety?.helius?.extensions;

      try {
        const onChainInfo = await this.clients.getTokenAccountInfo(
          rpcUrl,
          pos.ataAddress
        );
        if (onChainInfo) {
          amountRaw = onChainInfo.amountRaw;
          tokenProgramId = onChainInfo.tokenProgramId;
          extensions = onChainInfo.extensions;
        }
      } catch {
        // Fallback to post-swap confirmed 0 balance
      }

      if (
        !canSafelyCloseAta({
          mint: pos.mint,
          amountRaw,
          tokenProgramId,
          extensions,
        })
      ) {
        return { ataClosed: false, rentRecoveredSol: 0 };
      }

      const { blockhash, lastValidBlockHeight } =
        await this.clients.getLatestBlockhash(rpcUrl);
      const signedClose = this.clients.buildSignedCloseAtaTransaction({
        ataAddress: pos.ataAddress,
        ownerKeypair: this.walletLoaded.keypair,
        tokenProgramId,
        recentBlockhash: blockhash,
      });
      const closeSig = await this.clients.sendTransaction(
        rpcUrl,
        signedClose.signedBase64
      );
      const confirmed = await this.confirmSignature(
        rpcUrl,
        closeSig,
        lastValidBlockHeight
      );
      if (!confirmed.ok) {
        return { ataClosed: false, rentRecoveredSol: 0 };
      }

      let rentRecoveredSol = FALLBACK_ATA_RENT_SOL;
      try {
        const closeTx = await this.clients.getTransaction(rpcUrl, closeSig);
        if (closeTx) {
          const parsed = this.clients.parseConfirmedSwapBalances(
            closeTx,
            walletPubkey,
            pos.mint
          );
          if (parsed.netSolDeltaSol > 0) {
            rentRecoveredSol = roundSol(parsed.netSolDeltaSol);
          }
        }
      } catch {
        // Keep standard ~0.00204 SOL rent fallback
      }

      return { ataClosed: true, rentRecoveredSol };
    } catch {
      return { ataClosed: false, rentRecoveredSol: 0 };
    }
  }

  /** Call after journaling a position's final slice: its outcome is the net of all slices (TP1 + runner). */
  private recordClosedOutcomeStreak(mode: DexMode, positionId: string): void {
    const state = this.db.getModeState(mode, this.todayKey());
    const netPnlSol = roundSol(this.db.sumRealizedPnlSolForPosition(positionId));
    const nextLosses = netPnlSol < 0 ? state.consecutiveLosses + 1 : 0;
    this.db.saveModeState({
      ...state,
      consecutiveLosses: nextLosses,
      updatedAt: this.nowIso(),
    });
  }

  private refreshModeKillSwitch(mode: DexMode): boolean {
    const config = this.db.getConfig();
    const dayKey = this.todayKey();
    const state = this.db.getModeState(mode, dayKey);
    const closedTrades = listTodayClosedTrades(
      this.db,
      this.now(),
      mode,
      state.killSwitchResetAt
    );
    const positions = this.db.listPositions({ mode });

    const pnl = computeModeDailyPnlSol({
      mode,
      dayKey,
      closedTradesToday: closedTrades,
      openAndParkedPositions: positions,
    });

    const ks = evaluateKillSwitch({
      mode,
      state,
      risk: config.risk,
      totalDailyPnlSol: pnl.totalDailyPnlSol,
    });

    if (ks.triggered && !state.killSwitchActive) {
      this.db.saveModeState({
        ...state,
        killSwitchActive: true,
        killSwitchReason: ks.reason,
        updatedAt: this.nowIso(),
      });
      this.emitSse({
        type: "alert",
        payload: {
          level: "error",
          title: `Kill-Switch ${mode.toUpperCase()} Aktif`,
          message: ks.reason ?? "Batas rugi harian tercapai.",
        },
        timestamp: this.nowIso(),
      });
      this.notifyAsync({
        kind: "KILL_SWITCH",
        title: `Kill-Switch ${mode.toUpperCase()} Terpicu`,
        lines: [
          ks.reason ?? "Batas rugi harian tercapai.",
          `Daily PnL: ${pnl.totalDailyPnlSol.toFixed(4)} SOL`,
          "Entry baru dihentikan; PositionMonitor TP/SL tetap aktif 24/7.",
        ],
      });
      return true;
    }

    return false;
  }

  // ===========================================================================
  // Manual Position Actions, Config & Self-Learning Controls
  // ===========================================================================

  panicSellPosition(positionId: string): Promise<DexActionResult> {
    if (this.shutdownCalled) {
      return Promise.resolve({ ok: false, error: SHUTTING_DOWN_ERROR });
    }
    return this.track(this.panicSellPositionInternal(positionId));
  }

  private async panicSellPositionInternal(
    positionId: string
  ): Promise<DexActionResult> {
    const pos = this.db.getPosition(positionId);
    if (!pos) {
      return { ok: false, error: "Posisi tidak ditemukan." };
    }
    if (pos.mode === "paper") {
      return this.executePaperExit({
        position: pos,
        sellAmountRaw: pos.remainingTokenAmount,
        isPartial: false,
        reason: "Manual Panic Sell",
        nextStopLossPct: pos.stopLossPct,
        nextTrailingActive: pos.trailingActive,
        fullPositionSellQuote: null,
      });
    }
    return this.executeLiveExit({
      position: pos,
      sellAmountRaw: pos.remainingTokenAmount,
      isPartial: false,
      reason: "Manual Panic Sell",
      nextStopLossPct: pos.stopLossPct,
      nextTrailingActive: pos.trailingActive,
      isEmergency: true,
    });
  }

  retryFailedSell(positionId: string): Promise<DexActionResult> {
    if (this.shutdownCalled) {
      return Promise.resolve({ ok: false, error: SHUTTING_DOWN_ERROR });
    }
    return this.track(this.retryFailedSellInternal(positionId));
  }

  private async retryFailedSellInternal(
    positionId: string
  ): Promise<DexActionResult> {
    const pos = this.db.getPosition(positionId);
    if (!pos) {
      return { ok: false, error: "Posisi tidak ditemukan." };
    }
    // Check in-flight BEFORE resetting the retry counter so a running exit's state is never clobbered.
    if (this.inflightPositionExits.has(pos.id)) {
      return { ok: false, error: "Exit posisi sedang diproses." };
    }
    if (!PARKED_EXIT_STATUSES.has(pos.status)) {
      return {
        ok: false,
        error: `Coba Jual Lagi hanya untuk posisi EXIT_FAILED/UNSELLABLE (status saat ini: ${pos.status}).`,
      };
    }
    // updatedAt is kept: it dates a pendingTxSig that settlePendingExitTx must still be able to age out.
    const resetPos: DexPosition = {
      ...pos,
      exitRetryCount: 0,
      lastExitError: null,
    };
    this.db.upsertPosition(resetPos);

    if (resetPos.mode === "paper") {
      return this.executePaperExit({
        position: resetPos,
        sellAmountRaw: resetPos.remainingTokenAmount,
        isPartial: false,
        reason: "Manual Retry Sell",
        nextStopLossPct: resetPos.stopLossPct,
        nextTrailingActive: resetPos.trailingActive,
        fullPositionSellQuote: null,
      });
    }

    return this.executeLiveExit({
      position: resetPos,
      sellAmountRaw: resetPos.remainingTokenAmount,
      isPartial: false,
      reason: "Manual Retry Sell",
      nextStopLossPct: resetPos.stopLossPct,
      nextTrailingActive: resetPos.trailingActive,
      isEmergency: true,
    });
  }

  writeOffRugPosition(positionId: string): DexActionResult {
    const pos = this.db.getPosition(positionId);
    if (!pos) {
      return { ok: false, error: "Posisi tidak ditemukan." };
    }
    if (this.inflightPositionExits.has(pos.id)) {
      return { ok: false, error: "Exit posisi sedang diproses." };
    }
    if (!PARKED_EXIT_STATUSES.has(pos.status)) {
      return {
        ok: false,
        error: `Tandai Rug hanya untuk posisi EXIT_FAILED/UNSELLABLE (status saat ini: ${pos.status}). Gunakan Panic Sell untuk posisi aktif.`,
      };
    }
    // A -100% write-off would hide the proceeds of a sell that may still land.
    if (pos.mode === "live" && pos.pendingTxSig) {
      return {
        ok: false,
        error:
          "Transaksi jual sebelumnya belum terselesaikan; bot menyelesaikannya otomatis. Coba lagi dalam ~2-3 menit.",
      };
    }

    const remainingEntrySol = computeRemainingEntrySol(pos);
    const closedAt = this.nowIso();
    const holdMinutes = Math.max(
      0,
      (Date.parse(closedAt) - Date.parse(pos.openedAt)) / 60_000
    );

    const closedTrade: DexClosedTrade = {
      id: crypto.randomUUID(),
      positionId: pos.id,
      mode: pos.mode,
      mint: pos.mint,
      symbol: pos.symbol,
      name: pos.name,
      isPartialSlice: false,
      soldTokenAmount: pos.remainingTokenAmount,
      entrySol: remainingEntrySol,
      grossExitSol: 0,
      feesSol: 0,
      rentRecoveredSol: 0,
      exitSol: 0,
      realizedPnlSol: roundSol(-remainingEntrySol),
      realizedPnlPct: -100,
      maePct: -100,
      mfePct: pos.peakPnlPct,
      holdMinutes: roundPct(holdMinutes),
      exitReason: "Manual Rug Write-Off (-100%)",
      entryTxSig: pos.entryTxSig,
      exitTxSig: null,
      ataClosed: false,
      entrySnapshot: pos.entrySnapshot,
      openedAt: pos.openedAt,
      closedAt,
    };

    this.db.insertClosedTrade(closedTrade);
    this.db.deletePosition(pos.id);
    this.recordClosedOutcomeStreak(pos.mode, pos.id);
    this.refreshModeKillSwitch(pos.mode);

    this.emitSse({
      type: "trade_closed",
      payload: closedTrade,
      timestamp: closedAt,
    });
    this.emitSse({
      type: "positions_update",
      payload: this.db.listPositions(),
      timestamp: closedAt,
    });
    this.broadcastSnapshot();
    return { ok: true, positionId: pos.id };
  }

  reclaimEmptyAtas(): Promise<{
    ok: boolean;
    closedCount: number;
    reclaimedSol: number;
    error?: string;
  }> {
    if (this.shutdownCalled) {
      return Promise.resolve({
        ok: false,
        closedCount: 0,
        reclaimedSol: 0,
        error: SHUTTING_DOWN_ERROR,
      });
    }
    return this.track(this.reclaimEmptyAtasInternal());
  }

  private async reclaimEmptyAtasInternal(): Promise<{
    ok: boolean;
    closedCount: number;
    reclaimedSol: number;
    error?: string;
  }> {
    const settings = this.getSettings();
    if (
      !this.walletLoaded.configured ||
      !this.walletLoaded.keypair ||
      !this.walletLoaded.publicKey
    ) {
      return {
        ok: false,
        closedCount: 0,
        reclaimedSol: 0,
        error:
          "Burner wallet SOLANA_BOT_PRIVATE_KEY belum dikonfigurasi di .env.local.",
      };
    }
    if (!settings.heliusRpcUrl) {
      return {
        ok: false,
        closedCount: 0,
        reclaimedSol: 0,
        error: "Helius RPC URL belum dikonfigurasi.",
      };
    }

    try {
      const walletPubkey = this.walletLoaded.publicKey;
      const keypair = this.walletLoaded.keypair;
      const closable = await this.clients.fetchWalletEmptyClosableAtas({
        rpcUrl: settings.heliusRpcUrl,
        walletPubkey,
        fetchImpl: this.fetchImpl,
      });

      let closedCount = 0;
      let reclaimedSol = 0;

      for (const ata of closable) {
        try {
          const { blockhash, lastValidBlockHeight } =
            await this.clients.getLatestBlockhash(settings.heliusRpcUrl);
          const signed = this.clients.buildSignedCloseAtaTransaction({
            ataAddress: ata.ataAddress,
            ownerKeypair: keypair,
            tokenProgramId: ata.tokenProgramId,
            recentBlockhash: blockhash,
          });
          const sig = await this.clients.sendTransaction(
            settings.heliusRpcUrl,
            signed.signedBase64
          );
          const conf = await this.confirmSignature(
            settings.heliusRpcUrl,
            sig,
            lastValidBlockHeight
          );
          if (!conf.ok) continue;

          let deltaSol = FALLBACK_ATA_RENT_SOL;
          try {
            const tx = await this.clients.getTransaction(
              settings.heliusRpcUrl,
              sig
            );
            if (tx) {
              const parsed = this.clients.parseConfirmedSwapBalances(
                tx,
                walletPubkey,
                ata.mint
              );
              if (parsed.netSolDeltaSol > 0) {
                deltaSol = parsed.netSolDeltaSol;
              }
            }
          } catch {
            // Keep fallback
          }

          closedCount += 1;
          reclaimedSol = roundSol(reclaimedSol + deltaSol);
        } catch {
          // Continue sweeping remaining ATAs
        }
      }

      if (closedCount > 0) {
        try {
          this.cachedWalletBalanceSol = await this.clients.getWalletSolBalance(
            settings.heliusRpcUrl,
            walletPubkey
          );
        } catch {
          // Non-fatal
        }
        this.broadcastSnapshot();
      }

      return { ok: true, closedCount, reclaimedSol };
    } catch (err) {
      return {
        ok: false,
        closedCount: 0,
        reclaimedSol: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  setMode(mode: DexMode): DexActionResult {
    if (mode !== "paper" && mode !== "live") {
      return { ok: false, error: 'Mode tidak valid. Pilih "paper" atau "live".' };
    }
    const cfg = this.db.getConfig();
    // Switching mode NEVER suspends PositionMonitor protection on open positions.
    // Any real switch disarms Full-Auto: it can only be armed after entering LIVE.
    this.db.saveConfig({
      ...cfg,
      mode,
      liveAutoBuy: mode === cfg.mode ? cfg.liveAutoBuy : false,
    });
    this.broadcastSnapshot();
    return { ok: true };
  }

  setLiveAutoBuy(enabled: boolean): DexActionResult {
    const cfg = this.db.getConfig();
    this.db.saveConfig({ ...cfg, liveAutoBuy: Boolean(enabled) });
    this.broadcastSnapshot();
    return { ok: true };
  }

  updateConfig(patch: DexConfigPatch): DexActionResult {
    const { config, clampedFields } = applyDexConfigPatchToDb(this.db, patch);
    this.triggerManager.updateConfig(config.trigger);
    this.broadcastSnapshot();
    return { ok: true, clampedFields };
  }

  applyPreset(presetId: Exclude<DexPresetId, "custom">): DexActionResult {
    const res = applyDexPresetToDb(this.db, presetId);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    this.broadcastSnapshot();
    return { ok: true };
  }

  resetKillSwitch(mode?: DexMode): DexActionResult {
    const targetMode = mode ?? this.db.getConfig().mode;
    const state = this.db.getModeState(targetMode, this.todayKey());
    const nowIso = this.nowIso();
    this.db.saveModeState({
      ...state,
      killSwitchActive: false,
      killSwitchReason: null,
      killSwitchResetAt: nowIso,
      consecutiveLosses: 0,
      updatedAt: nowIso,
    });
    this.broadcastSnapshot();
    return { ok: true };
  }

  resetPaperWallet(initialBalanceSol?: number): DexActionResult {
    const res = resetPaperWalletInDb(this.db, {
      todayKey: this.todayKey(),
      nowIso: this.nowIso(),
      initialBalanceSol,
    });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    this.broadcastSnapshot();
    return { ok: true };
  }

  runLearningAnalysis(
    modeFilter: "paper" | "live" | "all" = "all"
  ): Promise<DexActionResult> {
    if (this.shutdownCalled) {
      return Promise.resolve({ ok: false, error: SHUTTING_DOWN_ERROR });
    }
    return this.track(this.runLearningAnalysisInternal(modeFilter));
  }

  private async runLearningAnalysisInternal(
    modeFilter: "paper" | "live" | "all"
  ): Promise<DexActionResult> {
    const res = await generateLearningProposal({
      db: this.db,
      modeFilter,
      settingsFilePath: this.settingsFilePath,
      fetchImpl: this.fetchImpl,
    });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    this.broadcastSnapshot();
    return {
      ok: true,
      proposal: res.proposal,
      smallSampleWarning: res.smallSampleWarning,
    };
  }

  applyLearningProposal(proposalId: string): DexActionResult {
    const res = applyLearningProposalFn(this.db, proposalId);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    this.triggerManager.updateConfig(res.config.trigger);
    this.broadcastSnapshot();
    return { ok: true, versionId: res.versionId };
  }

  dismissLearningProposal(proposalId: string): DexActionResult {
    const res = dismissLearningProposalFn(this.db, proposalId);
    if (res.ok) this.broadcastSnapshot();
    return res;
  }

  rollbackFilterVersion(versionId: string): DexActionResult {
    const res = rollbackFilterVersionFn(this.db, versionId);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    this.triggerManager.updateConfig(res.config.trigger);
    this.broadcastSnapshot();
    return { ok: true };
  }

  toggleLesson(lessonId: string, enabled: boolean): DexActionResult {
    const res = setLessonEnabledFn(this.db, lessonId, Boolean(enabled));
    if (res.ok) this.broadcastSnapshot();
    return res;
  }

  deleteLesson(lessonId: string): DexActionResult {
    const res = deleteLessonFn(this.db, lessonId);
    if (res.ok) this.broadcastSnapshot();
    return res;
  }

  // ===========================================================================
  // Dashboard Snapshot (Public — NEVER exposes SOLANA_BOT_PRIVATE_KEY)
  // ===========================================================================

  getSnapshot(): DexDashboardSnapshot {
    return buildDexSnapshotFromDb(this.db, {
      workerOnline: true,
      scannerRunning: this.scannerRunning,
      positionMonitorActive: this.positionMonitorActive,
      heliusWsConnected: this.triggerManager.isHeliusWsConnected(),
      solUsdPrice: this.cachedSolUsdPrice,
      walletStatus: {
        configured: this.walletLoaded.configured,
        publicKey: this.walletLoaded.publicKey,
        balanceSol: this.cachedWalletBalanceSol,
        ...(this.walletLoaded.error ? { error: this.walletLoaded.error } : {}),
      },
      nowMs: this.now(),
    });
  }
}

export { isRecord };
