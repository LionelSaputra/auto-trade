import type { DexSettingsPublic, DexSettingsUpdateInput } from "./dex/types";

export type { DexSettingsPublic, DexSettingsUpdateInput };

export type Horizon = "short_term" | "long_term";

export type Currency = "IDR" | "USD";

export type AssetCategory = "idx_stock" | "us_stock" | "crypto" | "commodity";

export type RegimeZone = "RISK_ON" | "NEUTRAL" | "RISK_OFF";

export type RegimeMode = "adaptive" | "strict";

export type Signal = "BUY" | "HOLD" | "AVOID";

export type BuyStyle = "standard" | "selective" | "dca" | "safe_haven";

export type SetupType =
  | "breakout"
  | "pullback"
  | "rs_leader"
  | "value_dca"
  | "safe_haven"
  | "oversold_watch"
  | "consolidation"
  | "downtrend";

export type MarketDataProvider = "none" | "finnhub" | "fmp";

export type CatalystSentiment =
  | "POSITIF"
  | "NETRAL"
  | "NEGATIF"
  | "TIDAK_ADA_BERITA";

export type AiPlaybookId =
  | "auto"
  | "minervini_vcp"
  | "ibd_canslim"
  | "kanchi_dividend"
  | "stockbee_burst"
  | "druckenmiller_macro";

export type DistributionRiskLevel = "NORMAL" | "CAUTION" | "HIGH" | "SEVERE";

export interface DistributionDaySummary {
  symbol: string;
  d5: number;
  d15: number;
  d25: number;
  riskLevel: DistributionRiskLevel;
  belowSma50: boolean;
}

export type FtdState =
  | "UPTREND"
  | "CORRECTION"
  | "RALLY_ATTEMPT"
  | "FTD_CONFIRMED"
  | "RALLY_FAILED";

export interface FtdSummary {
  symbol: string;
  state: FtdState;
  rallyDay: number;
  labelId: string;
  detail: string;
}

export interface MarketCycleSignals {
  spyDistribution: DistributionDaySummary | null;
  jkseDistribution: DistributionDaySummary | null;
  spyFtd: FtdSummary | null;
  jkseFtd: FtdSummary | null;
}

export interface OfficialSkillSignal {
  skillId: string;
  title: string;
  status: "PASS" | "WATCH" | "FAIL" | "NA";
  detail: string;
}

export interface PerformanceDigest {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  expectancyPct: number;
  avgRMultiple: number | null;
  bestExitReason: string | null;
  shortTermWinRatePct: number | null;
  longTermWinRatePct: number | null;
}

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export type Timeframe = "1h" | "4h" | "1d" | "1wk";

export interface Candle {
  /** YYYY-MM-DD string for 1d/1wk, Unix epoch seconds number for 1h/4h */
  time: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface AssetMeta {
  symbol: string;
  name: string;
  currency: Currency;
  category: AssetCategory;
  exchange?: string;
}

export interface NewsItem {
  title: string;
  publisher: string;
  link: string;
  publishedAt: string;
}

export interface AssetFundamentals {
  available: boolean;
  marketCap: number | null;
  peRatio: number | null;
  priceToBook: number | null;
  dividendYieldPct: number | null;
  sector: string | null;
  industry: string | null;
  exchange: string | null;
  roePct?: number | null;
  revenueGrowthPct?: number | null;
  epsGrowthPct?: number | null;
  profitMarginPct?: number | null;
  freeCashflow?: number | null;
  payoutRatioPct?: number | null;
  debtToEquity?: number | null;
  businessSummary?: string | null;
  volume24h?: number | null;
  circulatingSupply?: number | null;
  upcomingEarningsDate?: string | null;
  daysToEarnings?: number | null;
  source?: "yahoo" | "fmp" | "finnhub" | "chart_only";
}

export interface SearchSuggestion {
  symbol: string;
  name: string;
  exchange: string;
  category: AssetCategory;
}

export interface MarketDataTestResult {
  ok: boolean;
  provider: MarketDataProvider;
  latencyMs: number;
  sampleNote?: string;
  error?: string;
}

export interface PortfolioRiskMetrics {
  totalEquityIdr: number;
  openMarketValueIdr: number;
  activeExposurePct: number;
  maxExposurePct: number;
  exceedsRegimeExposure: boolean;
  portfolioHeatPct: number;
  openRiskIdr: number;
}

export interface IndicatorSnapshot {
  price: number;
  prevClose: number;
  changePct: number;
  sma5?: number | null;
  sma20: number | null;
  sma50: number | null;
  sma200: number | null;
  rsi2?: number | null;
  rsi14: number | null;
  atr14: number | null;
  priorHigh20?: number | null;
  priorLow10?: number | null;
  momentum10dPct: number | null;
  high52w: number;
  low52w: number;
  positionIn52wPct: number;
  volumeRatio: number | null;
  annualizedVolPct: number | null;
  relativeStrength20dPct?: number | null;
  benchmarkSymbol?: string | null;
}

export interface BacktestSummary {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  avgWinPct: number;
  avgLossPct: number;
  payoffRatio: number;
  profitFactor: number;
  expectancyPct: number;
  totalReturnPct: number;
  buyAndHoldReturnPct: number;
  buyAndHoldMaxDrawdownPct?: number;
  maxDrawdownPct: number;
  timeInMarketPct?: number;
  strategyLabel?: string;
  periodDays: number;
  periodYears?: number;
  reliability: "Statistik Kuat" | "Cukup" | "Terbatas" | "Belum Ada Sinyal";
  verdictLabel: string;
  stressExpectancyPct?: number;
  stressProfitFactor?: number;
  survivesStressTest?: boolean;
  sampleSizeAdequate?: boolean;
  includesRegimeGate?: boolean;
  oosTrades?: number;
  oosWinRatePct?: number;
  oosExpectancyPct?: number;
}

export interface RegimeComponent {
  name: string;
  weight: number;
  score: number | null;
  signal: string;
  available: boolean;
}

export interface RegimeSummary {
  market: "equity" | "crypto";
  score: number;
  zone: RegimeZone;
  maxExposurePct: number;
  postureLabel: string;
  summary: string;
  components: RegimeComponent[];
  marketCycle?: MarketCycleSignals;
  updatedAt: string;
}

export interface RegimeApiResponse {
  equity: RegimeSummary;
  crypto: RegimeSummary;
  usdIdrRate: number;
  usdIdrFallback: boolean;
  updatedAt: string;
}

export interface TradeLevels {
  entryLow: number;
  entryHigh: number;
  stopLoss: number;
  target1: number;
  target2: number;
  riskRewardRatio: number;
}

export interface RecommendationResult {
  symbol: string;
  meta: AssetMeta;
  horizon: Horizon;
  signal: Signal;
  signalLabelId: string;
  confidence: number;
  riskLevel: RiskLevel;
  indicators: IndicatorSnapshot;
  levels: TradeLevels;
  regimeUsed: RegimeSummary;
  regimeDowngraded: boolean;
  score?: number;
  setupType?: SetupType;
  setupLabel?: string;
  buyStyle?: BuyStyle;
  suggestedRiskPct?: number;
  regimeMode?: RegimeMode;
  backtest?: BacktestSummary;
  skillSignals?: OfficialSkillSignal[];
  summary: string;
  reasons: string[];
  warnings: string[];
  aiMode: "anthropic_llm" | "rule_based";
  aiModel?: string;
  disclaimer: string;
  updatedAt: string;
}

export interface AnalyzeApiResponse {
  recommendation: RecommendationResult;
  candles: Candle[];
  timeframe: Timeframe;
  fundamentals: AssetFundamentals;
  news: NewsItem[];
}

export type LlmProvider = "anthropic" | "openai";

export interface LlmStatusResponse {
  configured: boolean;
  model: string;
  baseUrlHost: string;
  provider?: LlmProvider;
  enabled?: boolean;
}

export interface AiSettingsPublic {
  enabled: boolean;
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  hasApiKey: boolean;
  apiKeyMasked: string;
  source: "file" | "env" | "none";
  marketDataProvider?: MarketDataProvider;
  hasMarketDataApiKey?: boolean;
  marketDataApiKeyMasked?: string;
  dex?: DexSettingsPublic;
}

export interface AiSettingsUpdateInput {
  enabled?: boolean;
  provider?: LlmProvider;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model?: string;
  timeoutMs?: number;
  marketDataProvider?: MarketDataProvider;
  marketDataApiKey?: string;
  clearMarketDataApiKey?: boolean;
  dex?: DexSettingsUpdateInput;
}

export interface AiAnalystOpinion {
  verdict: Signal;
  verdictLabelId: string;
  confidence: number;
  summary: string;
  bullCase: string[];
  bearCase: string[];
  catalystSentiment: CatalystSentiment;
  catalystNote: string;
  actionPlan: string;
  agreesWithQuant: boolean;
  playbookId?: Exclude<AiPlaybookId, "auto">;
  playbookLabel?: string;
  officialSkills?: string[];
  model: string;
  generatedAt: string;
}

export interface AiOpinionResponse {
  ok: boolean;
  opinion?: AiAnalystOpinion;
  quantSignal: Signal;
  quantSignalLabelId: string;
  error?: string;
  needsConfig?: boolean;
  timedOut?: boolean;
  timeoutSec?: number;
}

export interface AiTestConnectionResult {
  ok: boolean;
  provider: LlmProvider;
  model: string;
  baseUrlHost: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
}

export interface AiChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AiChatContext {
  symbol?: string;
  name?: string;
  currency?: Currency;
  horizon?: Horizon;
  signal?: Signal;
  signalLabelId?: string;
  price?: number;
  rsi14?: number | null;
  stopLoss?: number;
  target1?: number;
  regimeZone?: RegimeZone;
  regimeScore?: number;
  summary?: string;
  fundamentals?: AssetFundamentals;
  newsTitles?: string[];
  openPositionsCount?: number;
  skillSignals?: OfficialSkillSignal[];
  backtestSummary?: string;
}

export interface AiChatRequest {
  message: string;
  history: AiChatMessage[];
  context?: AiChatContext;
}

export interface AiChatResponse {
  reply: string;
  aiMode: "anthropic_llm" | "rule_based";
  model?: string;
  error?: string;
  timedOut?: boolean;
  timeoutSec?: number;
}

export interface WatchlistItemSummary {
  symbol: string;
  name: string;
  currency: Currency;
  category: AssetCategory;
  price: number;
  changePct: number;
  signal: Signal;
  signalLabelId: string;
  confidence: number;
  error?: string;
}

export interface WatchlistApiResponse {
  items: WatchlistItemSummary[];
  horizon: Horizon;
  updatedAt: string;
}

export interface ScreenerItem extends WatchlistItemSummary {
  score?: number;
  riskLevel: RiskLevel;
  rsi14: number | null;
  change10dPct: number | null;
  regimeDowngraded: boolean;
  summary: string;
  setupLabel?: string;
  relativeStrength20dPct?: number | null;
  buyStyle?: BuyStyle;
  vcpStatus?: "PASS" | "WATCH" | "FAIL" | "NA";
}

export type ScreenerUniverseId =
  | "featured"
  | "idx_lq45"
  | "us_leaders"
  | "crypto_macro";

export interface ScreenerApiResponse {
  items: ScreenerItem[];
  horizon: Horizon;
  regimeMode?: RegimeMode;
  universe?: ScreenerUniverseId;
  equityRegime: RegimeSummary;
  cryptoRegime: RegimeSummary;
  updatedAt: string;
}

export type CircuitBreakerState = "CLEAR" | "COOLDOWN" | "BLOCKED";

export interface CircuitBreakerStatus {
  state: CircuitBreakerState;
  consecutiveLosses: number;
  weeklyPnlPct: number;
  monthlyPnlPct: number;
  reason: string;
  allowNewEntries: boolean;
}

export interface PreTradeCheckItem {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
  blocking: boolean;
}

export interface PreTradeGateResult {
  passed: boolean;
  blocked: boolean;
  checks: PreTradeCheckItem[];
  summary: string;
}

export interface PositionSizeInput {
  capital: number;
  riskPercent: number;
  entryPrice: number;
  stopLossPrice: number;
  currency: Currency;
  isIdxStock: boolean;
  maxExposurePct?: number;
  existingExposureValue?: number;
  totalEquity?: number;
}

export interface PositionSizeResult {
  valid: boolean;
  error?: string;
  quantity: number;
  lots: number | null;
  positionValue: number;
  maxRiskAmount: number;
  actualRiskAmount: number;
  portfolioAllocationPct: number;
  exceedsRegimeCeiling: boolean;
  warnings: string[];
}

export interface PaperPosition {
  id: string;
  symbol: string;
  name: string;
  currency: Currency;
  category: AssetCategory;
  horizon: Horizon;
  entryPrice: number;
  quantity: number;
  lots: number | null;
  stopLoss: number;
  target: number;
  thesis: string;
  regimeAtEntry: RegimeZone;
  openedAt: string;
  entryFee?: number;
  lowestPriceSeen?: number;
  highestPriceSeen?: number;
}

export interface ClosedTrade extends PaperPosition {
  exitPrice: number;
  closedAt: string;
  exitReason: string;
  postmortem: string;
  realizedPnl: number;
  realizedPnlPct: number;
  exitFee?: number;
  totalFees?: number;
  maePct?: number;
  mfePct?: number;
}

export interface DefaultWatchlistItem {
  symbol: string;
  name: string;
  category: AssetCategory;
}

export const DEFAULT_WATCHLIST: DefaultWatchlistItem[] = [
  { symbol: "BBCA.JK", name: "Bank Central Asia", category: "idx_stock" },
  { symbol: "BBRI.JK", name: "Bank Rakyat Indonesia", category: "idx_stock" },
  { symbol: "TLKM.JK", name: "Telkom Indonesia", category: "idx_stock" },
  { symbol: "AAPL", name: "Apple Inc.", category: "us_stock" },
  { symbol: "NVDA", name: "NVIDIA Corp.", category: "us_stock" },
  { symbol: "MSFT", name: "Microsoft Corp.", category: "us_stock" },
  { symbol: "BTC-USD", name: "Bitcoin", category: "crypto" },
  { symbol: "ETH-USD", name: "Ethereum", category: "crypto" },
  { symbol: "SOL-USD", name: "Solana", category: "crypto" },
  { symbol: "GC=F", name: "Emas (Gold Futures)", category: "commodity" },
];

export const SCREENER_UNIVERSES: Record<
  ScreenerUniverseId,
  { label: string; assets: DefaultWatchlistItem[] }
> = {
  featured: {
    label: "Unggulan (15)",
    assets: [
      { symbol: "BBCA.JK", name: "Bank Central Asia", category: "idx_stock" },
      { symbol: "BBRI.JK", name: "Bank Rakyat Indonesia", category: "idx_stock" },
      { symbol: "BMRI.JK", name: "Bank Mandiri", category: "idx_stock" },
      { symbol: "TLKM.JK", name: "Telkom Indonesia", category: "idx_stock" },
      { symbol: "ASII.JK", name: "Astra International", category: "idx_stock" },
      { symbol: "AAPL", name: "Apple Inc.", category: "us_stock" },
      { symbol: "NVDA", name: "NVIDIA Corp.", category: "us_stock" },
      { symbol: "MSFT", name: "Microsoft Corp.", category: "us_stock" },
      { symbol: "AMZN", name: "Amazon.com Inc.", category: "us_stock" },
      { symbol: "GOOGL", name: "Alphabet Inc.", category: "us_stock" },
      { symbol: "BTC-USD", name: "Bitcoin", category: "crypto" },
      { symbol: "ETH-USD", name: "Ethereum", category: "crypto" },
      { symbol: "SOL-USD", name: "Solana", category: "crypto" },
      { symbol: "BNB-USD", name: "BNB", category: "crypto" },
      { symbol: "GC=F", name: "Emas (Gold Futures)", category: "commodity" },
    ],
  },
  idx_lq45: {
    label: "IDX Blue-Chip (18)",
    assets: [
      { symbol: "BBCA.JK", name: "Bank Central Asia", category: "idx_stock" },
      { symbol: "BBRI.JK", name: "Bank Rakyat Indonesia", category: "idx_stock" },
      { symbol: "BMRI.JK", name: "Bank Mandiri", category: "idx_stock" },
      { symbol: "BBNI.JK", name: "Bank Negara Indonesia", category: "idx_stock" },
      { symbol: "TLKM.JK", name: "Telkom Indonesia", category: "idx_stock" },
      { symbol: "ASII.JK", name: "Astra International", category: "idx_stock" },
      { symbol: "ICBP.JK", name: "Indofood CBP Sukses Makmur", category: "idx_stock" },
      { symbol: "INDF.JK", name: "Indofood Sukses Makmur", category: "idx_stock" },
      { symbol: "UNTR.JK", name: "United Tractors", category: "idx_stock" },
      { symbol: "ADRO.JK", name: "Alamtri Resources Indonesia", category: "idx_stock" },
      { symbol: "PTBA.JK", name: "Bukit Asam", category: "idx_stock" },
      { symbol: "ANTM.JK", name: "Aneka Tambang", category: "idx_stock" },
      { symbol: "AMRT.JK", name: "Sumber Alfaria Trijaya", category: "idx_stock" },
      { symbol: "KLBF.JK", name: "Kalbe Farma", category: "idx_stock" },
      { symbol: "BRIS.JK", name: "Bank Syariah Indonesia", category: "idx_stock" },
      { symbol: "CPIN.JK", name: "Charoen Pokphand Indonesia", category: "idx_stock" },
      { symbol: "PGAS.JK", name: "Perusahaan Gas Negara", category: "idx_stock" },
      { symbol: "GOTO.JK", name: "GoTo Gojek Tokopedia", category: "idx_stock" },
    ],
  },
  us_leaders: {
    label: "US Leaders (15)",
    assets: [
      { symbol: "AAPL", name: "Apple Inc.", category: "us_stock" },
      { symbol: "NVDA", name: "NVIDIA Corp.", category: "us_stock" },
      { symbol: "MSFT", name: "Microsoft Corp.", category: "us_stock" },
      { symbol: "AMZN", name: "Amazon.com Inc.", category: "us_stock" },
      { symbol: "GOOGL", name: "Alphabet Inc.", category: "us_stock" },
      { symbol: "META", name: "Meta Platforms Inc.", category: "us_stock" },
      { symbol: "AVGO", name: "Broadcom Inc.", category: "us_stock" },
      { symbol: "TSLA", name: "Tesla Inc.", category: "us_stock" },
      { symbol: "AMD", name: "Advanced Micro Devices", category: "us_stock" },
      { symbol: "NFLX", name: "Netflix Inc.", category: "us_stock" },
      { symbol: "JPM", name: "JPMorgan Chase & Co.", category: "us_stock" },
      { symbol: "LLY", name: "Eli Lilly and Co.", category: "us_stock" },
      { symbol: "V", name: "Visa Inc.", category: "us_stock" },
      { symbol: "COST", name: "Costco Wholesale", category: "us_stock" },
      { symbol: "PLTR", name: "Palantir Technologies", category: "us_stock" },
    ],
  },
  crypto_macro: {
    label: "Crypto & Makro (12)",
    assets: [
      { symbol: "BTC-USD", name: "Bitcoin", category: "crypto" },
      { symbol: "ETH-USD", name: "Ethereum", category: "crypto" },
      { symbol: "SOL-USD", name: "Solana", category: "crypto" },
      { symbol: "BNB-USD", name: "BNB", category: "crypto" },
      { symbol: "XRP-USD", name: "XRP", category: "crypto" },
      { symbol: "ADA-USD", name: "Cardano", category: "crypto" },
      { symbol: "AVAX-USD", name: "Avalanche", category: "crypto" },
      { symbol: "LINK-USD", name: "Chainlink", category: "crypto" },
      { symbol: "GC=F", name: "Emas (Gold Futures)", category: "commodity" },
      { symbol: "SI=F", name: "Perak (Silver Futures)", category: "commodity" },
      { symbol: "CL=F", name: "Minyak Mentah WTI", category: "commodity" },
      { symbol: "GLD", name: "SPDR Gold Shares ETF", category: "commodity" },
    ],
  },
};
