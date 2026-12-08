import type {
  CircuitBreakerState,
  CircuitBreakerStatus,
  ClosedTrade,
  PaperPosition,
  PerformanceDigest,
  RegimeMode,
  RegimeZone,
  Signal,
} from "../types";

export interface StockBotConfig {
  initialCashIdr: number;
  riskPct: number;
  maxPositions: number;
  durationDays: number;
  regimeMode: RegimeMode;
  requireAiAgreement: boolean;
  monitorIntervalMin: number;
  universeId: "idx_lq45";
}

export type StockBotConfigPatch = Partial<
  Omit<StockBotConfig, "universeId">
>;

export type StockBotRunStatus = "IDLE" | "RUNNING" | "STOPPED" | "COMPLETED";

export interface StockBotRunState {
  id: string | null;
  status: StockBotRunStatus;
  startedAt: string | null;
  endsAt: string | null;
  finishedAt: string | null;
  initialCashIdr: number;
  cashIdr: number;
  benchmarkSymbol: "^JKSE";
  benchmarkStartPrice: number | null;
  benchmarkLastPrice: number | null;
  lastScanAt: string | null;
  lastMonitorAt: string | null;
  lastEntrySlotKey: string | null;
  lastRegimeZone: RegimeZone | null;
  lastRegimeScore: number | null;
  lastCircuitBreakerState: CircuitBreakerState;
  lastError: string | null;
}

export interface StockBotPosition extends PaperPosition {
  currentPrice: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  aiVerdict: Signal | null;
  quantScore: number | null;
  setupLabel: string | null;
  updatedAt: string;
}

export interface StockBotClosedTrade extends ClosedTrade {
  aiVerdict?: Signal | null;
  quantScore?: number | null;
  setupLabel?: string | null;
}

export type StockBotScanOutcome =
  | "BOUGHT"
  | "CLOSED_AVOID"
  | "SKIPPED_SIGNAL"
  | "SKIPPED_AI_DISAGREE"
  | "SKIPPED_AI_ERROR"
  | "SKIPPED_GATE"
  | "SKIPPED_CIRCUIT_BREAKER"
  | "SKIPPED_MAX_POSITIONS"
  | "SKIPPED_OWNED"
  | "SKIPPED_LOT_SIZE"
  | "ERROR";

export interface StockBotScanEvent {
  id: string;
  ts: string;
  slotKey: string;
  symbol: string;
  name: string;
  price: number;
  quantSignal: Signal | null;
  quantScore: number | null;
  aiVerdict: Signal | null;
  aiAgrees: boolean | null;
  outcome: StockBotScanOutcome;
  reason: string;
}

export interface StockBotEquityPoint {
  ts: string;
  equityIdr: number;
  cashIdr: number;
  openValueIdr: number;
  benchmarkPrice: number | null;
  openPositions: number;
}

export interface IdxMarketClock {
  wibDateKey: string;
  wibTimeStr: string;
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
  isTradingDay: boolean;
  isMarketOpen: boolean;
  sessionLabel: string;
  activeEntrySlot: "09:15" | "15:30" | null;
  activeSlotKey: string | null;
}

export interface StockBotSummary {
  totalEquityIdr: number;
  cashIdr: number;
  openMarketValueIdr: number;
  totalReturnIdr: number;
  totalReturnPct: number;
  realizedPnlIdr: number;
  unrealizedPnlIdr: number;
  totalFeesIdr: number;
  benchmarkReturnPct: number | null;
  alphaPct: number | null;
  maxDrawdownPct: number;
  activeExposurePct: number;
  portfolioHeatPct: number;
  digest: PerformanceDigest;
  circuitBreaker: CircuitBreakerStatus;
}

export interface StockBotSnapshot {
  workerOnline: boolean;
  workerPid: number | null;
  workerUptimeSec: number;
  marketClock: IdxMarketClock;
  config: StockBotConfig;
  run: StockBotRunState;
  positions: StockBotPosition[];
  closedTrades: StockBotClosedTrade[];
  scanEvents: StockBotScanEvent[];
  equityPoints: StockBotEquityPoint[];
  summary: StockBotSummary;
  updatedAt: string;
}

export type StockBotControlAction =
  | "start"
  | "stop"
  | "scan_now"
  | "close_all"
  | "close_position"
  | "update_config"
  | "reset";

export interface StockBotControlRequest {
  action: StockBotControlAction;
  config?: StockBotConfigPatch;
  positionId?: string;
}

export function createDefaultStockBotConfig(): StockBotConfig {
  return {
    initialCashIdr: 100_000_000,
    riskPct: 1,
    maxPositions: 4,
    durationDays: 7,
    regimeMode: "adaptive",
    requireAiAgreement: true,
    monitorIntervalMin: 10,
    universeId: "idx_lq45",
  };
}

export function createDefaultStockBotRunState(
  initialCashIdr = 100_000_000
): StockBotRunState {
  return {
    id: null,
    status: "IDLE",
    startedAt: null,
    endsAt: null,
    finishedAt: null,
    initialCashIdr,
    cashIdr: initialCashIdr,
    benchmarkSymbol: "^JKSE",
    benchmarkStartPrice: null,
    benchmarkLastPrice: null,
    lastScanAt: null,
    lastMonitorAt: null,
    lastEntrySlotKey: null,
    lastRegimeZone: null,
    lastRegimeScore: null,
    lastCircuitBreakerState: "CLEAR",
    lastError: null,
  };
}
