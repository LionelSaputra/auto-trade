import type { Candle, Horizon, IndicatorSnapshot } from "./types";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function sma(values: number[], period: number): number | null {
  if (!Array.isArray(values) || !Number.isInteger(period) || period <= 0) {
    return null;
  }
  if (values.length < period) {
    return null;
  }

  let sum = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      return null;
    }
    sum += v;
  }

  const result = sum / period;
  return Number.isFinite(result) ? result : null;
}

export function rsi(closes: number[], period = 14): number | null {
  if (!Array.isArray(closes) || !Number.isInteger(period) || period <= 0) {
    return null;
  }
  if (closes.length < period + 1) {
    return null;
  }

  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i <= period; i += 1) {
    const curr = closes[i];
    const prev = closes[i - 1];
    if (!Number.isFinite(curr) || !Number.isFinite(prev)) {
      return null;
    }
    const diff = curr - prev;
    if (diff > 0) {
      gainSum += diff;
    } else if (diff < 0) {
      lossSum += -diff;
    }
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < closes.length; i += 1) {
    const curr = closes[i];
    const prev = closes[i - 1];
    if (!Number.isFinite(curr) || !Number.isFinite(prev)) {
      return null;
    }
    const diff = curr - prev;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0 && avgGain === 0) {
    return 50;
  }
  if (avgLoss === 0) {
    return 100;
  }

  const rs = avgGain / avgLoss;
  const rawRsi = 100 - 100 / (1 + rs);
  if (!Number.isFinite(rawRsi)) {
    return null;
  }
  return round2(clamp(rawRsi, 0, 100));
}

export function atr(candles: Candle[], period = 14): number | null {
  if (!Array.isArray(candles) || !Number.isInteger(period) || period <= 0) {
    return null;
  }
  if (candles.length < period + 1) {
    return null;
  }

  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const curr = candles[i];
    const prev = candles[i - 1];
    if (
      !Number.isFinite(curr.high) ||
      !Number.isFinite(curr.low) ||
      !Number.isFinite(prev.close)
    ) {
      return null;
    }
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close)
    );
    trueRanges.push(Math.max(0, tr));
  }

  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += trueRanges[i];
  }
  let smoothedAtr = sum / period;

  for (let i = period; i < trueRanges.length; i += 1) {
    smoothedAtr = (smoothedAtr * (period - 1) + trueRanges[i]) / period;
  }

  return Number.isFinite(smoothedAtr) ? smoothedAtr : null;
}

export function annualizedVolatility(
  closes: number[],
  tradingDays = 252
): number | null {
  if (!Array.isArray(closes) || closes.length < 15) {
    return null;
  }

  const window = closes.slice(-91); // up to ~90 daily returns
  const logReturns: number[] = [];

  for (let i = 1; i < window.length; i += 1) {
    const curr = window[i];
    const prev = window[i - 1];
    if (!Number.isFinite(curr) || !Number.isFinite(prev) || curr <= 0 || prev <= 0) {
      continue;
    }
    logReturns.push(Math.log(curr / prev));
  }

  if (logReturns.length < 14) {
    return null;
  }

  const mean =
    logReturns.reduce((acc, val) => acc + val, 0) / logReturns.length;
  const variance =
    logReturns.reduce((acc, val) => acc + (val - mean) ** 2, 0) /
    (logReturns.length - 1);

  if (!Number.isFinite(variance) || variance < 0) {
    return null;
  }

  const annualizedPct = Math.sqrt(variance) * Math.sqrt(tradingDays) * 100;
  return Number.isFinite(annualizedPct) ? round2(annualizedPct) : null;
}

function isIsoDate(value: string | number): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function findLatestBenchmarkCloseAtOrBefore(
  benchmarkCandles: Candle[],
  targetDate: string
): number | null {
  let lo = 0;
  let hi = benchmarkCandles.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = String(benchmarkCandles[mid].time);
    if (t <= targetDate) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return null;
  const close = benchmarkCandles[best].close;
  return Number.isFinite(close) && close > 0 ? close : null;
}

export function computeRelativeStrength20d(
  assetCandles: Candle[],
  benchmarkCandles?: Candle[] | null
): number | null {
  if (
    !Array.isArray(assetCandles) ||
    !Array.isArray(benchmarkCandles) ||
    assetCandles.length < 21 ||
    benchmarkCandles.length < 21
  ) {
    return null;
  }

  const assetLastCandle = assetCandles[assetCandles.length - 1];
  const assetBaseCandle = assetCandles[assetCandles.length - 21];
  const assetLast = assetLastCandle?.close;
  const assetBase = assetBaseCandle?.close;

  let benchLast: number | null = null;
  let benchBase: number | null = null;
  if (
    assetLastCandle &&
    assetBaseCandle &&
    isIsoDate(assetLastCandle.time) &&
    isIsoDate(assetBaseCandle.time) &&
    isIsoDate(benchmarkCandles[0].time)
  ) {
    benchLast = findLatestBenchmarkCloseAtOrBefore(
      benchmarkCandles,
      assetLastCandle.time
    );
    benchBase = findLatestBenchmarkCloseAtOrBefore(
      benchmarkCandles,
      assetBaseCandle.time
    );
  }
  if (benchLast === null || benchBase === null) {
    const rawLast = benchmarkCandles[benchmarkCandles.length - 1]?.close;
    const rawBase = benchmarkCandles[benchmarkCandles.length - 21]?.close;
    benchLast = Number.isFinite(rawLast) && rawLast > 0 ? rawLast : null;
    benchBase = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : null;
  }

  if (
    !Number.isFinite(assetLast) ||
    !Number.isFinite(assetBase) ||
    benchLast === null ||
    benchBase === null ||
    assetBase <= 0 ||
    benchBase <= 0
  ) {
    return null;
  }

  const assetRet = ((assetLast - assetBase) / assetBase) * 100;
  const benchRet = ((benchLast - benchBase) / benchBase) * 100;
  const diff = assetRet - benchRet;
  return Number.isFinite(diff) ? round2(diff) : null;
}

export function computeIndicators(
  candles: Candle[],
  benchmarkCandles?: Candle[] | null,
  benchmarkSymbol?: string | null,
  tradingDays = 252
): IndicatorSnapshot {
  if (!Array.isArray(candles) || candles.length === 0) {
    return {
      price: 0,
      prevClose: 0,
      changePct: 0,
      sma5: null,
      sma20: null,
      sma50: null,
      sma200: null,
      rsi2: null,
      rsi14: null,
      atr14: null,
      priorHigh20: null,
      priorLow10: null,
      momentum10dPct: null,
      high52w: 0,
      low52w: 0,
      positionIn52wPct: 50,
      volumeRatio: null,
      annualizedVolPct: null,
      relativeStrength20dPct: null,
      benchmarkSymbol: benchmarkSymbol ?? null,
    };
  }

  const last = candles[candles.length - 1];
  const price = Number.isFinite(last.close) ? last.close : 0;
  const prevClose =
    candles.length >= 2 && Number.isFinite(candles[candles.length - 2].close)
      ? candles[candles.length - 2].close
      : price;

  const changePct =
    prevClose > 0 && Number.isFinite(price)
      ? round2(((price - prevClose) / prevClose) * 100)
      : 0;

  const closes = candles.map((c) => c.close);

  const sma5 = sma(closes, 5);
  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);
  const rsi2 = rsi(closes, 2);
  const rsi14 = rsi(closes, 14);
  const atr14 = atr(candles, 14);

  let momentum10dPct: number | null = null;
  if (closes.length >= 11) {
    const base = closes[closes.length - 11];
    if (Number.isFinite(base) && base > 0) {
      momentum10dPct = round2(((price - base) / base) * 100);
    }
  }

  const lookback52w = Math.max(1, Math.round(tradingDays));
  const window52w = candles.slice(-lookback52w);
  let high52w = price;
  let low52w = price;
  for (const c of window52w) {
    if (Number.isFinite(c.high) && c.high > high52w) high52w = c.high;
    if (Number.isFinite(c.low) && c.low < low52w) low52w = c.low;
  }

  const range52w = high52w - low52w;
  const positionIn52wPct =
    range52w > 0
      ? round2(clamp(((price - low52w) / range52w) * 100, 0, 100))
      : 50;

  let volumeRatio: number | null = null;
  if (candles.length >= 20 && Number.isFinite(last.volume) && last.volume >= 0) {
    const volSlice =
      candles.length >= 21
        ? candles.slice(-21, -1).map((c) => c.volume)
        : candles.slice(-20).map((c) => c.volume);
    const avgVol = sma(volSlice, 20);
    if (avgVol !== null && avgVol > 0) {
      const ratio = last.volume / avgVol;
      if (Number.isFinite(ratio)) {
        volumeRatio = round2(ratio);
      }
    }
  }

  const annualizedVolPct = annualizedVolatility(closes, tradingDays);
  const relativeStrength20dPct = computeRelativeStrength20d(
    candles,
    benchmarkCandles
  );

  let priorHigh20: number | null = null;
  if (candles.length >= 21) {
    let hi = -Infinity;
    for (let j = candles.length - 21; j < candles.length - 1; j += 1) {
      if (Number.isFinite(candles[j].high) && candles[j].high > hi) {
        hi = candles[j].high;
      }
    }
    if (Number.isFinite(hi) && hi > 0) priorHigh20 = hi;
  }

  let priorLow10: number | null = null;
  if (candles.length >= 11) {
    let lo = Infinity;
    for (let j = candles.length - 11; j < candles.length - 1; j += 1) {
      if (Number.isFinite(candles[j].low) && candles[j].low > 0 && candles[j].low < lo) {
        lo = candles[j].low;
      }
    }
    if (Number.isFinite(lo) && lo > 0) priorLow10 = lo;
  }

  return {
    price,
    prevClose,
    changePct,
    sma5,
    sma20,
    sma50,
    sma200,
    rsi2,
    rsi14,
    atr14,
    priorHigh20,
    priorLow10,
    momentum10dPct,
    high52w,
    low52w,
    positionIn52wPct,
    volumeRatio,
    annualizedVolPct,
    relativeStrength20dPct,
    benchmarkSymbol: benchmarkSymbol ?? null,
  };
}

export function rollingSmaSeries(
  values: number[],
  period: number
): (number | null)[] {
  const n = values.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (!Number.isInteger(period) || period <= 0) return out;
  const prefix = new Float64Array(n + 1);
  const bad = new Int32Array(n + 1);

  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (Number.isFinite(v)) {
      prefix[i + 1] = prefix[i] + v;
      bad[i + 1] = bad[i];
    } else {
      prefix[i + 1] = prefix[i];
      bad[i + 1] = bad[i] + 1;
    }
    if (i + 1 >= period && bad[i + 1] - bad[i + 1 - period] === 0) {
      const avg = (prefix[i + 1] - prefix[i + 1 - period]) / period;
      out[i] = Number.isFinite(avg) ? avg : null;
    }
  }
  return out;
}

function rollingRsiSeries(closes: number[], period: number): (number | null)[] {
  const n = closes.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (!Number.isInteger(period) || period <= 0 || n < period + 1) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    if (!Number.isFinite(closes[i]) || !Number.isFinite(closes[i - 1])) {
      return out;
    }
    const d = closes[i] - closes[i - 1];
    if (d > 0) gainSum += d;
    else if (d < 0) lossSum += -d;
  }

  const toRsi = (g: number, l: number): number | null => {
    if (l === 0 && g === 0) return 50;
    if (l === 0) return 100;
    const raw = 100 - 100 / (1 + g / l);
    return Number.isFinite(raw) ? round2(clamp(raw, 0, 100)) : null;
  };

  let ag = gainSum / period;
  let al = lossSum / period;
  out[period] = toRsi(ag, al);
  for (let i = period + 1; i < n; i += 1) {
    if (!Number.isFinite(closes[i]) || !Number.isFinite(closes[i - 1])) break;
    const d = closes[i] - closes[i - 1];
    ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
    al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = toRsi(ag, al);
  }
  return out;
}

/**
 * Single-source O(n) zero-lookahead indicator timeline for multi-year backtesting.
 * Final entry matches computeIndicators(candles) without duplicating formulas across modules.
 */
export function computeIndicatorTimeline(
  candles: Candle[],
  tradingDays = 252
): IndicatorSnapshot[] {
  const n = Array.isArray(candles) ? candles.length : 0;
  if (n === 0) return [];

  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const sma5Arr = rollingSmaSeries(closes, 5);
  const sma20Arr = rollingSmaSeries(closes, 20);
  const sma50Arr = rollingSmaSeries(closes, 50);
  const sma200Arr = rollingSmaSeries(closes, 200);
  const volSma20Arr = rollingSmaSeries(volumes, 20);
  const rsi2Arr = rollingRsiSeries(closes, 2);
  const rsiArr = rollingRsiSeries(closes, 14);

  // Wilder ATR(14) in O(n)
  const atrArr: (number | null)[] = new Array(n).fill(null);
  if (n >= 15) {
    let sumTr = 0;
    let ok = true;
    for (let i = 1; i <= 14; i += 1) {
      const c = candles[i];
      const p = candles[i - 1];
      if (!Number.isFinite(c.high) || !Number.isFinite(c.low) || !Number.isFinite(p.close)) {
        ok = false;
        break;
      }
      sumTr += Math.max(0, c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    }
    if (ok) {
      let sm = sumTr / 14;
      atrArr[14] = Number.isFinite(sm) ? sm : null;
      for (let i = 15; i < n; i += 1) {
        const c = candles[i];
        const p = candles[i - 1];
        if (!Number.isFinite(c.high) || !Number.isFinite(c.low) || !Number.isFinite(p.close)) break;
        const tr = Math.max(0, c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
        sm = (sm * 13 + tr) / 14;
        atrArr[i] = Number.isFinite(sm) ? sm : null;
      }
    }
  }

  // Annualized 90-return log volatility in O(n)
  const volArr: (number | null)[] = new Array(n).fill(null);
  const lrSum = new Float64Array(n + 1);
  const lrSq = new Float64Array(n + 1);
  const lrCnt = new Int32Array(n + 1);
  for (let i = 1; i < n; i += 1) {
    const curr = closes[i];
    const prev = closes[i - 1];
    if (Number.isFinite(curr) && Number.isFinite(prev) && curr > 0 && prev > 0) {
      const lr = Math.log(curr / prev);
      lrSum[i + 1] = lrSum[i] + lr;
      lrSq[i + 1] = lrSq[i] + lr * lr;
      lrCnt[i + 1] = lrCnt[i] + 1;
    } else {
      lrSum[i + 1] = lrSum[i];
      lrSq[i + 1] = lrSq[i];
      lrCnt[i + 1] = lrCnt[i];
    }
    if (i >= 14) {
      const start = Math.max(1, i - 89);
      const cnt = lrCnt[i + 1] - lrCnt[start];
      if (cnt >= 14) {
        const s = lrSum[i + 1] - lrSum[start];
        const sq = lrSq[i + 1] - lrSq[start];
        const rawVar = (sq - (s * s) / cnt) / (cnt - 1);
        const variance = rawVar < 0 && rawVar > -1e-12 ? 0 : rawVar;
        if (Number.isFinite(variance) && variance >= 0) {
          const ann = Math.sqrt(variance) * Math.sqrt(tradingDays) * 100;
          if (Number.isFinite(ann)) volArr[i] = round2(ann);
        }
      }
    }
  }

  // Rolling 252-bar high/low + prior 20-bar high & prior 10-bar low via monotonic deques in O(n)
  const maxDq: number[] = [];
  let maxHead = 0;
  const minDq: number[] = [];
  let minHead = 0;
  const hi20Dq: number[] = [];
  let hi20Head = 0;
  const lo10Dq: number[] = [];
  let lo10Head = 0;

  const out: IndicatorSnapshot[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    // Query priorHigh20 ([i-20..i-1]) and priorLow10 ([i-10..i-1]) BEFORE pushing bar i
    while (hi20Head < hi20Dq.length && hi20Dq[hi20Head] < i - 20) hi20Head += 1;
    while (lo10Head < lo10Dq.length && lo10Dq[lo10Head] < i - 10) lo10Head += 1;
    const priorHigh20 =
      i >= 20 && hi20Head < hi20Dq.length && candles[hi20Dq[hi20Head]].high > 0
        ? candles[hi20Dq[hi20Head]].high
        : null;
    const priorLow10 =
      i >= 10 && lo10Head < lo10Dq.length && candles[lo10Dq[lo10Head]].low > 0
        ? candles[lo10Dq[lo10Head]].low
        : null;

    if (Number.isFinite(candles[i].high) && candles[i].high > 0) {
      while (hi20Dq.length > hi20Head && candles[hi20Dq[hi20Dq.length - 1]].high <= candles[i].high) {
        hi20Dq.pop();
      }
      hi20Dq.push(i);
    }
    if (Number.isFinite(candles[i].low) && candles[i].low > 0) {
      while (lo10Dq.length > lo10Head && candles[lo10Dq[lo10Dq.length - 1]].low >= candles[i].low) {
        lo10Dq.pop();
      }
      lo10Dq.push(i);
    }

    const lookback52w = Math.max(1, Math.round(tradingDays));
    const minIdx = i - (lookback52w - 1);
    while (maxHead < maxDq.length && maxDq[maxHead] < minIdx) maxHead += 1;
    while (minHead < minDq.length && minDq[minHead] < minIdx) minHead += 1;
    if (Number.isFinite(candles[i].high)) {
      while (maxDq.length > maxHead && candles[maxDq[maxDq.length - 1]].high <= candles[i].high) {
        maxDq.pop();
      }
      maxDq.push(i);
    }
    if (Number.isFinite(candles[i].low)) {
      while (minDq.length > minHead && candles[minDq[minDq.length - 1]].low >= candles[i].low) {
        minDq.pop();
      }
      minDq.push(i);
    }

    const price = Number.isFinite(closes[i]) ? closes[i] : 0;
    const prevClose = i >= 1 && Number.isFinite(closes[i - 1]) ? closes[i - 1] : price;
    const changePct = prevClose > 0 ? round2(((price - prevClose) / prevClose) * 100) : 0;

    let momentum10dPct: number | null = null;
    if (i >= 10 && Number.isFinite(closes[i - 10]) && closes[i - 10] > 0) {
      momentum10dPct = round2(((price - closes[i - 10]) / closes[i - 10]) * 100);
    }

    let volumeRatio: number | null = null;
    if (i >= 19 && Number.isFinite(volumes[i]) && volumes[i] >= 0) {
      const avgVol = i >= 20 ? volSma20Arr[i - 1] : volSma20Arr[i];
      if (avgVol !== null && avgVol > 0) {
        const ratio = volumes[i] / avgVol;
        if (Number.isFinite(ratio)) volumeRatio = round2(ratio);
      }
    }

    const high52w =
      maxHead < maxDq.length ? Math.max(price, candles[maxDq[maxHead]].high) : price;
    const low52w =
      minHead < minDq.length ? Math.min(price, candles[minDq[minHead]].low) : price;
    const range52w = high52w - low52w;

    out[i] = {
      price,
      prevClose,
      changePct,
      sma5: sma5Arr[i],
      sma20: sma20Arr[i],
      sma50: sma50Arr[i],
      sma200: sma200Arr[i],
      rsi2: rsi2Arr[i],
      rsi14: rsiArr[i],
      atr14: atrArr[i],
      priorHigh20,
      priorLow10,
      momentum10dPct,
      high52w,
      low52w,
      positionIn52wPct:
        range52w > 0 ? round2(clamp(((price - low52w) / range52w) * 100, 0, 100)) : 50,
      volumeRatio,
      annualizedVolPct: volArr[i],
      relativeStrength20dPct: null,
      benchmarkSymbol: null,
    };
  }

  return out;
}

export interface TechnicalSignalScore {
  scoreDelta: number;
  maxScoreCap?: number | null;
  reasons: string[];
  warnings: string[];
}

/**
 * Pure technical scoring rules shared between live recommendations and historical backtesting.
 */
export function scoreTechnicalSignals(
  ind: IndicatorSnapshot,
  horizon: Horizon,
  candleCount: number
): TechnicalSignalScore {
  let scoreDelta = 0;
  let maxScoreCap: number | null = null;
  const reasons: string[] = [];
  const warnings: string[] = [];
  const price = ind.price;

  if (candleCount < 20) {
    warnings.push(
      `Data historis terbatas (${candleCount} sesi < 20), sehingga sebagian indikator teknikal seperti SMA dan RSI belum tersedia penuh.`
    );
  }

  if (horizon === "short_term") {
    // 0. Stage-2 macro trend guard (prevents dead-cat bounce entries in Stage-4 downtrends)
    const inMacroUptrend =
      ind.sma200 !== null
        ? price > ind.sma200
        : ind.sma50 !== null && price > ind.sma50;
    if (ind.sma200 !== null) {
      if (price > ind.sma200) {
        scoreDelta += 10;
        reasons.push(
          "Harga berada di atas SMA200 (tren makro Stage 2 konstruktif)."
        );
      } else {
        scoreDelta -= 12;
        warnings.push(
          "Harga berada di bawah SMA200 (tren makro lemah — waspadai pantulan semu / dead-cat bounce)."
        );
      }
    } else if (ind.sma50 !== null) {
      scoreDelta += price > ind.sma50 ? 8 : -8;
    }

    // 0b. Stage-2 swing setup detection: Connors RSI(2) pullback, 20-day Donchian breakout, or volume-confirmed reclaim
    const rsi2Val = ind.rsi2 ?? null;
    const isPullbackDip = inMacroUptrend && rsi2Val !== null && rsi2Val < 15;
    const isMildDip =
      !isPullbackDip && inMacroUptrend && rsi2Val !== null && rsi2Val < 25;
    const isBreakout20 =
      inMacroUptrend &&
      ind.sma50 !== null &&
      price > ind.sma50 &&
      ind.priorHigh20 !== null &&
      ind.priorHigh20 !== undefined &&
      price > ind.priorHigh20;
    const isVolReclaim =
      inMacroUptrend &&
      ind.sma20 !== null &&
      ind.sma50 !== null &&
      price > ind.sma20 &&
      ind.sma20 > ind.sma50 &&
      (ind.volumeRatio ?? 0) >= 1.2 &&
      (ind.rsi14 ?? 50) >= 40 &&
      (ind.rsi14 ?? 50) <= 68 &&
      (ind.atr14 === null ||
        ind.atr14 <= 0 ||
        price - ind.sma20 <= 1.8 * ind.atr14);

    if (isPullbackDip) {
      scoreDelta += 20;
      reasons.push(
        `Pullback jenuh jual jangka pendek di dalam uptrend (RSI-2 = ${rsi2Val.toFixed(1)} < 15) — setup swing win-rate tinggi ala Connors.`
      );
    } else if (isMildDip) {
      scoreDelta += 8;
      reasons.push(
        `Pullback ringan di dalam uptrend (RSI-2 = ${rsi2Val.toFixed(1)} < 25).`
      );
    }
    if (isBreakout20) {
      scoreDelta += 14;
      reasons.push(
        "Breakout di atas puncak 20 sesi dalam tren Stage 2."
      );
    }

    // 1. SMA20 trend (waive below-SMA20 penalty during valid Stage-2 pullback dip)
    if (ind.sma20 !== null) {
      if (price > ind.sma20) {
        scoreDelta += 15;
        reasons.push(
          "Harga bertahan di atas SMA20, menandakan tren jangka pendek masih positif."
        );
      } else if (isPullbackDip) {
        // Healthy mean-reversion pullback inside macro uptrend — do not penalize
      } else if (isMildDip) {
        scoreDelta -= 4;
      } else {
        scoreDelta -= 15;
        warnings.push(
          "Harga berada di bawah SMA20, menandakan tekanan tren jangka pendek."
        );
      }
      if (ind.sma50 !== null) {
        if (ind.sma20 > ind.sma50) {
          scoreDelta += 5;
        } else if (price < ind.sma50) {
          scoreDelta -= 5;
        }
      }

      // Anti-chase guard: avoid buying extended tops far above SMA20
      if (
        ind.atr14 !== null &&
        ind.atr14 > 0 &&
        price - ind.sma20 > 2.2 * ind.atr14 &&
        (ind.rsi14 ?? 0) > 65
      ) {
        scoreDelta -= 8;
        warnings.push(
          "Harga sudah terlalu jauh di atas SMA20 (> 2,2× ATR) — rawan koreksi singkat, tunggu pullback daripada mengejar harga."
        );
      }
    }

    // 2. RSI14
    if (ind.rsi14 !== null) {
      const r = ind.rsi14;
      if (r >= 35 && r <= 55) {
        scoreDelta += 14;
        reasons.push(
          `RSI14 berada di area pullback sehat (${r.toFixed(1)}), memberi ruang penguatan tanpa terlalu panas.`
        );
      } else if (r > 55 && r <= 68) {
        scoreDelta += 8;
        reasons.push(
          `RSI14 (${r.toFixed(1)}) menunjukkan momentum beli masih sehat.`
        );
      } else if (r > 72) {
        scoreDelta -= 12;
        warnings.push(
          `RSI14 memasuki area jenuh beli / overbought (${r.toFixed(1)}) — rawan koreksi singkat, hindari mengejar harga (FOMO).`
        );
      } else if (r > 68) {
        scoreDelta -= 3;
        warnings.push(
          `RSI14 mendekati zona overbought (${r.toFixed(1)}), pantau potensi konsolidasi.`
        );
      } else if (r < 28) {
        scoreDelta -= 10;
        warnings.push(
          `RSI14 sangat oversold (${r.toFixed(1)}) — tekanan jual masih kuat, tunggu sinyal pembalikan arah.`
        );
      } else {
        scoreDelta -= 2;
        warnings.push(
          `RSI14 relatif lemah (${r.toFixed(1)}), perhatikan area support terdekat.`
        );
      }
    }

    // 3. 10-day momentum
    if (ind.momentum10dPct !== null) {
      const m = ind.momentum10dPct;
      if (m >= 3) {
        scoreDelta += 10;
        reasons.push(
          `Momentum 10 hari menguat +${m.toFixed(1)}%, mendukung skenario swing naik.`
        );
      } else if (m > 0) {
        scoreDelta += 5;
        reasons.push(`Momentum 10 hari positif (+${m.toFixed(1)}%).`);
      } else if (m <= -5) {
        scoreDelta -= 12;
        warnings.push(
          `Momentum 10 hari turun cukup dalam (${m.toFixed(1)}%).`
        );
      } else {
        scoreDelta -= 5;
      }
    }

    // 4. Volume confirmation
    if (ind.volumeRatio !== null) {
      const vr = ind.volumeRatio;
      if (
        vr >= 1.2 &&
        (ind.changePct >= 0 || (ind.momentum10dPct ?? 0) > 0)
      ) {
        scoreDelta += 8;
        reasons.push(
          `Volume transaksi di atas rata-rata (${vr.toFixed(2)}x), mengonfirmasi minat beli.`
        );
      } else if (vr >= 1.3 && ind.changePct < -1) {
        scoreDelta -= 8;
        warnings.push(
          `Volume jual meningkat (${vr.toFixed(2)}x rata-rata) saat harga melemah.`
        );
      }
    }

    // 5. Strict institutional gates shared by live signals and backtest:
    //    - Hard Stage-4 cap (maxScoreCap = 54): dead-cat bounces at or below SMA200 cannot reach BUY even after RS/skill nudges
    //    - Anti-chop technical cap: mid-range drift without Pullback RSI-2, 20d Breakout, or Volume Reclaim stays HOLD unless boosted by Stage-2 RS/VCP
    if (ind.sma200 !== null && price <= ind.sma200) {
      maxScoreCap = 54;
      scoreDelta = Math.min(scoreDelta, 4);
    } else if (
      candleCount >= 50 &&
      inMacroUptrend &&
      !isPullbackDip &&
      !isBreakout20 &&
      !isVolReclaim
    ) {
      scoreDelta = Math.min(scoreDelta, 10);
    }
  } else {
    // Long-term horizon
    // 1. SMA50 vs SMA200 structure
    if (ind.sma50 !== null && ind.sma200 !== null) {
      if (ind.sma50 > ind.sma200 && price > ind.sma50) {
        scoreDelta += 22;
        reasons.push(
          "Struktur jangka panjang solid (Golden Cross: SMA50 di atas SMA200 dan harga di atas SMA50)."
        );
      } else if (ind.sma50 > ind.sma200) {
        scoreDelta += 10;
        reasons.push(
          "Struktur tren makro masih Golden Cross (SMA50 > SMA200) meski harga sedang berkonsolidasi."
        );
      } else if (price > ind.sma200) {
        scoreDelta += 4;
        reasons.push(
          "Harga mulai pulih di atas SMA200, namun SMA50 masih menunggu konfirmasi pembalikan."
        );
      } else {
        scoreDelta -= 22;
        warnings.push(
          "Struktur Death Cross (SMA50 di bawah SMA200 dan harga di bawah tren utama) — berisiko untuk akumulasi agresif."
        );
      }
    } else if (ind.sma50 !== null) {
      if (price > ind.sma50) {
        scoreDelta += 14;
        reasons.push("Harga berada di atas SMA50 (tren menengah positif).");
      } else {
        scoreDelta -= 12;
        warnings.push("Harga berada di bawah SMA50 (tren menengah melemah).");
      }
    } else if (ind.sma20 !== null) {
      if (price > ind.sma20) {
        scoreDelta += 8;
        reasons.push(
          "Harga di atas SMA20 (riwayat belum cukup panjang untuk SMA50/SMA200)."
        );
      } else {
        scoreDelta -= 8;
        warnings.push(
          "Harga di bawah SMA20 (riwayat belum cukup panjang untuk SMA50/SMA200)."
        );
      }
    }

    // 2. 52-week range position
    const pos52 = ind.positionIn52wPct;
    if (candleCount >= 20) {
      if (pos52 >= 30 && pos52 <= 78) {
        scoreDelta += 10;
        reasons.push(
          `Posisi harga di rentang 52 minggu berada di level sehat (${pos52.toFixed(0)}%), memberi ruang pertumbuhan.`
        );
      } else if (pos52 > 90) {
        scoreDelta -= 6;
        warnings.push(
          `Harga mendekati puncak 52 minggu (${pos52.toFixed(0)}%) — pertimbangkan cicil bertahap (DCA) daripada beli sekaligus.`
        );
      } else if (pos52 < 18) {
        scoreDelta -= 8;
        warnings.push(
          `Harga berada dekat titik terendah 52 minggu (${pos52.toFixed(0)}%) — waspadai risiko downtrend berlanjut.`
        );
      }
    }

    // 3. Annualized volatility
    if (ind.annualizedVolPct !== null) {
      const vol = ind.annualizedVolPct;
      if (vol <= 30) {
        scoreDelta += 8;
        reasons.push(
          `Volatilitas tahunan terkendali (${vol.toFixed(1)}%), relatif nyaman untuk investasi bertahap.`
        );
      } else if (vol > 65) {
        scoreDelta -= 10;
        warnings.push(
          `Volatilitas tahunan sangat tinggi (${vol.toFixed(1)}%) — sesuaikan ukuran posisi agar risiko tetap terjaga.`
        );
      } else if (vol > 45) {
        scoreDelta -= 4;
        warnings.push(
          `Volatilitas tahunan cukup tinggi (${vol.toFixed(1)}%), siapkan toleransi fluktuasi.`
        );
      }
    }

    // 4. Extreme overbought guard for lump-sum entry
    if (ind.rsi14 !== null && ind.rsi14 > 78) {
      scoreDelta -= 5;
      warnings.push(
        `RSI14 sangat tinggi (${ind.rsi14.toFixed(1)}) — hindari membeli sekaligus di puncak.`
      );
    }
  }

  return { scoreDelta, maxScoreCap, reasons, warnings };
}
