import { atr, sma } from "./indicators";
import type {
  AiPlaybookId,
  AssetCategory,
  AssetFundamentals,
  Candle,
  DistributionDaySummary,
  DistributionRiskLevel,
  FtdSummary,
  Horizon,
  IndicatorSnapshot,
  OfficialSkillSignal,
  TradeLevels,
} from "./types";

export interface PlaybookDefinition {
  id: Exclude<AiPlaybookId, "auto">;
  label: string;
  officialSkills: string[];
  shortDesc: string;
  rubricPrompt: string;
}

export const OFFICIAL_PLAYBOOKS: Record<
  Exclude<AiPlaybookId, "auto">,
  PlaybookDefinition
> = {
  minervini_vcp: {
    id: "minervini_vcp",
    label: "Minervini VCP & Breakout",
    officialSkills: ["vcp-screener", "breakout-trade-planner"],
    shortDesc: "Stage 2 uptrend, kontraksi volatilitas (VCP), & batas risiko ≤ 8%",
    rubricPrompt:
      "Gunakan rubrik Mark Minervini (vcp-screener & breakout-trade-planner): nilai apakah aset berada di Stage 2 (harga > SMA50 > SMA200), apakah volatilitas menyempit dekat pivot, jarak Stop-Loss worst-case ideal ≤ 8%, dan R:R minimal 1:2. Tolak entry jika overextended jauh dari support.",
  },
  ibd_canslim: {
    id: "ibd_canslim",
    label: "IBD / CANSLIM & Siklus Pasar",
    officialSkills: [
      "ibd-distribution-day-monitor",
      "ftd-detector",
      "canslim-screener",
    ],
    shortDesc: "Distribution Days, Follow-Through Day, Relative Strength, & pertumbuhan",
    rubricPrompt:
      "Gunakan rubrik William O'Neil IBD/CANSLIM (ibd-distribution-day-monitor, ftd-detector, canslim-screener): prioritaskan kesehatan indeks (jumlah Distribution Days & status Follow-Through Day), Relative Strength unggul vs indeks, pertumbuhan pendapatan/ROE, dan konfirmasi volume beli.",
  },
  kanchi_dividend: {
    id: "kanchi_dividend",
    label: "Kanchi Dividend & Value",
    officialSkills: ["kanchi-dividend-sop", "us-stock-analysis"],
    shortDesc: "Valuasi aman PER×PBV, dividen ≥ 3%, kualitas ROE, & cicil pullback",
    rubricPrompt:
      "Gunakan rubrik Kanchi Dividend SOP & US Stock Analysis (kanchi-dividend-sop, us-stock-analysis): evaluasi kualitas bisnis (ROE, margin, pertumbuhan), margin of safety valuasi (PER, PBV, PER×PBV ideal ≤ 22,5 untuk sektor matang), keamanan dividen (yield ≥ 3%), dan strategi cicil limit/DCA di area pullback.",
  },
  stockbee_burst: {
    id: "stockbee_burst",
    label: "Stockbee Momentum Burst",
    officialSkills: [
      "stockbee-momentum-burst-screener",
      "stockbee-exhaustion-hammer-screener",
    ],
    shortDesc: "Swing cepat 3–5 hari: breakout ≥ 4% + volume atau hammer exhaustion",
    rubricPrompt:
      "Gunakan rubrik Stockbee Pradeep Bonde (stockbee-momentum-burst-screener & stockbee-exhaustion-hammer-screener): cari ledakan momentum harian ≥ 4% dengan ekspansi volume dan penutupan kuat di bagian atas candle, atau pola hammer jenuh jual di support dengan stop ketat di low candle.",
  },
  druckenmiller_macro: {
    id: "druckenmiller_macro",
    label: "Druckenmiller Macro & Asimetri",
    officialSkills: [
      "stanley-druckenmiller-investment",
      "exposure-coach",
      "crypto-regime-analyzer",
    ],
    shortDesc: "Likuiditas makro, Regime Gate, & rasio imbal hasil asimetris",
    rubricPrompt:
      "Gunakan rubrik Stanley Druckenmiller & Exposure Coach (stanley-druckenmiller-investment, exposure-coach): fokus pada arah rezim makro/likuiditas, asimetri risk-reward, posisi defensif saat Risk-Off, dan hindari melawan tren utama kecuali ada katalis makro yang sangat jelas.",
  },
};

export const PLAYBOOK_OPTIONS: Array<{
  id: AiPlaybookId;
  label: string;
  desc: string;
}> = [
  {
    id: "auto",
    label: "Auto (Sesuai Aset & Horizon)",
    desc: "Pilih rubrik resmi otomatis (Minervini/Kanchi/Druckenmiller)",
  },
  ...Object.values(OFFICIAL_PLAYBOOKS).map((p) => ({
    id: p.id as AiPlaybookId,
    label: p.label,
    desc: p.shortDesc,
  })),
];

export function parsePlaybookId(raw: unknown): AiPlaybookId | null {
  if (raw === undefined || raw === null || raw === "" || raw === "auto") {
    return "auto";
  }
  if (typeof raw !== "string") return null;
  if (Object.hasOwn(OFFICIAL_PLAYBOOKS, raw)) {
    return raw as AiPlaybookId;
  }
  return null;
}

export function resolvePlaybook(
  requested: AiPlaybookId,
  horizon: Horizon,
  category: AssetCategory
): PlaybookDefinition {
  if (requested !== "auto" && Object.hasOwn(OFFICIAL_PLAYBOOKS, requested)) {
    return OFFICIAL_PLAYBOOKS[requested];
  }
  if (category === "crypto" || category === "commodity") {
    return OFFICIAL_PLAYBOOKS.druckenmiller_macro;
  }
  if (horizon === "long_term") {
    return OFFICIAL_PLAYBOOKS.kanchi_dividend;
  }
  return OFFICIAL_PLAYBOOKS.minervini_vcp;
}

/**
 * Official IBD Distribution Day Monitor rules (ibd-distribution-day-monitor):
 * - Close down >= 0.2% vs previous close on strictly higher volume
 * - Active for 25 sessions; invalidated if subsequent high >= ddClose * 1.05
 */
export function detectDistributionDays(
  candles: Candle[] | null | undefined,
  symbol: string
): DistributionDaySummary | null {
  if (!Array.isArray(candles) || candles.length < 10) {
    return null;
  }

  const lastIdx = candles.length - 1;
  const startIdx = Math.max(1, lastIdx - 24);
  let d5 = 0;
  let d15 = 0;
  let d25 = 0;

  for (let i = startIdx; i <= lastIdx; i += 1) {
    const curr = candles[i];
    const prev = candles[i - 1];
    if (
      !prev ||
      prev.close <= 0 ||
      prev.volume <= 0 ||
      curr.volume <= 0 ||
      !Number.isFinite(curr.close) ||
      !Number.isFinite(prev.close)
    ) {
      continue;
    }

    const pctChange = (curr.close - prev.close) / prev.close;
    const isDistributionDay = pctChange <= -0.002 && curr.volume > prev.volume;
    if (!isDistributionDay) continue;

    // 5% gain invalidation using subsequent intraday highs (today's DD cannot invalidate itself)
    let invalidated = false;
    const invLevel = curr.close * 1.05;
    for (let j = i + 1; j <= lastIdx; j += 1) {
      if (candles[j].high >= invLevel) {
        invalidated = true;
        break;
      }
    }
    if (invalidated) continue;

    const age = lastIdx - i;
    if (age < 25) d25 += 1;
    if (age < 15) d15 += 1;
    if (age < 5) d5 += 1;
  }

  const closes = candles.map((c) => c.close);
  const sma50 = sma(closes, 50);
  const lastClose = closes[lastIdx];
  const belowSma50 = sma50 !== null && lastClose < sma50;

  let riskLevel: DistributionRiskLevel = "NORMAL";
  if (d25 >= 6 || d15 >= 4 || (belowSma50 && d25 >= 5)) {
    riskLevel = "SEVERE";
  } else if (d25 >= 5 || d15 >= 3 || d5 >= 2) {
    riskLevel = "HIGH";
  } else if (d25 >= 3) {
    riskLevel = "CAUTION";
  }

  return {
    symbol,
    d5,
    d15,
    d25,
    riskLevel,
    belowSma50,
  };
}

/**
 * Official O'Neil Follow-Through Day (FTD) state machine (ftd-detector):
 * - Correction: >= 3% decline from recent 20-session peak
 * - Rally Attempt Day 1: up close after pullback low; rally low frozen at pullback low
 * - FTD Confirmed: Day 4–10 close up >= 1.25% on higher volume without breaking rally low
 */
export function detectFollowThroughDay(
  candles: Candle[] | null | undefined,
  symbol: string
): FtdSummary | null {
  if (!Array.isArray(candles) || candles.length < 20) {
    return null;
  }

  const window = candles.slice(-45);
  let peakClose = window[0].close;
  let state: FtdSummary["state"] = "UPTREND";
  let pullbackLow = window[0].low;
  let rallyLow = window[0].low;
  let rallyDay = 0;

  for (let i = 1; i < window.length; i += 1) {
    const curr = window[i];
    const prev = window[i - 1];
    if (curr.close > peakClose) {
      peakClose = curr.close;
    }

    const drawdownFromPeak =
      peakClose > 0 ? (curr.close - peakClose) / peakClose : 0;
    const dayChange =
      prev.close > 0 ? (curr.close - prev.close) / prev.close : 0;
    const higherVol = prev.volume > 0 && curr.volume > prev.volume;

    if (state !== "UPTREND" && curr.close >= peakClose) {
      state = "UPTREND";
      rallyDay = 0;
      continue;
    }

    if (state === "UPTREND") {
      if (drawdownFromPeak <= -0.03) {
        state = "CORRECTION";
        pullbackLow = curr.low;
        rallyDay = 0;
      }
    } else if (state === "CORRECTION" || state === "RALLY_FAILED") {
      if (curr.low < pullbackLow) {
        pullbackLow = curr.low;
      }
      if (dayChange > 0) {
        state = "RALLY_ATTEMPT";
        rallyLow = pullbackLow;
        rallyDay = 1;
      }
    } else if (state === "RALLY_ATTEMPT") {
      if (curr.low < rallyLow) {
        state = "RALLY_FAILED";
        pullbackLow = curr.low;
        rallyDay = 0;
      } else {
        rallyDay += 1;
        if (rallyDay >= 4 && rallyDay <= 10 && dayChange >= 0.0125 && higherVol) {
          state = "FTD_CONFIRMED";
        } else if (rallyDay >= 11) {
          state = "RALLY_FAILED";
          pullbackLow = curr.low;
          rallyDay = 0;
        }
      }
    } else if (state === "FTD_CONFIRMED") {
      if (curr.low < rallyLow) {
        state = "RALLY_FAILED";
        pullbackLow = curr.low;
        rallyDay = 0;
      } else if (curr.close >= peakClose) {
        state = "UPTREND";
        rallyDay = 0;
      }
    }
  }

  const labelMap: Record<FtdSummary["state"], string> = {
    UPTREND: "Uptrend Terjaga",
    CORRECTION: "Koreksi (Menunggu Day 1)",
    RALLY_ATTEMPT: `Rally Attempt (Hari ke-${rallyDay})`,
    FTD_CONFIRMED: "FTD Terkonfirmasi (Bottom)",
    RALLY_FAILED: "Rally Gagal (Waspada)",
  };

  const detailMap: Record<FtdSummary["state"], string> = {
    UPTREND: "Indeks belum mengalami koreksi >= 3% dari puncak terbaru.",
    CORRECTION: "Indeks terkoreksi >= 3%; tunggu hari pantulan (Day 1) & FTD.",
    RALLY_ATTEMPT: `Percobaan pemulihan hari ke-${rallyDay} (butuh lonjakan >= 1,25% + volume tinggi di Hari 4–10).`,
    FTD_CONFIRMED:
      "Follow-Through Day terdeteksi — sinyal konfirmasi pemulihan awal ala O'Neil.",
    RALLY_FAILED:
      "Low percobaan rally tertembus atau melewati Hari ke-10 tanpa konfirmasi FTD.",
  };

  return {
    symbol,
    state,
    rallyDay,
    labelId: labelMap[state],
    detail: detailMap[state],
  };
}

export interface OfficialSkillEvalResult {
  signals: OfficialSkillSignal[];
  scoreNudge: number;
}

/**
 * Deterministic per-asset evaluation against official trading-skills rules:
 * - vcp-screener + breakout-trade-planner (Minervini Stage 2, VCP contraction, SL <= 8%)
 * - stockbee-momentum-burst-screener & exhaustion-hammer (4% burst / hammer)
 * - kanchi-dividend-sop (PER * PBV <= 22.5, dividend >= 3%, ROE >= 10%)
 */
export function evaluateOfficialSkillSignals(
  candles: Candle[],
  indicators: IndicatorSnapshot,
  levels: TradeLevels,
  fundamentals: AssetFundamentals | undefined,
  horizon: Horizon,
  category: AssetCategory
): OfficialSkillEvalResult {
  const signals: OfficialSkillSignal[] = [];
  let scoreNudge = 0;
  const price = indicators.price;
  const last = candles[candles.length - 1];

  // 1. Minervini Stage 2 & VCP Contraction + Breakout Risk Gate
  if (candles.length >= 25 && price > 0) {
    const closes = candles.map((c) => c.close);
    const sma200Prev20 =
      closes.length >= 220 ? sma(closes.slice(0, -20), 200) : null;
    const sma200Rising =
      indicators.sma200 !== null &&
      sma200Prev20 !== null &&
      indicators.sma200 > sma200Prev20;
    const stage2Stack =
      indicators.sma50 !== null &&
      indicators.sma200 !== null &&
      price > indicators.sma50 &&
      indicators.sma50 > indicators.sma200;
    const nearHigh =
      indicators.high52w > 0 && price >= indicators.high52w * 0.75;
    const atr10 = atr(candles, 10);
    const atr20 = atr(candles, 20);
    const vcpTight =
      atr10 !== null && atr20 !== null && atr20 > 0 && atr10 < atr20 * 0.92;
    const slDistPct =
      levels.stopLoss > 0 ? ((price - levels.stopLoss) / price) * 100 : 100;
    const riskGateOk = slDistPct <= 8 && levels.riskRewardRatio >= 1.5;

    if (stage2Stack && nearHigh && (vcpTight || sma200Rising) && riskGateOk) {
      signals.push({
        skillId: "vcp-screener",
        title: "Minervini Stage 2 & VCP",
        status: "PASS",
        detail: `${vcpTight ? "Volatilitas menyempit (VCP)" : "Tren Stage 2 solid"}, jarak SL ${slDistPct.toFixed(1)}% (<= 8%), R:R 1:${levels.riskRewardRatio.toFixed(1)}.`,
      });
      if (horizon === "short_term") scoreNudge += 3;
    } else if (
      indicators.sma50 !== null &&
      price > indicators.sma50 &&
      riskGateOk
    ) {
      signals.push({
        skillId: "vcp-screener",
        title: "Minervini Stage 2 & VCP",
        status: "WATCH",
        detail: `Di atas SMA50 dengan risiko SL ${slDistPct.toFixed(1)}%, menunggu struktur Stage 2 / kontraksi VCP penuh.`,
      });
    } else {
      signals.push({
        skillId: "vcp-screener",
        title: "Minervini Stage 2 & VCP",
        status: "FAIL",
        detail: !stage2Stack
          ? "Belum memenuhi struktur Stage 2 (Harga > SMA50 > SMA200)."
          : `Jarak Stop-Loss (${slDistPct.toFixed(1)}%) melebihi batas Minervini 8%.`,
      });
    }
  }

  // 2. Stockbee 4% Momentum Burst / Selling-Exhaustion Hammer (Swing focus)
  if (horizon === "short_term" && last && last.high > last.low) {
    const range = last.high - last.low;
    const closeLoc = (last.close - last.low) / range;
    const lowerWickRatio = (Math.min(last.open, last.close) - last.low) / range;
    const volRatio = indicators.volumeRatio ?? 0;

    const is4PctBurst =
      indicators.changePct >= 4 && volRatio >= 1.25 && closeLoc >= 0.65;
    const isExhaustionHammer =
      lowerWickRatio >= 0.55 &&
      closeLoc >= 0.6 &&
      volRatio >= 1.05 &&
      ((indicators.rsi14 !== null && indicators.rsi14 < 45) ||
        (indicators.sma20 !== null && price <= indicators.sma20 * 1.01));

    if (is4PctBurst) {
      signals.push({
        skillId: "stockbee-momentum-burst",
        title: "Stockbee 4% Burst",
        status: "PASS",
        detail: `Breakout +${indicators.changePct.toFixed(1)}% dengan volume ${volRatio.toFixed(2)}x & penutupan kuat di atas.`,
      });
      scoreNudge += 3;
    } else if (isExhaustionHammer) {
      signals.push({
        skillId: "stockbee-exhaustion-hammer",
        title: "Stockbee Exhaustion Hammer",
        status: "PASS",
        detail:
          "Pola hammer ekor bawah panjang di area pullback — indikasi tekanan jual mulai habis.",
      });
      scoreNudge += 2;
    } else {
      signals.push({
        skillId: "stockbee-momentum-burst",
        title: "Stockbee 4% Burst",
        status: "WATCH",
        detail:
          "Belum ada ledakan harian >= 4% + volume ekspansi; pantau breakout baru.",
      });
    }
  }

  // 3. Kanchi Dividend & Value SOP (Equities)
  if (category === "idx_stock" || category === "us_stock") {
    const pe = fundamentals?.peRatio ?? null;
    const pb = fundamentals?.priceToBook ?? null;
    const div = fundamentals?.dividendYieldPct ?? null;
    const roe = fundamentals?.roePct ?? null;

    if (pe !== null && pb !== null && pe > 0 && pb > 0) {
      const perXPbv = Math.round(pe * pb * 10) / 10;
      const divOk = div !== null && div >= 3;
      const roeOk = roe === null || roe >= 10;

      if (perXPbv <= 22.5 && divOk && roeOk) {
        signals.push({
          skillId: "kanchi-dividend-sop",
          title: "Kanchi Value & Dividen",
          status: "PASS",
          detail: `PER×PBV = ${perXPbv} (<= 22,5 aman) & dividen ${div.toFixed(2)}% (>= 3%).`,
        });
        if (horizon === "long_term") scoreNudge += 3;
      } else if (perXPbv <= 35 || divOk) {
        signals.push({
          skillId: "kanchi-dividend-sop",
          title: "Kanchi Value & Dividen",
          status: "WATCH",
          detail: `PER×PBV = ${perXPbv}${div !== null ? `, dividen ${div.toFixed(2)}%` : ""} — layak pantau pullback untuk cicil bertahap.`,
        });
      } else {
        signals.push({
          skillId: "kanchi-dividend-sop",
          title: "Kanchi Value & Dividen",
          status: "FAIL",
          detail: `Valuasi PER×PBV = ${perXPbv} (> 35, premium) dan dividen ${div !== null ? `${div.toFixed(2)}%` : "rendah/nihil"}.`,
        });
        if (horizon === "long_term") scoreNudge -= 2;
      }
    } else if (horizon === "long_term") {
      signals.push({
        skillId: "kanchi-dividend-sop",
        title: "Kanchi Value & Dividen",
        status: "NA",
        detail: "Menunggu data PER & PBV lengkap untuk skor PER×PBV Kanchi.",
      });
    }
  }

  const clampedNudge = Math.max(-2, Math.min(4, scoreNudge));
  return { signals, scoreNudge: clampedNudge };
}
