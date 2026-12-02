import { runAssetBacktest } from "./backtest";
import { computeIndicators, scoreTechnicalSignals } from "./indicators";
import { evaluateOfficialSkillSignals } from "./tradingSkills";
import type {
  AssetFundamentals,
  AssetMeta,
  BuyStyle,
  Candle,
  Currency,
  Horizon,
  IndicatorSnapshot,
  RecommendationResult,
  RegimeMode,
  RegimeSummary,
  RiskLevel,
  SetupType,
  Signal,
  TradeLevels,
} from "./types";

export interface RecommendationOptions {
  regimeMode?: RegimeMode;
  benchmarkCandles?: Candle[] | null;
  benchmarkSymbol?: string | null;
  includeBacktest?: boolean;
}

export const EDUCATIONAL_DISCLAIMER =
  "Hanya untuk edukasi & simulasi — bukan nasihat keuangan dan bukan auto-trading.";

const SIGNAL_LABEL_ID: Record<Signal, string> = {
  BUY: "BELI",
  HOLD: "TUNGGU",
  AVOID: "WASPADA",
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function idxTickStep(price: number): number {
  if (price < 200) return 1;
  if (price < 500) return 2;
  if (price < 2_000) return 5;
  if (price < 5_000) return 10;
  return 25;
}

/**
 * Official BEI (IDX) Peraturan II-A price fraction (fraksi harga) rounding.
 */
export function snapToIdxTick(
  value: number,
  mode: "floor" | "ceil" | "round" = "round"
): number {
  if (!Number.isFinite(value) || value <= 1) {
    return 1;
  }
  const tick = idxTickStep(value);
  const fn =
    mode === "floor" ? Math.floor : mode === "ceil" ? Math.ceil : Math.round;
  const snapped = fn(value / tick) * tick;
  return Math.max(1, snapped);
}

function formatLevelPrice(
  value: number,
  currency: Currency,
  referencePrice: number,
  tickMode: "floor" | "ceil" | "round" = "round"
): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (currency === "IDR") {
    return snapToIdxTick(value, tickMode);
  }
  if (referencePrice >= 1) {
    return Math.round(value * 100) / 100;
  }
  return Math.round(value * 100_000) / 100_000;
}

function buildTradeLevels(
  candles: Candle[],
  price: number,
  atr14: number | null,
  low52w: number,
  horizon: Horizon,
  currency: Currency,
  setupKind: "pullback_rsi2" | "standard" = "standard",
  sma5?: number | null
): TradeLevels {
  if (!Number.isFinite(price) || price <= 0) {
    return {
      entryLow: 0,
      entryHigh: 0,
      stopLoss: 0,
      target1: 0,
      target2: 0,
      riskRewardRatio: 0,
    };
  }

  const hasAtr = atr14 !== null && Number.isFinite(atr14) && atr14 > 0;
  const effectiveAtr = hasAtr ? atr14 : price * (0.05 / 1.5);

  // Structural support (nearest swing low) and resistance (nearest swing high)
  const lowLookback = horizon === "short_term" ? 15 : 40;
  const highLookback = horizon === "short_term" ? 30 : 60;
  let swingLow = Infinity;
  let swingHigh = 0;
  if (candles.length >= 5) {
    for (const c of candles.slice(-lowLookback)) {
      if (Number.isFinite(c.low) && c.low > 0 && c.low < swingLow) {
        swingLow = c.low;
      }
    }
    for (const c of candles.slice(-highLookback)) {
      if (Number.isFinite(c.high) && c.high > swingHigh) {
        swingHigh = c.high;
      }
    }
  }

  let rawStopLoss: number;
  let rawTarget1: number;
  let rawTarget2: number;
  let rawEntryLow: number;
  let rawEntryHigh: number;

  if (horizon === "short_term" && setupKind === "pullback_rsi2") {
    // Protective stop and rebound target aligned with Connors RSI(2) Pullback rules
    const atrStop = hasAtr ? price - 3 * atr14 : price * 0.92;
    const structuralStop =
      Number.isFinite(swingLow) && swingLow < price ? swingLow * 0.992 : null;
    const minRisk = 1.5 * effectiveAtr;
    const maxRisk = Math.min(3.5 * effectiveAtr, price * 0.12);
    if (
      structuralStop !== null &&
      price - structuralStop >= minRisk &&
      price - structuralStop <= maxRisk
    ) {
      rawStopLoss = structuralStop;
    } else {
      rawStopLoss = atrStop;
    }
    rawStopLoss = clamp(rawStopLoss, price * 0.1, price * 0.99);

    const sma5Target =
      sma5 !== null && sma5 !== undefined && Number.isFinite(sma5) && sma5 > price
        ? sma5
        : 0;
    rawTarget1 = Math.max(sma5Target, price + 1.5 * effectiveAtr);
    rawTarget2 = Math.max(rawTarget1 + effectiveAtr, price + 2.5 * effectiveAtr);
    rawEntryLow = Math.max(rawStopLoss * 1.005, price - 0.35 * effectiveAtr);
    rawEntryHigh = price + 0.2 * effectiveAtr;
  } else if (horizon === "short_term") {
    const atrStop = hasAtr ? price - 2.2 * atr14 : price * 0.94;
    const structuralStop =
      Number.isFinite(swingLow) && swingLow < price ? swingLow * 0.992 : null;
    const minRisk = 1.0 * effectiveAtr;
    const maxRisk = Math.min(2.5 * effectiveAtr, price * 0.08);
    if (
      structuralStop !== null &&
      price - structuralStop >= minRisk &&
      price - structuralStop <= maxRisk
    ) {
      rawStopLoss = structuralStop;
    } else {
      rawStopLoss = atrStop;
    }
    rawStopLoss = clamp(rawStopLoss, price * 0.1, price * 0.99);

    const riskDist = Math.max(price - rawStopLoss, effectiveAtr);
    const atrTp1 = price + 2.5 * effectiveAtr;
    if (
      swingHigh > price &&
      (swingHigh - price) / riskDist >= 1.8 &&
      swingHigh <= price + 3.5 * effectiveAtr
    ) {
      rawTarget1 = swingHigh;
    } else {
      rawTarget1 = atrTp1;
    }
    rawTarget2 = Math.max(rawTarget1 + 1.5 * effectiveAtr, price + 4 * effectiveAtr);
    rawEntryLow = Math.max(rawStopLoss * 1.005, price - 0.35 * effectiveAtr);
    rawEntryHigh = price + 0.2 * effectiveAtr;
  } else {
    const atrBasedStop = hasAtr
      ? Math.min(price * 0.85, price - 3.5 * atr14)
      : price * 0.85;
    const structuralLowStop =
      Number.isFinite(swingLow) && swingLow < price ? swingLow * 0.985 : null;
    const structural52wStop =
      Number.isFinite(low52w) && low52w > 0 ? low52w * 0.97 : price * 0.85;
    if (
      structuralLowStop !== null &&
      price - structuralLowStop >= effectiveAtr &&
      price - structuralLowStop <= price * 0.15
    ) {
      rawStopLoss = structuralLowStop;
    } else {
      rawStopLoss = Math.max(structural52wStop, atrBasedStop);
    }
    rawStopLoss = clamp(rawStopLoss, price * 0.1, price * 0.97);

    const riskDist = Math.max(price - rawStopLoss, effectiveAtr);
    if (
      swingHigh > price * 1.12 &&
      (swingHigh - price) / riskDist >= 1.8 &&
      swingHigh <= price * 1.3
    ) {
      rawTarget1 = swingHigh;
    } else {
      rawTarget1 = price * 1.18;
    }
    rawTarget2 = Math.max(rawTarget1 * 1.12, price * 1.35);
    rawEntryLow = Math.max(rawStopLoss * 1.01, price * 0.97);
    rawEntryHigh = price * 1.02;
  }

  let stopLoss = formatLevelPrice(rawStopLoss, currency, price, "floor");
  let entryLow = formatLevelPrice(rawEntryLow, currency, price, "floor");
  let entryHigh = formatLevelPrice(rawEntryHigh, currency, price, "ceil");
  let target1 = formatLevelPrice(rawTarget1, currency, price, "floor");
  let target2 = formatLevelPrice(rawTarget2, currency, price, "floor");

  // Guarantee strict ordering on valid BEI / decimal ticks
  const stepAt = (p: number) =>
    currency === "IDR" ? idxTickStep(p) : price >= 1 ? 0.01 : 0.00001;
  const priceStep = stepAt(price);

  if (stopLoss >= price) {
    stopLoss = formatLevelPrice(
      Math.max(priceStep, price - priceStep),
      currency,
      price,
      "floor"
    );
  }
  if (entryLow <= stopLoss) {
    entryLow = formatLevelPrice(
      Math.min(price, stopLoss + stepAt(stopLoss)),
      currency,
      price,
      "ceil"
    );
  }
  if (entryHigh < entryLow) {
    entryHigh = entryLow;
  }
  if (target1 <= price) {
    target1 = formatLevelPrice(price + priceStep * 2, currency, price, "ceil");
  }
  if (target2 <= target1) {
    target2 = formatLevelPrice(
      target1 + stepAt(target1) * 2,
      currency,
      price,
      "ceil"
    );
  }

  const risk = price - stopLoss;
  const reward = target1 - price;
  const riskRewardRatio =
    risk > 0 && Number.isFinite(reward / risk) ? round2(reward / risk) : 0;

  return {
    entryLow,
    entryHigh,
    stopLoss,
    target1,
    target2,
    riskRewardRatio,
  };
}

export function generateRecommendation(
  symbol: string,
  meta: AssetMeta,
  candles: Candle[],
  horizon: Horizon,
  regime: RegimeSummary,
  fundamentals?: AssetFundamentals,
  options?: RecommendationOptions
): RecommendationResult {
  const regimeMode: RegimeMode = options?.regimeMode ?? "adaptive";
  const tradingDays = meta.category === "crypto" ? 365 : 252;
  const indicators = computeIndicators(
    candles,
    options?.benchmarkCandles,
    options?.benchmarkSymbol,
    tradingDays
  );
  const price = indicators.price;

  const tech = scoreTechnicalSignals(indicators, horizon, candles.length);
  let score = 50 + tech.scoreDelta;
  let fundamentalDelta = 0;
  const reasons: string[] = [...tech.reasons];
  const warnings: string[] = [...tech.warnings];

  // 5. Optional fundamental valuation & quality check (long-term equities, +/-10 max)
  if (
    horizon === "long_term" &&
    fundamentals?.available &&
    (meta.category === "idx_stock" || meta.category === "us_stock")
  ) {
    if (
      typeof fundamentals.peRatio === "number" &&
      Number.isFinite(fundamentals.peRatio) &&
      fundamentals.peRatio > 0
    ) {
      if (fundamentals.peRatio < 18) {
        fundamentalDelta += 3;
        reasons.push(
          `Valuasi PER tergolong menarik (${fundamentals.peRatio.toFixed(1)}x < 18x) untuk investasi jangka panjang.`
        );
      } else if (fundamentals.peRatio > 40) {
        fundamentalDelta -= 3;
        warnings.push(
          `Valuasi PER tergolong valuasi premium (${fundamentals.peRatio.toFixed(1)}x > 40x) — perhatikan margin of safety dan cicil bertahap.`
        );
      }
    }

    if (
      typeof fundamentals.priceToBook === "number" &&
      Number.isFinite(fundamentals.priceToBook) &&
      fundamentals.priceToBook > 0 &&
      fundamentals.priceToBook < 2
    ) {
      fundamentalDelta += 2;
      reasons.push(
        `Rasio PBV tergolong wajar (${fundamentals.priceToBook.toFixed(2)}x < 2x) untuk akumulasi jangka panjang.`
      );
    }

    if (
      typeof fundamentals.dividendYieldPct === "number" &&
      Number.isFinite(fundamentals.dividendYieldPct) &&
      fundamentals.dividendYieldPct >= 3
    ) {
      fundamentalDelta += 2;
      reasons.push(
        `Imbal hasil dividen menarik (${fundamentals.dividendYieldPct.toFixed(2)}% >= 3%) untuk dividen jangka panjang.`
      );
    }

    if (
      typeof fundamentals.roePct === "number" &&
      Number.isFinite(fundamentals.roePct)
    ) {
      if (fundamentals.roePct >= 15) {
        fundamentalDelta += 3;
        reasons.push(
          `Profitabilitas ROE solid (${fundamentals.roePct.toFixed(1)}% >= 15%), menunjukkan efisiensi modal perusahaan.`
        );
      } else if (fundamentals.roePct < 0) {
        fundamentalDelta -= 3;
        warnings.push(
          `ROE tercatat negatif (${fundamentals.roePct.toFixed(1)}%) — fundamental masih tertekan.`
        );
      }
    }

    if (
      typeof fundamentals.revenueGrowthPct === "number" &&
      Number.isFinite(fundamentals.revenueGrowthPct)
    ) {
      if (fundamentals.revenueGrowthPct >= 10) {
        fundamentalDelta += 2;
        reasons.push(
          `Pertumbuhan pendapatan positif (+${fundamentals.revenueGrowthPct.toFixed(1)}% YoY).`
        );
      } else if (fundamentals.revenueGrowthPct < -5) {
        fundamentalDelta -= 2;
        warnings.push(
          `Pendapatan terkontraksi (${fundamentals.revenueGrowthPct.toFixed(1)}% YoY).`
        );
      }
    }

    if (
      typeof fundamentals.epsGrowthPct === "number" &&
      Number.isFinite(fundamentals.epsGrowthPct)
    ) {
      if (fundamentals.epsGrowthPct >= 15) {
        fundamentalDelta += 2;
        reasons.push(
          `Pertumbuhan laba (EPS) kuat (+${fundamentals.epsGrowthPct.toFixed(1)}% YoY) mendukung kualitas laba.`
        );
      } else if (fundamentals.epsGrowthPct < -10) {
        fundamentalDelta -= 2;
        warnings.push(
          `Laba (EPS) terkontraksi (${fundamentals.epsGrowthPct.toFixed(1)}% YoY).`
        );
      }
    }

    if (
      typeof fundamentals.freeCashflow === "number" &&
      Number.isFinite(fundamentals.freeCashflow)
    ) {
      if (fundamentals.freeCashflow > 0) {
        fundamentalDelta += 1;
      } else if (fundamentals.freeCashflow < 0) {
        fundamentalDelta -= 1;
        warnings.push("Arus kas bebas (Free Cash Flow) tercatat negatif.");
      }
    }

    fundamentalDelta = clamp(fundamentalDelta, -10, 10);
    score += fundamentalDelta;
  }

  // Relative Strength vs benchmark (20 trading sessions)
  const rs20 = indicators.relativeStrength20dPct ?? null;
  const benchName = indicators.benchmarkSymbol ?? "indeks acuan";
  if (rs20 !== null && Number.isFinite(rs20)) {
    if (rs20 >= 5) {
      score += 6;
      reasons.push(
        `Relative Strength kuat (+${rs20.toFixed(1)}% vs ${benchName} dalam 20 sesi) — mengungguli pasar.`
      );
    } else if (rs20 >= 2) {
      score += 3;
      reasons.push(
        `Performa 20 sesi mengungguli ${benchName} (+${rs20.toFixed(1)}%).`
      );
    } else if (rs20 <= -5) {
      score -= 5;
      warnings.push(
        `Tertinggal dari ${benchName} (${rs20.toFixed(1)}% dalam 20 sesi) — kekuatan relatif lemah.`
      );
    }
  }

  const inMacroUptrend =
    indicators.sma200 !== null
      ? price > indicators.sma200
      : indicators.sma50 !== null && price > indicators.sma50;
  const isPullbackRsi2 =
    horizon === "short_term" &&
    inMacroUptrend &&
    indicators.rsi2 !== null &&
    indicators.rsi2 !== undefined &&
    indicators.rsi2 < 15;
  const isBreakout20 =
    horizon === "short_term" &&
    inMacroUptrend &&
    indicators.sma50 !== null &&
    price > indicators.sma50 &&
    indicators.priorHigh20 !== null &&
    indicators.priorHigh20 !== undefined &&
    price > indicators.priorHigh20;

  const levels = buildTradeLevels(
    candles,
    price,
    indicators.atr14,
    indicators.low52w,
    horizon,
    meta.currency,
    isPullbackRsi2 ? "pullback_rsi2" : "standard",
    indicators.sma5
  );

  // Official trading-skills deterministic checklist (Minervini VCP, Stockbee Burst, Kanchi Value)
  const officialEval = evaluateOfficialSkillSignals(
    candles,
    indicators,
    levels,
    fundamentals,
    horizon,
    meta.category
  );
  if (candles.length >= 20 && officialEval.scoreNudge !== 0) {
    score += officialEval.scoreNudge;
  }

  // Re-apply Stage-4 / Anti-Chop ceiling after RS & skill nudges so live matches backtest
  if (typeof tech.maxScoreCap === "number") {
    score = Math.min(score, tech.maxScoreCap);
  }

  score = clamp(Math.round(score), 0, 100);

  const rawSignal: Signal =
    score >= 62 ? "BUY" : score >= 38 ? "HOLD" : "AVOID";

  // Setup classification
  let setupType: SetupType;
  let setupLabel: string;
  if (meta.category === "commodity" && rawSignal === "BUY") {
    setupType = "safe_haven";
    setupLabel = "Safe-Haven / Lindung Nilai";
  } else if (
    horizon === "long_term" &&
    rawSignal === "BUY" &&
    (fundamentalDelta >= 3 || regime.zone === "RISK_OFF")
  ) {
    setupType = "value_dca";
    setupLabel = "Value / Akumulasi DCA";
  } else if (rs20 !== null && rs20 >= 3 && rawSignal === "BUY") {
    setupType = "rs_leader";
    setupLabel = "RS Leader";
  } else if (isPullbackRsi2 && rawSignal === "BUY") {
    setupType = "pullback";
    setupLabel = "Pullback Uptrend (RSI-2)";
  } else if (isBreakout20 && rawSignal === "BUY") {
    setupType = "breakout";
    setupLabel = "Breakout Stage-2 (20H)";
  } else if (
    horizon === "short_term" &&
    rawSignal === "BUY" &&
    indicators.rsi14 !== null &&
    indicators.rsi14 >= 35 &&
    indicators.rsi14 <= 55
  ) {
    setupType = "pullback";
    setupLabel = "Pullback Sehat";
  } else if (
    rawSignal === "BUY" &&
    (indicators.volumeRatio ?? 0) >= 1.2 &&
    (indicators.momentum10dPct ?? 0) >= 3
  ) {
    setupType = "breakout";
    setupLabel = "Momentum Breakout";
  } else if (rawSignal === "BUY") {
    setupType = horizon === "long_term" ? "value_dca" : "breakout";
    setupLabel =
      horizon === "long_term" ? "Tren Investasi Solid" : "Tren Naik Aktif";
  } else if (indicators.rsi14 !== null && indicators.rsi14 < 32) {
    setupType = "oversold_watch";
    setupLabel = "Oversold — Tunggu Pantulan";
  } else if (rawSignal === "AVOID") {
    setupType = "downtrend";
    setupLabel = "Tren Menurun / Distribusi";
  } else {
    setupType = "consolidation";
    setupLabel = "Konsolidasi / Sideways";
  }

  let signal: Signal = rawSignal;
  let signalLabelId: string = SIGNAL_LABEL_ID[signal];
  let buyStyle: BuyStyle = "standard";
  let suggestedRiskPct = 1.5;
  let regimeDowngraded = false;

  // Regime Gate rule (Adaptive Pro vs Strict Cash Protection)
  if (regime.zone === "RISK_OFF" && signal === "BUY") {
    if (meta.category === "commodity") {
      buyStyle = "safe_haven";
      signalLabelId = "BELI (SAFE-HAVEN)";
      suggestedRiskPct = 1;
      reasons.push(
        `Aset komoditas/safe-haven tetap dipertimbangkan saat pasar saham RISK-OFF (patuhi eksposur maks ${regime.maxExposurePct}%).`
      );
    } else if (regimeMode === "adaptive") {
      if (horizon === "long_term") {
        buyStyle = "dca";
        signalLabelId = "BELI BERTAHAP (DCA)";
        suggestedRiskPct = 1;
        warnings.unshift(
          `Mode Adaptif (Risk-Off): Sinyal BELI BERTAHAP (DCA) aktif untuk investasi jangka panjang. Cicil bertahap 3–4 kali dan jaga total eksposur maks ${regime.maxExposurePct}%.`
        );
      } else {
        const isRsLeader = rs20 !== null && rs20 >= 2;
        if (isRsLeader) {
          buyStyle = "selective";
          signalLabelId = "BELI SELEKTIF";
          suggestedRiskPct = 0.5;
          warnings.unshift(
            `Mode Adaptif (Risk-Off): Lolos BELI SELEKTIF sebagai RS Leader (+${rs20.toFixed(1)}% vs ${benchName}). Wajib gunakan risiko kecil (0,5% modal) dan patuhi eksposur maks ${regime.maxExposurePct}%.`
          );
        } else {
          signal = "HOLD";
          signalLabelId = SIGNAL_LABEL_ID.HOLD;
          regimeDowngraded = true;
          suggestedRiskPct = 0.5;
          warnings.unshift(
            `Regime Gate Aktif: Sinyal BELI diturunkan ke TUNGGU karena pasar RISK-OFF (${regime.score}/100) dan aset belum unggul cukup kuat terhadap ${benchName} untuk lolos BELI SELEKTIF.`
          );
        }
      }
    } else {
      signal = "HOLD";
      signalLabelId = SIGNAL_LABEL_ID.HOLD;
      regimeDowngraded = true;
      suggestedRiskPct = 0.5;
      warnings.unshift(
        `Regime Gate Aktif (Mode Ketat): Sinyal BELI diturunkan otomatis menjadi TUNGGU karena kondisi pasar sedang RISK-OFF (skor ${regime.score}/100). Disiplin prioritas kas menyarankan eksposur maksimal ${regime.maxExposurePct}%.`
      );
    }
  } else if (regime.zone === "RISK_OFF") {
    warnings.push(
      `Kondisi pasar sedang RISK-OFF (skor ${regime.score}/100) — prioritaskan kas dan jaga eksposur maksimal ${regime.maxExposurePct}%.`
    );
  } else if (regime.zone === "NEUTRAL" && signal === "BUY") {
    suggestedRiskPct = 1;
    warnings.push(
      `Regime pasar sedang NETRAL — tetap selektif dan jaga total eksposur portofolio maksimal ${regime.maxExposurePct}%.`
    );
  }

  if (reasons.length === 0) {
    reasons.push(
      `Harga terakhir tercatat stabil dengan perubahan harian ${indicators.changePct >= 0 ? "+" : ""}${indicators.changePct.toFixed(2)}%, namun sinyal teknikal masih campuran.`
    );
  }

  // Risk level
  const atrPct =
    indicators.atr14 !== null && price > 0 ? indicators.atr14 / price : null;
  let riskLevel: RiskLevel;
  if (
    meta.category === "crypto" ||
    regime.zone === "RISK_OFF" ||
    (indicators.annualizedVolPct !== null && indicators.annualizedVolPct > 45) ||
    (atrPct !== null && atrPct > 0.045)
  ) {
    riskLevel = "HIGH";
  } else if (
    regime.zone === "RISK_ON" &&
    indicators.annualizedVolPct !== null &&
    indicators.annualizedVolPct <= 25
  ) {
    riskLevel = "LOW";
  } else {
    riskLevel = "MEDIUM";
  }

  // Confidence
  let confidence = Math.round(45 + Math.min(45, Math.abs(score - 50) * 1.25));
  if (candles.length < 20) {
    confidence = Math.min(confidence, 52);
  }
  if (regimeDowngraded) {
    confidence = Math.min(confidence, 65);
  } else if (buyStyle === "selective" || buyStyle === "dca") {
    confidence = Math.min(confidence, 76);
  }
  confidence = clamp(confidence, 25, 92);

  const backtest =
    options?.includeBacktest !== false
      ? runAssetBacktest(candles, horizon, meta.category, meta.currency, {
          benchmarkCandles: options?.benchmarkCandles,
          regimeMode,
        })
      : undefined;

  const horizonLabel =
    horizon === "short_term"
      ? "jangka pendek (swing)"
      : "jangka panjang (investasi)";

  let summary: string;
  if (regimeDowngraded) {
    summary = `Secara teknikal ${meta.name} (${symbol}) cukup konstruktif untuk ${horizonLabel}, namun Regime Gate menurunkan sinyal menjadi TUNGGU karena pasar sedang Risk-Off. Prioritaskan kas dan tunggu konfirmasi keunggulan relatif atau kondisi makro membaik.`;
  } else if (signal === "BUY" && buyStyle === "selective") {
    summary = `${meta.name} (${symbol}) lolos sebagai RS Leader dengan sinyal BELI SELEKTIF meski pasar sedang Risk-Off. Tetap disiplin ukuran posisi kecil (risiko maks 0,5% modal), gunakan stop-loss ketat, dan patuhi batas eksposur ${regime.maxExposurePct}%.`;
  } else if (signal === "BUY" && buyStyle === "dca") {
    summary = `${meta.name} (${symbol}) layak dipantau untuk BELI BERTAHAP (DCA) pada horizon ${horizonLabel}. Karena pasar masih Risk-Off, masuklah bertahap dalam beberapa cicilan sambil menjaga eksposur maksimal ${regime.maxExposurePct}%.`;
  } else if (signal === "BUY" && buyStyle === "safe_haven") {
    summary = `${meta.name} (${symbol}) mendapat sinyal BELI (SAFE-HAVEN) sebagai aset lindung nilai saat pasar berisiko. Tetap pasang stop-loss terukur sesuai volatilitas dan kelola alokasi modal secara bijak.`;
  } else if (signal === "BUY") {
    summary = `${meta.name} (${symbol}) menunjukkan struktur ${setupLabel.toLowerCase()} positif untuk ${horizonLabel} dengan sinyal BELI. Pastikan tetap menggunakan stop-loss terukur dan patuhi batas eksposur maksimal ${regime.maxExposurePct}%.`;
  } else if (signal === "HOLD") {
    summary = `${meta.name} (${symbol}) berada di area TUNGGU untuk ${horizonLabel} karena sinyal teknikal masih campuran. Pantau konfirmasi tren atau pullback di dekat zona entry sebelum mengambil keputusan simulasi.`;
  } else {
    summary = `${meta.name} (${symbol}) berstatus WASPADA untuk ${horizonLabel} karena tren dan momentum sedang melemah. Hindari entry terburu-buru dan lindungi modal hingga struktur harga membaik.`;
  }

  return {
    symbol,
    meta,
    horizon,
    signal,
    signalLabelId,
    confidence,
    riskLevel,
    indicators,
    levels,
    regimeUsed: regime,
    regimeDowngraded,
    score,
    setupType,
    setupLabel,
    buyStyle,
    suggestedRiskPct,
    regimeMode,
    ...(backtest ? { backtest } : {}),
    skillSignals: officialEval.signals,
    summary,
    reasons,
    warnings,
    aiMode: "rule_based",
    disclaimer: EDUCATIONAL_DISCLAIMER,
    updatedAt: new Date().toISOString(),
  };
}
