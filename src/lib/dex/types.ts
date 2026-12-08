export type DexMode = "paper" | "live";

export type DexPresetId = "conservative" | "balanced" | "aggressive" | "custom";

export type DexHeliusProgramId = "raydium" | "pumpswap" | "meteora";

export type DexScanSource =
  | "dexscreener_profile"
  | "dexscreener_boost"
  | "helius_ws";

export type DexScanStage =
  | "FILTER_REJECTED"
  | "SAFETY_REJECTED"
  | "LLM_REJECTED"
  | "PENDING_APPROVAL"
  | "EXECUTED"
  | "SKIPPED_RISK";

export type DexPositionStatus =
  | "OPEN"
  | "EXITING"
  | "EXIT_FAILED"
  | "UNSELLABLE";

export type DexPendingApprovalStatus =
  | "PENDING"
  | "APPROVING"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "FAILED";

export interface DexFilterConfig {
  minLiquidityUsd: number;
  minVolume5mUsd: number;
  minVolume1hUsd: number;
  minVolume24hUsd: number;
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  minTokenAgeMinutes: number;
  maxTokenAgeMinutes: number;
  minTxns5m: number;
  /** Fraction in [0, 1], e.g. 0.55 means 55% buys / (buys + sells). */
  minBuyRatio5m: number;
  maxPriceChange5mPct: number;
  maxPriceChange1hPct: number;
  minLiquidityToMcapRatioPct: number;
  maxTop10HolderPct: number;
  maxDevHolderPct: number;
  maxBundlerHolderPct: number;
  maxTransferFeePct: number;
  maxRoundTripLossPct: number;
  maxPriceImpactPct: number;
}

export interface DexExitConfig {
  /** Negative percentage, e.g. -15 means -15% hard stop-loss. */
  stopLossPct: number;
  /** Positive percentage used when partialTpEnabled is false. */
  takeProfitPct: number;
  partialTpEnabled: boolean;
  tp1Pct: number;
  /** Percentage of remaining raw tokens to sell at TP1 (e.g. 50). */
  partialTpSellPct: number;
  /** Stop-loss floor after TP1 to cover fees (e.g. +2%). */
  breakevenOffsetPct: number;
  trailingStopEnabled: boolean;
  /** Drawdown percentage from peak PnL that triggers trailing exit. */
  trailingStopPct: number;
  /** PnL percentage that arms trailing stop if not already armed by TP1. */
  trailingArmPct: number;
  timeStopEnabled: boolean;
  maxHoldMinutes: number;
  /** Minimum PnL % required before maxHoldMinutes to avoid time-stop exit. */
  timeStopMinPnlPct: number;
  monitorIntervalSec: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  emergencySlippageBps: number;
  maxPriorityFeeLamports: number;
}

export interface DexRiskConfig {
  paperTradeSizeSol: number;
  liveTradeSizeSol: number;
  liveGasReserveSol: number;
  maxConcurrentPositions: number;
  /** Positive percentage threshold (e.g. 5 means -5% of start-of-day Paper equity). */
  paperMaxDailyLossPct: number;
  /** Positive SOL loss cap (e.g. 0.15 means -0.15 SOL net wallet delta). */
  liveMaxDailyLossSol: number;
  maxConsecutiveLosses: number;
  tokenCooldownMinutes: number;
  approvalTtlSec: number;
  maxApproveDriftPct: number;
}

export interface DexLlmGateConfig {
  mode: "off" | "advisory" | "veto";
  timeoutMs: number;
  blockOnCaution: boolean;
  failClosedPaper: boolean;
}

export interface DexTriggerConfig {
  dexScreenerPollSec: number;
  mintDedupeMinutes: number;
  heliusWsEnabled: boolean;
  heliusPrograms: DexHeliusProgramId[];
}

export interface DexConfig {
  mode: DexMode;
  /** Always reset to false on worker boot for safety. */
  liveAutoBuy: boolean;
  strictMobulaInPaper: boolean;
  activePresetId: DexPresetId;
  filter: DexFilterConfig;
  exit: DexExitConfig;
  risk: DexRiskConfig;
  llmGate: DexLlmGateConfig;
  trigger: DexTriggerConfig;
  paperInitialBalanceSol: number;
  paperBalanceSol: number;
  updatedAt: string;
}

export interface DexModeState {
  mode: DexMode;
  killSwitchActive: boolean;
  killSwitchReason: string | null;
  /** ISO timestamp of the latest manual kill-switch or paper-wallet reset; trades at/before this are excluded from today's kill-switch PnL. */
  killSwitchResetAt?: string | null;
  /** Local calendar day key in YYYY-MM-DD format. */
  dayKey: string;
  startOfDayEquitySol: number;
  consecutiveLosses: number;
  updatedAt: string;
}

export interface DexPairSnapshot {
  mint: string;
  symbol: string;
  name: string;
  pairAddress: string;
  dexId: string;
  url?: string;
  priceUsd: number;
  /** Price in units of the pair's quote token (SOL only when quoteTokenAddress is the WSOL mint). */
  priceNative?: number;
  quoteTokenAddress?: string;
  liquidityUsd: number;
  volume5mUsd: number;
  volume1hUsd: number;
  volume24hUsd: number;
  fdvUsd: number;
  marketCapUsd: number;
  buys5m: number;
  sells5m: number;
  buys1h: number;
  sells1h: number;
  priceChange5mPct: number;
  priceChange1hPct: number;
  priceChange24hPct?: number;
  pairCreatedAtMs: number | null;
  hasSocials: boolean;
  source?: DexScanSource;
  fetchedAt: string;
}

export interface HeliusOnChainCheckResult {
  mint: string;
  tokenProgramId: string;
  isToken2022: boolean;
  decimals: number;
  /** Decimal integer string safe for BigInt parsing. */
  supplyRaw: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  extensions: string[];
  hasPermanentDelegate: boolean;
  isNonTransferable: boolean;
  hasTransferHook: boolean;
  transferFeePct: number;
  top10RawPct: number;
  top10ExLpPct: number;
  excludedLpVaultCount: number;
  largestHolderPct: number;
}

export interface MobulaSecurityResult {
  available: boolean;
  reason?: string;
  isHoneypot: boolean | null;
  devHoldingsPct: number | null;
  insidersHoldingsPct: number | null;
  bundlersHoldingsPct: number | null;
  snipersHoldingsPct: number | null;
  top10HoldingsPct: number | null;
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  lpLockedPct: number | null;
  holdersCount: number | null;
}

export interface JupiterQuoteResponse {
  inputMint: string;
  /** Decimal integer string (raw atomic units / lamports) safe for BigInt. */
  inAmount: string;
  outputMint: string;
  /** Decimal integer string (raw atomic units / lamports) safe for BigInt. */
  outAmount: string;
  /** Decimal integer string safe for BigInt. */
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  /** Numeric string returned by Jupiter (e.g. "0.0042"). */
  priceImpactPct: string;
  routePlan: Array<Record<string, unknown>>;
  contextSlot?: number;
  timeTaken?: number;
  [key: string]: unknown;
}

export interface DexSafetyReport {
  passed: boolean;
  corePassed: boolean;
  failedReasons: string[];
  warnings: string[];
  helius: HeliusOnChainCheckResult | null;
  mobula: MobulaSecurityResult | null;
  /** Decimal integer string (lamports) safe for BigInt. */
  buyInLamports: string;
  /** Decimal integer string (raw token units) safe for BigInt. */
  buyOutAmountRaw: string | null;
  /** Decimal integer string (lamports) safe for BigInt. */
  sellOutLamports: string | null;
  roundTripLossPct: number | null;
  buyPriceImpactPct: number | null;
  sellPriceImpactPct: number | null;
  checkedAt: string;
}

export interface DexLlmVerdict {
  verdict: "PASS" | "CAUTION" | "REJECT";
  confidence: number;
  riskFlags: string[];
  summaryId: string;
  model?: string;
  latencyMs?: number;
  evaluatedAt: string;
}

export interface DexEntrySnapshot {
  metrics: DexPairSnapshot;
  safety: DexSafetyReport;
  llm: DexLlmVerdict | null;
}

export interface DexScanEvent {
  id: string;
  mint: string;
  symbol: string;
  name: string;
  source: DexScanSource;
  stage: DexScanStage;
  mode: DexMode;
  reasons: string[];
  metrics: DexPairSnapshot | null;
  safety: DexSafetyReport | null;
  llm: DexLlmVerdict | null;
  createdAt: string;
}

export interface DexPendingApproval {
  id: string;
  mint: string;
  symbol: string;
  name: string;
  pairAddress: string;
  tradeSizeSol: number;
  quote: JupiterQuoteResponse;
  metrics: DexPairSnapshot;
  safety: DexSafetyReport;
  llm: DexLlmVerdict | null;
  status: DexPendingApprovalStatus;
  note?: string | null;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface DexPosition {
  id: string;
  mode: DexMode;
  status: DexPositionStatus;
  mint: string;
  symbol: string;
  name: string;
  pairAddress: string;
  decimals: number;
  tokenProgramId: string;
  ataAddress: string | null;
  entryPriceUsd: number;
  entrySol: number;
  entryFeesSol: number;
  /** Decimal integer string (raw atomic SPL units) safe for BigInt. */
  initialTokenAmount: string;
  /** Decimal integer string (raw atomic SPL units) safe for BigInt. */
  remainingTokenAmount: string;
  currentValueSol: number;
  unrealizedPnlPct: number;
  peakPnlPct: number;
  lowestPnlPct: number;
  stopLossPct: number;
  tp1Hit: boolean;
  trailingActive: boolean;
  entryTxSig: string | null;
  pendingTxSig: string | null;
  exitRetryCount: number;
  lastExitError: string | null;
  entrySnapshot: DexEntrySnapshot;
  openedAt: string;
  updatedAt: string;
}

export interface DexClosedTrade {
  id: string;
  positionId: string;
  mode: DexMode;
  mint: string;
  symbol: string;
  name?: string;
  isPartialSlice?: boolean;
  /** Decimal integer string (raw atomic SPL units) safe for BigInt. */
  soldTokenAmount?: string;
  entrySol: number;
  grossExitSol: number;
  feesSol: number;
  rentRecoveredSol: number;
  exitSol: number;
  realizedPnlSol: number;
  realizedPnlPct: number;
  maePct: number;
  mfePct: number;
  holdMinutes: number;
  exitReason: string;
  entryTxSig: string | null;
  exitTxSig: string | null;
  ataClosed: boolean;
  entrySnapshot: DexEntrySnapshot | null;
  openedAt: string;
  closedAt: string;
}

export interface DexFilterVersion {
  id: string;
  label: string;
  source: "preset" | "manual" | "ai_proposal" | "rollback";
  filter: DexFilterConfig;
  exitConfig: DexExitConfig;
  note: string;
  createdAt: string;
}

export interface DexLearningProposal {
  id: string;
  modeFilter: "paper" | "live" | "all";
  sampleSize: number;
  stats: Record<string, unknown>;
  diagnosisId: string;
  proposedFilterDiff: Partial<DexFilterConfig>;
  clampedFields?: string[];
  proposedLessons: string[];
  status: "PENDING" | "APPLIED" | "DISMISSED";
  appliedVersionId: string | null;
  createdAt: string;
}

export interface DexLessonMemory {
  id: string;
  ruleText: string;
  sourceProposalId: string | null;
  enabled: boolean;
  createdAt: string;
}

export interface DexSettingsPublic {
  hasHeliusApiKey: boolean;
  heliusApiKeyMasked: string;
  heliusRpcUrlCustom: string;
  hasMobulaApiKey: boolean;
  mobulaApiKeyMasked: string;
  hasJupiterApiKey: boolean;
  jupiterApiKeyMasked: string;
  hasTelegramBotToken: boolean;
  telegramBotTokenMasked: string;
  telegramChatId: string;
  hasDiscordWebhook: boolean;
  discordWebhookUrlMasked: string;
}

export interface DexSettingsUpdateInput {
  heliusApiKey?: string;
  clearHeliusApiKey?: boolean;
  heliusRpcUrl?: string;
  clearHeliusRpcUrl?: boolean;
  mobulaApiKey?: string;
  clearMobulaApiKey?: boolean;
  jupiterApiKey?: string;
  clearJupiterApiKey?: boolean;
  telegramBotToken?: string;
  clearTelegramBotToken?: boolean;
  telegramChatId?: string;
  discordWebhookUrl?: string;
  clearDiscordWebhookUrl?: boolean;
}

export interface DexResolvedSettings {
  heliusApiKey: string;
  heliusRpcUrl: string;
  heliusWsUrl: string;
  mobulaApiKey: string;
  jupiterApiKey: string;
  telegramBotToken: string;
  telegramChatId: string;
  discordWebhookUrl: string;
}

export interface DexWalletPublicStatus {
  configured: boolean;
  publicKey: string | null;
  balanceSol: number | null;
  error?: string;
}

export interface DexModeDailyPnl {
  realizedSol: number;
  unrealizedSol: number;
  totalDailyPnlSol: number;
}

export interface DexDashboardSnapshot {
  workerOnline: boolean;
  scannerRunning: boolean;
  positionMonitorActive: boolean;
  heliusWsConnected: boolean;
  solUsdPrice: number | null;
  config: DexConfig;
  modeStates: {
    paper: DexModeState;
    live: DexModeState;
  };
  dailyPnl: {
    paper: DexModeDailyPnl;
    live: DexModeDailyPnl;
  };
  walletStatus: DexWalletPublicStatus;
  positions: DexPosition[];
  pendingApprovals: DexPendingApproval[];
  /** FAILED live buys that may have landed without a tracked position (no SL/TP), last 7 days. */
  untrackedLiveBuys: DexPendingApproval[];
  recentScanEvents: DexScanEvent[];
  closedTrades: DexClosedTrade[];
  filterVersions: DexFilterVersion[];
  learningProposals: DexLearningProposal[];
  lessons: DexLessonMemory[];
  updatedAt: string;
}

export type DexSseMessage =
  | { type: "snapshot"; payload: DexDashboardSnapshot; timestamp: string }
  | { type: "scan_event"; payload: DexScanEvent; timestamp: string }
  | { type: "pending_approval"; payload: DexPendingApproval; timestamp: string }
  | { type: "positions_update"; payload: DexPosition[]; timestamp: string }
  | { type: "trade_closed"; payload: DexClosedTrade; timestamp: string }
  | {
      type: "alert";
      payload: {
        level: "info" | "warning" | "error";
        title: string;
        message: string;
      };
      timestamp: string;
    }
  | {
      type: "heartbeat";
      payload: { scannerRunning: boolean; positionMonitorActive: boolean };
      timestamp: string;
    }
  | { type: "worker_offline"; payload: { message: string }; timestamp: string };
