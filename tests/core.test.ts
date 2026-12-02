import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { POST as aiChatPost } from "../src/app/api/ai/chat/route";
import {
  chatWithAi,
  extractOpinionJson,
  generateAiAnalystOpinion,
  getLlmStatus,
  InvalidChatRequestError,
  testAiConnection,
} from "../src/lib/aiNarrator";
import {
  DEFAULT_AI_TIMEOUT_MS,
  getPublicAiSettings,
  getResolvedMarketDataSettings,
  isApiKeyOptional,
  isLocalhostBaseUrl,
  isReasoningModelName,
  maskApiKey,
  MAX_AI_TIMEOUT_MS,
  resolveAnthropicMessagesUrl,
  resolveOpenAiChatUrl,
  saveAiSettings,
  SettingsValidationError,
  validateBaseUrl,
} from "../src/lib/aiSettings";
import { runAssetBacktest } from "../src/lib/backtest";
import {
  computePerformanceDigest,
  computePortfolioRiskMetrics,
  estimateTradeFee,
  evaluateCircuitBreaker,
  evaluatePreTradeGate,
} from "../src/lib/discipline";
import {
  annualizedVolatility,
  atr,
  computeIndicators,
  computeIndicatorTimeline,
  computeRelativeStrength20d,
  rsi,
  scoreTechnicalSignals,
  sma,
} from "../src/lib/indicators";
import {
  detectCategory,
  detectCurrency,
  fetchAssetFundamentals,
  parseGoogleNewsRss,
  resampleCandlesTo4h,
  searchTickers,
  testMarketDataConnection,
  validateSymbol,
} from "../src/lib/marketData";
import { calculatePositionSize } from "../src/lib/positionSizer";
import {
  EDUCATIONAL_DISCLAIMER,
  generateRecommendation,
  snapToIdxTick,
} from "../src/lib/recommendation";
import { scoreCryptoRegime, scoreEquityRegime } from "../src/lib/regime";
import { checkSameOriginJsonRequest } from "../src/lib/requestGuard";
import {
  formatPct,
  formatPrice,
  formatQuantity,
  formatSignedPrice,
  usdPriceDecimals,
} from "../src/lib/format";
import {
  closePaperPosition,
  createDefaultWallet,
  exportBackupJson,
  exportJournalCsv,
  importBackupJson,
  loadPaperWallet,
  openPaperPosition,
  partialClosePaperPosition,
  syncPositionExcursions,
  updatePaperPositionLevels,
} from "../src/lib/storage";
import {
  getBenchmarkSymbol,
  isValidSymbol,
  parseHorizon,
  parseRegimeMode,
  parseTimeframe,
} from "../src/lib/symbols";
import {
  detectDistributionDays,
  detectFollowThroughDay,
  evaluateOfficialSkillSignals,
  parsePlaybookId,
  resolvePlaybook,
} from "../src/lib/tradingSkills";
import type {
  AssetFundamentals,
  AssetMeta,
  Candle,
  ClosedTrade,
  RegimeSummary,
} from "../src/lib/types";

function makeCandles(
  closes: number[],
  opts?: { spreadPct?: number; volume?: number; lastVolume?: number }
): Candle[] {
  const spread = opts?.spreadPct ?? 0.015;
  const baseVolume = opts?.volume ?? 1_000_000;
  const start = Date.UTC(2025, 0, 1);

  return closes.map((close, idx) => {
    const prev = idx > 0 ? closes[idx - 1] : close;
    const open = prev;
    const high = Math.max(open, close) * (1 + spread);
    const low = Math.min(open, close) * (1 - spread);
    const date = new Date(start + idx * 86_400_000).toISOString().slice(0, 10);
    const isLast = idx === closes.length - 1;
    return {
      time: date,
      open,
      high,
      low,
      close,
      volume: isLast && opts?.lastVolume !== undefined ? opts.lastVolume : baseVolume,
    };
  });
}

function makeUptrendSeries(count: number, start = 100, step = 0.6): Candle[] {
  const closes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    // Gentle oscillation around an uptrend so RSI stays healthy (~50-65)
    const wave = Math.sin(i * 0.7) * 1.5;
    closes.push(Number((start + i * step + wave).toFixed(2)));
  }
  return makeCandles(closes, { spreadPct: 0.012, volume: 1_000_000, lastVolume: 1_400_000 });
}

function makeDowntrendSeries(count: number, start = 300, step = 0.7): Candle[] {
  const closes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin(i * 0.6) * 1.2;
    closes.push(Math.max(5, Number((start - i * step + wave).toFixed(2))));
  }
  return makeCandles(closes, { spreadPct: 0.02, volume: 1_000_000, lastVolume: 1_500_000 });
}

function assertNoNaNDeep(obj: unknown, path = "root"): void {
  if (typeof obj === "number") {
    assert.ok(Number.isFinite(obj), `Expected finite number at ${path}, got ${obj}`);
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoNaNDeep(v, `${path}[${i}]`));
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      assertNoNaNDeep(v, `${path}.${k}`);
    }
  }
}

describe("marketData helpers", () => {
  it("validateSymbol accepts valid symbols and normalizes case/whitespace", () => {
    assert.equal(validateSymbol(" bbca.jk "), "BBCA.JK");
    assert.equal(validateSymbol("^jkse"), "^JKSE");
    assert.equal(validateSymbol("btc-usd"), "BTC-USD");
    assert.equal(validateSymbol("gc=f"), "GC=F");
    assert.equal(validateSymbol("NVDA"), "NVDA");
  });

  it("validateSymbol rejects invalid lengths and injection patterns", () => {
    const badInputs = [
      "",
      "   ",
      "INVALID_SYMBOL_999", // >15 chars
      "../etc/passwd",
      "AAPL?range=max",
      "AAPL&foo=1",
      "AAPL/BBCA",
      "BBCA.JK;rm",
      "<script>",
      "AA..BB",
    ];

    for (const bad of badInputs) {
      assert.throws(() => validateSymbol(bad), /tidak valid|wajib/i, `Should reject: ${bad}`);
    }
  });

  it("detectCurrency and detectCategory classify assets accurately", () => {
    assert.equal(detectCurrency("BBCA.JK"), "IDR");
    assert.equal(detectCurrency("bbca.jk"), "IDR");
    assert.equal(detectCurrency("NVDA"), "USD");
    assert.equal(detectCurrency("BTC-USD"), "USD");
    assert.equal(detectCurrency("GC=F"), "USD");

    assert.equal(detectCategory("BBCA.JK"), "idx_stock");
    assert.equal(detectCategory("BTC-USD"), "crypto");
    assert.equal(detectCategory("ETH-USDT"), "crypto");
    assert.equal(detectCategory("GC=F"), "commodity");
    assert.equal(detectCategory("GLD"), "commodity");
    assert.equal(detectCategory("NVDA"), "us_stock");
  });
});

describe("technical indicators", () => {
  it("computes SMA accurately and returns null on short input", () => {
    assert.equal(sma([10, 20, 30, 40, 50], 3), 40);
    assert.equal(sma([10, 20], 5), null);
    assert.equal(sma([], 1), null);
  });

  it("computes Wilder RSI safely across edge cases", () => {
    assert.equal(rsi([100, 101, 102], 14), null);

    // Strictly rising -> RSI 100
    const rising = Array.from({ length: 25 }, (_, i) => 100 + i * 2);
    assert.equal(rsi(rising, 14), 100);

    // Strictly falling -> RSI 0
    const falling = Array.from({ length: 25 }, (_, i) => 200 - i * 2);
    assert.equal(rsi(falling, 14), 0);

    // Completely flat -> RSI 50 (no division by zero)
    const flat = Array.from({ length: 25 }, () => 100);
    assert.equal(rsi(flat, 14), 50);

    // Mixed series -> between 0 and 100
    const mixed = Array.from(
      { length: 40 },
      (_, i) => 100 + Math.sin(i * 0.8) * 5 + i * 0.2
    );
    const val = rsi(mixed, 14);
    assert.ok(val !== null && val > 0 && val < 100);
  });

  it("computes ATR and annualizedVolatility without NaN", () => {
    const candles = makeUptrendSeries(30, 100, 0.5);
    const atrVal = atr(candles, 14);
    assert.ok(atrVal !== null && atrVal > 0 && Number.isFinite(atrVal));

    assert.equal(atr(candles.slice(0, 10), 14), null);

    const vol = annualizedVolatility(candles.map((c) => c.close));
    assert.ok(vol !== null && vol >= 0 && Number.isFinite(vol));
    assert.equal(annualizedVolatility([100, 101, 102]), null);
  });

  it("computeIndicators handles empty and very short arrays cleanly", () => {
    assertNoNaNDeep(computeIndicators([]));
    assertNoNaNDeep(computeIndicators(makeCandles([100, 102, 101])));
  });
});

describe("regime gate scoring", () => {
  it("scores strong equity uptrend + low VIX as RISK_ON (85% ceiling)", () => {
    const spy = makeUptrendSeries(220, 400, 0.7);
    const jkse = makeUptrendSeries(220, 6500, 5);
    const vix = makeCandles([14, 13.5, 13.2]);

    const res = scoreEquityRegime({ spy, jkse, vix });
    assert.equal(res.market, "equity");
    assert.equal(res.zone, "RISK_ON");
    assert.equal(res.maxExposurePct, 85);
    assert.ok(res.score >= 80);
    assert.equal(res.components.length, 3);
    assert.ok(res.components.every((c) => c.available));
  });

  it("scores bearish equity market + elevated VIX as RISK_OFF (20% ceiling)", () => {
    const spy = makeDowntrendSeries(220, 550, 1.0);
    const jkse = makeDowntrendSeries(220, 7500, 8);
    const vix = makeCandles([28, 31, 34]);

    const res = scoreEquityRegime({ spy, jkse, vix });
    assert.equal(res.zone, "RISK_OFF");
    assert.equal(res.maxExposurePct, 20);
    assert.ok(res.score <= 39);
  });

  it("redistributes weights proportionally when components are missing", () => {
    const spy = makeUptrendSeries(220, 400, 0.8);
    // Only SPY available, JKSE and VIX missing
    const partial = scoreEquityRegime({ spy, jkse: null, vix: null });
    const spyComponent = partial.components[0];

    assert.equal(spyComponent.available, true);
    assert.equal(partial.components[1].available, false);
    assert.equal(partial.components[1].score, null);
    assert.equal(partial.components[2].available, false);
    assert.equal(partial.components[2].score, null);

    // Score must equal SPY's own score after 100% proportional redistribution
    assert.equal(partial.score, spyComponent.score);
    assert.equal(partial.zone, "RISK_ON");
  });

  it("scores crypto regime and redistributes cleanly when funding rate is null", () => {
    const btc = makeUptrendSeries(220, 50_000, 180);
    const eth = makeUptrendSeries(220, 2_500, 10);
    const sol = makeUptrendSeries(220, 100, 0.6);

    const withFunding = scoreCryptoRegime({
      btc,
      alts: [eth, sol],
      fundingRate: 0.0001, // 0.01% healthy
    });
    assert.equal(withFunding.market, "crypto");
    assert.equal(withFunding.zone, "RISK_ON");
    assert.equal(withFunding.maxExposurePct, 85);

    const withoutFunding = scoreCryptoRegime({
      btc,
      alts: [eth, sol],
      fundingRate: null,
    });
    const fundingComp = withoutFunding.components.find((c) =>
      c.name.toLowerCase().includes("funding")
    );
    assert.equal(fundingComp?.available, false);
    assert.equal(fundingComp?.score, null);
    assert.equal(withoutFunding.zone, "RISK_ON");

    const bearishCrypto = scoreCryptoRegime({
      btc: makeDowntrendSeries(220, 90_000, 200),
      alts: [makeDowntrendSeries(220, 4_000, 12)],
      fundingRate: -0.0003,
    });
    assert.equal(bearishCrypto.zone, "RISK_OFF");
    assert.equal(bearishCrypto.maxExposurePct, 20);
  });
});

describe("recommendation engine & Regime Gate", () => {
  const bbcaMeta: AssetMeta = {
    symbol: "BBCA.JK",
    name: "Bank Central Asia Tbk",
    currency: "IDR",
    category: "idx_stock",
    exchange: "JKT",
  };

  const riskOnRegime: RegimeSummary = {
    market: "equity",
    score: 88,
    zone: "RISK_ON",
    maxExposurePct: 85,
    postureLabel: "Risk-On (Kondusif)",
    summary: "Pasar kondusif.",
    components: [],
    updatedAt: new Date().toISOString(),
  };

  const riskOffRegime: RegimeSummary = {
    market: "equity",
    score: 22,
    zone: "RISK_OFF",
    maxExposurePct: 20,
    postureLabel: "Risk-Off (Prioritas Kas)",
    summary: "Pasar defensif.",
    components: [],
    updatedAt: new Date().toISOString(),
  };

  it("produces BUY on constructive uptrend in RISK_ON and downgrades to HOLD in RISK_OFF", () => {
    // Construct steady uptrend ending with slight healthy pullback so RSI is ~50-65
    const closes: number[] = [];
    for (let i = 0; i < 230; i += 1) {
      closes.push(8000 + i * 10 + Math.sin(i * 0.6) * 40);
    }
    // Slight 2-day pullback keeping price well above SMA20/SMA50/SMA200
    closes.push(closes[closes.length - 1] - 35);
    closes.push(closes[closes.length - 1] + 25);

    const candles = makeCandles(closes, {
      spreadPct: 0.01,
      volume: 10_000_000,
      lastVolume: 15_000_000,
    });

    const shortRiskOn = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      candles,
      "short_term",
      riskOnRegime
    );
    assert.equal(shortRiskOn.signal, "BUY");
    assert.equal(shortRiskOn.signalLabelId, "BELI");
    assert.equal(shortRiskOn.regimeDowngraded, false);
    assert.equal(shortRiskOn.disclaimer, EDUCATIONAL_DISCLAIMER);
    assertNoNaNDeep(shortRiskOn);

    const shortRiskOff = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      candles,
      "short_term",
      riskOffRegime
    );
    assert.equal(shortRiskOff.signal, "HOLD");
    assert.equal(shortRiskOff.signalLabelId, "TUNGGU");
    assert.equal(shortRiskOff.regimeDowngraded, true);
    assert.ok(
      shortRiskOff.warnings.some((w) => /regime gate|risk-off|kas/i.test(w))
    );

    const longRiskOn = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      candles,
      "long_term",
      riskOnRegime
    );
    assert.equal(longRiskOn.signal, "BUY");
    assert.equal(longRiskOn.horizon, "long_term");
    // Long-term targets (+18% / +35%) should be wider than short-term ATR targets here
    assert.ok(longRiskOn.levels.target1 > shortRiskOn.levels.target1);
    assert.ok(longRiskOn.levels.target2 > longRiskOn.levels.target1);
    assert.ok(longRiskOn.levels.stopLoss < longRiskOn.indicators.price);
  });

  it("degrades gracefully with fewer than 20 candles and zero NaN", () => {
    const shortCandles = makeCandles([9500, 9550, 9600, 9580, 9620, 9650, 9700, 9680]);
    const rec = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      shortCandles,
      "short_term",
      riskOnRegime
    );

    assertNoNaNDeep(rec);
    assert.ok(rec.levels.stopLoss > 0);
    assert.ok(rec.levels.stopLoss < rec.indicators.price);
    assert.ok(rec.levels.target1 > rec.indicators.price);
    assert.ok(rec.levels.target2 > rec.levels.target1);
    assert.ok(rec.warnings.some((w) => /terbatas|< 20/i.test(w)));
  });
});

describe("position sizer", () => {
  it("enforces IDX 100-share lot rounding and affordability caps", () => {
    // Capital Rp 100,000,000; 1.5% risk = Rp 1,500,000; entry 10,000; SL 9,500 (risk/share = 500)
    // Raw qty = 3,000 shares = 30 lots
    const res = calculatePositionSize({
      capital: 100_000_000,
      riskPercent: 1.5,
      entryPrice: 10_000,
      stopLossPrice: 9_500,
      currency: "IDR",
      isIdxStock: true,
      maxExposurePct: 85,
    });

    assert.equal(res.valid, true);
    assert.equal(res.lots, 30);
    assert.equal(res.quantity, 3_000);
    assert.equal(res.positionValue, 30_000_000);
    assert.equal(res.maxRiskAmount, 1_500_000);
    assert.equal(res.actualRiskAmount, 1_500_000);
    assert.equal(res.portfolioAllocationPct, 30);
    assert.equal(res.exceedsRegimeCeiling, false);

    // Floor non-exact lot count: risk 1% of 10,000,000 = 100,000; risk/share = 600 => raw 166.6 => 1 lot (100 shares)
    const floored = calculatePositionSize({
      capital: 10_000_000,
      riskPercent: 1,
      entryPrice: 10_000,
      stopLossPrice: 9_400,
      currency: "IDR",
      isIdxStock: true,
    });
    assert.equal(floored.valid, true);
    assert.equal(floored.lots, 1);
    assert.equal(floored.quantity, 100);

    // Zero-lot warning when budget is too small for 1 lot
    const zeroLot = calculatePositionSize({
      capital: 1_000_000,
      riskPercent: 1,
      entryPrice: 10_000,
      stopLossPrice: 9_500,
      currency: "IDR",
      isIdxStock: true,
    });
    assert.equal(zeroLot.valid, true);
    assert.equal(zeroLot.lots, 0);
    assert.equal(zeroLot.quantity, 0);
    assert.ok(zeroLot.warnings.some((w) => /1 lot/i.test(w)));
  });

  it("supports fractional sizing for US stocks and crypto", () => {
    // $10,000 capital, 1.5% risk = $150; BTC entry $90,000, SL $85,000 => risk/unit $5,000 => 0.03 BTC
    const btc = calculatePositionSize({
      capital: 10_000,
      riskPercent: 1.5,
      entryPrice: 90_000,
      stopLossPrice: 85_000,
      currency: "USD",
      isIdxStock: false,
      maxExposurePct: 50,
    });

    assert.equal(btc.valid, true);
    assert.equal(btc.lots, null);
    assert.equal(btc.quantity, 0.03);
    assert.equal(btc.positionValue, 2_700);
    assert.equal(btc.portfolioAllocationPct, 27);
    assert.equal(btc.exceedsRegimeCeiling, false);
  });

  it("rejects invalid stop-loss and out-of-range inputs", () => {
    const badSl = calculatePositionSize({
      capital: 10_000,
      riskPercent: 1.5,
      entryPrice: 100,
      stopLossPrice: 105, // >= entry
      currency: "USD",
      isIdxStock: false,
    });
    assert.equal(badSl.valid, false);
    assert.ok(badSl.error && badSl.error.length > 0);

    const equalSl = calculatePositionSize({
      capital: 10_000,
      riskPercent: 1.5,
      entryPrice: 100,
      stopLossPrice: 100,
      currency: "USD",
      isIdxStock: false,
    });
    assert.equal(equalSl.valid, false);

    const badRisk = calculatePositionSize({
      capital: 10_000,
      riskPercent: 15, // > 10%
      entryPrice: 100,
      stopLossPrice: 95,
      currency: "USD",
      isIdxStock: false,
    });
    assert.equal(badRisk.valid, false);
  });

  it("flags regime exposure ceiling exceedance", () => {
    // 2% risk with tight 4% SL => 50% allocation > 20% RISK_OFF ceiling
    const res = calculatePositionSize({
      capital: 10_000,
      riskPercent: 2,
      entryPrice: 100,
      stopLossPrice: 96,
      currency: "USD",
      isIdxStock: false,
      maxExposurePct: 20,
    });

    assert.equal(res.valid, true);
    assert.equal(res.portfolioAllocationPct, 50);
    assert.equal(res.exceedsRegimeCeiling, true);
    assert.ok(res.warnings.some((w) => /regime gate|batas eksposur/i.test(w)));
  });

  it("accounts for buy fees in affordability caps so 100%-cash positions succeed in openPaperPosition", () => {
    // IDX stock: capital Rp 10,010,000 can buy 10 lots principal (Rp 10M),
    // but 10 lots + 0.15% fee = Rp 10,015,000 > capital, so cap must yield 9 lots.
    const idxCapital = 10_010_000;
    const idxSize = calculatePositionSize({
      capital: idxCapital,
      riskPercent: 10,
      entryPrice: 10_000,
      stopLossPrice: 9_900,
      currency: "IDR",
      isIdxStock: true,
    });
    assert.equal(idxSize.valid, true);
    assert.equal(idxSize.lots, 9);
    const idxFee = estimateTradeFee(idxSize.positionValue, "idx_stock", "buy");
    assert.ok(idxSize.positionValue + idxFee.feeAmount <= idxCapital);

    const idxWallet = { ...createDefaultWallet(), cashIDR: idxCapital };
    const idxOpen = openPaperPosition(idxWallet, {
      symbol: "BBCA.JK",
      name: "Bank Central Asia Tbk",
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice: 10_000,
      quantity: idxSize.quantity,
      lots: idxSize.lots,
      stopLoss: 9_900,
      target: 10_500,
      thesis: "100% cash affordability with entry fee",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(idxOpen.ok, true);

    // US stock: $10,000 capital with 0.10% buy fee must keep positionValue + entryFee <= capital
    const usdCapital = 10_000;
    const usdSize = calculatePositionSize({
      capital: usdCapital,
      riskPercent: 10,
      entryPrice: 100,
      stopLossPrice: 99,
      currency: "USD",
      isIdxStock: false,
    });
    assert.equal(usdSize.valid, true);
    assert.ok(usdSize.quantity > 0);
    const usdFee = estimateTradeFee(usdSize.positionValue, "us_stock", "buy");
    assert.ok(usdSize.positionValue + usdFee.feeAmount <= usdCapital);

    const usdWallet = { ...createDefaultWallet(), cashUSD: usdCapital };
    const usdOpen = openPaperPosition(usdWallet, {
      symbol: "NVDA",
      name: "NVIDIA Corp.",
      currency: "USD",
      category: "us_stock",
      horizon: "short_term",
      entryPrice: 100,
      quantity: usdSize.quantity,
      lots: null,
      stopLoss: 99,
      target: 105,
      thesis: "100% cash affordability with entry fee",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(usdOpen.ok, true);

    // Fee-rounding edge cases: rounded feeAmount (+0.005) must still pass openPaperPosition
    for (const tc of [
      { capital: 1_000, entryPrice: 3, stopLossPrice: 2.99 },
      { capital: 500, entryPrice: 7, stopLossPrice: 6.95 },
    ]) {
      const sz = calculatePositionSize({
        capital: tc.capital,
        riskPercent: 10,
        entryPrice: tc.entryPrice,
        stopLossPrice: tc.stopLossPrice,
        currency: "USD",
        isIdxStock: false,
      });
      assert.equal(sz.valid, true);
      assert.ok(sz.quantity > 0);
      const opened = openPaperPosition(
        { ...createDefaultWallet(), cashUSD: tc.capital },
        {
          symbol: "TEST",
          name: "Test Inc.",
          currency: "USD",
          category: "us_stock",
          horizon: "short_term",
          entryPrice: tc.entryPrice,
          quantity: sz.quantity,
          lots: null,
          stopLoss: tc.stopLossPrice,
          target: tc.entryPrice * 1.1,
          thesis: "Fee rounding edge case",
          regimeAtEntry: "RISK_ON",
        }
      );
      assert.equal(opened.ok, true);
    }
  });
});

describe("4h candle resampling", () => {
  it("groups hourly candles into 4-hour UTC buckets accurately", () => {
    // 2025-01-01T00:00:00Z = 1735689600 (divisible by 14400)
    const baseTs = Math.floor(Date.UTC(2025, 0, 1, 0, 0, 0) / 1000);
    const hourly: Candle[] = [
      // Bucket 0: 00:00 - 03:59 UTC (intentionally out of order to verify chronological open/close)
      { time: baseTs + 3600 * 2, open: 105, high: 112, low: 103, close: 110, volume: 300 },
      { time: baseTs + 0, open: 100, high: 106, low: 98, close: 105, volume: 100 },
      { time: baseTs + 3600 * 1, open: 105, high: 108, low: 101, close: 105, volume: 200 },
      { time: baseTs + 3600 * 3, open: 110, high: 111, low: 107, close: 109, volume: 400 },
      // Bucket 1: 04:00 - 07:59 UTC
      { time: baseTs + 3600 * 4, open: 109, high: 115, low: 108, close: 114, volume: 500 },
      { time: baseTs + 3600 * 5, open: 114, high: 116, low: 110, close: 111, volume: 250 },
    ];

    const resampled = resampleCandlesTo4h(hourly);
    assert.equal(resampled.length, 2);

    assert.equal(resampled[0].time, baseTs);
    assert.equal(resampled[0].open, 100);
    assert.equal(resampled[0].high, 112);
    assert.equal(resampled[0].low, 98);
    assert.equal(resampled[0].close, 109);
    assert.equal(resampled[0].volume, 1000);

    assert.equal(resampled[1].time, baseTs + 14_400);
    assert.equal(resampled[1].open, 109);
    assert.equal(resampled[1].high, 116);
    assert.equal(resampled[1].low, 108);
    assert.equal(resampled[1].close, 111);
    assert.equal(resampled[1].volume, 750);
  });

  it("handles empty arrays and filters invalid candles cleanly", () => {
    assert.deepEqual(resampleCandlesTo4h([]), []);
    const baseTs = Math.floor(Date.UTC(2025, 0, 1, 0, 0, 0) / 1000);
    const filtered = resampleCandlesTo4h([
      { time: baseTs, open: -10, high: 10, low: 5, close: 8, volume: 100 },
      { time: baseTs + 3600, open: 50, high: 55, low: 48, close: 52, volume: 200 },
    ]);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].open, 50);
    assert.equal(filtered[0].close, 52);
  });
});

describe("discipline engine (fees, circuit breaker, pre-trade gate)", () => {
  function makeClosedTrade(overrides: Partial<ClosedTrade>): ClosedTrade {
    return {
      id: `t_${Math.random().toString(36).slice(2, 8)}`,
      symbol: "NVDA",
      name: "NVIDIA",
      currency: "USD",
      category: "us_stock",
      horizon: "short_term",
      entryPrice: 100,
      exitPrice: 95,
      quantity: 10,
      lots: null,
      stopLoss: 95,
      target: 115,
      thesis: "Breakout di atas SMA20 dengan volume tinggi",
      regimeAtEntry: "RISK_ON",
      openedAt: "2026-05-01T00:00:00.000Z",
      closedAt: "2026-05-02T00:00:00.000Z",
      exitReason: "Stop Loss",
      postmortem: "Disiplin cut loss",
      realizedPnl: -50,
      realizedPnlPct: -5,
      ...overrides,
    };
  }

  it("estimates realistic transaction fees for IDX and global/crypto/commodity assets", () => {
    assert.deepEqual(estimateTradeFee(10_000_000, "idx_stock", "buy"), {
      feeRatePct: 0.15,
      feeAmount: 15_000,
    });
    assert.deepEqual(estimateTradeFee(10_000_000, "idx_stock", "sell"), {
      feeRatePct: 0.25,
      feeAmount: 25_000,
    });
    assert.deepEqual(estimateTradeFee(2_000, "us_stock", "buy"), {
      feeRatePct: 0.1,
      feeAmount: 2,
    });
    assert.deepEqual(estimateTradeFee(2_000, "crypto", "sell"), {
      feeRatePct: 0.1,
      feeAmount: 2,
    });
    assert.deepEqual(estimateTradeFee(1_500, "commodity", "buy"), {
      feeRatePct: 0.1,
      feeAmount: 1.5,
    });
    assert.deepEqual(estimateTradeFee(0, "idx_stock", "buy"), {
      feeRatePct: 0.15,
      feeAmount: 0,
    });
  });

  it("evaluates Circuit Breaker states: CLEAR, COOLDOWN (3 losses), and BLOCKED (weekly/monthly drawdown)", () => {
    const now = new Date("2026-05-15T12:00:00.000Z");
    const equityUsd = 10_000;
    const rate = 16_000;

    // 1. CLEAR: 2 losses then a win, small drawdown
    const clearStatus = evaluateCircuitBreaker(
      [
        makeClosedTrade({ closedAt: "2026-05-14T10:00:00.000Z", realizedPnl: 120 }),
        makeClosedTrade({ closedAt: "2026-05-13T10:00:00.000Z", realizedPnl: -80 }),
        makeClosedTrade({ closedAt: "2026-05-12T10:00:00.000Z", realizedPnl: -90 }),
      ],
      equityUsd,
      rate,
      now
    );
    assert.equal(clearStatus.state, "CLEAR");
    assert.equal(clearStatus.allowNewEntries, true);
    assert.equal(clearStatus.consecutiveLosses, 0);

    // 2. COOLDOWN: 3 consecutive small losses (< 5% weekly drawdown)
    const cooldownStatus = evaluateCircuitBreaker(
      [
        makeClosedTrade({ closedAt: "2026-05-14T12:00:00.000Z", realizedPnl: -100 }),
        makeClosedTrade({ closedAt: "2026-05-13T12:00:00.000Z", realizedPnl: -100 }),
        makeClosedTrade({ closedAt: "2026-05-12T12:00:00.000Z", realizedPnl: -100 }),
        makeClosedTrade({ closedAt: "2026-05-10T12:00:00.000Z", realizedPnl: 250 }),
      ],
      equityUsd,
      rate,
      now
    );
    assert.equal(cooldownStatus.state, "COOLDOWN");
    assert.equal(cooldownStatus.allowNewEntries, false);
    assert.equal(cooldownStatus.consecutiveLosses, 3);
    assert.equal(cooldownStatus.weeklyPnlPct, -0.5);

    // 3. BLOCKED via 7-day drawdown <= -5% (including IDR trade conversion)
    const weeklyBlocked = evaluateCircuitBreaker(
      [
        // -Rp 9,600,000 / 16,000 = -$600 => -6% of $10,000
        makeClosedTrade({
          symbol: "BBCA.JK",
          currency: "IDR",
          category: "idx_stock",
          closedAt: "2026-05-14T10:00:00.000Z",
          realizedPnl: -9_600_000,
        }),
      ],
      equityUsd,
      rate,
      now
    );
    assert.equal(weeklyBlocked.state, "BLOCKED");
    assert.equal(weeklyBlocked.allowNewEntries, false);
    assert.equal(weeklyBlocked.weeklyPnlPct, -6);

    // 4. BLOCKED via 30-day drawdown <= -10% (older than 7d so weekly is 0%)
    const monthlyBlocked = evaluateCircuitBreaker(
      [
        makeClosedTrade({ closedAt: "2026-04-25T10:00:00.000Z", realizedPnl: -600 }),
        makeClosedTrade({ closedAt: "2026-04-20T10:00:00.000Z", realizedPnl: -500 }),
      ],
      equityUsd,
      rate,
      now
    );
    assert.equal(monthlyBlocked.state, "BLOCKED");
    assert.equal(monthlyBlocked.allowNewEntries, false);
    assert.equal(monthlyBlocked.weeklyPnlPct, 0);
    assert.equal(monthlyBlocked.monthlyPnlPct, -11);
  });

  it("evaluates Pre-Trade Discipline Gate across blocking and warning conditions", () => {
    const clearCb = evaluateCircuitBreaker([], 10_000, 16_000);
    const blockedCb = {
      state: "BLOCKED" as const,
      consecutiveLosses: 4,
      weeklyPnlPct: -6,
      monthlyPnlPct: -12,
      reason: "Drawdown batas terlampaui.",
      allowNewEntries: false,
    };
    const cooldownCb = {
      state: "COOLDOWN" as const,
      consecutiveLosses: 3,
      weeklyPnlPct: -2,
      monthlyPnlPct: -2,
      reason: "3 kerugian beruntun.",
      allowNewEntries: false,
    };

    // All 5 pass
    const clean = evaluatePreTradeGate({
      hasValidStopLoss: true,
      thesis: "Harga mantul dari support SMA20 dengan volume tinggi",
      riskPercent: 1.5,
      exceedsRegimeCeiling: false,
      regimeZone: "RISK_ON",
      circuitBreaker: clearCb,
    });
    assert.equal(clean.passed, true);
    assert.equal(clean.blocked, false);
    assert.equal(clean.checks.length, 5);
    assert.ok(clean.checks.every((c) => c.passed));

    // Invalid Stop-Loss blocks entry
    const noSl = evaluatePreTradeGate({
      hasValidStopLoss: false,
      thesis: "Thesis cukup panjang dan terstruktur",
      riskPercent: 1.5,
      exceedsRegimeCeiling: false,
      regimeZone: "RISK_ON",
      circuitBreaker: clearCb,
    });
    assert.equal(noSl.blocked, true);
    assert.equal(noSl.passed, false);

    // BLOCKED Circuit Breaker blocks entry
    const cbBlocked = evaluatePreTradeGate({
      hasValidStopLoss: true,
      thesis: "Thesis cukup panjang dan terstruktur",
      riskPercent: 1.5,
      exceedsRegimeCeiling: false,
      regimeZone: "RISK_ON",
      circuitBreaker: blockedCb,
    });
    assert.equal(cbBlocked.blocked, true);

    // COOLDOWN + short thesis + high risk + exceeds regime ceiling -> warnings only, not hard blocked
    const warningsOnly = evaluatePreTradeGate({
      hasValidStopLoss: true,
      thesis: "beli",
      riskPercent: 3,
      exceedsRegimeCeiling: true,
      regimeZone: "RISK_OFF",
      circuitBreaker: cooldownCb,
    });
    assert.equal(warningsOnly.blocked, false);
    assert.equal(warningsOnly.passed, false);
    assert.equal(
      warningsOnly.checks.filter((c) => !c.passed).length,
      4
    );
  });
});

describe("long-term fundamentals integration", () => {
  const meta: AssetMeta = {
    symbol: "BBRI.JK",
    name: "Bank Rakyat Indonesia Tbk",
    currency: "IDR",
    category: "idx_stock",
    exchange: "JKT",
  };
  const riskOnRegime: RegimeSummary = {
    market: "equity",
    score: 85,
    zone: "RISK_ON",
    maxExposurePct: 85,
    postureLabel: "Risk-On (Kondusif)",
    summary: "Kondusif.",
    components: [],
    updatedAt: new Date().toISOString(),
  };

  it("adds valuation insights in long_term mode and ignores fundamentals in short_term mode", () => {
    const candles = makeUptrendSeries(220, 4500, 4);
    const attractiveFundamentals: AssetFundamentals = {
      available: true,
      marketCap: 700_000_000_000_000,
      peRatio: 12.5,
      priceToBook: 1.8,
      dividendYieldPct: 5.2,
      sector: "Financial Services",
      industry: "Banks",
      exchange: "JKT",
    };
    const premiumFundamentals: AssetFundamentals = {
      available: true,
      marketCap: 900_000_000_000_000,
      peRatio: 52.4,
      priceToBook: 6.5,
      dividendYieldPct: 0.5,
      sector: "Technology",
      industry: "Software",
      exchange: "NMS",
    };

    const longWithGoodFund = generateRecommendation(
      "BBRI.JK",
      meta,
      candles,
      "long_term",
      riskOnRegime,
      attractiveFundamentals
    );
    assert.ok(longWithGoodFund.reasons.some((r) => /PER.*menarik/i.test(r)));
    assert.ok(longWithGoodFund.reasons.some((r) => /PBV.*wajar/i.test(r)));
    assert.ok(longWithGoodFund.reasons.some((r) => /dividen.*menarik/i.test(r)));

    const longWithPremiumFund = generateRecommendation(
      "BBRI.JK",
      meta,
      candles,
      "long_term",
      riskOnRegime,
      premiumFundamentals
    );
    assert.ok(
      longWithPremiumFund.warnings.some((w) => /PER.*premium/i.test(w))
    );
    assert.ok(longWithGoodFund.confidence >= longWithPremiumFund.confidence);

    const shortWithFund = generateRecommendation(
      "BBRI.JK",
      meta,
      candles,
      "short_term",
      riskOnRegime,
      attractiveFundamentals
    );
    assert.ok(!shortWithFund.reasons.some((r) => /PER|PBV|dividen/i.test(r)));
  });
});

describe("aiNarrator status, error diagnostics, and chat fallback", () => {
  const sampleMeta: AssetMeta = {
    symbol: "BBCA.JK",
    name: "Bank Central Asia Tbk",
    currency: "IDR",
    category: "idx_stock",
  };
  const sampleRegime: RegimeSummary = {
    market: "equity",
    score: 75,
    zone: "NEUTRAL",
    maxExposurePct: 50,
    postureLabel: "Netral",
    summary: "Netral.",
    components: [],
    updatedAt: new Date().toISOString(),
  };

  const noSettingsFile = path.join(
    os.tmpdir(),
    "litrade-nonexistent-test-settings.json"
  );

  it("getLlmStatus reflects env configuration without leaking API keys", () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevUrl = process.env.ANTHROPIC_BASE_URL;
    const prevModel = process.env.ANTHROPIC_MODEL;

    try {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_BASE_URL;
      delete process.env.ANTHROPIC_MODEL;

      const unsetStatus = getLlmStatus(noSettingsFile);
      assert.equal(unsetStatus.configured, false);
      assert.equal(unsetStatus.model, "claude-3-5-sonnet-latest");
      assert.equal(unsetStatus.baseUrlHost, "api.anthropic.com");

      const secret = "sk-ant-super-secret-test-key-999";
      process.env.ANTHROPIC_API_KEY = secret;
      process.env.ANTHROPIC_BASE_URL = "https://proxy.example.com:8443/v1";
      process.env.ANTHROPIC_MODEL = "claude-sonnet-4-20250514";

      const setStatus = getLlmStatus(noSettingsFile);
      assert.equal(setStatus.configured, true);
      assert.equal(setStatus.model, "claude-sonnet-4-20250514");
      assert.equal(setStatus.baseUrlHost, "proxy.example.com:8443");
      assert.ok(!JSON.stringify(setStatus).includes(secret));
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = prevUrl;
      if (prevModel === undefined) delete process.env.ANTHROPIC_MODEL;
      else process.env.ANTHROPIC_MODEL = prevModel;
    }
  });

  it("chatWithAi validates inputs and provides grounded deterministic Indonesian fallback", async () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;

    try {
      await assert.rejects(
        () => chatWithAi({ message: "   ", history: [] }, noSettingsFile),
        InvalidChatRequestError
      );
      await assert.rejects(
        () => chatWithAi({ message: "a".repeat(1001), history: [] }, noSettingsFile),
        InvalidChatRequestError
      );

      const res = await chatWithAi(
        {
          message: "Jelaskan sinyal dan risikonya",
          history: [],
          context: {
            symbol: "BBCA.JK",
            name: "Bank Central Asia Tbk",
            currency: "IDR",
            horizon: "short_term",
            signal: "HOLD",
            signalLabelId: "TUNGGU",
            price: 9500,
            rsi14: 54.2,
            stopLoss: 9100,
            target1: 10200,
            regimeZone: "NEUTRAL",
            regimeScore: 60,
          },
        },
        noSettingsFile
      );

      assert.equal(res.aiMode, "rule_based");
      assert.equal(res.error, undefined);
      assert.ok(res.reply.includes("BBCA.JK"));
      assert.ok(res.reply.includes("TUNGGU"));
      assert.ok(res.reply.includes("54.2"));
      assert.ok(res.reply.includes("ANTHROPIC_API_KEY"));
    } finally {
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it("chatWithAi trims history to last 8 turns and handles LLM errors without leaking keys", async () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevModel = process.env.ANTHROPIC_MODEL;
    const origFetch = globalThis.fetch;
    const secret = "sk-ant-secret-chat-key-777";

    try {
      process.env.ANTHROPIC_API_KEY = secret;
      process.env.ANTHROPIC_MODEL = "claude-test-v2";

      // 1. chatWithAi trims history to last 8 turns and returns anthropic_llm on success
      let sentMessagesCount = 0;
      let sentChatMaxTokens = 0;
      globalThis.fetch = (async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>;
          max_tokens?: number;
        };
        sentMessagesCount = parsedBody.messages?.length ?? 0;
        sentChatMaxTokens = parsedBody.max_tokens ?? 0;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Penjelasan edukatif untuk BBCA.JK." }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const longHistory = Array.from({ length: 12 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `Pesan riwayat ke-${idx + 1}`,
      }));

      const okChat = await chatWithAi(
        {
          message: "Apakah cocok untuk swing?",
          history: longHistory,
          context: { symbol: "BBCA.JK", signalLabelId: "TUNGGU" },
        },
        noSettingsFile
      );
      assert.equal(okChat.aiMode, "anthropic_llm");
      assert.equal(okChat.model, "claude-test-v2");
      assert.equal(okChat.error, undefined);
      assert.equal(okChat.reply, "Penjelasan edukatif untuk BBCA.JK.");
      // Last 8 history messages (4 user + 4 assistant) + 1 new user message = 9
      assert.equal(sentMessagesCount, 9);
      assert.equal(sentChatMaxTokens, 2048);

      // 2. chatWithAi network error falls back cleanly with error message & no leaked key
      globalThis.fetch = (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch;

      const failedChat = await chatWithAi(
        {
          message: "Apa risikonya?",
          history: [],
          context: { symbol: "BBCA.JK", stopLoss: 9100, currency: "IDR" },
        },
        noSettingsFile
      );
      assert.equal(failedChat.aiMode, "rule_based");
      assert.equal(failedChat.model, "claude-test-v2");
      assert.ok(failedChat.error && failedChat.error.length > 0);
      assert.ok(!failedChat.error.includes(secret));
      assert.ok(failedChat.reply.includes("BBCA.JK"));
    } finally {
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.ANTHROPIC_MODEL;
      else process.env.ANTHROPIC_MODEL = prevModel;
    }
  });

  it("chatWithAi strips <think> blocks for reasoning models and preserves timeout constants", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-reasoning-"));
    const openaiSettings = path.join(tmpDir, "openai.json");
    const origFetch = globalThis.fetch;

    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-test-reasoning-key",
          model: "deepseek/deepseek-r1",
        },
        openaiSettings
      );

      assert.equal(DEFAULT_AI_TIMEOUT_MS, 45_000);
      assert.equal(MAX_AI_TIMEOUT_MS, 120_000);

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content:
                    "<think>Cek level stop-loss dari konteks.</think>\nGunakan stop-loss disiplin di Rp 9.100.",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch;

      const cleanChat = await chatWithAi(
        {
          message: "Bagaimana batas risikonya?",
          history: [],
          context: { symbol: "BBCA.JK", stopLoss: 9100, currency: "IDR" },
        },
        openaiSettings
      );
      assert.equal(cleanChat.aiMode, "anthropic_llm");
      assert.equal(cleanChat.reply, "Gunakan stop-loss disiplin di Rp 9.100.");
      assert.ok(!cleanChat.reply.includes("<think>"));
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("aiSettings & multi-provider LLM support", () => {
  it("maskApiKey masks empty, short, and standard API keys safely", () => {
    assert.equal(maskApiKey(""), "");
    assert.equal(maskApiKey("   "), "");
    assert.equal(maskApiKey("short"), "••••");
    assert.equal(maskApiKey("12345678"), "••••");
    assert.equal(maskApiKey("sk-ant-api03-abcdef1234"), "sk-ant••••1234");
  });

  it("validateBaseUrl accepts http/https URLs and rejects invalid protocols or empty strings", () => {
    assert.equal(
      validateBaseUrl("  http://localhost:11434/v1/// "),
      "http://localhost:11434/v1"
    );
    assert.equal(
      validateBaseUrl("https://openrouter.ai/api/v1/"),
      "https://openrouter.ai/api/v1"
    );
    assert.equal(
      validateBaseUrl("https://api.anthropic.com"),
      "https://api.anthropic.com"
    );

    const invalidUrls = [
      "",
      "   ",
      "ftp://example.com/v1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "not-a-valid-url",
    ];
    for (const bad of invalidUrls) {
      assert.throws(
        () => validateBaseUrl(bad),
        SettingsValidationError,
        `Should reject: ${bad}`
      );
    }
  });

  it("resolves OpenAI and Anthropic endpoint URLs cleanly without duplicate segments", () => {
    assert.equal(
      resolveOpenAiChatUrl("https://api.openai.com"),
      "https://api.openai.com/v1/chat/completions"
    );
    assert.equal(
      resolveOpenAiChatUrl("https://api.openai.com/v1"),
      "https://api.openai.com/v1/chat/completions"
    );
    assert.equal(
      resolveOpenAiChatUrl("https://openrouter.ai/api/v1/"),
      "https://openrouter.ai/api/v1/chat/completions"
    );
    assert.equal(
      resolveOpenAiChatUrl("http://localhost:11434/v1"),
      "http://localhost:11434/v1/chat/completions"
    );
    assert.equal(
      resolveOpenAiChatUrl("https://proxy.example.com/v1/chat/completions"),
      "https://proxy.example.com/v1/chat/completions"
    );

    assert.equal(
      resolveAnthropicMessagesUrl("https://api.anthropic.com"),
      "https://api.anthropic.com/v1/messages"
    );
    assert.equal(
      resolveAnthropicMessagesUrl("https://proxy.example.com/v1"),
      "https://proxy.example.com/v1/messages"
    );
    assert.equal(
      resolveAnthropicMessagesUrl("https://proxy.example.com/v1/messages"),
      "https://proxy.example.com/v1/messages"
    );
  });

  it("saveAiSettings and getPublicAiSettings persist safely, preserve key on partial update, clear on clearApiKey, and never leak raw key", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-settings-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;

    try {
      const secret = "sk-or-v1-secret-testing-9876543210";

      // 1. Initial save with OpenAI-compatible provider
      const saved = saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "https://openrouter.ai/api/v1/",
          apiKey: secret,
          model: "anthropic/claude-3.5-sonnet",
          timeoutMs: 15_000,
        },
        tmpFile
      );

      assert.equal(saved.enabled, true);
      assert.equal(saved.provider, "openai");
      assert.equal(saved.baseUrl, "https://openrouter.ai/api/v1");
      assert.equal(saved.model, "anthropic/claude-3.5-sonnet");
      assert.equal(saved.timeoutMs, 15_000);
      assert.equal(saved.hasApiKey, true);
      assert.equal(saved.apiKeyMasked, "sk-or-••••3210");
      assert.equal(saved.source, "file");
      assert.ok(!JSON.stringify(saved).includes(secret));
      assert.equal("apiKey" in saved, false);

      // 2. Partial update without apiKey preserves existing saved key
      const updated = saveAiSettings(
        {
          model: "gpt-4o-mini",
          timeoutMs: 180_000, // should clamp to 120000
        },
        tmpFile
      );
      assert.equal(updated.model, "gpt-4o-mini");
      assert.equal(updated.timeoutMs, 120_000);
      assert.equal(updated.hasApiKey, true);
      assert.equal(updated.apiKeyMasked, "sk-or-••••3210");
      assert.equal(updated.source, "file");
      assert.ok(!JSON.stringify(updated).includes(secret));

      // 3. Clearing key with clearApiKey: true removes key cleanly
      const cleared = saveAiSettings({ clearApiKey: true }, tmpFile);
      assert.equal(cleared.hasApiKey, false);
      assert.equal(cleared.apiKeyMasked, "");
      assert.equal(cleared.source, "none");

      const readBack = getPublicAiSettings(tmpFile);
      assert.equal(readBack.hasApiKey, false);
      assert.equal(readBack.model, "gpt-4o-mini");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it("testAiConnection supports OpenAI-compatible override without leaking API key", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-testconn-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const origFetch = globalThis.fetch;
    const secret = "sk-openai-super-secret-xyz999";

    try {
      let calledUrl = "";
      let calledAuth = "";
      let calledMaxTokens = 0;
      globalThis.fetch = (async (url, init) => {
        calledUrl = String(url);
        const headers = init?.headers as Record<string, string> | undefined;
        calledAuth = headers?.Authorization ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          max_tokens?: number;
        };
        calledMaxTokens = body.max_tokens ?? 0;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "<think>cek</think>OK siap!" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const res = await testAiConnection(
        {
          provider: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: secret,
          model: "gpt-4o-mini",
        },
        tmpFile
      );

      assert.equal(calledUrl, "https://openrouter.ai/api/v1/chat/completions");
      assert.equal(calledAuth, `Bearer ${secret}`);
      assert.equal(calledMaxTokens, 256);
      assert.equal(res.ok, true);
      assert.equal(res.provider, "openai");
      assert.equal(res.model, "gpt-4o-mini");
      assert.equal(res.baseUrlHost, "openrouter.ai");
      assert.equal(res.replyPreview, "OK siap!");
      assert.ok(res.latencyMs >= 0);
      assert.ok(!JSON.stringify(res).includes(secret));
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("symbols shared helpers", () => {
  it("isValidSymbol validates tickers and rejects '..' traversal or bad syntax", () => {
    assert.equal(isValidSymbol("BBCA.JK"), true);
    assert.equal(isValidSymbol(" btc-usd "), true);
    assert.equal(isValidSymbol("GC=F"), true);
    assert.equal(isValidSymbol("^JKSE"), true);

    assert.equal(isValidSymbol(".."), false);
    assert.equal(isValidSymbol("AA..BB"), false);
    assert.equal(isValidSymbol("../etc"), false);
    assert.equal(isValidSymbol(""), false);
    assert.equal(isValidSymbol("   "), false);
    assert.equal(isValidSymbol("ABCDEFGHIJKLMNOP"), false);
    assert.equal(isValidSymbol("AAPL?x=1"), false);
  });

  it("parseHorizon and parseTimeframe parse valid defaults and reject invalid values", () => {
    assert.equal(parseHorizon(null), "short_term");
    assert.equal(parseHorizon(""), "short_term");
    assert.equal(parseHorizon("short_term"), "short_term");
    assert.equal(parseHorizon("long_term"), "long_term");
    assert.equal(parseHorizon("intraday"), null);

    assert.equal(parseTimeframe(null), "1d");
    assert.equal(parseTimeframe(""), "1d");
    assert.equal(parseTimeframe("1h"), "1h");
    assert.equal(parseTimeframe("4h"), "4h");
    assert.equal(parseTimeframe("1d"), "1d");
    assert.equal(parseTimeframe("1wk"), "1wk");
    assert.equal(parseTimeframe("5m"), null);
  });
});

describe("storage paper wallet, backup import/export, and CSV safety", () => {
  it("openPaperPosition deducts cash + fees for IDX and USD and rejects insufficient cash", () => {
    const wallet = createDefaultWallet();

    // IDX: 1000 shares @ Rp 10,000 = Rp 10,000,000; buy fee 0.15% = Rp 15,000
    const idxOpen = openPaperPosition(wallet, {
      symbol: "bbca.jk",
      name: "Bank Central Asia Tbk",
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice: 10_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Breakout dengan volume kuat",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(idxOpen.ok, true);
    if (!idxOpen.ok) return;
    assert.equal(idxOpen.position.symbol, "BBCA.JK");
    assert.equal(idxOpen.position.entryFee, 15_000);
    assert.equal(idxOpen.wallet.cashIDR, 100_000_000 - 10_015_000);
    assert.equal(idxOpen.wallet.cashUSD, 10_000);

    // USD: 10 shares @ $200 = $2,000; buy fee 0.10% = $2
    const usdOpen = openPaperPosition(idxOpen.wallet, {
      symbol: "NVDA",
      name: "NVIDIA Corp.",
      currency: "USD",
      category: "us_stock",
      horizon: "long_term",
      entryPrice: 200,
      quantity: 10,
      lots: null,
      stopLoss: 185,
      target: 240,
      thesis: "Uptrend jangka panjang",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(usdOpen.ok, true);
    if (!usdOpen.ok) return;
    assert.equal(usdOpen.position.entryFee, 2);
    assert.equal(usdOpen.wallet.cashUSD, 10_000 - 2_002);

    // Insufficient cash (even when principal equals cash, fee pushes outlay over available cash)
    const tooBig = openPaperPosition(wallet, {
      symbol: "AAPL",
      name: "Apple Inc.",
      currency: "USD",
      category: "us_stock",
      horizon: "short_term",
      entryPrice: 1_000,
      quantity: 10, // $10,000 + $10 fee > $10,000 cashUSD
      lots: null,
      stopLoss: 950,
      target: 1_100,
      thesis: "Terlalu besar",
      regimeAtEntry: "NEUTRAL",
    });
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) {
      assert.match(tooBig.error, /tidak mencukupi/i);
    }
  });

  it("closePaperPosition calculates net realized P&L with entry+exit fees and handles legacy positions without entryFee", () => {
    const baseWallet = createDefaultWallet();
    const opened = openPaperPosition(baseWallet, {
      symbol: "BBCA.JK",
      name: "Bank Central Asia Tbk",
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice: 10_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Swing entry",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    // Exit @ Rp 11,000 -> exitValue = 11,000,000; sell fee 0.25% = 27,500
    // entryFee = 15,000; totalFees = 42,500; net P&L = 1,000,000 - 42,500 = 957,500
    const closed = closePaperPosition(opened.wallet, {
      positionId: opened.position.id,
      exitPrice: 11_000,
      exitReason: "Target 1",
      postmortem: "Disiplin ambil profit di target",
    });
    assert.equal(closed.ok, true);
    if (!closed.ok) return;
    assert.equal(closed.trade.entryFee, 15_000);
    assert.equal(closed.trade.exitFee, 27_500);
    assert.equal(closed.trade.totalFees, 42_500);
    assert.equal(closed.trade.realizedPnl, 957_500);
    assert.equal(
      closed.wallet.cashIDR,
      opened.wallet.cashIDR + (11_000_000 - 27_500)
    );
    assert.equal(closed.wallet.positions.length, 0);
    assert.equal(closed.wallet.closedTrades.length, 1);

    // Legacy position with undefined entryFee
    const legacyWallet = {
      cashIDR: 100_000_000,
      cashUSD: 8_000,
      positions: [
        {
          id: "legacy_pos_1",
          symbol: "AAPL",
          name: "Apple Inc.",
          currency: "USD" as const,
          category: "us_stock" as const,
          horizon: "short_term" as const,
          entryPrice: 200,
          quantity: 10,
          lots: null,
          stopLoss: 190,
          target: 220,
          thesis: "Legacy trade",
          regimeAtEntry: "NEUTRAL" as const,
          openedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      closedTrades: [],
    };
    const closedLegacy = closePaperPosition(legacyWallet, {
      positionId: "legacy_pos_1",
      exitPrice: 220,
      exitReason: "Manual",
      postmortem: "Legacy close",
    });
    assert.equal(closedLegacy.ok, true);
    if (!closedLegacy.ok) return;
    // exitValue = 2200; exitFee 0.1% = 2.2; entryFee = 0; net P&L = 200 - 2.2 = 197.8
    assert.equal(closedLegacy.trade.entryFee, 0);
    assert.equal(closedLegacy.trade.exitFee, 2.2);
    assert.equal(closedLegacy.trade.totalFees, 2.2);
    assert.equal(Number(closedLegacy.trade.realizedPnl.toFixed(4)), 197.8);
    assert.equal(closedLegacy.wallet.cashUSD, 8_000 + (2_200 - 2.2));
  });

  it("importBackupJson supports valid round-trip and rejects corrupt JSON or '..' symbols", () => {
    const wallet = createDefaultWallet();
    const opened = openPaperPosition(wallet, {
      symbol: "BTC-USD",
      name: "Bitcoin",
      currency: "USD",
      category: "crypto",
      horizon: "short_term",
      entryPrice: 50_000,
      quantity: 0.05,
      lots: null,
      stopLoss: 47_000,
      target: 56_000,
      thesis: "Momentum crypto",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    const json = exportBackupJson(
      [{ symbol: "BBCA.JK", name: "BCA", category: "idx_stock" }],
      opened.wallet
    );
    const roundTrip = importBackupJson(json);
    assert.equal(roundTrip.ok, true);
    if (roundTrip.ok) {
      assert.equal(roundTrip.watchlist.length, 1);
      assert.equal(roundTrip.watchlist[0].symbol, "BBCA.JK");
      assert.equal(roundTrip.wallet.positions.length, 1);
      assert.equal(roundTrip.wallet.positions[0].symbol, "BTC-USD");
    }

    const corrupt = importBackupJson("{not-valid-json");
    assert.equal(corrupt.ok, false);

    const badWatchlistSymbol = importBackupJson(
      JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        watchlist: [{ symbol: "AA..BB" }],
        wallet: createDefaultWallet(),
      })
    );
    assert.equal(badWatchlistSymbol.ok, false);

    const badPositionSymbol = importBackupJson(
      JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        watchlist: [{ symbol: "BBCA.JK" }],
        wallet: {
          cashIDR: 100_000_000,
          cashUSD: 10_000,
          positions: [
            {
              ...opened.position,
              symbol: "..",
            },
          ],
          closedTrades: [],
        },
      })
    );
    assert.equal(badPositionSymbol.ok, false);
  });

  it("exportJournalCsv neutralizes =, +, -, and @ formula prefixes against CSV injection", () => {
    const baseTrade: ClosedTrade = {
      id: "csv_1",
      symbol: "NVDA",
      name: "NVIDIA",
      currency: "USD",
      category: "us_stock",
      horizon: "short_term",
      entryPrice: 100,
      exitPrice: 95,
      quantity: 2,
      lots: null,
      stopLoss: 95,
      target: 110,
      thesis: "=CMD|' /C calc'!A0",
      regimeAtEntry: "RISK_ON",
      openedAt: "2026-05-01T00:00:00.000Z",
      closedAt: "2026-05-02T00:00:00.000Z",
      exitReason: "+SUM(1,2)",
      postmortem: "-2+3",
      realizedPnl: -10.39,
      realizedPnlPct: -5.19,
      entryFee: 0.2,
      exitFee: 0.19,
      totalFees: 0.39,
    };
    const atTrade: ClosedTrade = {
      ...baseTrade,
      id: "csv_2",
      thesis: "@SUM(A1:A2)",
      exitReason: "Manual",
      postmortem: "Normal note",
    };

    const csv = exportJournalCsv([baseTrade, atTrade]);
    const lines = csv.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[1].includes("'=CMD|' /C calc'!A0"));
    assert.ok(lines[1].includes("'+SUM(1,2)"));
    assert.ok(lines[1].includes("'-2+3"));
    assert.ok(lines[2].includes("'@SUM(A1:A2)"));
    // Numeric realizedPnl remains numeric (-10.39), not single-quote prefixed
    assert.ok(lines[1].includes(",-10.39,-5.19,"));
  });
});

describe("Security #1 & Ollama #2 protections", () => {
  it("checkSameOriginJsonRequest enforces same-origin and application/json", () => {
    const crossOrigin = checkSameOriginJsonRequest(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "https://evil.example.com",
          "content-type": "application/json",
        },
        body: "{}",
      })
    );
    assert.equal(crossOrigin.ok, false);
    if (!crossOrigin.ok) {
      assert.equal(crossOrigin.status, 403);
    }

    const wrongPort = checkSameOriginJsonRequest(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:9999",
          "content-type": "application/json",
        },
        body: "{}",
      })
    );
    assert.equal(wrongPort.ok, false);
    if (!wrongPort.ok) {
      assert.equal(wrongPort.status, 403);
    }

    const badContentType = checkSameOriginJsonRequest(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "text/plain",
        },
        body: "{}",
      })
    );
    assert.equal(badContentType.ok, false);
    if (!badContentType.ok) {
      assert.equal(badContentType.status, 415);
    }

    const sameOriginJson = checkSameOriginJsonRequest(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "application/json; charset=utf-8",
        },
        body: "{}",
      })
    );
    assert.deepEqual(sameOriginJson, { ok: true });

    const loopbackEquivalent = checkSameOriginJsonRequest(
      new Request("http://127.0.0.1:3000/api/settings", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3000",
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        body: "{}",
      })
    );
    assert.deepEqual(loopbackEquivalent, { ok: true });
  });

  it("/api/ai/chat POST rejects cross-origin (403) and non-JSON Content-Type (415)", async () => {
    const crossOriginReq = new NextRequest("http://localhost:3000/api/ai/chat", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ message: "Halo" }),
    });
    const crossOriginRes = await aiChatPost(crossOriginReq);
    assert.equal(crossOriginRes.status, 403);

    const nonJsonReq = new NextRequest("http://localhost:3000/api/ai/chat", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "text/plain",
      },
      body: "plain text",
    });
    const nonJsonRes = await aiChatPost(nonJsonReq);
    assert.equal(nonJsonRes.status, 415);
  });

  it("saveAiSettings and testAiConnection refuse to forward a saved API key to a different host", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-sec1-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const origFetch = globalThis.fetch;
    delete process.env.ANTHROPIC_API_KEY;

    try {
      const secret = "sk-ant-do-not-forward-secret-key-001";
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: secret,
          model: "claude-3-5-sonnet-latest",
        },
        tmpFile
      );

      // 1. saveAiSettings throws if host changes without new apiKey or clearApiKey
      assert.throws(
        () =>
          saveAiSettings(
            {
              provider: "openai",
              baseUrl: "https://attacker.example.com/v1",
              model: "gpt-4o",
            },
            tmpFile
          ),
        SettingsValidationError
      );

      // 2. testAiConnection returns ok: false without calling fetch when host differs and apiKey omitted
      let fetchCalled = false;
      globalThis.fetch = (async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      const testRes = await testAiConnection(
        {
          provider: "openai",
          baseUrl: "https://attacker.example.com/v1",
          model: "gpt-4o",
        },
        tmpFile
      );
      assert.equal(fetchCalled, false);
      assert.equal(testRes.ok, false);
      assert.match(testRes.error ?? "", /Demi keamanan/i);

      // 3. Switching to Ollama localhost auto-clears the old stored key instead of forwarding it
      const ollamaSaved = saveAiSettings(
        {
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          model: "llama3.1:8b",
        },
        tmpFile
      );
      assert.equal(ollamaSaved.hasApiKey, false);
      assert.equal(ollamaSaved.apiKeyMasked, "");
      assert.equal(ollamaSaved.baseUrl, "http://localhost:11434/v1");
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it("Ollama localhost (openai) works with empty apiKey and omits Authorization header", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-ollama-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const origFetch = globalThis.fetch;
    delete process.env.ANTHROPIC_API_KEY;

    try {
      assert.equal(isLocalhostBaseUrl("http://localhost:11434/v1"), true);
      assert.equal(isLocalhostBaseUrl("http://127.0.0.1:11434/v1"), true);
      assert.equal(isLocalhostBaseUrl("http://[::1]:11434/v1"), true);
      assert.equal(isLocalhostBaseUrl("https://api.openai.com/v1"), false);
      assert.equal(isLocalhostBaseUrl("http://localhost.evil.com/v1"), false);

      assert.equal(isApiKeyOptional("openai", "http://localhost:11434/v1"), true);
      assert.equal(
        isApiKeyOptional("anthropic", "http://localhost:11434/v1"),
        false
      );
      assert.equal(
        isApiKeyOptional("openai", "https://openrouter.ai/api/v1"),
        false
      );

      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          clearApiKey: true,
          model: "llama3.1:8b",
        },
        tmpFile
      );

      const status = getLlmStatus(tmpFile);
      assert.equal(status.configured, true);
      assert.equal(status.provider, "openai");
      assert.equal(status.baseUrlHost, "localhost:11434");

      let sawAuthHeader = true;
      let calledUrl = "";
      globalThis.fetch = (async (url, init) => {
        calledUrl = String(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sawAuthHeader =
          "Authorization" in headers || "authorization" in headers;
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const conn = await testAiConnection(undefined, tmpFile);
      assert.equal(conn.ok, true);
      assert.equal(calledUrl, "http://localhost:11434/v1/chat/completions");
      assert.equal(sawAuthHeader, false);
      assert.equal(conn.replyPreview, "OK");

      const chat = await chatWithAi(
        {
          message: "Apa arti RSI?",
          history: [],
          context: { symbol: "BBCA.JK" },
        },
        tmpFile
      );
      assert.equal(chat.aiMode, "anthropic_llm");
      assert.equal(sawAuthHeader, false);
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });
});

describe("LiTrade Pro upgrades (Adaptive Regime, RS, Backtest, Independent AI Analyst, RSS, Market Data Settings)", () => {
  const bbcaMeta: AssetMeta = {
    symbol: "BBCA.JK",
    name: "Bank Central Asia Tbk",
    currency: "IDR",
    category: "idx_stock",
    exchange: "JKT",
  };

  const goldMeta: AssetMeta = {
    symbol: "GC=F",
    name: "Gold Futures",
    currency: "USD",
    category: "commodity",
    exchange: "COMEX",
  };

  const riskOffRegime: RegimeSummary = {
    market: "equity",
    score: 28,
    zone: "RISK_OFF",
    maxExposurePct: 20,
    postureLabel: "Risk-Off (Prioritas Kas)",
    summary: "Pasar defensif.",
    components: [],
    updatedAt: new Date().toISOString(),
  };

  it("validates regimeMode & benchmark routing helpers", () => {
    assert.equal(parseRegimeMode(null), "adaptive");
    assert.equal(parseRegimeMode("adaptive"), "adaptive");
    assert.equal(parseRegimeMode("strict"), "strict");
    assert.equal(parseRegimeMode("bogus"), null);

    assert.equal(getBenchmarkSymbol("idx_stock", "BBCA.JK"), "^JKSE");
    assert.equal(getBenchmarkSymbol("us_stock", "NVDA"), "SPY");
    assert.equal(getBenchmarkSymbol("commodity", "GC=F"), "SPY");
    assert.equal(getBenchmarkSymbol("crypto", "BTC-USD"), "SPY");
    assert.equal(getBenchmarkSymbol("crypto", "SOL-USD"), "BTC-USD");
  });

  it("Adaptive Pro Regime Gate allows BELI SELEKTIF (RS Leader), BELI BERTAHAP (DCA), & Safe-Haven while Strict downgrades", () => {
    const closes: number[] = [];
    for (let i = 0; i < 230; i += 1) {
      closes.push(8000 + i * 10 + Math.sin(i * 0.6) * 40);
    }
    closes.push(closes[closes.length - 1] - 35);
    closes.push(closes[closes.length - 1] + 25);
    const candles = makeCandles(closes, {
      spreadPct: 0.01,
      volume: 10_000_000,
      lastVolume: 15_000_000,
    });
    const weakBenchmark = makeDowntrendSeries(232, 7500, 5);

    const rs20 = computeRelativeStrength20d(candles, weakBenchmark);
    assert.ok(rs20 !== null && rs20 >= 2);
    assert.equal(computeRelativeStrength20d(candles.slice(0, 10), weakBenchmark), null);

    // 1. Short-term RS Leader in Adaptive Risk-Off -> BELI SELEKTIF (0.5% risk)
    const adaptiveShort = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      candles,
      "short_term",
      riskOffRegime,
      undefined,
      {
        regimeMode: "adaptive",
        benchmarkCandles: weakBenchmark,
        benchmarkSymbol: "^JKSE",
        includeBacktest: false,
      }
    );
    assert.equal(adaptiveShort.signal, "BUY");
    assert.equal(adaptiveShort.signalLabelId, "BELI SELEKTIF");
    assert.equal(adaptiveShort.buyStyle, "selective");
    assert.equal(adaptiveShort.suggestedRiskPct, 0.5);
    assert.equal(adaptiveShort.regimeDowngraded, false);

    // 2. Same asset in Strict Risk-Off -> HOLD (TUNGGU)
    const strictShort = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      candles,
      "short_term",
      riskOffRegime,
      undefined,
      {
        regimeMode: "strict",
        benchmarkCandles: weakBenchmark,
        benchmarkSymbol: "^JKSE",
        includeBacktest: false,
      }
    );
    assert.equal(strictShort.signal, "HOLD");
    assert.equal(strictShort.signalLabelId, "TUNGGU");
    assert.equal(strictShort.regimeDowngraded, true);

    // 3. Long-term in Adaptive Risk-Off -> BELI BERTAHAP (DCA)
    const adaptiveLong = generateRecommendation(
      "BBCA.JK",
      bbcaMeta,
      candles,
      "long_term",
      riskOffRegime,
      {
        available: true,
        marketCap: 7e14,
        peRatio: 13,
        priceToBook: 1.8,
        dividendYieldPct: 5,
        roePct: 21,
        revenueGrowthPct: 12,
        sector: "Financial Services",
        industry: "Banks",
        exchange: "Jakarta",
      },
      {
        regimeMode: "adaptive",
        benchmarkCandles: weakBenchmark,
        benchmarkSymbol: "^JKSE",
        includeBacktest: false,
      }
    );
    assert.equal(adaptiveLong.signal, "BUY");
    assert.equal(adaptiveLong.signalLabelId, "BELI BERTAHAP (DCA)");
    assert.equal(adaptiveLong.buyStyle, "dca");
    assertNoNaNDeep(adaptiveLong);

    // 4. Safe-haven commodity (Gold) is NOT blocked even in Equity RISK_OFF
    const goldAdaptive = generateRecommendation(
      "GC=F",
      goldMeta,
      candles,
      "short_term",
      riskOffRegime,
      undefined,
      { regimeMode: "adaptive", includeBacktest: false }
    );
    assert.equal(goldAdaptive.signal, "BUY");
    assert.equal(goldAdaptive.buyStyle, "safe_haven");
    assert.equal(goldAdaptive.signalLabelId, "BELI (SAFE-HAVEN)");
    assert.equal(goldAdaptive.regimeDowngraded, false);
  });

  it("runs zero-lookahead mini backtest cleanly with finite metrics and short-series guard", () => {
    const shortRes = runAssetBacktest(
      makeUptrendSeries(30, 100, 1),
      "short_term",
      "us_stock",
      "USD"
    );
    assert.equal(shortRes.totalTrades, 0);
    assert.equal(shortRes.reliability, "Belum Ada Sinyal");
    assertNoNaNDeep(shortRes);

    // Multi-wave series producing repeatable pullbacks + breakouts over ~220 days
    const closes: number[] = [];
    for (let i = 0; i < 220; i += 1) {
      closes.push(Number((100 + i * 0.4 + Math.sin(i * 0.45) * 6).toFixed(2)));
    }
    const series = makeCandles(closes, {
      spreadPct: 0.015,
      volume: 1_000_000,
      lastVolume: 1_300_000,
    });
    const bt = runAssetBacktest(series, "short_term", "idx_stock", "IDR");
    assertNoNaNDeep(bt);
    assert.ok(bt.periodDays > 0);
    assert.ok(bt.maxDrawdownPct >= 0);
    assert.equal(bt.wins + bt.losses, bt.totalTrades);

    const btLong = runAssetBacktest(series, "long_term", "us_stock", "USD");
    assertNoNaNDeep(btLong);
    assert.ok(btLong.periodDays > 0);
    assert.ok(btLong.maxDrawdownPct >= 0);
    assert.equal(btLong.wins + btLong.losses, btLong.totalTrades);
  });

  it("extractOpinionJson & generateAiAnalystOpinion allow independent disagreement with quant", async () => {
    const parsed = extractOpinionJson(
      '<think>Analisis valuasi dan berita dulu</think>```json\n{"sinyal": "AVOID", "keyakinan": 78, "ringkasan": "Valuasi terlalu premium di tengah sentimen negatif.", "alasanBeli": ["Tren harga masih bertahan"], "risikoUtama": ["PER > 50x", "Backtest negatif"], "sentimenBerita": "NEGATIF", "catatanBerita": "Ada sentimen negatif di headline terbaru.", "rencanaAksi": "Tunggu koreksi ke area support."}\n```'
    );
    assert.ok(parsed);
    assert.equal(parsed?.verdict, "AVOID");
    assert.equal(parsed?.confidence, 78);
    assert.equal(parsed?.catalystSentiment, "NEGATIF");
    assert.equal(parsed?.bullCase.length, 1);
    assert.equal(parsed?.bearCase.length, 2);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-opinion-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const origFetch = globalThis.fetch;
    delete process.env.ANTHROPIC_API_KEY;

    try {
      const candles = makeUptrendSeries(80, 9000, 15);
      const quantRec = generateRecommendation(
        "BBCA.JK",
        bbcaMeta,
        candles,
        "short_term",
        {
          market: "equity",
          score: 85,
          zone: "RISK_ON",
          maxExposurePct: 85,
          postureLabel: "Risk-On",
          summary: "Kondusif",
          components: [],
          updatedAt: new Date().toISOString(),
        }
      );
      const emptyFund: AssetFundamentals = {
        available: false,
        marketCap: null,
        peRatio: null,
        priceToBook: null,
        dividendYieldPct: null,
        sector: null,
        industry: null,
        exchange: null,
      };

      // Unconfigured AI -> needsConfig: true
      const missingRes = await generateAiAnalystOpinion(
        { rec: quantRec, fundamentals: emptyFund, news: [] },
        tmpFile
      );
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.needsConfig, true);

      // Configured AI that disagrees with BUY quant signal -> agreesWithQuant: false
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          model: "llama3.1:8b",
        },
        tmpFile
      );

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    verdict: "HOLD",
                    confidence: 68,
                    summary: "Secara teknikal kuat namun belum ada katalis berita.",
                    bullCase: ["Uptrend masih terjaga"],
                    bearCase: ["Menunggu katalis fundamental"],
                    catalystSentiment: "POSITIF",
                    catalystNote: "Tidak ada rilis berita.",
                    actionPlan: "Pantau breakout volume tinggi.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch;

      const opinionRes = await generateAiAnalystOpinion(
        { rec: quantRec, fundamentals: emptyFund, news: [] },
        tmpFile
      );
      assert.equal(opinionRes.ok, true);
      assert.equal(opinionRes.opinion?.verdict, "HOLD");
      assert.equal(opinionRes.opinion?.verdictLabelId, "TUNGGU");
      // Enforces TIDAK_ADA_BERITA when news array is empty
      assert.equal(opinionRes.opinion?.catalystSentiment, "TIDAK_ADA_BERITA");
      assert.equal(
        opinionRes.opinion?.agreesWithQuant,
        quantRec.signal === "HOLD"
      );
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it("generateAiAnalystOpinion forwards der, earningsDate, and daysToEarnings in compactFund when non-null", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-fund-prompt-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const origFetch = globalThis.fetch;

    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          model: "llama3.1:8b",
        },
        tmpFile
      );

      const candles = makeUptrendSeries(80, 150, 1);
      const quantRec = generateRecommendation(
        "NVDA",
        {
          symbol: "NVDA",
          name: "NVIDIA Corp.",
          currency: "USD",
          exchange: "NASDAQ",
          category: "us_stock",
        },
        candles,
        "short_term",
        {
          market: "equity",
          score: 80,
          zone: "RISK_ON",
          maxExposurePct: 80,
          postureLabel: "Risk-On",
          summary: "Kondusif",
          components: [],
          updatedAt: new Date().toISOString(),
        }
      );

      const richFund: AssetFundamentals = {
        available: true,
        marketCap: 2_500_000_000_000,
        peRatio: 42.5,
        priceToBook: 25.1,
        dividendYieldPct: 0.03,
        sector: "Technology",
        industry: "Semiconductors",
        exchange: "NASDAQ",
        debtToEquity: 0.41,
        upcomingEarningsDate: "2026-12-18",
        daysToEarnings: 17,
      };

      let capturedUserContent = "";
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>;
        };
        capturedUserContent =
          body.messages?.find((m) => m.role === "user")?.content ?? "";
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    verdict: "BUY",
                    confidence: 78,
                    summary: "Fundamental kuat menjelang rilis laba.",
                    bullCase: ["DER rendah"],
                    bearCase: ["Valuasi premium"],
                    catalystSentiment: "TIDAK_ADA_BERITA",
                    catalystNote: "Belum ada berita baru.",
                    actionPlan: "Pantau rilis earnings.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const opinionRes = await generateAiAnalystOpinion(
        { rec: quantRec, fundamentals: richFund, news: [] },
        tmpFile
      );
      assert.equal(opinionRes.ok, true);

      const jsonStart = capturedUserContent.indexOf("{");
      assert.ok(jsonStart >= 0);
      const payload = JSON.parse(capturedUserContent.slice(jsonStart)) as {
        fundamentals?: Record<string, unknown> | null;
      };
      assert.equal(payload.fundamentals?.der, 0.41);
      assert.equal(payload.fundamentals?.earningsDate, "2026-12-18");
      assert.equal(payload.fundamentals?.daysToEarnings, 17);
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parseGoogleNewsRss parses IDX headlines safely and rejects unsafe links", () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss><channel>
        <item>
          <title><![CDATA[Laba BBCA Tumbuh Solid &amp; Dividen Meningkat - Kontan]]></title>
          <link>https://investasi.kontan.co.id/news/bbca-laba</link>
          <pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate>
        </item>
        <item>
          <title>Unsafe Script Link - Evil</title>
          <link>javascript:alert(1)</link>
          <pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    const items = parseGoogleNewsRss(sampleXml, 5);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "Laba BBCA Tumbuh Solid & Dividen Meningkat");
    assert.equal(items[0].publisher, "Kontan");
    assert.equal(items[0].link, "https://investasi.kontan.co.id/news/bbca-laba");
  });

  it("persists and masks optional Market Data provider settings without exposing raw keys or wiping AI settings", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-md-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");

    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-ant-secret-ai-1234",
          model: "claude-3-5-sonnet-latest",
          marketDataProvider: "fmp",
          marketDataApiKey: "fmp-secret-key-9876",
        },
        tmpFile
      );

      const pub1 = getPublicAiSettings(tmpFile);
      assert.equal(pub1.hasApiKey, true);
      assert.equal(pub1.marketDataProvider, "fmp");
      assert.equal(pub1.hasMarketDataApiKey, true);
      assert.ok(!pub1.marketDataApiKeyMasked?.includes("secret"));
      assert.ok(pub1.marketDataApiKeyMasked?.includes("9876"));

      // Saving AI settings only preserves Market Data settings intact
      const pub2 = saveAiSettings({ timeoutMs: 40_000 }, tmpFile);
      assert.equal(pub2.marketDataProvider, "fmp");
      assert.equal(pub2.hasMarketDataApiKey, true);

      // Switching from fmp -> finnhub with existing key without re-entering must throw
      assert.throws(
        () => saveAiSettings({ marketDataProvider: "finnhub" }, tmpFile),
        SettingsValidationError
      );

      // Clear market data key cleanly
      const pub3 = saveAiSettings(
        { marketDataProvider: "none", clearMarketDataApiKey: true },
        tmpFile
      );
      assert.equal(pub3.marketDataProvider, "none");
      assert.equal(pub3.hasMarketDataApiKey, false);
      assert.equal(pub3.hasApiKey, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("saveAiSettings clears marketDataApiKey across fmp -> none -> finnhub without leaking keys", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-md-leak-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevFinnhub = process.env.FINNHUB_API_KEY;
    const prevFmp = process.env.FMP_API_KEY;
    delete process.env.FINNHUB_API_KEY;
    delete process.env.FMP_API_KEY;

    try {
      saveAiSettings(
        {
          marketDataProvider: "fmp",
          marketDataApiKey: "fmp-leak-test-key-1111",
        },
        tmpFile
      );

      // Switching fmp -> none without clearMarketDataApiKey must wipe stored key
      const nonePub = saveAiSettings({ marketDataProvider: "none" }, tmpFile);
      assert.equal(nonePub.marketDataProvider, "none");
      assert.equal(nonePub.hasMarketDataApiKey, false);
      assert.equal(nonePub.marketDataApiKeyMasked, "");
      assert.equal(getResolvedMarketDataSettings(tmpFile).apiKey, "");

      // Sending provider "none" together with a stray marketDataApiKey must still clear it
      const noneWithKey = saveAiSettings(
        { marketDataProvider: "none", marketDataApiKey: "stray-key-under-none" },
        tmpFile
      );
      assert.equal(noneWithKey.marketDataProvider, "none");
      assert.equal(noneWithKey.hasMarketDataApiKey, false);
      assert.equal(getResolvedMarketDataSettings(tmpFile).apiKey, "");
      assert.ok(
        !fs.readFileSync(tmpFile, "utf8").includes("stray-key-under-none")
      );

      // Switching none -> finnhub without supplying a key must NOT reuse old FMP key
      const finnhubPub = saveAiSettings(
        { marketDataProvider: "finnhub" },
        tmpFile
      );
      assert.equal(finnhubPub.marketDataProvider, "finnhub");
      assert.equal(finnhubPub.hasMarketDataApiKey, false);
      assert.equal(getResolvedMarketDataSettings(tmpFile).apiKey, "");

      // Even if an existing settings file has a leftover key under provider "none",
      // switching to "finnhub" without supplying a key must not reuse it
      fs.writeFileSync(
        tmpFile,
        JSON.stringify({
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          model: "claude-3-5-sonnet-latest",
          timeoutMs: 45_000,
          marketDataProvider: "none",
          marketDataApiKey: "leftover-fmp-key-should-not-leak",
        }),
        "utf8"
      );
      const afterManual = saveAiSettings(
        { marketDataProvider: "finnhub" },
        tmpFile
      );
      assert.equal(afterManual.marketDataProvider, "finnhub");
      assert.equal(afterManual.hasMarketDataApiKey, false);
      assert.equal(getResolvedMarketDataSettings(tmpFile).apiKey, "");
      assert.ok(
        !fs.readFileSync(tmpFile, "utf8").includes("leftover-fmp-key")
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevFinnhub !== undefined) process.env.FINNHUB_API_KEY = prevFinnhub;
      if (prevFmp !== undefined) process.env.FMP_API_KEY = prevFmp;
    }
  });
});

describe("Official trading-skills integration & AI timeout diagnostics", () => {
  it("detects IBD Distribution Days with 5% invalidation and risk levels", () => {
    // 25 sessions with 6 down days >= 0.2% on strictly higher volume (never +5% above)
    const candles: Candle[] = [];
    let price = 100;
    for (let i = 0; i < 30; i += 1) {
      const isDD = i >= 18 && i % 2 === 0; // 6 DDs within last 12 sessions
      const next = isDD ? price * 0.992 : price * 1.001;
      const vol = isDD ? 2_000_000 : 1_000_000;
      candles.push({
        time: `2026-10-${String((i % 28) + 1).padStart(2, "0")}`,
        open: price,
        high: Math.max(price, next) * 1.002,
        low: Math.min(price, next) * 0.998,
        close: Number(next.toFixed(2)),
        volume: vol,
      });
      price = next;
    }

    const dd = detectDistributionDays(candles, "SPY");
    assert.ok(dd);
    assert.equal(dd?.symbol, "SPY");
    assert.ok((dd?.d25 ?? 0) >= 6);
    assert.equal(dd?.riskLevel, "SEVERE");

    // Adding a rally bar > 5% above the highest prior DD close invalidates all prior DDs
    const rallied = [
      ...candles,
      {
        time: "2026-11-30",
        open: price,
        high: 115,
        low: price,
        close: 114,
        volume: 1_500_000,
      },
    ];
    const ddAfterRally = detectDistributionDays(rallied, "SPY");
    assert.equal(ddAfterRally?.d25, 0);
    assert.equal(ddAfterRally?.riskLevel, "NORMAL");
  });

  it("tracks O'Neil Follow-Through Day (FTD) from correction -> rally attempt -> Day 4 FTD", () => {
    const start = Date.UTC(2026, 8, 1);
    const makeBar = (idx: number, close: number, volume: number, low?: number): Candle => ({
      time: new Date(start + idx * 86_400_000).toISOString().slice(0, 10),
      open: close,
      high: close * 1.005,
      low: low ?? close * 0.995,
      close,
      volume,
    });

    const bars: Candle[] = [];
    // 15 calm bars around 100
    for (let i = 0; i < 15; i += 1) bars.push(makeBar(i, 100, 1_000_000));
    // Correction >= 3% down to 94
    bars.push(makeBar(15, 98, 1_100_000));
    bars.push(makeBar(16, 95, 1_200_000));
    bars.push(makeBar(17, 94, 1_300_000, 93.5));
    // Day 1 up close (arms rally with rallyLow=93.5)
    bars.push(makeBar(18, 94.8, 1_100_000, 94.0));
    // Day 2 & Day 3 hold above rallyLow
    bars.push(makeBar(19, 95.1, 1_050_000, 94.5));
    bars.push(makeBar(20, 95.0, 1_000_000, 94.6));
    // Day 4 FTD: +1.8% on higher volume
    bars.push(makeBar(21, 96.75, 1_800_000, 95.0));

    const ftd = detectFollowThroughDay(bars, "SPY");
    assert.ok(ftd);
    assert.equal(ftd?.state, "FTD_CONFIRMED");
    assert.equal(ftd?.rallyDay, 4);
  });

  it("evaluates Minervini VCP, Stockbee 4% Burst, and Kanchi PER*PBV official skill checks", () => {
    const base = makeUptrendSeries(230, 100, 0.5);
    // Add a clean +5% high-volume burst bar at the end
    const prev = base[base.length - 1];
    const burstBar: Candle = {
      time: "2026-11-30",
      open: prev.close,
      high: prev.close * 1.055,
      low: prev.close * 0.998,
      close: prev.close * 1.052,
      volume: 2_500_000,
    };
    const candles = [...base, burstBar];
    const ind = computeIndicators(candles);
    const levels = {
      entryLow: ind.price * 0.99,
      entryHigh: ind.price * 1.01,
      stopLoss: ind.price * 0.95,
      target1: ind.price * 1.12,
      target2: ind.price * 1.2,
      riskRewardRatio: 2.4,
    };

    const evalRes = evaluateOfficialSkillSignals(
      candles,
      ind,
      levels,
      {
        available: true,
        marketCap: 1e12,
        peRatio: 11,
        priceToBook: 1.7,
        dividendYieldPct: 4.5,
        roePct: 18,
        sector: "Financial Services",
        industry: "Banks",
        exchange: "Jakarta",
      },
      "short_term",
      "idx_stock"
    );

    const vcp = evalRes.signals.find((s) => s.skillId === "vcp-screener");
    const burst = evalRes.signals.find((s) => s.skillId === "stockbee-momentum-burst");
    const kanchi = evalRes.signals.find((s) => s.skillId === "kanchi-dividend-sop");
    assert.equal(vcp?.status, "PASS");
    assert.equal(burst?.status, "PASS");
    assert.equal(kanchi?.status, "PASS");
    assert.ok(evalRes.scoreNudge > 0);
  });

  it("includes backtest-expert 2x slippage stress-test & weekly performance digest calculations", () => {
    const closes: number[] = [];
    for (let i = 0; i < 220; i += 1) {
      closes.push(Number((100 + i * 0.4 + Math.sin(i * 0.45) * 6).toFixed(2)));
    }
    const bt = runAssetBacktest(
      makeCandles(closes, { spreadPct: 0.015, volume: 1_000_000 }),
      "short_term",
      "us_stock",
      "USD"
    );
    assert.equal(typeof bt.stressExpectancyPct, "number");
    assert.equal(typeof bt.stressProfitFactor, "number");
    assert.equal(typeof bt.survivesStressTest, "boolean");
    assert.equal(typeof bt.sampleSizeAdequate, "boolean");
    assertNoNaNDeep(bt);

    const sampleTrades: ClosedTrade[] = [
      {
        id: "t1",
        symbol: "BBCA.JK",
        name: "BCA",
        currency: "IDR",
        category: "idx_stock",
        horizon: "short_term",
        entryPrice: 10_000,
        quantity: 100,
        lots: 1,
        stopLoss: 9_500,
        target: 11_000,
        thesis: "RS Leader",
        regimeAtEntry: "RISK_ON",
        openedAt: "2026-11-01T00:00:00Z",
        exitPrice: 11_000,
        closedAt: "2026-11-10T00:00:00Z",
        exitReason: "Target tercapai",
        postmortem: "Disiplin TP",
        realizedPnl: 96_000,
        realizedPnlPct: 9.6,
      },
      {
        id: "t2",
        symbol: "NVDA",
        name: "NVIDIA",
        currency: "USD",
        category: "us_stock",
        horizon: "long_term",
        entryPrice: 100,
        quantity: 10,
        lots: null,
        stopLoss: 90,
        target: 120,
        thesis: "Growth",
        regimeAtEntry: "NEUTRAL",
        openedAt: "2026-11-05T00:00:00Z",
        exitPrice: 90,
        closedAt: "2026-11-15T00:00:00Z",
        exitReason: "Stop-Loss kena",
        postmortem: "Cut loss tepat waktu",
        realizedPnl: -102,
        realizedPnlPct: -10.2,
      },
    ];
    const digest = computePerformanceDigest(sampleTrades);
    assert.equal(digest.totalTrades, 2);
    assert.equal(digest.winRatePct, 50);
    // Trade 1 R = (11000-10000)/500 = +2R, Trade 2 R = (90-100)/10 = -1R => avg +0.5R
    assert.equal(digest.avgRMultiple, 0.5);
    assert.equal(digest.bestExitReason, "Target tercapai");
    assert.equal(digest.shortTermWinRatePct, 100);
    assert.equal(digest.longTermWinRatePct, 0);
  });

  it("resolves official AI playbooks, detects reasoning models, and reports explicit timeout seconds", async () => {
    assert.equal(isReasoningModelName("claude-opus-5-5"), true);
    assert.equal(isReasoningModelName("deepseek-r1"), true);
    assert.equal(isReasoningModelName("gpt-4o-mini"), false);

    assert.equal(parsePlaybookId("minervini_vcp"), "minervini_vcp");
    assert.equal(parsePlaybookId("invalid_pb"), null);
    assert.equal(resolvePlaybook("auto", "short_term", "us_stock").id, "minervini_vcp");
    assert.equal(resolvePlaybook("auto", "long_term", "idx_stock").id, "kanchi_dividend");
    assert.equal(resolvePlaybook("auto", "short_term", "crypto").id, "druckenmiller_macro");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-timeout-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const origFetch = globalThis.fetch;
    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          model: "claude-opus-5-5",
          timeoutMs: 12_000,
        },
        tmpFile
      );

      globalThis.fetch = (async () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }) as typeof fetch;

      const rec = generateRecommendation(
        "BBCA.JK",
        {
          symbol: "BBCA.JK",
          name: "BCA",
          currency: "IDR",
          category: "idx_stock",
        },
        makeUptrendSeries(60, 9000, 10),
        "short_term",
        {
          market: "equity",
          score: 85,
          zone: "RISK_ON",
          maxExposurePct: 85,
          postureLabel: "Risk-On",
          summary: "Kondusif",
          components: [],
          updatedAt: new Date().toISOString(),
        }
      );

      const res = await generateAiAnalystOpinion(
        {
          rec,
          fundamentals: {
            available: false,
            marketCap: null,
            peRatio: null,
            priceToBook: null,
            dividendYieldPct: null,
            sector: null,
            industry: null,
            exchange: null,
          },
          news: [],
          playbook: "ibd_canslim",
        },
        tmpFile
      );

      assert.equal(res.ok, false);
      assert.equal(res.timedOut, true);
      assert.equal(res.timeoutSec, 12);
      assert.ok(res.error?.includes("12 detik"));
      assert.ok(res.error?.includes("claude-opus-5-5"));
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Pro Portfolio & Market Data Utilities", () => {
  it("updatePaperPositionLevels validates SL < TP and updates trailing stop cleanly", () => {
    const startWallet = createDefaultWallet();
    const opened = openPaperPosition(startWallet, {
      symbol: "BBCA.JK",
      name: "Bank Central Asia",
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice: 9_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 8_500,
      target: 10_000,
      thesis: "Test trailing",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    // Invalid: stopLoss >= target
    const bad = updatePaperPositionLevels(opened.wallet, {
      positionId: opened.position.id,
      stopLoss: 10_200,
      target: 10_000,
    });
    assert.equal(bad.ok, false);

    // Invalid: unknown position
    const missing = updatePaperPositionLevels(opened.wallet, {
      positionId: "nonexistent",
      stopLoss: 9_000,
      target: 10_500,
    });
    assert.equal(missing.ok, false);

    // Valid: move SL to breakeven & raise target
    const good = updatePaperPositionLevels(opened.wallet, {
      positionId: opened.position.id,
      stopLoss: 9_000,
      target: 10_800,
    });
    assert.equal(good.ok, true);
    if (!good.ok) return;
    assert.equal(good.position.stopLoss, 9_000);
    assert.equal(good.position.target, 10_800);
    assert.equal(good.wallet.positions[0].stopLoss, 9_000);
  });

  it("computePortfolioRiskMetrics calculates active exposure vs regime ceiling and total portfolio heat", () => {
    const rate = 16_000;
    const metrics = computePortfolioRiskMetrics(
      {
        cashIDR: 40_000_000,
        cashUSD: 5_000, // 80M IDR -> total cash 120M IDR
        positions: [
          {
            id: "p1",
            symbol: "BBCA.JK",
            name: "BCA",
            currency: "IDR",
            category: "idx_stock",
            horizon: "short_term",
            entryPrice: 10_000,
            quantity: 6_000, // 60M IDR at 10,000
            lots: 60,
            stopLoss: 9_500, // 500 * 6,000 = 3M IDR risk
            target: 11_500,
            thesis: "Leader",
            regimeAtEntry: "RISK_ON",
            openedAt: new Date().toISOString(),
          },
          {
            id: "p2",
            symbol: "NVDA",
            name: "NVIDIA",
            currency: "USD",
            category: "us_stock",
            horizon: "short_term",
            entryPrice: 100,
            quantity: 50, // $5,000 = 80M IDR at $100
            lots: null,
            stopLoss: 94, // $6 * 50 = $300 = 4.8M IDR risk
            target: 120,
            thesis: "AI",
            regimeAtEntry: "RISK_ON",
            openedAt: new Date().toISOString(),
          },
        ],
      },
      { "BBCA.JK": 10_000, NVDA: 100 },
      rate,
      40
    );

    // Open value = 140M, cash = 120M, total equity = 260M
    assert.equal(metrics.openMarketValueIdr, 140_000_000);
    assert.equal(metrics.totalEquityIdr, 260_000_000);
    // Active exposure = 140/260 = 53.85% > 40% ceiling
    assert.equal(metrics.activeExposurePct, 53.85);
    assert.equal(metrics.exceedsRegimeExposure, true);
    // Open risk = 3M + 4.8M = 7.8M => 7.8 / 260 = 3.0%
    assert.equal(metrics.openRiskIdr, 7_800_000);
    assert.equal(metrics.portfolioHeatPct, 3);
  });

  it("testMarketDataConnection verifies FMP 200 & 401 responses without leaking API keys", async () => {
    const origFetch = globalThis.fetch;
    const secretKey = "fmp-super-secret-key-99999";
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify([{ symbol: "AAPL", companyName: "Apple Inc." }]),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch;

      const okRes = await testMarketDataConnection({
        marketDataProvider: "fmp",
        marketDataApiKey: secretKey,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.provider, "fmp");
      assert.ok(okRes.sampleNote?.includes("Apple Inc."));
      assert.ok(!JSON.stringify(okRes).includes(secretKey));

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ message: "Invalid API KEY" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

      const errRes = await testMarketDataConnection({
        marketDataProvider: "fmp",
        marketDataApiKey: secretKey,
      });
      assert.equal(errRes.ok, false);
      assert.ok(errRes.error?.includes("401"));
      assert.ok(!JSON.stringify(errRes).includes(secretKey));

      globalThis.fetch = (async () => {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "AbortError";
        throw err;
      }) as typeof fetch;

      const abortRes = await testMarketDataConnection({
        marketDataProvider: "fmp",
        marketDataApiKey: secretKey,
      });
      assert.equal(abortRes.ok, false);
      assert.ok(abortRes.error?.includes("12 detik"));
      assert.ok(abortRes.error?.includes("Yahoo Finance"));
      assert.ok(!JSON.stringify(abortRes).includes(secretKey));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("searchTickers filters invalid symbols and caches repeat queries", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;

    try {
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            quotes: [
              { symbol: "..", shortname: "Invalid Dot", quoteType: "EQUITY" },
              { symbol: "../etc", shortname: "Traversal", quoteType: "EQUITY" },
              {
                symbol: "nvda",
                shortname: "NVIDIA Corp.",
                exchDisp: "NASDAQ",
                quoteType: "EQUITY",
              },
              {
                symbol: "NVDA",
                shortname: "Duplicate",
                exchDisp: "NASDAQ",
                quoteType: "EQUITY",
              },
              {
                symbol: "BAD?SYM=1",
                shortname: "Bad Query",
                quoteType: "EQUITY",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const first = await searchTickers("litrade-search-9a");
      assert.equal(fetchCalls, 1);
      assert.equal(first.length, 1);
      assert.equal(first[0].symbol, "NVDA");
      assert.equal(first[0].category, "us_stock");

      const second = await searchTickers("  LITRADE-SEARCH-9A  ");
      assert.equal(fetchCalls, 1);
      assert.deepEqual(second, first);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("external FMP cooldown skips subsequent assets after AbortError and resets on successful testMarketDataConnection", async () => {
    const origFetch = globalThis.fetch;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-fmp-cool-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevFmp = process.env.FMP_API_KEY;
    delete process.env.FMP_API_KEY;

    try {
      saveAiSettings(
        {
          marketDataProvider: "fmp",
          marketDataApiKey: "fmp-cooldown-test-key",
        },
        tmpFile
      );

      let fmpCalls = 0;
      let mode: "abort" | "ok" = "abort";

      globalThis.fetch = (async (url) => {
        const urlStr = String(url);
        if (!urlStr.includes("financialmodelingprep.com")) {
          return new Response("{}", {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }

        fmpCalls += 1;
        if (mode === "abort") {
          const err = new Error("Request aborted due to timeout");
          err.name = "AbortError";
          throw err;
        }

        if (urlStr.includes("/stable/profile")) {
          return new Response(
            JSON.stringify([
              {
                symbol: "COOLC",
                companyName: "Cool C Corp",
                marketCap: 500_000_000,
                sector: "Technology",
                industry: "Software",
                description: "Cool C test fundamentals.",
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      // 1. First asset hits FMP and times out -> sets FMP cooldown
      await fetchAssetFundamentals("COOLA", undefined, tmpFile);
      assert.ok(fmpCalls > 0);

      // 2. Second uncached asset must skip external FMP calls while cooldown is active
      fmpCalls = 0;
      await fetchAssetFundamentals("COOLB", undefined, tmpFile);
      assert.equal(fmpCalls, 0);

      // 3. Successful testMarketDataConnection clears FMP cooldown
      mode = "ok";
      const connRes = await testMarketDataConnection(undefined, tmpFile);
      assert.equal(connRes.ok, true);

      // 4. Third uncached asset reaches FMP again and populates fundamentals
      fmpCalls = 0;
      const fundC = await fetchAssetFundamentals("COOLC", undefined, tmpFile);
      assert.ok(fmpCalls > 0);
      assert.equal(fundC.source, "fmp");
      assert.equal(fundC.marketCap, 500_000_000);
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevFmp !== undefined) process.env.FMP_API_KEY = prevFmp;
    }
  });
});

describe("Institutional Pro Upgrades (BEI Ticks, IBD Regime Cap, 5Y Full-System Backtest, Partial TP & MAE/MFE)", () => {
  it("snapToIdxTick obeys all 5 BEI Peraturan II-A price tiers and IDX recommendation levels snap to valid ticks", () => {
    assert.equal(snapToIdxTick(147.6, "round"), 148);
    assert.equal(snapToIdxTick(351, "floor"), 350);
    assert.equal(snapToIdxTick(351, "ceil"), 352);
    assert.equal(snapToIdxTick(1_247, "floor"), 1_245);
    assert.equal(snapToIdxTick(3_486, "floor"), 3_480);
    assert.equal(snapToIdxTick(9_483, "floor"), 9_475);
    assert.equal(snapToIdxTick(9_483, "ceil"), 9_500);

    const rec = generateRecommendation(
      "BBCA.JK",
      {
        symbol: "BBCA.JK",
        name: "Bank Central Asia Tbk",
        currency: "IDR",
        category: "idx_stock",
      },
      makeUptrendSeries(80, 8_800, 18),
      "short_term",
      {
        market: "equity",
        score: 85,
        zone: "RISK_ON",
        maxExposurePct: 85,
        postureLabel: "Risk-On",
        summary: "Kondusif",
        components: [],
        updatedAt: new Date().toISOString(),
      }
    );
    assert.equal(rec.levels.stopLoss % 25, 0);
    assert.equal(rec.levels.entryLow % 25, 0);
    assert.equal(rec.levels.entryHigh % 25, 0);
    assert.equal(rec.levels.target1 % 25, 0);
    assert.equal(rec.levels.target2 % 25, 0);
    assert.ok(rec.levels.stopLoss < rec.levels.entryLow);
    assert.ok(rec.levels.entryLow <= rec.levels.entryHigh);
    assert.ok(rec.levels.entryHigh < rec.levels.target1);
    assert.ok(rec.levels.target1 < rec.levels.target2);
  });

  it("scoreEquityRegime caps exposure <= 35% on SEVERE IBD Distribution Days and boosts score on FTD_CONFIRMED", () => {
    // Uptrending SPY with 6 fresh distribution days (SEVERE) in last 20 sessions
    const ddCandles: Candle[] = [];
    let p = 400;
    for (let i = 0; i < 230; i += 1) {
      const isDd = i >= 215 && i % 2 === 0 && i <= 227;
      p = isDd ? p * 0.996 : p * 1.003;
      ddCandles.push({
        time: new Date(Date.UTC(2025, 0, 1) + i * 86_400_000)
          .toISOString()
          .slice(0, 10),
        open: p,
        high: p * 1.004,
        low: p * 0.996,
        close: Number(p.toFixed(2)),
        volume: isDd ? 2_500_000 : 1_000_000,
      });
    }
    const lowVix = makeCandles([14, 14, 14]);
    const severeRegime = scoreEquityRegime({
      spy: ddCandles,
      jkse: makeUptrendSeries(230, 7000, 4),
      vix: lowVix,
    });
    assert.equal(severeRegime.marketCycle?.spyDistribution?.riskLevel, "SEVERE");
    assert.notEqual(severeRegime.zone, "RISK_ON");
    assert.ok(severeRegime.maxExposurePct <= 35);
    assert.ok(severeRegime.summary.includes("SEVERE"));

    // FTD_CONFIRMED rally boosts regime score vs baseline without FTD
    const ftdBase: number[] = [];
    let fp = 500;
    for (let i = 0; i < 60; i += 1) {
      if (i < 48) fp += 0.5;
      else if (i < 53) fp -= 5; // >= 3% correction
      else if (i === 53) fp += 1.5; // Rally Day 1
      else if (i < 57) fp += 0.3; // Days 2-4 hold low
      else if (i === 57) fp *= 1.022; // Day 5 FTD >= 1.25%
      else fp += 0.2;
      ftdBase.push(Number(fp.toFixed(2)));
    }
    const ftdCandles = makeCandles(ftdBase, { spreadPct: 0.005, volume: 1_000_000 });
    ftdCandles[57].volume = 2_200_000;
    const ftdRegime = scoreEquityRegime({ spy: ftdCandles, vix: lowVix });
    assert.equal(ftdRegime.marketCycle?.spyFtd?.state, "FTD_CONFIRMED");
    assert.ok(ftdRegime.summary.includes("Follow-Through Day"));
  });

  it("computeIndicatorTimeline matches computeIndicators at final bar and runs 5Y full-system backtest with Regime Gate & OOS split", () => {
    const closes: number[] = [];
    const benchCloses: number[] = [];
    for (let i = 0; i < 750; i += 1) {
      // Multi-cycle bull + bear + bull series over ~3 years
      const cycle = Math.sin(i * 0.04) * 18 + Math.sin(i * 0.28) * 5;
      closes.push(Number((100 + i * 0.08 + cycle).toFixed(2)));
      // Benchmark enters bear drawdown mid-series so historical Risk-Off triggers
      const bCycle = i > 260 && i < 480 ? -35 : 0;
      benchCloses.push(Number((400 + i * 0.1 + bCycle).toFixed(2)));
    }
    const asset = makeCandles(closes, { spreadPct: 0.015, volume: 1_000_000 });
    const bench = makeCandles(benchCloses, { spreadPct: 0.01, volume: 5_000_000 });

    // Exact parity between O(n) timeline final snapshot and computeIndicators
    const timeline = computeIndicatorTimeline(asset);
    const single = computeIndicators(asset);
    const lastSnap = timeline[timeline.length - 1];
    assert.equal(lastSnap.price, single.price);
    for (const key of ["sma5", "sma20", "sma50", "sma200", "rsi2", "rsi14", "atr14", "annualizedVolPct", "positionIn52wPct", "volumeRatio", "priorHigh20", "priorLow10"] as const) {
      const a = lastSnap[key];
      const b = single[key];
      assert.ok(a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(a - b) < 1e-9, `${key} mismatch: ${a} vs ${b}`);
    }

    const strictBt = runAssetBacktest(asset, "short_term", "us_stock", "USD", {
      benchmarkCandles: bench,
      regimeMode: "strict",
    });
    const adaptiveBt = runAssetBacktest(asset, "short_term", "us_stock", "USD", {
      benchmarkCandles: bench,
      regimeMode: "adaptive",
    });
    assert.equal(strictBt.includesRegimeGate, true);
    assert.equal(adaptiveBt.includesRegimeGate, true);
    assert.ok((adaptiveBt.periodYears ?? 0) >= 2.5);
    assert.ok(adaptiveBt.totalTrades > 0 && strictBt.totalTrades > 0);
    assert.ok(
      (adaptiveBt.timeInMarketPct ?? 0) >= (strictBt.timeInMarketPct ?? 0) ||
        adaptiveBt.totalTrades >= strictBt.totalTrades
    );
    if (adaptiveBt.totalTrades >= 5) {
      assert.ok((adaptiveBt.oosTrades ?? 0) > 0);
      assert.equal(typeof adaptiveBt.oosWinRatePct, "number");
      assert.equal(typeof adaptiveBt.oosExpectancyPct, "number");
    }
    assertNoNaNDeep(adaptiveBt);
  });

  it("partialClosePaperPosition splits IDX lots/fees + moves SL to breakeven and syncPositionExcursions tracks MAE/MFE", () => {
    const start = createDefaultWallet();
    const opened = openPaperPosition(start, {
      symbol: "BBCA.JK",
      name: "Bank Central Asia Tbk",
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice: 10_000,
      quantity: 400, // 4 lots
      lots: 4,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Breakout leader",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    // Simulate price dipping to 9,700 (-3% MAE) then rallying to 10,800 (+8% MFE)
    const dip = syncPositionExcursions(opened.wallet, { "BBCA.JK": 9_700 });
    assert.equal(dip.changed, true);
    const rally = syncPositionExcursions(dip.wallet, { "BBCA.JK": 10_800 });
    assert.equal(rally.changed, true);
    assert.equal(rally.wallet.positions[0].lowestPriceSeen, 9_700);
    assert.equal(rally.wallet.positions[0].highestPriceSeen, 10_800);

    // Partial close 50% at 10,600 & move SL to breakeven (10,000)
    const partial = partialClosePaperPosition(rally.wallet, {
      positionId: opened.position.id,
      exitPrice: 10_600,
      closeRatio: 0.5,
      moveSlToBreakeven: true,
    });
    assert.equal(partial.ok, true);
    if (!partial.ok) return;
    assert.equal(partial.trade.lots, 2);
    assert.equal(partial.trade.quantity, 200);
    assert.equal(partial.remainingPosition.lots, 2);
    assert.equal(partial.remainingPosition.quantity, 200);
    assert.equal(partial.remainingPosition.stopLoss, 10_000);
    assert.equal(partial.trade.maePct, -3);
    assert.equal(partial.trade.mfePct, 8);
    assert.equal(
      Math.round(
        ((partial.trade.entryFee ?? 0) +
          (partial.remainingPosition.entryFee ?? 0)) *
          100
      ),
      Math.round((opened.position.entryFee ?? 0) * 100)
    );

    // Reject partial close on 1-lot IDX position
    const oneLot = openPaperPosition(start, {
      symbol: "TLKM.JK",
      name: "Telkom",
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice: 3_000,
      quantity: 100,
      lots: 1,
      stopLoss: 2_850,
      target: 3_300,
      thesis: "Single lot test",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(oneLot.ok, true);
    if (!oneLot.ok) return;
    const rejectOneLot = partialClosePaperPosition(oneLot.wallet, {
      positionId: oneLot.position.id,
      exitPrice: 3_200,
    });
    assert.equal(rejectOneLot.ok, false);
  });

  it("short_term Pullback Uptrend (RSI-2) achieves high win rate in Stage-2 uptrend and avoids Stage-4 downtrend", () => {
    // Uptrending series with periodic sharp 2-3 day mean-reverting dips
    const closes: number[] = [];
    let p = 100;
    for (let i = 0; i < 420; i += 1) {
      const mod = i % 18;
      if (i > 60 && (mod === 10 || mod === 11)) {
        p *= 0.975;
      } else {
        p *= 1.0045;
      }
      closes.push(Number(p.toFixed(2)));
    }
    const uptrendCandles = makeCandles(closes, { spreadPct: 0.008, volume: 1_000_000 });
    const bt = runAssetBacktest(uptrendCandles, "short_term", "us_stock", "USD");
    assert.equal(bt.strategyLabel, "Stage-2 Swing (Pullback RSI-2 & Breakout 20H)");
    assert.ok(bt.totalTrades >= 10, `expected >= 10 pullback trades, got ${bt.totalTrades}`);
    assert.ok(bt.winRatePct >= 55, `expected winRate >= 55%, got ${bt.winRatePct}%`);
    assert.ok(typeof bt.buyAndHoldMaxDrawdownPct === "number" && bt.buyAndHoldMaxDrawdownPct > 0);
    assert.ok(typeof bt.timeInMarketPct === "number" && bt.timeInMarketPct > 0 && bt.timeInMarketPct < 100);
    assertNoNaNDeep(bt);

    // Live scoreTechnicalSignals rewards RSI(2) < 15 above SMA200 and penalizes below SMA200
    const dipInUp = scoreTechnicalSignals(
      {
        price: 118,
        prevClose: 121,
        changePct: -2.48,
        sma5: 121,
        sma20: 120,
        sma50: 112,
        sma200: 100,
        rsi2: 8.5,
        rsi14: 46,
        atr14: 2.2,
        momentum10dPct: -1,
        high52w: 125,
        low52w: 90,
        positionIn52wPct: 80,
        volumeRatio: 1.1,
        annualizedVolPct: 22,
      },
      "short_term",
      250
    );
    const bounceInBear = scoreTechnicalSignals(
      {
        price: 82,
        prevClose: 80,
        changePct: 2.5,
        sma5: 80,
        sma20: 81,
        sma50: 92,
        sma200: 105,
        rsi2: 88,
        rsi14: 44,
        atr14: 2.2,
        momentum10dPct: 1.5,
        high52w: 120,
        low52w: 75,
        positionIn52wPct: 15,
        volumeRatio: 1.0,
        annualizedVolPct: 28,
      },
      "short_term",
      250
    );
    assert.ok(50 + dipInUp.scoreDelta >= 62, `Stage-2 RSI(2) dip should score >= 62, got ${50 + dipInUp.scoreDelta}`);
    assert.ok(dipInUp.reasons.some((r) => /RSI-2/i.test(r)));
    assert.ok(bounceInBear.warnings.some((w) => /SMA200/i.test(w)));
    assert.ok(dipInUp.scoreDelta > bounceInBear.scoreDelta);
  });

  it("long_term Stage-2 Trend Following runs winners uncapped (> +40%) and cuts Max Drawdown vs Buy & Hold in crashes", () => {
    // Sustained 400-bar bull trend (+120%+) to prove +18% / 60-day cap is removed
    const bullCloses: number[] = [];
    for (let i = 0; i < 400; i += 1) {
      bullCloses.push(Number((100 * Math.pow(1.0022, i) + Math.sin(i * 0.25) * 1.5).toFixed(2)));
    }
    const bullCandles = makeCandles(bullCloses, { spreadPct: 0.008, volume: 2_000_000 });
    const bullBt = runAssetBacktest(bullCandles, "long_term", "us_stock", "USD");
    assert.equal(bullBt.strategyLabel, "Stage-2 Trend Following (200H)");
    assert.ok(bullBt.totalReturnPct > 40, `expected uncapped return > 40%, got ${bullBt.totalReturnPct}%`);
    assertNoNaNDeep(bullBt);

    // Bull run followed by deep -50% bear crash: strategy should exit to cash and cut MaxDD well below Buy & Hold
    const crashCloses: number[] = [];
    for (let i = 0; i < 500; i += 1) {
      if (i < 280) {
        crashCloses.push(Number((100 + i * 0.45).toFixed(2)));
      } else {
        const drop = (i - 280) * 0.55;
        crashCloses.push(Number(Math.max(85, 226 - drop).toFixed(2)));
      }
    }
    const crashCandles = makeCandles(crashCloses, { spreadPct: 0.008, volume: 2_000_000 });
    const crashBt = runAssetBacktest(crashCandles, "long_term", "us_stock", "USD");
    assert.ok(
      typeof crashBt.buyAndHoldMaxDrawdownPct === "number" &&
        crashBt.buyAndHoldMaxDrawdownPct > 45
    );
    assert.ok(
      crashBt.maxDrawdownPct < (crashBt.buyAndHoldMaxDrawdownPct ?? 100) * 0.5,
      `expected strategy MaxDD (${crashBt.maxDrawdownPct}%) < half of B&H MaxDD (${crashBt.buyAndHoldMaxDrawdownPct}%)`
    );
    assert.ok(crashBt.totalReturnPct > crashBt.buyAndHoldReturnPct);
    assertNoNaNDeep(crashBt);
  });
});

describe("Audit P0 & P1 Regression Suite", () => {
  it("caps Stage-4 dead-cat bounces below BUY threshold (62) and tracks intraday MTM MaxDD", () => {
    const deadCat = scoreTechnicalSignals(
      {
        price: 78,
        prevClose: 84,
        changePct: -7.14,
        sma5: 82,
        sma20: 76,
        sma50: 77,
        sma200: 100,
        rsi2: 4,
        rsi14: 45,
        atr14: 2.0,
        momentum10dPct: 4,
        high52w: 115,
        low52w: 70,
        positionIn52wPct: 18,
        volumeRatio: 2.2,
        annualizedVolPct: 26,
        priorHigh20: 77,
        priorLow10: 72,
      },
      "short_term",
      250
    );
    assert.ok(
      50 + deadCat.scoreDelta < 62,
      `Stage-4 dead-cat bounce must stay < 62, got ${50 + deadCat.scoreDelta}`
    );

    // Intraday MTM drawdown: steady uptrend triggers entry, then single deep -11% intraday wick recovers above SMA5 to close profitably
    const closes: number[] = [];
    let px = 100;
    for (let i = 0; i < 240; i += 1) {
      if (i === 180 || i === 181) {
        px *= 0.975;
      } else {
        px *= 1.003;
      }
      closes.push(Number(px.toFixed(2)));
    }
    const candles = makeCandles(closes, { spreadPct: 0.005, volume: 1_500_000 });
    // Inject an intraday -11% dip while still above 3*ATR SL (we widen prior bars' ATR slightly on bar 179? No, bar 182 low dips -11% and closes higher)
    // Wait: make sure the dip is above stopLoss (which is ~3*ATR below entry) by setting modest ATR or testing long_term (-15% SL)
    const ltCandles = makeCandles(closes, { spreadPct: 0.005, volume: 1_500_000 });
    // On bar 200 (while definitely in long_term position), create an intraday -12% low wick that stays above -15% SL and recovers to close green
    ltCandles[200] = {
      ...ltCandles[200],
      low: Number((ltCandles[200].open * 0.88).toFixed(2)),
    };
    const ltBt = runAssetBacktest(ltCandles, "long_term", "us_stock", "USD");
    assert.ok(ltBt.totalTrades >= 1, "expected at least 1 long_term trade");
    assert.ok(
      ltBt.maxDrawdownPct >= 10,
      `expected intraday MTM maxDrawdownPct >= 10%, got ${ltBt.maxDrawdownPct}%`
    );
  });

  it("enforces causal weekend forward-fill Regime Gate and 365-day annualization for crypto", () => {
    // 1,825 daily crypto bars (7 days/week = 5.0 calendar years) in uptrend with periodic RSI(2) dips
    const cryptoCandles: Candle[] = [];
    const spyBenchCandles: Candle[] = [];
    const startUtc = Date.UTC(2021, 0, 1);
    let cPx = 20_000;
    let bPx = 500;
    // Start weekday-only SPY 320 calendar days earlier so SPY already has >= 200 weekday bars before crypto WARMUP_BARS
    for (let i = -320; i < 1825; i += 1) {
      const dt = new Date(startUtc + i * 86_400_000);
      const time = dt.toISOString().slice(0, 10);
      const dow = dt.getUTCDay(); // 0 = Sun, 6 = Sat
      if (dow !== 0 && dow !== 6) {
        bPx = Math.max(120, bPx * 0.9992);
        const bc = Number(bPx.toFixed(2));
        spyBenchCandles.push({
          time,
          open: bc,
          high: Number((bc * 1.005).toFixed(2)),
          low: Number((bc * 0.995).toFixed(2)),
          close: bc,
          volume: 20_000_000,
        });
      }
      if (i >= 0) {
        const mod = i % 16;
        cPx = i > 100 && (mod === 10 || mod === 11) ? cPx * 0.97 : cPx * 1.003;
        const close = Number(cPx.toFixed(2));
        cryptoCandles.push({
          time,
          open: close,
          high: Number((close * 1.01).toFixed(2)),
          low: Number((close * 0.99).toFixed(2)),
          close,
          volume: 5_000_000,
        });
      }
    }

    const strictCrypto = runAssetBacktest(cryptoCandles, "short_term", "crypto", "USD", {
      benchmarkCandles: spyBenchCandles,
      regimeMode: "strict",
    });
    const adaptiveCrypto = runAssetBacktest(cryptoCandles, "short_term", "crypto", "USD", {
      benchmarkCandles: spyBenchCandles,
      regimeMode: "adaptive",
    });
    assert.equal(strictCrypto.totalTrades, 0, "strict Regime Gate must block crypto weekend entries when weekday SPY is Risk-Off");
    assert.ok(adaptiveCrypto.totalTrades > 0, "adaptive RS-leader crypto should still take trades");
    // periodDays = 1825 - 120 = 1705 -> 1705 / 365 = 4.7 years (would be 6.8 if wrongly divided by 252)
    assert.ok(
      (strictCrypto.periodYears ?? 0) >= 4.4 && (strictCrypto.periodYears ?? 0) <= 5.0,
      `expected crypto 365-day periodYears ~4.7, got ${strictCrypto.periodYears}`
    );
  });

  it("gates verdictLabel honestly to Sampel Terbatas when totalTrades < 10", () => {
    const closes: number[] = [];
    for (let i = 0; i < 320; i += 1) {
      closes.push(Number((100 * Math.pow(1.002, i)).toFixed(2)));
    }
    const candles = makeCandles(closes, { spreadPct: 0.006, volume: 1_000_000 });
    const bt = runAssetBacktest(candles, "long_term", "us_stock", "USD");
    assert.ok(bt.totalTrades > 0 && bt.totalTrades < 10, `expected 1-9 trades, got ${bt.totalTrades}`);
    assert.equal(bt.verdictLabel, "Sampel Terbatas (Referensi)");
  });

  it("sizes micro-priced crypto in O(1) without hanging and guards prototype keys", () => {
    const t0 = Date.now();
    const sized = calculatePositionSize({
      capital: 5000,
      riskPercent: 10,
      entryPrice: 0.0001,
      stopLossPrice: 0.000099,
      isIdxStock: false,
      currency: "USD",
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 50, `expected O(1) sizing < 50ms, took ${elapsedMs}ms`);
    assert.equal(sized.valid, true);
    assert.ok(sized.quantity > 0);
    const gross = sized.quantity * 0.0001;
    const fee = estimateTradeFee(gross, "us_stock", "buy").feeAmount;
    assert.ok(gross + fee <= 5000 + 1e-6);

    assert.equal(parsePlaybookId("constructor"), null);
    assert.equal(parsePlaybookId("toString"), null);
    assert.equal(parsePlaybookId("__proto__"), null);
  });

  it("preserves fractional partial-close precision, truthful breakeven postmortem, and CSV MAE/MFE columns", () => {
    const start = createDefaultWallet();
    const opened = openPaperPosition(start, {
      symbol: "BTC-USD",
      name: "Bitcoin",
      currency: "USD",
      category: "crypto",
      horizon: "short_term",
      entryPrice: 60_000,
      quantity: 0.0314,
      lots: null,
      stopLoss: 57_000,
      target: 70_000,
      thesis: "Breakout BTC",
      regimeAtEntry: "RISK_ON",
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    // Trail stop-loss above entry price (profit lock) before partial TP
    const trailed = updatePaperPositionLevels(opened.wallet, {
      positionId: opened.position.id,
      stopLoss: 60_500,
      target: 70_000,
    });
    assert.equal(trailed.ok, true);
    if (!trailed.ok) return;

    const synced = syncPositionExcursions(
      syncPositionExcursions(trailed.wallet, { "BTC-USD": 58_200 }).wallet,
      { "BTC-USD": 64_800 }
    );
    const partial = partialClosePaperPosition(synced.wallet, {
      positionId: opened.position.id,
      exitPrice: 64_000,
      closeRatio: 0.5,
      moveSlToBreakeven: true,
    });
    assert.equal(partial.ok, true);
    if (!partial.ok) return;

    assert.equal(partial.trade.quantity, 0.0157);
    assert.equal(partial.remainingPosition.quantity, 0.0157);
    assert.equal(partial.remainingPosition.stopLoss, 60_500);
    assert.ok(
      !/Breakeven/i.test(partial.trade.postmortem),
      `postmortem should not claim breakeven move when SL was unchanged: ${partial.trade.postmortem}`
    );

    const csv = exportJournalCsv([partial.trade]);
    const lines = csv.split("\n");
    assert.ok(lines[0].includes("MAE (%)") && lines[0].includes("MFE (%)"));
    assert.ok(lines[1].includes(",-3,8,"), `expected MAE=-3 and MFE=8 in CSV row: ${lines[1]}`);
  });
});

describe("Ponytail Audit #2–#18 Regression Suite", () => {
  it("hardens maskApiKey, SSRF baseUrl validation, HTTPS->HTTP origin downgrade, and provider key isolation", async () => {
    // 9-15 char keys must never expose full secret
    assert.equal(maskApiKey("123456789"), "••••");
    assert.equal(maskApiKey("1234567890"), "••••");
    assert.equal(maskApiKey("123456789012345"), "••••");
    assert.equal(maskApiKey("1234567890123456"), "123456••••3456");

    // Block cloud metadata & private LAN IPs while keeping localhost allowed
    for (const blocked of [
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1:8080/v1",
      "http://192.168.1.50/v1",
      "http://172.16.0.1/v1",
      "http://0.0.0.0:11434/v1",
      "http://[fe80::1]/v1",
    ]) {
      assert.throws(() => validateBaseUrl(blocked), SettingsValidationError, `Should block SSRF URL: ${blocked}`);
    }
    assert.equal(validateBaseUrl("http://localhost:11434/v1"), "http://localhost:11434/v1");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-audit-sec-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const prevKey = process.env.ANTHROPIC_API_KEY;
    try {
      // Env ANTHROPIC_API_KEY must NOT leak to openai provider on third-party host
      process.env.ANTHROPIC_API_KEY = "sk-ant-env-secret-key-999999";
      fs.writeFileSync(
        tmpFile,
        JSON.stringify({
          enabled: true,
          provider: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          model: "gpt-4o-mini",
          marketDataProvider: "none",
          marketDataApiKey: "leftover-fmp-key-12345",
        })
      );
      const pub = getPublicAiSettings(tmpFile);
      assert.equal(pub.hasApiKey, false);
      assert.equal(pub.hasMarketDataApiKey, false);
      const mdResolved = getResolvedMarketDataSettings(tmpFile);
      assert.equal(mdResolved.provider, "none");
      assert.equal(mdResolved.apiKey, "");

      // HTTPS -> HTTP downgrade on same host must be refused without re-entering API key
      saveAiSettings(
        {
          provider: "anthropic",
          baseUrl: "https://proxy.example.com",
          apiKey: "sk-ant-proxy-secret-00001111",
          model: "claude-3-5-sonnet-latest",
        },
        tmpFile
      );
      assert.throws(
        () => saveAiSettings({ baseUrl: "http://proxy.example.com" }, tmpFile),
        SettingsValidationError
      );
      const testDowngrade = await testAiConnection(
        { baseUrl: "http://proxy.example.com" },
        tmpFile
      );
      assert.equal(testDowngrade.ok, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
      else delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("rejects scheme downgrade and non-JSON text/plain Content-Type substring in requestGuard", () => {
    const schemeMismatch = checkSameOriginJsonRequest(
      new Request("https://trade.example.com/api/settings", {
        method: "POST",
        headers: {
          host: "trade.example.com",
          origin: "http://trade.example.com",
          "content-type": "application/json",
        },
        body: "{}",
      })
    );
    assert.equal(schemeMismatch.ok, false);
    if (!schemeMismatch.ok) assert.equal(schemeMismatch.status, 403);

    const fakeCt = checkSameOriginJsonRequest(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "text/plain; charset=application/json",
        },
        body: "{}",
      })
    );
    assert.equal(fakeCt.ok, false);
    if (!fakeCt.ok) assert.equal(fakeCt.status, 415);
  });

  it("blocks Stage-4 dead-cat bounce in live generateRecommendation even with high RS + 4% burst, and caps price === sma200", () => {
    // 230-bar Stage-4 downtrend ending with sharp +5% dead-cat burst still below SMA200
    const closes: number[] = [];
    for (let i = 0; i < 229; i += 1) {
      closes.push(Number((200 - i * 0.45).toFixed(2)));
    }
    closes.push(Number((closes[closes.length - 1] * 1.055).toFixed(2)));
    const asset = makeCandles(closes, {
      spreadPct: 0.01,
      volume: 1_000_000,
      lastVolume: 3_000_000,
    });
    // Benchmark crashing even faster so RS20 >= +5%
    const bench = makeDowntrendSeries(230, 500, 1.8);
    const meta: AssetMeta = {
      symbol: "TEST",
      name: "Test Corp",
      currency: "USD",
      category: "us_stock",
    };
    const riskOn: RegimeSummary = {
      market: "equity",
      score: 80,
      zone: "RISK_ON",
      maxExposurePct: 85,
      postureLabel: "Risk-On",
      summary: "Bullish",
      components: [],
      updatedAt: new Date().toISOString(),
    };
    const rec = generateRecommendation("TEST", meta, asset, "short_term", riskOn, undefined, {
      benchmarkCandles: bench,
      benchmarkSymbol: "SPY",
      includeBacktest: false,
    });
    assert.ok((rec.score ?? 100) <= 54, `Stage-4 dead-cat bounce must stay <= 54, got ${rec.score}`);
    assert.notEqual(rec.signal, "BUY");

    // Exact price === sma200 must also be capped <= 54
    const atSma200 = scoreTechnicalSignals(
      {
        price: 100,
        prevClose: 99,
        changePct: 1,
        sma5: 99,
        sma20: 98,
        sma50: 97,
        sma200: 100,
        rsi2: 50,
        rsi14: 50,
        atr14: 1.5,
        momentum10dPct: 5,
        high52w: 110,
        low52w: 80,
        positionIn52wPct: 67,
        volumeRatio: 1.8,
        annualizedVolPct: 20,
      },
      "short_term",
      250
    );
    assert.ok(50 + atSma200.scoreDelta <= 54);
    assert.equal(atSma200.maxScoreCap, 54);
  });

  it("uses 365-bar 52w range for crypto and resets FTD RALLY_ATTEMPT to UPTREND at new highs", () => {
    const closes = Array.from({ length: 400 }, () => 100);
    closes[80] = 250; // 320 bars ago: inside 365d crypto year, outside 252d equity year
    const candles = makeCandles(closes, { spreadPct: 0.005 });
    const cryptoInd = computeIndicators(candles, null, undefined, 365);
    const equityInd = computeIndicators(candles, null, undefined, 252);
    const cryptoTl = computeIndicatorTimeline(candles, 365);
    assert.ok(cryptoInd.high52w >= 250, `crypto 52w high should see 320d-ago peak: ${cryptoInd.high52w}`);
    assert.equal(cryptoTl[cryptoTl.length - 1].high52w, cryptoInd.high52w);
    assert.ok(equityInd.high52w < 120, `equity 252d high should drop 320d-ago peak: ${equityInd.high52w}`);

    // FTD calm recovery above prior peak must return to UPTREND instead of looping into RALLY_FAILED
    const ftdCloses: number[] = [];
    let p = 500;
    for (let i = 0; i < 40; i += 1) {
      if (i < 15) p += 1; // peak at 514
      else if (i < 19) p -= 5; // >= 3% correction to 494
      else p += 1.5; // calm +0.3%/day recovery past 514 without >=1.25% FTD spike
      ftdCloses.push(Number(p.toFixed(2)));
    }
    const ftd = detectFollowThroughDay(makeCandles(ftdCloses, { spreadPct: 0.002 }), "SPY");
    assert.equal(ftd?.state, "UPTREND");
  });

  it("guards chatWithAi against partial fundamentals & unclosed <think>, validates storage/sizer/format edge cases", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-audit-chat-"));
    const tmpFile = path.join(tmpDir, ".litrade.settings.json");
    const origFetch = globalThis.fetch;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      // Partial fundamentals (undefined peRatio/pbv/div) must not throw in local DCA reply
      const partialRes = await chatWithAi(
        {
          message: "Cocok untuk cicil DCA?",
          history: [],
          context: {
            symbol: "BBCA.JK",
            fundamentals: { available: true } as unknown as AssetFundamentals,
          },
        },
        tmpFile
      );
      assert.equal(partialRes.aiMode, "rule_based");
      assert.ok(partialRes.reply.length > 0);

      // Unclosed <think> block when truncated must not leak raw monologue
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          model: "deepseek-r1",
        },
        tmpFile
      );
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: "<think>internal reasoning never closed" },
                finish_reason: "length",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch;
      const unclosedRes = await chatWithAi({ message: "Halo", history: [] }, tmpFile);
      assert.ok(!unclosedRes.reply.includes("<think>"));
      assert.equal(unclosedRes.aiMode, "rule_based");
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    }

    // Storage validation: reject inverted SL/TP & duplicate IDs / mismatched IDX lots in import
    const w = createDefaultWallet();
    assert.equal(
      openPaperPosition(w, {
        symbol: "NVDA",
        name: "NVIDIA",
        currency: "USD",
        category: "us_stock",
        horizon: "short_term",
        entryPrice: 120,
        quantity: 2,
        lots: null,
        stopLoss: 125,
        target: 140,
        thesis: "Bad SL",
        regimeAtEntry: "RISK_ON",
      }).ok,
      false
    );
    assert.equal(
      openPaperPosition(w, {
        symbol: "NVDA",
        name: "NVIDIA",
        currency: "USD",
        category: "us_stock",
        horizon: "short_term",
        entryPrice: 120,
        quantity: 2,
        lots: null,
        stopLoss: 110,
        target: 115,
        thesis: "Bad TP",
        regimeAtEntry: "RISK_ON",
      }).ok,
      false
    );
    const badDupBackup = JSON.stringify({
      version: 1,
      watchlist: [{ symbol: "BBCA.JK" }],
      wallet: {
        cashIDR: 100_000_000,
        cashUSD: 10_000,
        positions: [
          { id: "dup1", symbol: "BBCA.JK", currency: "IDR", category: "idx_stock", horizon: "short_term", entryPrice: 9000, quantity: 200, lots: 2, stopLoss: 8500, target: 10000, thesis: "A", regimeAtEntry: "RISK_ON", openedAt: "2026-01-01T00:00:00Z" },
          { id: "dup1", symbol: "TLKM.JK", currency: "IDR", category: "idx_stock", horizon: "short_term", entryPrice: 3000, quantity: 200, lots: 2, stopLoss: 2800, target: 3400, thesis: "B", regimeAtEntry: "RISK_ON", openedAt: "2026-01-01T00:00:00Z" },
        ],
        closedTrades: [],
      },
    });
    assert.equal(importBackupJson(badDupBackup).ok, false);

    // Mismatched IDX lots in backup are derived strictly from quantity/100
    const mismatchLotsBackup = JSON.stringify({
      version: 1,
      watchlist: [{ symbol: "BBCA.JK" }],
      wallet: {
        cashIDR: 100_000_000,
        cashUSD: 10_000,
        positions: [
          { id: "ok1", symbol: "BBCA.JK", currency: "IDR", category: "idx_stock", horizon: "short_term", entryPrice: 9000, quantity: 200, lots: 99, stopLoss: 8500, target: 10000, thesis: "A", regimeAtEntry: "RISK_ON", openedAt: "2026-01-01T00:00:00Z" },
        ],
        closedTrades: [],
      },
    });
    const impOk = importBackupJson(mismatchLotsBackup);
    assert.equal(impOk.ok, true);
    if (impOk.ok) assert.equal(impOk.wallet.positions[0].lots, 2);

    // PositionSizer counts existing open exposure against maxExposurePct
    const stacked = calculatePositionSize({
      capital: 8_500,
      riskPercent: 1,
      entryPrice: 100,
      stopLossPrice: 95,
      currency: "USD",
      isIdxStock: false,
      maxExposurePct: 20,
      existingExposureValue: 1_500,
      totalEquity: 10_000,
    });
    assert.equal(stacked.valid, true);
    assert.equal(stacked.exceedsRegimeCeiling, true);

    // format.ts micro-crypto & no -Rp 0 / -0.00%
    assert.equal(usdPriceDecimals(0.000015), 8);
    assert.equal(formatPrice(0.000015, "USD"), "$0.00001500");
    assert.equal(formatPrice(-0.4, "IDR"), "Rp 0");
    assert.equal(formatSignedPrice(0.4, "IDR"), "Rp 0");
    assert.equal(formatPct(-0.001, 2), "0.00%");
    assert.equal(formatQuantity(0.015725, false), "0.015725 unit");
    assert.ok(loadPaperWallet().cashIDR >= 0);
  });
});
