import { NextRequest, NextResponse } from "next/server";
import {
  detectCategory,
  fetchAssetFundamentals,
  fetchAssetNews,
  fetchBenchmarkCandles,
  fetchChartCandles,
  fetchOhlcv,
  InvalidSymbolError,
  MarketDataError,
  SymbolNotFoundError,
  validateSymbol,
} from "@/lib/marketData";
import { generateRecommendation } from "@/lib/recommendation";
import { getCryptoRegime, getEquityRegime } from "@/lib/regime";
import { parseHorizon, parseRegimeMode, parseTimeframe } from "@/lib/symbols";
import type { AnalyzeApiResponse, AssetFundamentals } from "@/lib/types";

export const dynamic = "force-dynamic";

const CHART_CANDLE_LIMIT = 260;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = request.nextUrl;
  const rawSymbol = searchParams.get("symbol");
  const rawHorizon = searchParams.get("horizon");
  const rawTimeframe = searchParams.get("timeframe");
  const candlesOnly = searchParams.get("candlesOnly") === "1";

  if (!rawSymbol || !rawSymbol.trim()) {
    return NextResponse.json(
      {
        error:
          "Parameter 'symbol' wajib diisi (contoh: BBCA.JK, NVDA, BTC-USD, GC=F).",
      },
      { status: 400 }
    );
  }

  const timeframe = parseTimeframe(rawTimeframe);
  if (!timeframe) {
    return NextResponse.json(
      {
        error:
          "Parameter 'timeframe' tidak valid. Gunakan '1h', '4h', '1d', atau '1wk'.",
      },
      { status: 400 }
    );
  }

  let symbol: string;
  try {
    symbol = validateSymbol(rawSymbol);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Format simbol tidak valid.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const horizon = candlesOnly ? null : parseHorizon(rawHorizon);
  if (!candlesOnly && !horizon) {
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

  try {
    if (candlesOnly) {
      const chart = await fetchChartCandles(symbol, timeframe);
      return NextResponse.json(
        {
          candles: chart.candles.slice(-CHART_CANDLE_LIMIT),
          timeframe,
        },
        { status: 200 }
      );
    }

    const activeHorizon = horizon!;
    const category = detectCategory(symbol);
    const [ohlcv, regime, bench, chartResult, rawFundamentals, news] =
      await Promise.all([
        fetchOhlcv(symbol, "5y"),
        category === "crypto" ? getCryptoRegime() : getEquityRegime(),
        fetchBenchmarkCandles(category, symbol, "5y"),
        timeframe === "1d"
          ? Promise.resolve(null)
          : fetchChartCandles(symbol, timeframe),
        fetchAssetFundamentals(symbol),
        fetchAssetNews(symbol),
      ]);

    const fundamentals: AssetFundamentals =
      rawFundamentals.exchange || !ohlcv.meta.exchange
        ? rawFundamentals
        : {
            ...rawFundamentals,
            exchange: ohlcv.meta.exchange,
            available: true,
          };

    const recommendation = generateRecommendation(
      symbol,
      ohlcv.meta,
      ohlcv.candles,
      activeHorizon,
      regime,
      fundamentals,
      {
        regimeMode,
        benchmarkCandles: bench.candles,
        benchmarkSymbol: bench.benchmarkSymbol,
        includeBacktest: true,
      }
    );

    const candles = (
      chartResult ? chartResult.candles : ohlcv.candles
    ).slice(-CHART_CANDLE_LIMIT);

    const responseBody: AnalyzeApiResponse = {
      recommendation,
      candles,
      timeframe,
      fundamentals,
      news,
    };

    return NextResponse.json(responseBody, { status: 200 });
  } catch (err) {
    if (err instanceof InvalidSymbolError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof SymbolNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof MarketDataError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }

    const message =
      err instanceof Error
        ? err.message
        : `Gagal menganalisis simbol ${symbol}.`;
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
