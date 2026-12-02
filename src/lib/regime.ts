import { sma } from "./indicators";
import { fetchBtcFundingRate, fetchOhlcv } from "./marketData";
import {
  detectDistributionDays,
  detectFollowThroughDay,
} from "./tradingSkills";
import type {
  Candle,
  RegimeComponent,
  RegimeSummary,
  RegimeZone,
} from "./types";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function classifyZone(score: number): {
  zone: RegimeZone;
  maxExposurePct: number;
  postureLabel: string;
} {
  if (score >= 80) {
    return {
      zone: "RISK_ON",
      maxExposurePct: 85,
      postureLabel: "Risk-On (Kondusif)",
    };
  }
  if (score >= 40) {
    return {
      zone: "NEUTRAL",
      maxExposurePct: 50,
      postureLabel: "Netral (Selektif)",
    };
  }
  return {
    zone: "RISK_OFF",
    maxExposurePct: 20,
    postureLabel: "Risk-Off (Prioritas Kas)",
  };
}

function combineComponentScores(components: RegimeComponent[]): number {
  let weightedSum = 0;
  let availableWeight = 0;

  for (const comp of components) {
    if (
      comp.available &&
      comp.score !== null &&
      Number.isFinite(comp.score) &&
      comp.weight > 0
    ) {
      weightedSum += comp.score * comp.weight;
      availableWeight += comp.weight;
    }
  }

  if (availableWeight <= 0) {
    return 50; // safe NEUTRAL fallback if all feeds are unavailable
  }

  return Math.round(clamp(weightedSum / availableWeight, 0, 100));
}

function evaluateTrendSeries(
  candles: Candle[] | null | undefined,
  name: string,
  weight: number
): RegimeComponent {
  if (!candles || candles.length < 20) {
    return {
      name,
      weight,
      score: null,
      signal: "Data historis tidak tersedia (bobot dialihkan otomatis)",
      available: false,
    };
  }

  const closes = candles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);

  const lookbackIdx = Math.max(0, closes.length - 21);
  const basePrice = closes[lookbackIdx];
  const mom20Pct =
    basePrice > 0 ? ((price - basePrice) / basePrice) * 100 : 0;

  let score = 0;

  if (sma50 !== null && sma200 !== null) {
    if (price > sma50) score += 25;
    if (price > sma200) score += 25;
    if (sma50 > sma200) score += 20;
    if (sma20 !== null && price > sma20) score += 15;
  } else if (sma50 !== null) {
    if (price > sma50) score += 40;
    if (sma20 !== null && price > sma20) score += 25;
    if (sma20 !== null && sma20 > sma50) score += 20;
  } else {
    if (sma20 !== null && price > sma20) {
      score += 75;
    } else {
      score += 15;
    }
  }

  if (mom20Pct >= 2) {
    score += 15;
  } else if (mom20Pct >= 0) {
    score += 10;
  } else if (mom20Pct > -3) {
    score += 5;
  }

  score = Math.round(clamp(score, 0, 100));

  let signal: string;
  if (score >= 80) {
    signal = "Uptrend sehat (harga di atas rata-rata utama & momentum positif)";
  } else if (score >= 45) {
    signal = "Tren campuran / konsolidasi — perlu selektif";
  } else {
    signal = "Tren melemah (harga di bawah rata-rata utama)";
  }

  return {
    name,
    weight,
    score,
    signal,
    available: true,
  };
}

export interface EquityRegimeInput {
  spy?: Candle[] | null;
  jkse?: Candle[] | null;
  vix?: Candle[] | null;
}

export function scoreEquityRegime(input: EquityRegimeInput): RegimeSummary {
  const spyComp = evaluateTrendSeries(
    input.spy,
    "Tren Pasar Global (S&P 500 / SPY)",
    0.4
  );
  const jkseComp = evaluateTrendSeries(
    input.jkse,
    "Tren Pasar Domestik (IHSG / ^JKSE)",
    0.35
  );

  let vixComp: RegimeComponent;
  if (!input.vix || input.vix.length === 0) {
    vixComp = {
      name: "Indeks Volatilitas (VIX)",
      weight: 0.25,
      score: null,
      signal: "Data VIX tidak tersedia (bobot dialihkan otomatis)",
      available: false,
    };
  } else {
    const latestVix = input.vix[input.vix.length - 1].close;
    let vixScore: number;
    let vixSignal: string;

    if (latestVix < 15) {
      vixScore = 95;
      vixSignal = `VIX rendah (${latestVix.toFixed(1)}) — pasar relatif tenang`;
    } else if (latestVix < 20) {
      vixScore = 80;
      vixSignal = `VIX normal (${latestVix.toFixed(1)}) — volatilitas terkendali`;
    } else if (latestVix < 25) {
      vixScore = 55;
      vixSignal = `VIX mulai meningkat (${latestVix.toFixed(1)}) — waspada fluktuasi`;
    } else if (latestVix < 30) {
      vixScore = 30;
      vixSignal = `VIX tinggi (${latestVix.toFixed(1)}) — tekanan jual meningkat`;
    } else {
      vixScore = 10;
      vixSignal = `VIX ekstrem (${latestVix.toFixed(1)}) — kepanikan tinggi, prioritaskan kas`;
    }

    vixComp = {
      name: "Indeks Volatilitas (VIX)",
      weight: 0.25,
      score: vixScore,
      signal: vixSignal,
      available: true,
    };
  }

  const marketCycle = {
    spyDistribution: detectDistributionDays(input.spy, "SPY"),
    jkseDistribution: detectDistributionDays(input.jkse, "^JKSE"),
    spyFtd: detectFollowThroughDay(input.spy, "SPY"),
    jkseFtd: detectFollowThroughDay(input.jkse, "^JKSE"),
  };

  // Factor official IBD Distribution Days & O'Neil FTD into equity Regime Gate score & exposure cap
  const ddLevels = [
    marketCycle.spyDistribution?.riskLevel,
    marketCycle.jkseDistribution?.riskLevel,
  ];
  const ftdStates = [marketCycle.spyFtd?.state, marketCycle.jkseFtd?.state];

  let cycleAdj = 0;
  let cycleExposureCap = 100;
  const cycleNotes: string[] = [];

  if (ddLevels.includes("SEVERE")) {
    cycleAdj -= 12;
    cycleExposureCap = 35;
    cycleNotes.push("IBD Distribution Days SEVERE (plafon eksposur ditekan maks 35%)");
  } else if (ddLevels.includes("HIGH")) {
    cycleAdj -= 6;
    cycleExposureCap = 60;
    cycleNotes.push("IBD Distribution Days HIGH (plafon eksposur dibatasi maks 60%)");
  }

  if (ftdStates.includes("FTD_CONFIRMED")) {
    cycleAdj += 6;
    cycleNotes.push("Follow-Through Day (FTD) terkonfirmasi");
  }
  if (ftdStates.includes("RALLY_FAILED")) {
    cycleAdj -= 5;
    cycleNotes.push("Percobaan rally gagal (FTD Rally Failed)");
  }

  const components = [spyComp, jkseComp, vixComp];
  const baseScore = combineComponentScores(components);
  const score = Math.round(clamp(baseScore + cycleAdj, 0, 100));
  const classified = classifyZone(score);
  const severeCapActive = cycleExposureCap <= 35 && classified.zone === "RISK_ON";
  const zone = severeCapActive ? "NEUTRAL" : classified.zone;
  const maxExposurePct = Math.min(classified.maxExposurePct, cycleExposureCap);
  const postureLabel = severeCapActive
    ? "Netral (Selektif · Distribusi Berat)"
    : classified.postureLabel;

  let summary: string;
  if (zone === "RISK_ON") {
    summary = `Kondisi pasar saham kondusif (Risk-On). Tren global, domestik, dan volatilitas mendukung—batas eksposur disarankan hingga ${maxExposurePct}% dengan disiplin stop-loss.`;
  } else if (zone === "NEUTRAL") {
    summary = `Kondisi pasar saham sedang netral/campuran. Fokus hanya pada aset dengan tren kuat dan batasi total eksposur portofolio maksimal ${maxExposurePct}%.`;
  } else {
    summary = `Kondisi pasar saham defensif (Risk-Off). Utamakan perlindungan modal dan kas, batasi eksposur maksimal ${maxExposurePct}% hingga tren kembali pulih.`;
  }
  if (cycleNotes.length > 0) {
    summary = `${summary} Catatan siklus institusi: ${cycleNotes.join("; ")}.`;
  }

  return {
    market: "equity",
    score,
    zone,
    maxExposurePct,
    postureLabel,
    summary,
    components,
    marketCycle,
    updatedAt: new Date().toISOString(),
  };
}

export interface CryptoRegimeInput {
  btc?: Candle[] | null;
  alts?: Array<Candle[] | null | undefined>;
  fundingRate?: number | null;
}

export function scoreCryptoRegime(input: CryptoRegimeInput): RegimeSummary {
  const btcComp = evaluateTrendSeries(
    input.btc,
    "Tren Utama Bitcoin (BTC-USD)",
    0.45
  );

  const validAlts = (input.alts ?? []).filter(
    (series): series is Candle[] => Array.isArray(series) && series.length >= 20
  );

  let altComp: RegimeComponent;
  if (validAlts.length === 0) {
    altComp = {
      name: "Breadth Altcoin (ETH, SOL, BNB)",
      weight: 0.35,
      score: null,
      signal: "Data altcoin tidak tersedia (bobot dialihkan otomatis)",
      available: false,
    };
  } else {
    let totalAltScore = 0;
    let aboveSma20Count = 0;

    for (const series of validAlts) {
      const evaluated = evaluateTrendSeries(series, "Alt", 1);
      totalAltScore += evaluated.score ?? 50;
      const closes = series.map((c) => c.close);
      const s20 = sma(closes, 20);
      if (s20 !== null && closes[closes.length - 1] > s20) {
        aboveSma20Count += 1;
      }
    }

    const avgAltScore = Math.round(
      clamp(totalAltScore / validAlts.length, 0, 100)
    );
    altComp = {
      name: "Breadth Altcoin (ETH, SOL, BNB)",
      weight: 0.35,
      score: avgAltScore,
      signal: `${aboveSma20Count}/${validAlts.length} altcoin utama di atas SMA20 (skor breadth ${avgAltScore}/100)`,
      available: true,
    };
  }

  let fundingComp: RegimeComponent;
  const fr = input.fundingRate;
  if (fr === null || fr === undefined || !Number.isFinite(fr)) {
    fundingComp = {
      name: "Sentimen Derivatif (BTC Funding Rate)",
      weight: 0.2,
      score: null,
      signal: "Data funding rate tidak tersedia (bobot dialihkan otomatis)",
      available: false,
    };
  } else {
    const pct = fr * 100;
    let frScore: number;
    let frSignal: string;

    if (pct >= 0.005 && pct <= 0.03) {
      frScore = 85;
      frSignal = `Funding rate sehat (${pct.toFixed(4)}%) — optimisme terjaga tanpa leverage berlebihan`;
    } else if (pct > 0.03 && pct <= 0.06) {
      frScore = 55;
      frSignal = `Funding rate cukup tinggi (${pct.toFixed(4)}%) — mulai rawan koreksi leverage`;
    } else if (pct > 0.06) {
      frScore = 25;
      frSignal = `Funding rate terlalu panas (${pct.toFixed(4)}%) — risiko likuidasi posisi long tinggi`;
    } else if (pct >= -0.01) {
      frScore = 65;
      frSignal = `Funding rate netral (${pct.toFixed(4)}%) — sentimen pasar seimbang`;
    } else {
      frScore = 25;
      frSignal = `Funding rate negatif (${pct.toFixed(4)}%) — tekanan jual/short dominan`;
    }

    fundingComp = {
      name: "Sentimen Derivatif (BTC Funding Rate)",
      weight: 0.2,
      score: frScore,
      signal: frSignal,
      available: true,
    };
  }

  const components = [btcComp, altComp, fundingComp];
  const score = combineComponentScores(components);
  const { zone, maxExposurePct, postureLabel } = classifyZone(score);

  let summary: string;
  if (zone === "RISK_ON") {
    summary =
      "Pasar crypto berada di zona Risk-On. Tren Bitcoin dan breadth altcoin solid—batas eksposur hingga 85% dengan manajemen risiko disiplin.";
  } else if (zone === "NEUTRAL") {
    summary =
      "Pasar crypto berada di fase netral/selektif. Utamakan aset berlikuiditas tinggi dan batasi total eksposur maksimal 50%.";
  } else {
    summary =
      "Pasar crypto dalam kondisi Risk-Off (defensif). Prioritaskan kas/stablecoin dan jaga eksposur maksimal 20% hingga tren membaik.";
  }

  return {
    market: "crypto",
    score,
    zone,
    maxExposurePct,
    postureLabel,
    summary,
    components,
    updatedAt: new Date().toISOString(),
  };
}

export async function getEquityRegime(): Promise<RegimeSummary> {
  const [spyRes, jkseRes, vixRes] = await Promise.allSettled([
    fetchOhlcv("SPY", "5y"),
    fetchOhlcv("^JKSE", "5y"),
    fetchOhlcv("^VIX", "3mo"),
  ]);

  return scoreEquityRegime({
    spy: spyRes.status === "fulfilled" ? spyRes.value.candles : null,
    jkse: jkseRes.status === "fulfilled" ? jkseRes.value.candles : null,
    vix: vixRes.status === "fulfilled" ? vixRes.value.candles : null,
  });
}

export async function getCryptoRegime(): Promise<RegimeSummary> {
  const [btcRes, ethRes, solRes, bnbRes, fundingRate] = await Promise.all([
    fetchOhlcv("BTC-USD", "5y").then(
      (r) => r.candles,
      () => null
    ),
    fetchOhlcv("ETH-USD", "5y").then(
      (r) => r.candles,
      () => null
    ),
    fetchOhlcv("SOL-USD", "5y").then(
      (r) => r.candles,
      () => null
    ),
    fetchOhlcv("BNB-USD", "5y").then(
      (r) => r.candles,
      () => null
    ),
    fetchBtcFundingRate(),
  ]);

  return scoreCryptoRegime({
    btc: btcRes,
    alts: [ethRes, solRes, bnbRes],
    fundingRate,
  });
}
