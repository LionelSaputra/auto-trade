"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BarChart3,
  Bot,
  Briefcase,
  Calculator,
  CandlestickChart,
  Compass,
  Cpu,
  FileText,
  Plus,
  Radio,
  RefreshCw,
  Settings,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { evaluateCircuitBreaker } from "@/lib/discipline";
import type {
  AiAnalystOpinion,
  AnalyzeApiResponse,
  Horizon,
  LlmStatusResponse,
  RegimeApiResponse,
  RegimeMode,
  Signal,
  Timeframe,
  WatchlistApiResponse,
  WatchlistItemSummary,
} from "@/lib/types";
import {
  addWatchlistItem,
  closePaperPosition,
  createDefaultWallet,
  getDefaultWatchlist,
  loadPaperWallet,
  loadWatchlist,
  openPaperPosition,
  partialClosePaperPosition,
  removeWatchlistItem,
  resetPaperWallet,
  resetWatchlist,
  savePaperWallet,
  saveWatchlist,
  syncPositionExcursions,
  updatePaperPositionLevels,
  type ClosePositionInput,
  type OpenPositionInput,
  type PaperWallet,
  type PartialClosePositionInput,
  type UpdatePositionLevelsInput,
  type WatchlistEntry,
} from "@/lib/storage";
import { isValidSymbol } from "@/lib/symbols";
import { categoryLabel, formatPct, formatPrice } from "@/lib/format";
import RegimeBanner from "@/components/RegimeBanner";
import WatchlistSidebar from "@/components/WatchlistSidebar";
import PriceChart from "@/components/PriceChart";
import RecommendationCard from "@/components/RecommendationCard";
import FundamentalsNewsPanel from "@/components/FundamentalsNewsPanel";
import AiAnalystPanel from "@/components/AiAnalystPanel";
import AiChatPanel, { type ChatEntry } from "@/components/AiChatPanel";
import PositionSizerPanel from "@/components/PositionSizerPanel";
import ScreenerPanel from "@/components/ScreenerPanel";
import PaperPortfolioPanel from "@/components/PaperPortfolioPanel";
import SettingsModal from "@/components/SettingsModal";
import DexBotPanel from "@/components/dex/DexBotPanel";
import StockAutoTestPanel from "@/components/StockAutoTestPanel";

type ActiveTab = "analyze" | "screener" | "portfolio" | "stock_bot" | "dex";
type AnalyzeSubTab = "overview" | "ai" | "fundamentals" | "execute";

const WATCHLIST_BATCH_LIMIT = 15;

function chunkSymbols(symbols: string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < symbols.length; i += size) {
    chunks.push(symbols.slice(i, i + size));
  }
  return chunks;
}

export default function HomePage() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("analyze");
  const [analyzeSubTab, setAnalyzeSubTab] = useState<AnalyzeSubTab>("overview");
  const [autoRefresh, setAutoRefresh] = useState<boolean>(false);
  const [horizon, setHorizon] = useState<Horizon>("short_term");
  const [regimeMode, setRegimeMode] = useState<RegimeMode>("adaptive");
  const [timeframe, setTimeframe] = useState<Timeframe>("1d");

  const [watchlist, setWatchlist] = useState<WatchlistEntry[]>(() =>
    getDefaultWatchlist()
  );
  const [selectedSymbol, setSelectedSymbol] = useState<string>("BBCA.JK");
  const [wallet, setWallet] = useState<PaperWallet>(() =>
    createDefaultWallet()
  );
  const [hydrated, setHydrated] = useState(false);

  const [llmStatus, setLlmStatus] = useState<LlmStatusResponse | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);

  const [regime, setRegime] = useState<RegimeApiResponse | null>(null);
  const [regimeLoading, setRegimeLoading] = useState<boolean>(true);
  const [regimeError, setRegimeError] = useState<string | null>(null);

  const [watchlistSummaries, setWatchlistSummaries] = useState<
    Record<string, WatchlistItemSummary>
  >({});
  const [watchlistLoading, setWatchlistLoading] = useState<boolean>(true);
  const [watchlistRefreshKey, setWatchlistRefreshKey] = useState<number>(0);

  const [aiOpinionsByKey, setAiOpinionsByKey] = useState<
    Record<string, AiAnalystOpinion>
  >({});
  const [aiChatHistoryBySymbol, setAiChatHistoryBySymbol] = useState<
    Record<string, ChatEntry[]>
  >({});

  const [analysis, setAnalysis] = useState<AnalyzeApiResponse | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState<boolean>(true);
  const [chartLoading, setChartLoading] = useState<boolean>(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [analysisRefreshKey, setAnalysisRefreshKey] = useState<number>(0);

  const timeframeRef = useRef<Timeframe>(timeframe);
  timeframeRef.current = timeframe;

  const [extraLivePrices, setExtraLivePrices] = useState<
    Record<string, number>
  >({});
  const [extraLiveSignals, setExtraLiveSignals] = useState<
    Record<string, { signal: Signal; signalLabelId: string }>
  >({});
  const [refreshingPortfolio, setRefreshingPortfolio] =
    useState<boolean>(false);

  // Hydrate client-side persisted state safely after mount
  useEffect(() => {
    const savedWatchlist = loadWatchlist();
    setWatchlist(savedWatchlist);
    if (savedWatchlist.length > 0) {
      setSelectedSymbol(savedWatchlist[0].symbol);
    }
    setWallet(loadPaperWallet());
    try {
      const savedMode = window.localStorage.getItem("litrade_v1_regime_mode");
      if (savedMode === "strict" || savedMode === "adaptive") {
        setRegimeMode(savedMode);
      }
    } catch {
      // ignore storage access issues
    }
    setHydrated(true);
  }, []);

  function handleChangeRegimeMode(mode: RegimeMode) {
    setRegimeMode(mode);
    try {
      window.localStorage.setItem("litrade_v1_regime_mode", mode);
    } catch {
      // ignore storage access issues
    }
  }

  // Fetch LLM status
  const fetchLlmStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/ai/status", {
        cache: "no-store",
        signal,
      });
      if (!res.ok) return;
      const data = (await res.json()) as LlmStatusResponse;
      if (!signal?.aborted) {
        setLlmStatus(data);
      }
    } catch {
      // Leave previous/null status (graceful local fallback display)
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchLlmStatus(controller.signal);
    return () => controller.abort();
  }, [fetchLlmStatus]);

  // Fetch market regime (equity + crypto + USD/IDR)
  const fetchRegime = useCallback(async () => {
    setRegimeLoading(true);
    setRegimeError(null);
    try {
      const res = await fetch("/api/regime", { cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as RegimeApiResponse;
      setRegime(data);
    } catch (err) {
      setRegimeError(
        err instanceof Error ? err.message : "Gagal memuat kondisi pasar"
      );
    } finally {
      setRegimeLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchRegime();
  }, [fetchRegime]);

  // Optional 60s auto-refresh (only when enabled and browser tab is visible)
  useEffect(() => {
    if (!autoRefresh || !hydrated) return;
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void fetchRegime();
      setAnalysisRefreshKey((k) => k + 1);
    }, 60_000);
    return () => window.clearInterval(id);
  }, [autoRefresh, hydrated, fetchRegime]);

  // Fetch watchlist summaries whenever watchlist symbols or horizon changes
  const watchlistSymbolsKey = useMemo(
    () => watchlist.map((w) => w.symbol.toUpperCase()).join(","),
    [watchlist]
  );

  const fetchWatchlistSummaries = useCallback(
    async (
      symbolsCsv: string,
      activeHorizon: Horizon,
      activeRegimeMode: RegimeMode,
      signal?: AbortSignal
    ) => {
      const symbols = symbolsCsv
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      if (symbols.length === 0) {
        setWatchlistSummaries({});
        setWatchlistLoading(false);
        return;
      }

      setWatchlistLoading(true);
      try {
        const batches = chunkSymbols(symbols, WATCHLIST_BATCH_LIMIT);
        const merged: Record<string, WatchlistItemSummary> = {};
        let anySucceeded = false;

        for (const batch of batches) {
          const url = `/api/watchlist?symbols=${encodeURIComponent(
            batch.join(",")
          )}&horizon=${encodeURIComponent(
            activeHorizon
          )}&regimeMode=${encodeURIComponent(activeRegimeMode)}`;
          const res = await fetch(url, { cache: "no-store", signal });
          if (!res.ok) continue;
          const data = (await res.json()) as WatchlistApiResponse;
          anySucceeded = true;
          for (const item of data.items) {
            merged[item.symbol.toUpperCase()] = item;
          }
        }

        if (!signal?.aborted && anySucceeded) {
          setWatchlistSummaries(merged);
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          // Keep any previously loaded summaries
        }
      } finally {
        if (!signal?.aborted) {
          setWatchlistLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!hydrated) return;
    const controller = new AbortController();
    void fetchWatchlistSummaries(
      watchlistSymbolsKey,
      horizon,
      regimeMode,
      controller.signal
    );
    return () => controller.abort();
  }, [
    hydrated,
    watchlistSymbolsKey,
    horizon,
    regimeMode,
    watchlistRefreshKey,
    fetchWatchlistSummaries,
  ]);

  // Fetch full quantitative analysis + candles + fundamentals + news when symbol, horizon, regimeMode, or refresh changes
  // (timeframe is read via timeframeRef so switching chart timeframes does not re-run full analysis)
  useEffect(() => {
    if (!hydrated || !selectedSymbol) return;
    const controller = new AbortController();
    const activeTimeframe = timeframeRef.current;

    async function loadAnalysis() {
      setAnalysisLoading(true);
      setChartLoading(false);
      setAnalysisError(null);

      try {
        const url = `/api/analyze?symbol=${encodeURIComponent(
          selectedSymbol
        )}&horizon=${encodeURIComponent(horizon)}&regimeMode=${encodeURIComponent(
          regimeMode
        )}&timeframe=${encodeURIComponent(activeTimeframe)}`;
        const res = await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => ({}))) as Partial<
          AnalyzeApiResponse & { error?: string }
        >;

        if (!res.ok || !body.recommendation) {
          throw new Error(
            body.error ??
              `Ticker "${selectedSymbol}" tidak ditemukan atau data pasar sedang tidak tersedia.`
          );
        }

        if (!controller.signal.aborted) {
          const full = body as AnalyzeApiResponse;
          setAnalysis(full);
          const sym = full.recommendation.symbol.toUpperCase();
          const price = full.recommendation.indicators.price;
          if (Number.isFinite(price) && price > 0) {
            setExtraLivePrices((prev) => ({ ...prev, [sym]: price }));
          }
          // Sync name & category into watchlist summary cache if missing
          setWatchlistSummaries((prev) => ({
            ...prev,
            [sym]: {
              symbol: sym,
              name: full.recommendation.meta.name,
              currency: full.recommendation.meta.currency,
              category: full.recommendation.meta.category,
              price: full.recommendation.indicators.price,
              changePct: full.recommendation.indicators.changePct,
              signal: full.recommendation.signal,
              signalLabelId: full.recommendation.signalLabelId,
              confidence: full.recommendation.confidence,
            },
          }));
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setAnalysis(null);
        setAnalysisError(
          err instanceof Error
            ? err.message
            : "Terjadi kendala saat menganalisis aset ini."
        );
      } finally {
        if (!controller.signal.aborted) {
          setAnalysisLoading(false);
        }
      }
    }

    void loadAnalysis();
    return () => controller.abort();
  }, [hydrated, selectedSymbol, horizon, regimeMode, analysisRefreshKey]);

  const loadedAnalysisSymbol =
    analysis?.recommendation.symbol.toUpperCase() ?? null;
  const loadedAnalysisTimeframe = analysis?.timeframe ?? null;

  // Fast timeframe switching: fetch chart candles only without re-running full analysis / LLM
  useEffect(() => {
    if (!hydrated || !selectedSymbol) return;
    const activeSymbol = selectedSymbol.toUpperCase();
    if (
      loadedAnalysisSymbol !== activeSymbol ||
      loadedAnalysisTimeframe === timeframe
    ) {
      return;
    }

    const controller = new AbortController();

    async function loadTimeframeCandles() {
      setChartLoading(true);
      try {
        const url = `/api/analyze?symbol=${encodeURIComponent(
          selectedSymbol
        )}&timeframe=${encodeURIComponent(timeframe)}&candlesOnly=1`;
        const res = await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => ({}))) as Partial<{
          candles: AnalyzeApiResponse["candles"];
          timeframe: Timeframe;
          error: string;
        }>;

        if (!res.ok || !Array.isArray(body.candles)) {
          throw new Error(
            body.error ?? `Gagal memuat grafik timeframe ${timeframe}.`
          );
        }

        if (!controller.signal.aborted) {
          const nextCandles = body.candles;
          const nextTimeframe = body.timeframe ?? timeframe;
          setAnalysis((prev) => {
            if (
              !prev ||
              prev.recommendation.symbol.toUpperCase() !== activeSymbol
            ) {
              return prev;
            }
            return {
              ...prev,
              candles: nextCandles,
              timeframe: nextTimeframe,
            };
          });
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        if (loadedAnalysisTimeframe) {
          setTimeframe(loadedAnalysisTimeframe);
        }
      } finally {
        if (!controller.signal.aborted) {
          setChartLoading(false);
        }
      }
    }

    void loadTimeframeCandles();
    return () => controller.abort();
  }, [
    hydrated,
    selectedSymbol,
    timeframe,
    loadedAnalysisSymbol,
    loadedAnalysisTimeframe,
  ]);

  // Stable key of open symbol::horizon pairs so price excursions or SL/TP edits don't loop fetches
  const openPositionsKey = useMemo(() => {
    const pairs = Array.from(
      new Set(
        wallet.positions.map((p) => `${p.symbol.toUpperCase()}::${p.horizon}`)
      )
    ).sort();
    return pairs.join(",");
  }, [wallet.positions]);

  const portfolioAbortRef = useRef<AbortController | null>(null);

  // Refresh live prices & per-horizon exit signals for all open paper positions
  const refreshPortfolioPrices = useCallback(async () => {
    if (!openPositionsKey) return;

    portfolioAbortRef.current?.abort();
    const controller = new AbortController();
    portfolioAbortRef.current = controller;

    const byHorizon: Record<Horizon, string[]> = {
      short_term: [],
      long_term: [],
    };
    for (const pair of openPositionsKey.split(",")) {
      const [sym, h] = pair.split("::");
      if (sym && (h === "short_term" || h === "long_term")) {
        byHorizon[h].push(sym);
      }
    }

    setRefreshingPortfolio(true);
    try {
      const priceUpdates: Record<string, number> = {};
      const signalUpdates: Record<
        string,
        { signal: Signal; signalLabelId: string }
      > = {};

      for (const posHorizon of ["short_term", "long_term"] as const) {
        const syms = byHorizon[posHorizon];
        if (syms.length === 0) continue;
        const batches = chunkSymbols(syms, WATCHLIST_BATCH_LIMIT);

        for (const batch of batches) {
          const url = `/api/watchlist?symbols=${encodeURIComponent(
            batch.join(",")
          )}&horizon=${posHorizon}&regimeMode=${regimeMode}`;
          const res = await fetch(url, {
            cache: "no-store",
            signal: controller.signal,
          });
          if (!res.ok) continue;
          const data = (await res.json()) as WatchlistApiResponse;
          for (const item of data.items) {
            if (item.error) continue;
            const sym = item.symbol.toUpperCase();
            if (Number.isFinite(item.price) && item.price > 0) {
              priceUpdates[sym] = item.price;
            }
            signalUpdates[`${sym}::${posHorizon}`] = {
              signal: item.signal,
              signalLabelId: item.signalLabelId,
            };
          }
        }
      }

      if (!controller.signal.aborted) {
        if (Object.keys(priceUpdates).length > 0) {
          setExtraLivePrices((prev) => ({ ...prev, ...priceUpdates }));
        }
        if (Object.keys(signalUpdates).length > 0) {
          setExtraLiveSignals((prev) => ({ ...prev, ...signalUpdates }));
        }
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        // Keep last known prices & signals
      }
    } finally {
      if (!controller.signal.aborted) {
        setRefreshingPortfolio(false);
      }
    }
  }, [openPositionsKey, regimeMode]);

  // Auto-refresh open position prices when opening the portfolio tab or when open symbol::horizon list changes
  useEffect(() => {
    if (hydrated && activeTab === "portfolio" && openPositionsKey) {
      void refreshPortfolioPrices();
    }
    return () => {
      portfolioAbortRef.current?.abort();
    };
  }, [hydrated, activeTab, openPositionsKey, refreshPortfolioPrices]);

  // Combined live prices map for PaperPortfolioPanel (extraLivePrices last so manual Portfolio refresh wins)
  const mergedLivePrices = useMemo(() => {
    const map: Record<string, number> = {};
    for (const [sym, item] of Object.entries(watchlistSummaries)) {
      if (!item.error && Number.isFinite(item.price) && item.price > 0) {
        map[sym.toUpperCase()] = item.price;
      }
    }
    if (
      analysis &&
      Number.isFinite(analysis.recommendation.indicators.price) &&
      analysis.recommendation.indicators.price > 0
    ) {
      map[analysis.recommendation.symbol.toUpperCase()] =
        analysis.recommendation.indicators.price;
    }
    for (const [sym, px] of Object.entries(extraLivePrices)) {
      if (Number.isFinite(px) && px > 0) {
        map[sym.toUpperCase()] = px;
      }
    }
    return map;
  }, [extraLivePrices, watchlistSummaries, analysis]);

  // Combined live signals map for active exit alerts (strictly keyed by SYMBOL::HORIZON, extraLiveSignals last)
  const mergedLiveSignals = useMemo(() => {
    const map: Record<string, { signal: Signal; signalLabelId: string }> = {};
    for (const [sym, item] of Object.entries(watchlistSummaries)) {
      if (!item.error) {
        map[`${sym.toUpperCase()}::${horizon}`] = {
          signal: item.signal,
          signalLabelId: item.signalLabelId,
        };
      }
    }
    if (analysis) {
      const upper = analysis.recommendation.symbol.toUpperCase();
      map[`${upper}::${analysis.recommendation.horizon}`] = {
        signal: analysis.recommendation.signal,
        signalLabelId: analysis.recommendation.signalLabelId,
      };
    }
    for (const [key, val] of Object.entries(extraLiveSignals)) {
      map[key] = val;
    }
    return map;
  }, [extraLiveSignals, watchlistSummaries, horizon, analysis]);

  // Track MAE/MFE high/low excursions whenever live prices refresh
  useEffect(() => {
    if (!hydrated || wallet.positions.length === 0) return;
    setWallet((prev) => {
      const synced = syncPositionExcursions(prev, mergedLivePrices);
      return synced.changed ? synced.wallet : prev;
    });
  }, [hydrated, mergedLivePrices, wallet.positions.length]);

  // Drawdown Circuit Breaker computed across closed trades
  const usdIdrRate =
    regime?.usdIdrRate && Number.isFinite(regime.usdIdrRate) && regime.usdIdrRate > 0
      ? regime.usdIdrRate
      : 16_000;

  // Dynamic regime exposure cap weighted across open equity & crypto positions
  const portfolioMaxExposurePct = useMemo(() => {
    const eqMax = regime?.equity.maxExposurePct ?? 50;
    const crMax = regime?.crypto.maxExposurePct ?? 50;
    if (wallet.positions.length === 0) return eqMax;

    let cryptoValueIdr = 0;
    let equityValueIdr = 0;
    let hasCrypto = false;
    let hasNonCrypto = false;

    for (const pos of wallet.positions) {
      const rawLive = mergedLivePrices[pos.symbol.toUpperCase()];
      const current =
        typeof rawLive === "number" && Number.isFinite(rawLive) && rawLive > 0
          ? rawLive
          : Number.isFinite(pos.entryPrice) && pos.entryPrice > 0
            ? pos.entryPrice
            : 0;
      const qty =
        Number.isFinite(pos.quantity) && pos.quantity > 0 ? pos.quantity : 0;
      const multiplier = pos.currency === "USD" ? usdIdrRate : 1;
      const valueIdr = current * qty * multiplier;

      if (pos.category === "crypto") {
        hasCrypto = true;
        cryptoValueIdr += valueIdr;
      } else {
        hasNonCrypto = true;
        equityValueIdr += valueIdr;
      }
    }

    if (!hasCrypto) return eqMax;
    if (!hasNonCrypto) return crMax;

    const totalValueIdr = cryptoValueIdr + equityValueIdr;
    if (totalValueIdr <= 0) {
      return Math.min(eqMax, crMax);
    }
    return Math.round(
      (cryptoValueIdr * crMax + equityValueIdr * eqMax) / totalValueIdr
    );
  }, [regime, wallet.positions, mergedLivePrices, usdIdrRate]);

  const circuitBreaker = useMemo(() => {
    const initialEquityUsd = 10_000 + 100_000_000 / usdIdrRate;
    return evaluateCircuitBreaker(
      wallet.closedTrades,
      initialEquityUsd,
      usdIdrRate
    );
  }, [wallet.closedTrades, usdIdrRate]);

  // Watchlist handlers
  function handleAddSymbol(rawSymbol: string): string | null {
    const clean = rawSymbol.trim().toUpperCase();
    if (!isValidSymbol(clean)) {
      return "Format ticker tidak valid (1–15 karakter, contoh: BBCA.JK, NVDA, BTC-USD, GC=F).";
    }
    const next = addWatchlistItem(watchlist, { symbol: clean });
    setWatchlist(next);
    setSelectedSymbol(clean);
    setActiveTab("analyze");
    return null;
  }

  function handleRemoveSymbol(symbol: string) {
    const clean = symbol.trim().toUpperCase();
    const next = removeWatchlistItem(watchlist, clean);
    setWatchlist(next);
    if (selectedSymbol.toUpperCase() === clean && next.length > 0) {
      setSelectedSymbol(next[0].symbol);
    }
  }

  function handleResetWatchlist() {
    const defaults = resetWatchlist();
    setWatchlist(defaults);
    if (defaults.length > 0) {
      setSelectedSymbol(defaults[0].symbol);
    }
  }

  // Paper portfolio handlers
  function handleOpenPaperTrade(input: OpenPositionInput) {
    const result = openPaperPosition(wallet, input);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    setWallet(result.wallet);
    return { ok: true };
  }

  function handleClosePosition(input: ClosePositionInput) {
    const result = closePaperPosition(wallet, input);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    setWallet(result.wallet);
    return { ok: true };
  }

  function handleUpdatePositionLevels(input: UpdatePositionLevelsInput) {
    const result = updatePaperPositionLevels(wallet, input);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    setWallet(result.wallet);
    return { ok: true };
  }

  function handlePartialClosePosition(input: PartialClosePositionInput) {
    const result = partialClosePaperPosition(wallet, input);
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    setWallet(result.wallet);
    return { ok: true };
  }

  function handleResetWallet() {
    const fresh = resetPaperWallet();
    setWallet(fresh);
  }

  function handleImportBackup(data: {
    watchlist: WatchlistEntry[];
    wallet: PaperWallet;
  }) {
    saveWatchlist(data.watchlist);
    savePaperWallet(data.wallet);
    setWatchlist(data.watchlist);
    setWallet(data.wallet);
    if (
      data.watchlist.length > 0 &&
      !data.watchlist.some(
        (w) => w.symbol.toUpperCase() === selectedSymbol.toUpperCase()
      )
    ) {
      setSelectedSymbol(data.watchlist[0].symbol);
    }
  }

  const currentRec = analysis?.recommendation ?? null;
  const isShowingStaleSymbol =
    currentRec !== null &&
    (currentRec.symbol.toUpperCase() !== selectedSymbol.toUpperCase() ||
      currentRec.horizon !== horizon ||
      (currentRec.regimeMode ?? "adaptive") !== regimeMode);

  const isSelectedInWatchlist = useMemo(
    () =>
      watchlist.some(
        (w) => w.symbol.toUpperCase() === selectedSymbol.toUpperCase()
      ),
    [watchlist, selectedSymbol]
  );

  return (
    <div className="min-h-screen bg-[#f6f3eb] text-[#14221c] flex flex-col">
      {/* Banknote Intaglio Sticky Header */}
      <header className="sticky top-0 z-30 bg-[#12231e] text-[#f6f3eb] border-b-[3px] border-double border-[#b45309] shadow-sm">
        <div className="mx-auto max-w-[1440px] px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3">
          {/* Brand + LLM Status Pill */}
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded border border-[#b45309]/80 bg-[#1f3b32] text-[#fbbf24]">
              <CandlestickChart className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base font-extrabold tracking-tight text-[#f6f3eb]">
                  LiTrade
                </h1>
                {llmStatus?.configured ? (
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    title={`Terhubung ke AI LLM (${llmStatus.baseUrlHost}) — klik untuk buka Pengaturan AI & Data Pasar`}
                    className="inline-flex items-center gap-1.5 rounded border border-[#34d399]/45 bg-[#157347]/30 px-2.5 py-0.5 text-[11px] font-semibold text-[#bbf7d0] hover:bg-[#157347]/45 max-w-[220px] truncate transition cursor-pointer"
                  >
                    <Sparkles className="h-3 w-3 shrink-0" />
                    <span className="truncate font-mono">LLM: {llmStatus.model}</span>
                    <Settings className="h-3 w-3 opacity-80 shrink-0" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    title="Mode kuantitatif lokal aktif. Klik untuk mengatur API key AI LLM & Data Pasar."
                    className="inline-flex items-center gap-1.5 rounded border border-[#2b473e] bg-[#193029] px-2.5 py-0.5 text-[11px] font-medium text-[#e5dfd0] hover:border-[#d97706] hover:text-white transition cursor-pointer"
                  >
                    <Cpu className="h-3 w-3 text-[#fbbf24] shrink-0" />
                    <span>Kuantitatif · Pengaturan</span>
                    <Settings className="h-3 w-3 opacity-80 shrink-0" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setAutoRefresh((v) => !v)}
                  title={
                    autoRefresh
                      ? "Auto-Refresh aktif (perbarui harga & regime tiap 60 detik)"
                      : "Aktifkan Auto-Refresh otomatis tiap 60 detik"
                  }
                  className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
                    autoRefresh
                      ? "border-[#d97706] bg-[#1f3b32] text-[#fde68a]"
                      : "border-[#2b473e] bg-[#12231e] text-[#c7c0ae] hover:border-[#4b6f63] hover:text-white"
                  }`}
                >
                  <Radio
                    className={`h-3 w-3 ${
                      autoRefresh ? "text-[#34d399] animate-pulse" : ""
                    }`}
                  />
                  <span>Auto 60d: {autoRefresh ? "ON" : "OFF"}</span>
                </button>
              </div>
              <p className="text-[11px] text-[#c7c0ae]">
                Buku Analisis Kuantitatif &amp; Simulasi Paper Trading
              </p>
            </div>
          </div>

          {/* Main Tab Switcher (4 Tabs) */}
          <nav
            aria-label="Navigasi Utama"
            className="inline-flex flex-wrap items-center gap-1 rounded border border-[#2b473e] bg-[#0d1a16] p-1"
          >
            <button
              type="button"
              onClick={() => setActiveTab("analyze")}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                activeTab === "analyze"
                  ? "bg-[#1f3b32] text-white border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              <BarChart3 className="h-3.5 w-3.5" />
              <span>Analisis &amp; Sinyal</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("screener")}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                activeTab === "screener"
                  ? "bg-[#1f3b32] text-white border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              <Compass className="h-3.5 w-3.5" />
              <span>Screener Peluang</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("portfolio")}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                activeTab === "portfolio"
                  ? "bg-[#1f3b32] text-white border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              <Briefcase className="h-3.5 w-3.5" />
              <span>Paper Portfolio &amp; Jurnal</span>
              {wallet.positions.length > 0 && (
                <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded border border-[#d97706]/80 bg-[#b45309]/30 px-1 text-[10px] font-bold text-[#fde68a] font-mono tabular-nums">
                  {wallet.positions.length}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("stock_bot")}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                activeTab === "stock_bot"
                  ? "bg-[#1f3b32] text-white border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              <Cpu className="h-3.5 w-3.5" />
              <span>Auto-Test IDX</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("dex")}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                activeTab === "dex"
                  ? "bg-[#1f3b32] text-white border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              <Bot className="h-3.5 w-3.5" />
              <span>DEX Bot</span>
            </button>
          </nav>

          {/* Global Horizon Toggle */}
          <div className="inline-flex items-center gap-1 rounded border border-[#2b473e] bg-[#0d1a16] p-1">
            <button
              type="button"
              onClick={() => setHorizon("short_term")}
              className={`rounded px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                horizon === "short_term"
                  ? "bg-[#1f3b32] text-[#fde68a] border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              Jangka Pendek (Swing)
            </button>
            <button
              type="button"
              onClick={() => setHorizon("long_term")}
              className={`rounded px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                horizon === "long_term"
                  ? "bg-[#1f3b32] text-[#fde68a] border border-[#d97706]"
                  : "text-[#c7c0ae] hover:text-white border border-transparent"
              }`}
            >
              Jangka Panjang (Invest)
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 sm:px-6 py-4 space-y-4">
        {/* Global Regime Gate Banner (stock/crypto analysis only; the DEX Bot has its own risk gates) */}
        {activeTab !== "dex" && (
          <RegimeBanner
            regime={regime}
            loading={regimeLoading}
            error={regimeError}
            regimeMode={regimeMode}
            onChangeRegimeMode={handleChangeRegimeMode}
            onRefresh={() => void fetchRegime()}
          />
        )}

        {activeTab === "dex" ? (
          <DexBotPanel onOpenSettings={() => setSettingsOpen(true)} />
        ) : activeTab === "stock_bot" ? (
          <StockAutoTestPanel
            onOpenSettings={() => setSettingsOpen(true)}
            onInspectSymbol={(sym) => {
              setSelectedSymbol(sym);
              setActiveTab("analyze");
            }}
          />
        ) : activeTab === "analyze" ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left Sidebar: Watchlist */}
            <div className="order-2 lg:order-1 lg:col-span-4 xl:col-span-3 lg:sticky lg:top-[76px]">
              <WatchlistSidebar
                entries={watchlist}
                summaries={watchlistSummaries}
                selectedSymbol={selectedSymbol}
                loading={watchlistLoading}
                onSelect={(sym) => setSelectedSymbol(sym)}
                onAddSymbol={handleAddSymbol}
                onRemoveSymbol={handleRemoveSymbol}
                onResetWatchlist={handleResetWatchlist}
                onRefresh={() => setWatchlistRefreshKey((k) => k + 1)}
              />
            </div>

            {/* Right Main Column: Asset Header + Chart + Recommendation + Fundamentals/News + AI Chat + Position Sizer */}
            <div className="order-1 lg:order-2 lg:col-span-8 xl:col-span-9 space-y-5">
              {analysisError ? (
                <div className="sheet-ledger rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] p-6 space-y-4">
                  <div className="flex items-start gap-3">
                    <AlertCircle className="h-5 w-5 text-[#991b1b] shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <h2 className="text-base font-bold text-[#991b1b]">
                        Gagal Memuat Analisis untuk &ldquo;{selectedSymbol}
                        &rdquo;
                      </h2>
                      <p className="text-xs leading-relaxed text-[#7f1d1d]">
                        {analysisError}
                      </p>
                      <p className="text-xs text-[#5c584e] pt-1">
                        Pastikan format kode ticker benar: saham Indonesia pakai
                        akhiran{" "}
                        <code className="font-mono font-semibold text-[#14221c]">
                          .JK
                        </code>{" "}
                        (contoh{" "}
                        <code className="font-mono font-semibold text-[#14221c]">
                          BBCA.JK
                        </code>
                        ), crypto pakai{" "}
                        <code className="font-mono font-semibold text-[#14221c]">
                          -USD
                        </code>{" "}
                        (contoh{" "}
                        <code className="font-mono font-semibold text-[#14221c]">
                          BTC-USD
                        </code>
                        ), saham US langsung simbolnya (contoh{" "}
                        <code className="font-mono font-semibold text-[#14221c]">
                          NVDA
                        </code>
                        ), dan emas{" "}
                        <code className="font-mono font-semibold text-[#14221c]">
                          GC=F
                        </code>
                        .
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAnalysisRefreshKey((k) => k + 1)}
                      className="inline-flex items-center gap-1.5 rounded-sm bg-[#12231e] border border-[#12231e] px-3.5 py-2 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Coba Muat Ulang</span>
                    </button>
                    {selectedSymbol.toUpperCase() !== "BBCA.JK" && (
                      <button
                        type="button"
                        onClick={() => setSelectedSymbol("BBCA.JK")}
                        className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3.5 py-2 text-xs font-semibold text-[#14221c] hover:bg-[#ebe5d6] transition cursor-pointer"
                      >
                        Kembali ke BBCA.JK
                      </button>
                    )}
                  </div>
                </div>
              ) : analysisLoading && (!analysis || isShowingStaleSymbol) ? (
                /* Loading Skeletons */
                <div className="space-y-5 animate-pulse">
                  <div className="sheet-ledger rounded-sm p-5 flex items-center justify-between">
                    <div className="space-y-2">
                      <div className="h-6 w-40 rounded bg-[#ebe5d6]" />
                      <div className="h-4 w-56 rounded bg-[#ebe5d6]" />
                    </div>
                    <div className="space-y-2 text-right">
                      <div className="h-7 w-32 rounded bg-[#ebe5d6] ml-auto" />
                      <div className="h-4 w-20 rounded bg-[#ebe5d6] ml-auto" />
                    </div>
                  </div>
                  <div className="sheet-ledger h-[420px] rounded-sm p-5 flex flex-col justify-between">
                    <div className="flex items-center justify-between gap-3">
                      <div className="h-5 w-44 rounded bg-[#ebe5d6]" />
                      <div className="h-5 w-48 rounded bg-[#ebe5d6]" />
                    </div>
                    <div className="flex-1 my-4 rounded-sm border border-[#e6dfd0] bg-[#f6f3eb]/70" />
                    <div className="h-3 w-40 rounded bg-[#ebe5d6]" />
                  </div>
                  <div className="sheet-ledger h-[340px] rounded-sm p-5 space-y-4">
                    <div className="flex items-center justify-between">
                      <div className="h-9 w-36 rounded bg-[#ebe5d6]" />
                      <div className="h-7 w-52 rounded bg-[#ebe5d6]" />
                    </div>
                    <div className="h-16 rounded-sm bg-[#ebe5d6]/75" />
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70 col-span-2 sm:col-span-1" />
                    </div>
                  </div>
                  <div className="sheet-ledger h-[220px] rounded-sm p-5 space-y-3">
                    <div className="h-5 w-48 rounded bg-[#ebe5d6]" />
                    <div className="grid grid-cols-3 gap-2.5">
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                      <div className="h-16 rounded-sm bg-[#ebe5d6]/70" />
                    </div>
                  </div>
                </div>
              ) : analysis && currentRec ? (
                <>
                  {/* Asset Header Card */}
                  <section className="sheet-ledger rounded-sm px-5 py-4 flex flex-wrap items-center justify-between gap-4">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="font-mono text-xl font-extrabold tracking-tight text-[#14221c]">
                          {currentRec.symbol}
                        </h2>
                        <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 text-[11px] font-semibold text-[#14221c]">
                          {categoryLabel(currentRec.meta.category)}
                        </span>
                        {currentRec.meta.exchange && (
                          <span className="rounded border border-[#e6dfd0] bg-[#f6f3eb] px-2 py-0.5 font-mono text-[11px] text-[#5c584e]">
                            {currentRec.meta.exchange}
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-medium text-[#5c584e] truncate">
                        {currentRec.meta.name}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 ml-auto">
                      <div className="text-right font-mono tabular-nums">
                        <div className="text-2xl font-extrabold text-[#14221c] leading-none">
                          {formatPrice(
                            currentRec.indicators.price,
                            currentRec.meta.currency
                          )}
                        </div>
                        <div
                          className={`mt-1 inline-flex items-center gap-1 text-xs font-semibold ${
                            currentRec.indicators.changePct > 0
                              ? "text-[#157347]"
                              : currentRec.indicators.changePct < 0
                              ? "text-[#b91c1c]"
                              : "text-[#5c584e]"
                          }`}
                        >
                          {currentRec.indicators.changePct > 0 && (
                            <TrendingUp className="h-3.5 w-3.5" />
                          )}
                          {currentRec.indicators.changePct < 0 && (
                            <TrendingDown className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {formatPct(currentRec.indicators.changePct)} (1 Hari)
                          </span>
                          <span className="text-[#5c584e] font-normal">
                            · Prev{" "}
                            {formatPrice(
                              currentRec.indicators.prevClose,
                              currentRec.meta.currency
                            )}
                          </span>
                        </div>
                      </div>

                      {!isSelectedInWatchlist && (
                        <button
                          type="button"
                          onClick={() => {
                            const next = addWatchlistItem(watchlist, {
                              symbol: currentRec.symbol,
                              name: currentRec.meta.name,
                              category: currentRec.meta.category,
                            });
                            setWatchlist(next);
                          }}
                          className="inline-flex items-center gap-1 rounded-sm border border-[#12231e] bg-[#12231e] px-3 py-2 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>Watchlist</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setAnalysisRefreshKey((k) => k + 1)}
                        disabled={analysisLoading}
                        title="Perbarui analisis & grafik"
                        aria-label="Perbarui analisis & grafik"
                        className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-2 text-xs font-semibold text-[#14221c] hover:bg-[#e2dac6] disabled:opacity-50 transition cursor-pointer"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${
                            analysisLoading ? "animate-spin" : ""
                          }`}
                        />
                        <span className="hidden sm:inline">Perbarui</span>
                      </button>
                    </div>
                  </section>

                  {/* Interactive Multi-Timeframe Price Chart + Volume */}
                  <PriceChart
                    symbol={currentRec.symbol}
                    currency={currentRec.meta.currency}
                    candles={analysis.candles}
                    timeframe={timeframe}
                    onTimeframeChange={setTimeframe}
                    loading={analysisLoading || chartLoading}
                    stopLoss={currentRec.levels.stopLoss}
                    target1={currentRec.levels.target1}
                    target2={currentRec.levels.target2}
                  />

                  {/* 4-Subtab Bar */}
                  <div
                    role="tablist"
                    aria-label="Sub-tab Analisis Aset"
                    className="sheet-ledger rounded-md flex flex-wrap items-center gap-1.5 p-1.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={analyzeSubTab === "overview"}
                      onClick={() => setAnalyzeSubTab("overview")}
                      className={`inline-flex items-center gap-1.5 rounded px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
                        analyzeSubTab === "overview"
                          ? "bg-[#12231e] text-[#f6f3eb] border border-[#b45309]"
                          : "text-[#5c584e] hover:text-[#14221c] hover:bg-[#ebe5d6]/60 border border-transparent"
                      }`}
                    >
                      <BarChart3 className="h-3.5 w-3.5" />
                      <span>Ringkasan &amp; Sinyal</span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={analyzeSubTab === "ai"}
                      onClick={() => setAnalyzeSubTab("ai")}
                      className={`inline-flex items-center gap-1.5 rounded px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
                        analyzeSubTab === "ai"
                          ? "bg-[#12231e] text-[#f6f3eb] border border-[#b45309]"
                          : "text-[#5c584e] hover:text-[#14221c] hover:bg-[#ebe5d6]/60 border border-transparent"
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>AI Analis &amp; Chat</span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={analyzeSubTab === "fundamentals"}
                      onClick={() => setAnalyzeSubTab("fundamentals")}
                      className={`inline-flex items-center gap-1.5 rounded px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
                        analyzeSubTab === "fundamentals"
                          ? "bg-[#12231e] text-[#f6f3eb] border border-[#b45309]"
                          : "text-[#5c584e] hover:text-[#14221c] hover:bg-[#ebe5d6]/60 border border-transparent"
                      }`}
                    >
                      <FileText className="h-3.5 w-3.5" />
                      <span>Fundamental &amp; Berita</span>
                      {analysis.news.length > 0 && (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-mono tabular-nums ${
                            analyzeSubTab === "fundamentals"
                              ? "bg-[#1f3b32] text-[#f6f3eb]"
                              : "bg-[#ebe5d6] text-[#14221c]"
                          }`}
                        >
                          {analysis.news.length}
                        </span>
                      )}
                      {analysis.fundamentals?.daysToEarnings != null &&
                        analysis.fundamentals.daysToEarnings <= 14 && (
                          <span
                            title={`Laporan laba dalam ${analysis.fundamentals.daysToEarnings} hari`}
                            className="h-2 w-2 rounded-full bg-[#b45309]"
                          />
                        )}
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={analyzeSubTab === "execute"}
                      onClick={() => setAnalyzeSubTab("execute")}
                      className={`inline-flex items-center gap-1.5 rounded px-3.5 py-2 text-xs font-bold transition cursor-pointer ${
                        analyzeSubTab === "execute"
                          ? "bg-[#157347] text-white border border-[#0f5b38]"
                          : "text-[#5c584e] hover:text-[#14221c] hover:bg-[#ebe5d6]/60 border border-transparent"
                      }`}
                    >
                      <Calculator className="h-3.5 w-3.5" />
                      <span>Eksekusi &amp; Risk</span>
                    </button>
                  </div>

                  <div className={analyzeSubTab === "overview" ? "" : "hidden"}>
                    <RecommendationCard recommendation={currentRec} />
                  </div>

                  <div className={analyzeSubTab === "ai" ? "space-y-5" : "hidden"}>
                    <AiAnalystPanel
                      recommendation={currentRec}
                      regimeMode={regimeMode}
                      llmStatus={llmStatus}
                      onOpenSettings={() => setSettingsOpen(true)}
                      opinionsByKey={aiOpinionsByKey}
                      onOpinionLoaded={(k, op) =>
                        setAiOpinionsByKey((prev) => ({ ...prev, [k]: op }))
                      }
                    />
                    <AiChatPanel
                      recommendation={currentRec}
                      fundamentals={analysis.fundamentals}
                      news={analysis.news}
                      openPositionsCount={wallet.positions.length}
                      llmStatus={llmStatus}
                      onOpenSettings={() => setSettingsOpen(true)}
                      historyBySymbol={aiChatHistoryBySymbol}
                      onUpdateHistory={setAiChatHistoryBySymbol}
                    />
                  </div>

                  <div className={analyzeSubTab === "fundamentals" ? "" : "hidden"}>
                    <FundamentalsNewsPanel
                      symbol={currentRec.symbol}
                      currency={currentRec.meta.currency}
                      category={currentRec.meta.category}
                      fundamentals={analysis.fundamentals}
                      news={analysis.news}
                    />
                  </div>

                  <div className={analyzeSubTab === "execute" ? "" : "hidden"}>
                    <PositionSizerPanel
                      recommendation={currentRec}
                      wallet={wallet}
                      circuitBreaker={circuitBreaker}
                      onOpenPaperTrade={handleOpenPaperTrade}
                      onGoToPortfolio={() => setActiveTab("portfolio")}
                    />
                  </div>
                </>
              ) : null}
            </div>
          </div>
        ) : activeTab === "screener" ? (
          <ScreenerPanel
            horizon={horizon}
            regimeMode={regimeMode}
            onSelectAsset={(sym) => {
              setSelectedSymbol(sym);
              setActiveTab("analyze");
            }}
          />
        ) : (
          <PaperPortfolioPanel
            wallet={wallet}
            watchlist={watchlist}
            circuitBreaker={circuitBreaker}
            maxExposurePct={portfolioMaxExposurePct}
            usdIdrRate={usdIdrRate}
            usdIdrFallback={regime?.usdIdrFallback ?? true}
            livePrices={mergedLivePrices}
            liveSignals={mergedLiveSignals}
            refreshingPrices={refreshingPortfolio}
            onRefreshPrices={() => void refreshPortfolioPrices()}
            onClosePosition={handleClosePosition}
            onPartialClosePosition={handlePartialClosePosition}
            onUpdatePositionLevels={handleUpdatePositionLevels}
            onResetWallet={handleResetWallet}
            onImportBackup={handleImportBackup}
            onSelectAsset={(sym) => {
              setSelectedSymbol(sym);
              setActiveTab("analyze");
            }}
          />
        )}
      </main>

      {/* AI Settings Modal */}
      <SettingsModal
        open={settingsOpen}
        initialTab={activeTab === "dex" ? "dex" : undefined}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => {
          void fetchLlmStatus();
          setAnalysisRefreshKey((k) => k + 1);
        }}
      />

      {/* Broadsheet Footer */}
      <footer className="border-t border-[#cfc5b0] bg-[#ebe5d6] py-3.5 px-4 sm:px-6 text-center text-[11px] text-[#5c584e]">
        LiTrade · Alat bantu analisis &amp; simulasi paper trading untuk edukasi
        pemula — bukan nasihat keuangan. Hanya tab DEX Bot mode LIVE yang dapat
        mengeksekusi transaksi uang asli dari burner wallet Anda; gunakan dana
        kecil yang siap hilang.
      </footer>
    </div>
  );
}
