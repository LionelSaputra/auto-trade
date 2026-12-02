import { estimateTradeFee } from "./discipline";
import {
  computeIndicatorTimeline,
  rollingSmaSeries,
  scoreTechnicalSignals,
} from "./indicators";
import type {
  AssetCategory,
  BacktestSummary,
  Candle,
  Currency,
  Horizon,
  RegimeMode,
} from "./types";

const WARMUP_BARS = 50;
const MIN_CANDLES_FOR_BACKTEST = 65;

export interface BacktestOptions {
  benchmarkCandles?: Candle[] | null;
  regimeMode?: RegimeMode;
}

interface BenchmarkBarEntry {
  time: string;
  close: number;
  sma50: number | null;
  sma200: number | null;
}

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function strategyLabelForHorizon(horizon: Horizon): string {
  return horizon === "short_term"
    ? "Stage-2 Swing (Pullback RSI-2 & Breakout 20H)"
    : "Stage-2 Trend Following (200H)";
}

function buildBenchmarkSeries(
  benchmarkCandles?: Candle[] | null
): BenchmarkBarEntry[] {
  if (!Array.isArray(benchmarkCandles) || benchmarkCandles.length < 25) {
    return [];
  }

  const closes = benchmarkCandles.map((c) => c.close);
  const sma50 = rollingSmaSeries(closes, 50);
  const sma200 = rollingSmaSeries(closes, 200);
  const entries: BenchmarkBarEntry[] = [];

  for (let i = 0; i < benchmarkCandles.length; i += 1) {
    const close = closes[i];
    if (!Number.isFinite(close) || close <= 0) continue;
    entries.push({
      time: String(benchmarkCandles[i].time),
      close,
      sma50: sma50[i],
      sma200: sma200[i],
    });
  }

  return entries;
}

function computeBuyAndHoldMaxDrawdown(
  candles: Candle[],
  startIdx: number
): number {
  let peak = 0;
  let maxDdRatio = 0;
  for (let i = startIdx; i < candles.length; i += 1) {
    const hi = candles[i].high;
    const lo = candles[i].low;
    if (Number.isFinite(hi) && hi > peak) {
      peak = hi;
    }
    if (peak > 0 && Number.isFinite(lo) && lo > 0) {
      const dd = (peak - lo) / peak;
      if (dd > maxDdRatio) {
        maxDdRatio = dd;
      }
    }
  }
  return round2(maxDdRatio * 100);
}

function emptyBacktest(
  periodDays: number,
  horizon: Horizon,
  tradingDaysPerYear: number,
  includesRegimeGate = false,
  buyAndHoldMaxDrawdownPct = 0
): BacktestSummary {
  return {
    totalTrades: 0,
    wins: 0,
    losses: 0,
    winRatePct: 0,
    avgWinPct: 0,
    avgLossPct: 0,
    payoffRatio: 0,
    profitFactor: 0,
    expectancyPct: 0,
    totalReturnPct: 0,
    buyAndHoldReturnPct: 0,
    buyAndHoldMaxDrawdownPct,
    maxDrawdownPct: 0,
    timeInMarketPct: 0,
    strategyLabel: strategyLabelForHorizon(horizon),
    periodDays,
    periodYears: round2(periodDays / tradingDaysPerYear),
    reliability: "Belum Ada Sinyal",
    verdictLabel: "Belum Ada Setup Historis",
    stressExpectancyPct: 0,
    stressProfitFactor: 0,
    survivesStressTest: false,
    sampleSizeAdequate: false,
    includesRegimeGate,
  };
}

/**
 * Zero-lookahead multi-year full-system simulation using daily OHLCV candles.
 * Directly replays scoreTechnicalSignals + historical RS 20d + causal forward-filled benchmark Regime Gate,
 * executes entries at bar i+1 open, checks SL before exit, and computes apples-to-apples intraday MTM MaxDD.
 */
export function runAssetBacktest(
  candles: Candle[],
  horizon: Horizon,
  category: AssetCategory,
  _currency: Currency,
  options?: BacktestOptions
): BacktestSummary {
  const tradingDaysPerYear = category === "crypto" ? 365 : 252;
  if (!Array.isArray(candles) || candles.length < MIN_CANDLES_FOR_BACKTEST) {
    return emptyBacktest(
      Array.isArray(candles) ? candles.length : 0,
      horizon,
      tradingDaysPerYear,
      false,
      0
    );
  }

  const regimeMode: RegimeMode = options?.regimeMode ?? "adaptive";
  const benchSeries = buildBenchmarkSeries(options?.benchmarkCandles);
  const includesRegimeGate = benchSeries.length >= 50;
  const strategyLabel = strategyLabelForHorizon(horizon);

  const periodDays = candles.length - WARMUP_BARS;
  const startOpen = candles[WARMUP_BARS].open;
  const endClose = candles[candles.length - 1].close;
  const buyAndHoldReturnPct =
    startOpen > 0 && Number.isFinite(endClose)
      ? round2(((endClose - startOpen) / startOpen) * 100)
      : 0;
  const buyAndHoldMaxDrawdownPct = computeBuyAndHoldMaxDrawdown(
    candles,
    WARMUP_BARS
  );

  const roundTripFeePct =
    estimateTradeFee(100, category, "buy").feeRatePct +
    estimateTradeFee(100, category, "sell").feeRatePct;

  const tradeReturnsPct: number[] = [];
  const timeline = computeIndicatorTimeline(candles, tradingDaysPerYear);

  let inPosition = false;
  let entryPrice = 0;
  let stopLoss = 0;
  let entryIdx = 0;
  let entryIsPullback = false;
  let barsInPosition = 0;
  let confirmAboveCount = 0;
  let confirmBelowCount = 0;
  let benchCursor = -1;
  let benchBaseCursor = -1;

  // Intraday mark-to-market equity & drawdown tracking (apples-to-apples with buyAndHoldMaxDrawdownPct)
  let equity = 1;
  let peak = 1;
  let maxDdRatio = 0;

  for (let i = WARMUP_BARS; i < candles.length; i += 1) {
    const bar = candles[i];
    const ind = timeline[i];
    const barTime = String(bar.time);

    // Causal forward-fill benchmark cursor (latest benchmark bar <= barTime, zero lookahead)
    while (
      benchCursor + 1 < benchSeries.length &&
      benchSeries[benchCursor + 1].time <= barTime
    ) {
      benchCursor += 1;
    }
    const bench = benchCursor >= 0 ? benchSeries[benchCursor] : null;

    // Causal date-aligned 20-bar base cursor so 7d crypto compares matching calendar span against 5d SPY
    if (i >= 20) {
      const baseTime = String(candles[i - 20].time);
      while (
        benchBaseCursor + 1 < benchSeries.length &&
        benchSeries[benchBaseCursor + 1].time <= baseTime
      ) {
        benchBaseCursor += 1;
      }
    }
    const benchBase =
      i >= 20 && benchBaseCursor >= 0 ? benchSeries[benchBaseCursor] : null;

    if (inPosition) {
      barsInPosition += 1;
      const barsHeld = i - entryIdx;
      let exitPrice: number | null = null;
      let hitSl = false;

      if (horizon === "short_term") {
        if (bar.low <= stopLoss) {
          exitPrice = Math.min(bar.open, stopLoss);
          hitSl = true;
        } else if (entryIsPullback) {
          if (
            ind.sma5 !== null &&
            ind.sma5 !== undefined &&
            bar.close > ind.sma5
          ) {
            exitPrice = bar.close;
          } else if (barsHeld >= 15 || i === candles.length - 1) {
            exitPrice = bar.close;
          }
        } else {
          if (
            ind.priorLow10 !== null &&
            ind.priorLow10 !== undefined &&
            bar.close < ind.priorLow10
          ) {
            exitPrice = bar.close;
          } else if (i === candles.length - 1) {
            exitPrice = bar.close;
          }
        }
      } else {
        const brokeTrend =
          ind.sma200 !== null
            ? bar.close < ind.sma200 * 0.98
            : ind.sma50 !== null && bar.close < ind.sma50 * 0.96;
        confirmBelowCount = brokeTrend ? confirmBelowCount + 1 : 0;

        if (bar.low <= stopLoss) {
          exitPrice = Math.min(bar.open, stopLoss);
          hitSl = true;
        } else if (confirmBelowCount >= 3 || i === candles.length - 1) {
          exitPrice = bar.close;
        }
      }

      // Mark-to-market intraday equity excursion before/at exit
      if (entryPrice > 0) {
        if (!hitSl && Number.isFinite(bar.high) && bar.high > 0) {
          const mtmHigh = equity * Math.max(0.01, bar.high / entryPrice);
          if (mtmHigh > peak) peak = mtmHigh;
        }
        const worstPrice = hitSl
          ? (exitPrice ?? Math.min(bar.open, stopLoss))
          : bar.low;
        if (Number.isFinite(worstPrice) && worstPrice > 0) {
          const mtmLow = equity * Math.max(0.01, worstPrice / entryPrice);
          if (peak > 0) {
            const dd = (peak - mtmLow) / peak;
            if (dd > maxDdRatio) maxDdRatio = dd;
          }
        }
      }

      if (exitPrice !== null && entryPrice > 0) {
        const grossPct = ((exitPrice - entryPrice) / entryPrice) * 100;
        const netPct = grossPct - roundTripFeePct;
        if (Number.isFinite(netPct)) {
          tradeReturnsPct.push(netPct);
          equity *= Math.max(0.01, 1 + netPct / 100);
          if (equity > peak) peak = equity;
          if (peak > 0) {
            const dd = (peak - equity) / peak;
            if (dd > maxDdRatio) maxDdRatio = dd;
          }
        }
        inPosition = false;
        entryIsPullback = false;
        confirmAboveCount = 0;
        confirmBelowCount = 0;
        continue;
      }
    }

    if (!inPosition && i < candles.length - 1) {
      const { scoreDelta, maxScoreCap } = scoreTechnicalSignals(
        ind,
        horizon,
        i + 1
      );
      let rawScore = 50 + scoreDelta;

      // Historical zero-lookahead date-aligned RS 20d & causal benchmark Regime Gate
      let rs20: number | null = null;
      if (bench && benchBase && benchBase.close > 0 && i >= 20) {
        const assetBase = candles[i - 20].close;
        if (Number.isFinite(assetBase) && assetBase > 0) {
          const assetRet20 = ((bar.close - assetBase) / assetBase) * 100;
          const benchRet20 =
            ((bench.close - benchBase.close) / benchBase.close) * 100;
          rs20 = assetRet20 - benchRet20;
          if (rs20 >= 5) rawScore += 6;
          else if (rs20 >= 2) rawScore += 3;
          else if (rs20 <= -5) rawScore -= 5;
        }
      }

      if (typeof maxScoreCap === "number") {
        rawScore = Math.min(rawScore, maxScoreCap);
      }

      const barScore = Math.min(100, Math.max(0, Math.round(rawScore)));
      const benchRiskOff = Boolean(
        bench &&
          bench.sma50 !== null &&
          bench.sma200 !== null &&
          bench.close < bench.sma50 &&
          bench.close < bench.sma200
      );

      let shouldEnter = false;
      let isPullbackSetup = false;

      if (horizon === "short_term") {
        if (barScore >= 62) {
          let blockedByRegime = false;
          if (benchRiskOff && category !== "commodity") {
            if (regimeMode === "strict") {
              blockedByRegime = true;
            } else if (rs20 === null || rs20 < 2) {
              blockedByRegime = true;
            }
          }
          if (!blockedByRegime) {
            shouldEnter = true;
            const inUptrend =
              ind.sma200 !== null
                ? bar.close > ind.sma200
                : ind.sma50 !== null && bar.close > ind.sma50;
            isPullbackSetup = Boolean(
              inUptrend &&
                ind.rsi2 !== null &&
                ind.rsi2 !== undefined &&
                ind.rsi2 < 15
            );
          }
        }
      } else {
        const stage2Ok =
          barScore >= 62 &&
          ind.sma50 !== null &&
          (ind.sma200 !== null
            ? bar.close > ind.sma200 && bar.close > ind.sma50
            : bar.close > ind.sma50);
        confirmAboveCount = stage2Ok ? confirmAboveCount + 1 : 0;

        if (confirmAboveCount >= 2) {
          const blockedByRegime =
            benchRiskOff &&
            category !== "commodity" &&
            regimeMode === "strict";
          shouldEnter = !blockedByRegime;
        }
      }

      if (shouldEnter) {
        const nextOpen = candles[i + 1].open;
        if (Number.isFinite(nextOpen) && nextOpen > 0) {
          const effAtr =
            ind.atr14 !== null && ind.atr14 > 0
              ? ind.atr14
              : nextOpen * 0.025;
          inPosition = true;
          entryPrice = nextOpen;
          entryIdx = i + 1;
          entryIsPullback = isPullbackSetup;
          confirmAboveCount = 0;
          confirmBelowCount = 0;
          if (horizon === "short_term") {
            const slMult = isPullbackSetup ? 3.0 : 2.5;
            stopLoss = Math.max(nextOpen * 0.1, nextOpen - slMult * effAtr);
          } else {
            stopLoss = Math.max(
              nextOpen * 0.1,
              Math.min(nextOpen * 0.85, nextOpen - 4.5 * effAtr)
            );
          }
        }
      }
    }
  }

  const timeInMarketPct =
    periodDays > 0 ? round2((barsInPosition / periodDays) * 100) : 0;

  if (tradeReturnsPct.length === 0) {
    return {
      ...emptyBacktest(
        periodDays,
        horizon,
        tradingDaysPerYear,
        includesRegimeGate,
        buyAndHoldMaxDrawdownPct
      ),
      buyAndHoldReturnPct,
    };
  }

  let winSum = 0;
  let lossSumAbs = 0;
  let wins = 0;
  let losses = 0;

  for (const retPct of tradeReturnsPct) {
    if (retPct > 0) {
      wins += 1;
      winSum += retPct;
    } else {
      losses += 1;
      lossSumAbs += Math.abs(retPct);
    }
  }

  const totalTrades = tradeReturnsPct.length;
  const winRatePct = round2((wins / totalTrades) * 100);
  const avgWinPct = wins > 0 ? round2(winSum / wins) : 0;
  const avgLossPct = losses > 0 ? round2(lossSumAbs / losses) : 0;
  const payoffRatio =
    avgLossPct > 0 ? round2(avgWinPct / avgLossPct) : wins > 0 ? 99 : 0;
  const profitFactor =
    lossSumAbs > 0 ? round2(winSum / lossSumAbs) : winSum > 0 ? 99 : 0;
  const expectancyPct = round2((winSum - lossSumAbs) / totalTrades);
  const totalReturnPct = round2((equity - 1) * 100);
  const maxDrawdownPct = round2(maxDdRatio * 100);
  const reliability: BacktestSummary["reliability"] =
    totalTrades >= 30
      ? "Statistik Kuat"
      : totalTrades >= 10
        ? "Cukup"
        : "Terbatas";

  // Walk-Forward Out-of-Sample (OOS): evaluate last 40% of chronological trades separately
  let oosTrades: number | undefined;
  let oosWinRatePct: number | undefined;
  let oosExpectancyPct: number | undefined;
  if (totalTrades >= 5) {
    const splitIdx = Math.floor(totalTrades * 0.6);
    const oosSlice = tradeReturnsPct.slice(splitIdx);
    if (oosSlice.length > 0) {
      const oosWins = oosSlice.filter((r) => r > 0).length;
      const oosSum = oosSlice.reduce((acc, r) => acc + r, 0);
      oosTrades = oosSlice.length;
      oosWinRatePct = round2((oosWins / oosSlice.length) * 100);
      oosExpectancyPct = round2(oosSum / oosSlice.length);
    }
  }

  // backtest-expert pessimistic stress test: 2x transaction fees + 0.30% slippage per round-trip
  const extraStressDragPct = roundTripFeePct + 0.3;
  let stressWinSum = 0;
  let stressLossSumAbs = 0;
  for (const retPct of tradeReturnsPct) {
    const stressed = retPct - extraStressDragPct;
    if (stressed > 0) {
      stressWinSum += stressed;
    } else {
      stressLossSumAbs += Math.abs(stressed);
    }
  }
  const stressExpectancyPct = round2(
    (stressWinSum - stressLossSumAbs) / totalTrades
  );
  const stressProfitFactor =
    stressLossSumAbs > 0
      ? round2(stressWinSum / stressLossSumAbs)
      : stressWinSum > 0
        ? 99
        : 0;
  const survivesStressTest =
    stressExpectancyPct > 0 && stressProfitFactor >= 1.05;
  const sampleSizeAdequate = totalTrades >= 30;

  let verdictLabel: string;
  if (totalTrades < 10) {
    verdictLabel = "Sampel Terbatas (Referensi)";
  } else if (expectancyPct > 0.3 && profitFactor >= 1.2 && survivesStressTest) {
    verdictLabel = "Edge Historis Positif";
  } else if (expectancyPct > 0 && profitFactor >= 1.05) {
    verdictLabel = "Positif (Sensitif Biaya)";
  } else if (expectancyPct >= -0.2) {
    verdictLabel = "Netral / Campuran";
  } else {
    verdictLabel = "Kurang Cocok di Aset Ini";
  }

  return {
    totalTrades,
    wins,
    losses,
    winRatePct,
    avgWinPct,
    avgLossPct,
    payoffRatio,
    profitFactor,
    expectancyPct,
    totalReturnPct,
    buyAndHoldReturnPct,
    buyAndHoldMaxDrawdownPct,
    maxDrawdownPct,
    timeInMarketPct,
    strategyLabel,
    periodDays,
    periodYears: round2(periodDays / tradingDaysPerYear),
    reliability,
    verdictLabel,
    stressExpectancyPct,
    stressProfitFactor,
    survivesStressTest,
    sampleSizeAdequate,
    includesRegimeGate,
    ...(oosTrades !== undefined
      ? { oosTrades, oosWinRatePct, oosExpectancyPct }
      : {}),
  };
}
