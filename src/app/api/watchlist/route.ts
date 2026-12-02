import { NextRequest, NextResponse } from "next/server";
import {
  detectCategory,
  detectCurrency,
  fetchOhlcv,
  validateSymbol,
} from "@/lib/marketData";
import { generateRecommendation } from "@/lib/recommendation";
import { getCryptoRegime, getEquityRegime } from "@/lib/regime";
import { getBenchmarkSymbol, parseHorizon, parseRegimeMode } from "@/lib/symbols";
import {
  DEFAULT_WATCHLIST,
  type RegimeSummary,
  type WatchlistApiResponse,
  type WatchlistItemSummary,
} from "@/lib/types";

export const dynamic = "force-dynamic";

const MAX_WATCHLIST_SYMBOLS = 15;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = request.nextUrl;
  const rawSymbols = searchParams.get("symbols");
  const rawHorizon = searchParams.get("horizon");

  const horizon = parseHorizon(rawHorizon);
  if (!horizon) {
    return NextResponse.json(
      {
        error:
          "Parameter 'horizon' tidak valid. Gunakan 'short_term' atau 'long_term'.",
      },
      { status: 400 }
    );
  }

  const regimeMode = parseRegimeMode(searchParams.get("regimeMode"));
  if (!regimeMode) {
    return NextResponse.json(
      {
        error:
          "Parameter 'regimeMode' tidak valid. Gunakan 'adaptive' atau 'strict'.",
      },
      { status: 400 }
    );
  }

  const requestedRaw = rawSymbols
    ? rawSymbols
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : DEFAULT_WATCHLIST.map((item) => item.symbol);

  // Deduplicate case-insensitively while preserving order, capped at 15
  const seen = new Set<string>();
  const uniqueRaw: string[] = [];
  for (const s of requestedRaw) {
    const key = s.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueRaw.push(s);
    }
    if (uniqueRaw.length >= MAX_WATCHLIST_SYMBOLS) {
      break;
    }
  }

  if (uniqueRaw.length === 0) {
    const emptyBody: WatchlistApiResponse = {
      items: [],
      horizon,
      updatedAt: new Date().toISOString(),
    };
    return NextResponse.json(emptyBody, { status: 200 });
  }

  // Separate valid and invalid symbols upfront
  const entries = uniqueRaw.map((raw) => {
    try {
      const symbol = validateSymbol(raw);
      return { raw, symbol, valid: true as const };
    } catch (err) {
      return {
        raw,
        symbol: raw.trim().toUpperCase().slice(0, 20),
        valid: false as const,
        error: err instanceof Error ? err.message : "Format simbol tidak valid.",
      };
    }
  });

  const validEntries = entries.filter((e) => e.valid);
  const needsCryptoRegime = validEntries.some(
    (e) => detectCategory(e.symbol) === "crypto"
  );
  const needsEquityRegime = validEntries.some(
    (e) => detectCategory(e.symbol) !== "crypto"
  );

  // Fetch needed regimes + all symbol OHLCV in parallel
  const equityRegimePromise: Promise<RegimeSummary | null> = needsEquityRegime
    ? getEquityRegime()
    : Promise.resolve(null);
  const cryptoRegimePromise: Promise<RegimeSummary | null> = needsCryptoRegime
    ? getCryptoRegime()
    : Promise.resolve(null);

  const ohlcvSettledPromise = Promise.allSettled(
    entries.map((entry) =>
      entry.valid
        ? fetchOhlcv(entry.symbol, "5y")
        : Promise.reject(new Error(entry.error))
    )
  );

  const needsJkse = validEntries.some(
    (e) => detectCategory(e.symbol) === "idx_stock"
  );
  const needsSpy = validEntries.some((e) => {
    const cat = detectCategory(e.symbol);
    return cat === "us_stock" || cat === "commodity" || e.symbol === "BTC-USD";
  });
  const needsBtc = validEntries.some(
    (e) => detectCategory(e.symbol) === "crypto" && e.symbol !== "BTC-USD"
  );

  const [equityRegime, cryptoRegime, jkseCandles, spyCandles, btcCandles, settledResults] =
    await Promise.all([
      equityRegimePromise,
      cryptoRegimePromise,
      needsJkse ? fetchOhlcv("^JKSE", "5y").then((r) => r.candles, () => null) : Promise.resolve(null),
      needsSpy ? fetchOhlcv("SPY", "5y").then((r) => r.candles, () => null) : Promise.resolve(null),
      needsBtc ? fetchOhlcv("BTC-USD", "5y").then((r) => r.candles, () => null) : Promise.resolve(null),
      ohlcvSettledPromise,
    ]);

  const benchmarkMap: Record<string, typeof spyCandles> = {
    "^JKSE": jkseCandles,
    SPY: spyCandles,
    "BTC-USD": btcCandles,
  };

  const items: WatchlistItemSummary[] = entries.map((entry, idx) => {
    const settled = settledResults[idx];

    if (!entry.valid || settled.status === "rejected") {
      const fallbackSymbol = entry.symbol;
      const errMessage = !entry.valid
        ? entry.error
        : settled.status === "rejected" && settled.reason instanceof Error
          ? settled.reason.message
          : "Gagal memuat data simbol.";

      return {
        symbol: fallbackSymbol,
        name: fallbackSymbol,
        currency: detectCurrency(fallbackSymbol),
        category: detectCategory(fallbackSymbol),
        price: 0,
        changePct: 0,
        signal: "HOLD",
        signalLabelId: "TUNGGU",
        confidence: 0,
        error: errMessage,
      };
    }

    const { candles, meta } = settled.value;
    const regime =
      meta.category === "crypto"
        ? (cryptoRegime ?? equityRegime!)
        : (equityRegime ?? cryptoRegime!);
    const benchmarkSymbol = getBenchmarkSymbol(meta.category, entry.symbol);

    // Rule-based recommendation only (no LLM call / no backtest) for fast watchlist batch loading
    const rec = generateRecommendation(
      entry.symbol,
      meta,
      candles,
      horizon,
      regime,
      undefined,
      {
        regimeMode,
        benchmarkCandles: benchmarkMap[benchmarkSymbol] ?? null,
        benchmarkSymbol,
        includeBacktest: false,
      }
    );

    return {
      symbol: rec.symbol,
      name: rec.meta.name,
      currency: rec.meta.currency,
      category: rec.meta.category,
      price: rec.indicators.price,
      changePct: rec.indicators.changePct,
      signal: rec.signal,
      signalLabelId: rec.signalLabelId,
      confidence: rec.confidence,
    };
  });

  const body: WatchlistApiResponse = {
    items,
    horizon,
    updatedAt: new Date().toISOString(),
  };

  return NextResponse.json(body, { status: 200 });
}
