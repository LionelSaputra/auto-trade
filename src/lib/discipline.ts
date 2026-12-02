import type {
  AssetCategory,
  CircuitBreakerState,
  CircuitBreakerStatus,
  ClosedTrade,
  PaperPosition,
  PerformanceDigest,
  PortfolioRiskMetrics,
  PreTradeCheckItem,
  PreTradeGateResult,
  RegimeZone,
} from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const THIRTY_DAYS_MS = 30 * DAY_MS;
const FALLBACK_USD_IDR_RATE = 16_000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface EstimatedTradeFee {
  feeRatePct: number;
  feeAmount: number;
}

export function estimateTradeFee(
  value: number,
  category: AssetCategory,
  side: "buy" | "sell"
): EstimatedTradeFee {
  const feeRatePct =
    category === "idx_stock" ? (side === "buy" ? 0.15 : 0.25) : 0.1;

  if (!Number.isFinite(value) || value <= 0) {
    return { feeRatePct, feeAmount: 0 };
  }

  const feeAmount = round2(value * (feeRatePct / 100));
  return { feeRatePct, feeAmount };
}

export function evaluateCircuitBreaker(
  closedTrades: ClosedTrade[],
  initialEquityUsd: number,
  usdIdrRate: number,
  now?: Date
): CircuitBreakerStatus {
  const trades = Array.isArray(closedTrades) ? closedTrades : [];
  const safeRate =
    Number.isFinite(usdIdrRate) && usdIdrRate > 0
      ? usdIdrRate
      : FALLBACK_USD_IDR_RATE;
  const safeEquity =
    Number.isFinite(initialEquityUsd) && initialEquityUsd > 0
      ? initialEquityUsd
      : 0;
  const refNowMs = (now instanceof Date ? now : new Date()).getTime();

  // Sort shallow copy newest-first using closedAt timestamp while preserving order for ties
  const orderedTrades = trades
    .map((trade, idx) => {
      const parsedMs = Date.parse(trade.closedAt);
      return {
        trade,
        idx,
        closedMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      };
    })
    .sort((a, b) => {
      if (b.closedMs !== a.closedMs) {
        return b.closedMs - a.closedMs;
      }
      return a.idx - b.idx;
    });

  let consecutiveLosses = 0;
  for (const item of orderedTrades) {
    const pnl = item.trade.realizedPnl;
    if (typeof pnl === "number" && Number.isFinite(pnl) && pnl < 0) {
      consecutiveLosses += 1;
    } else {
      break;
    }
  }

  let weeklyPnlUsd = 0;
  let monthlyPnlUsd = 0;

  for (const item of orderedTrades) {
    const { trade, closedMs } = item;
    if (
      closedMs <= 0 ||
      typeof trade.realizedPnl !== "number" ||
      !Number.isFinite(trade.realizedPnl)
    ) {
      continue;
    }

    const ageMs = refNowMs - closedMs;
    if (ageMs < -60_000) {
      continue;
    }

    const pnlUsd =
      trade.currency === "IDR"
        ? trade.realizedPnl / safeRate
        : trade.realizedPnl;

    if (ageMs <= THIRTY_DAYS_MS) {
      monthlyPnlUsd += pnlUsd;
      if (ageMs <= SEVEN_DAYS_MS) {
        weeklyPnlUsd += pnlUsd;
      }
    }
  }

  const weeklyPnlPct =
    safeEquity > 0 ? round2((weeklyPnlUsd / safeEquity) * 100) : 0;
  const monthlyPnlPct =
    safeEquity > 0 ? round2((monthlyPnlUsd / safeEquity) * 100) : 0;

  let state: CircuitBreakerState;
  let allowNewEntries: boolean;
  let reason: string;

  if (monthlyPnlPct <= -10 || weeklyPnlPct <= -5) {
    state = "BLOCKED";
    allowNewEntries = false;
    const triggers: string[] = [];
    if (weeklyPnlPct <= -5) {
      triggers.push(`drawdown 7 hari (${weeklyPnlPct.toFixed(2)}% <= -5%)`);
    }
    if (monthlyPnlPct <= -10) {
      triggers.push(`drawdown 30 hari (${monthlyPnlPct.toFixed(2)}% <= -10%)`);
    }
    reason = `Entry baru diblokir otomatis karena ${triggers.join(
      " dan "
    )}. Lindungi modal dan evaluasi strategi sebelum kembali entry.`;
  } else if (consecutiveLosses >= 3) {
    state = "COOLDOWN";
    allowNewEntries = false;
    reason = `Terjadi ${consecutiveLosses} kerugian beruntun. Disarankan istirahat (cooldown) dan evaluasi jurnal trading sebelum membuka posisi baru.`;
  } else {
    state = "CLEAR";
    allowNewEntries = true;
    reason =
      "Disiplin risiko terjaga — tidak ada batas drawdown atau streak kerugian yang terpicu.";
  }

  return {
    state,
    consecutiveLosses,
    weeklyPnlPct,
    monthlyPnlPct,
    reason,
    allowNewEntries,
  };
}

export interface PreTradeGateInput {
  hasValidStopLoss: boolean;
  thesis: string;
  riskPercent: number;
  exceedsRegimeCeiling: boolean;
  regimeZone: RegimeZone;
  circuitBreaker: CircuitBreakerStatus;
}

export function evaluatePreTradeGate(
  input: PreTradeGateInput
): PreTradeGateResult {
  const trimmedThesis =
    typeof input.thesis === "string" ? input.thesis.trim() : "";
  const riskFinite = Number.isFinite(input.riskPercent);
  const riskPassed =
    riskFinite && input.riskPercent > 0 && input.riskPercent <= 2;

  const regimePassed =
    !input.exceedsRegimeCeiling &&
    !(input.regimeZone === "RISK_OFF" && riskFinite && input.riskPercent > 1);

  let regimeDetail: string;
  if (input.exceedsRegimeCeiling) {
    regimeDetail =
      input.regimeZone === "RISK_OFF"
        ? "Alokasi posisi melebihi batas Regime Gate saat kondisi pasar RISK-OFF (prioritas kas)."
        : "Alokasi posisi melebihi batas eksposur Regime Gate saat ini.";
  } else if (input.regimeZone === "RISK_OFF" && riskFinite && input.riskPercent > 1) {
    regimeDetail =
      "Pasar sedang RISK-OFF — disarankan memperkecil risiko <= 1% per trade atau menunggu kondisi membaik.";
  } else if (input.regimeZone === "RISK_OFF") {
    regimeDetail =
      "Pasar sedang RISK-OFF, namun alokasi dan risiko tetap terkendali di bawah batas Regime Gate.";
  } else {
    regimeDetail = "Alokasi posisi sesuai batas eksposur Regime Gate.";
  }

  const cbState = input.circuitBreaker.state;
  const cbPassed = cbState === "CLEAR";
  const cbBlocking = cbState === "BLOCKED";
  const cbDetail =
    cbState === "CLEAR"
      ? "Circuit breaker aman — tidak ada batas drawdown atau cooldown aktif."
      : input.circuitBreaker.reason;

  const checks: PreTradeCheckItem[] = [
    {
      id: "stop_loss",
      label: "Stop-Loss Valid",
      passed: Boolean(input.hasValidStopLoss),
      detail: input.hasValidStopLoss
        ? "Stop-loss valid terpasang di bawah harga entry."
        : "Wajib menetapkan stop-loss valid di bawah harga entry.",
      blocking: true,
    },
    {
      id: "thesis",
      label: "Catatan Thesis",
      passed: trimmedThesis.length >= 10,
      detail:
        trimmedThesis.length >= 10
          ? "Thesis transaksi tercatat jelas untuk evaluasi jurnal."
          : "Isi catatan thesis minimal 10 karakter agar keputusan mudah dievaluasi.",
      blocking: false,
    },
    {
      id: "risk_limit",
      label: "Batas Risiko <= 2%",
      passed: riskPassed,
      detail: riskPassed
        ? `Risiko ${input.riskPercent.toFixed(1)}% per trade sesuai batas disiplin pemula (<= 2%).`
        : `Risiko ${riskFinite ? input.riskPercent.toFixed(1) : "0.0"}% melebihi panduan disiplin 1%–2% per trade.`,
      blocking: false,
    },
    {
      id: "regime_gate",
      label: "Batas Regime Gate",
      passed: regimePassed,
      detail: regimeDetail,
      blocking: false,
    },
    {
      id: "circuit_breaker",
      label: "Drawdown Circuit Breaker",
      passed: cbPassed,
      detail: cbDetail,
      blocking: cbBlocking,
    },
  ];

  const blockingFailures = checks.filter((c) => c.blocking && !c.passed);
  const blocked = blockingFailures.length > 0;
  const failedCount = checks.filter((c) => !c.passed).length;
  const passed = failedCount === 0;

  let summary: string;
  if (blocked) {
    summary = `Simulasi entry diblokir: ${blockingFailures
      .map((c) => c.label)
      .join(" & ")} belum terpenuhi.`;
  } else if (!passed) {
    summary = `Terdapat ${failedCount} peringatan disiplin pre-trade. Evaluasi ulang sebelum melanjutkan simulasi.`;
  } else {
    summary = "Semua 5 cek disiplin pre-trade terpenuhi. Siap simulasi terukur.";
  }

  return {
    passed,
    blocked,
    checks,
    summary,
  };
}

/**
 * Local Weekly Performance Digest modeled on trading-skills `weekly-performance-digest`.
 */
export function computePerformanceDigest(
  closedTrades: ClosedTrade[]
): PerformanceDigest {
  const trades = Array.isArray(closedTrades) ? closedTrades : [];
  if (trades.length === 0) {
    return {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      profitFactor: 0,
      expectancyPct: 0,
      avgRMultiple: null,
      bestExitReason: null,
      shortTermWinRatePct: null,
      longTermWinRatePct: null,
    };
  }

  let wins = 0;
  let losses = 0;
  let winPctSum = 0;
  let lossPctAbsSum = 0;
  let totalPctSum = 0;
  let rSum = 0;
  let rCount = 0;
  let shortTotal = 0;
  let shortWins = 0;
  let longTotal = 0;
  let longWins = 0;
  const reasonStats = new Map<string, { sumPct: number; count: number }>();

  for (const t of trades) {
    const pct = Number.isFinite(t.realizedPnlPct) ? t.realizedPnlPct : 0;
    const isWin = t.realizedPnl > 0;
    totalPctSum += pct;

    if (isWin) {
      wins += 1;
      winPctSum += Math.max(0, pct);
    } else if (t.realizedPnl < 0) {
      losses += 1;
      lossPctAbsSum += Math.abs(pct);
    }

    if (t.horizon === "short_term") {
      shortTotal += 1;
      if (isWin) shortWins += 1;
    } else {
      longTotal += 1;
      if (isWin) longWins += 1;
    }

    const riskPerUnit = t.entryPrice - t.stopLoss;
    if (
      Number.isFinite(riskPerUnit) &&
      riskPerUnit > 0 &&
      Number.isFinite(t.exitPrice)
    ) {
      const rMultiple = (t.exitPrice - t.entryPrice) / riskPerUnit;
      if (Number.isFinite(rMultiple)) {
        rSum += rMultiple;
        rCount += 1;
      }
    }

    const reason = (t.exitReason || "Lainnya").trim();
    const prev = reasonStats.get(reason) ?? { sumPct: 0, count: 0 };
    reasonStats.set(reason, {
      sumPct: prev.sumPct + pct,
      count: prev.count + 1,
    });
  }

  let bestExitReason: string | null = null;
  let bestAvgPct = -Infinity;
  for (const [reason, stat] of reasonStats.entries()) {
    const avg = stat.sumPct / stat.count;
    if (avg > bestAvgPct) {
      bestAvgPct = avg;
      bestExitReason = reason;
    }
  }

  const totalTrades = trades.length;
  return {
    totalTrades,
    wins,
    losses,
    winRatePct: round2((wins / totalTrades) * 100),
    profitFactor:
      lossPctAbsSum > 0
        ? round2(winPctSum / lossPctAbsSum)
        : winPctSum > 0
          ? 99
          : 0,
    expectancyPct: round2(totalPctSum / totalTrades),
    avgRMultiple: rCount > 0 ? round2(rSum / rCount) : null,
    bestExitReason,
    shortTermWinRatePct:
      shortTotal > 0 ? round2((shortWins / shortTotal) * 100) : null,
    longTermWinRatePct:
      longTotal > 0 ? round2((longWins / longTotal) * 100) : null,
  };
}

/**
 * Computes active exposure % vs Regime Gate ceiling and total Portfolio Heat
 * (sum of open stop-loss risk across all positions / total virtual equity).
 */
export function computePortfolioRiskMetrics(
  input: {
    cashIDR: number;
    cashUSD: number;
    positions: PaperPosition[];
  },
  livePrices: Record<string, number>,
  usdIdrRate: number,
  maxExposurePct: number
): PortfolioRiskMetrics {
  const safeRate =
    Number.isFinite(usdIdrRate) && usdIdrRate > 0
      ? usdIdrRate
      : FALLBACK_USD_IDR_RATE;
  const safeMaxExp =
    Number.isFinite(maxExposurePct) && maxExposurePct > 0
      ? maxExposurePct
      : 50;

  let openMarketValueIdr = 0;
  let openRiskIdr = 0;

  for (const pos of input.positions) {
    const rawLive = livePrices[pos.symbol.toUpperCase()];
    const current =
      typeof rawLive === "number" && Number.isFinite(rawLive) && rawLive > 0
        ? rawLive
        : pos.entryPrice;
    const multiplier = pos.currency === "USD" ? safeRate : 1;

    openMarketValueIdr += Math.max(0, current * pos.quantity) * multiplier;
    const riskPerUnit = Math.max(0, current - pos.stopLoss);
    openRiskIdr += riskPerUnit * pos.quantity * multiplier;
  }

  const totalCashIdr =
    Math.max(0, input.cashIDR) + Math.max(0, input.cashUSD) * safeRate;
  const totalEquityIdr = totalCashIdr + openMarketValueIdr;
  const activeExposurePct =
    totalEquityIdr > 0 ? round2((openMarketValueIdr / totalEquityIdr) * 100) : 0;
  const portfolioHeatPct =
    totalEquityIdr > 0 ? round2((openRiskIdr / totalEquityIdr) * 100) : 0;

  return {
    totalEquityIdr: Math.round(totalEquityIdr),
    openMarketValueIdr: Math.round(openMarketValueIdr),
    activeExposurePct,
    maxExposurePct: safeMaxExp,
    exceedsRegimeExposure: activeExposurePct > safeMaxExp + 0.05,
    portfolioHeatPct,
    openRiskIdr: Math.round(openRiskIdr),
  };
}
