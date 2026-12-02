import { NextResponse } from "next/server";
import { generateAiAnalystOpinion } from "@/lib/aiNarrator";
import {
  detectCategory,
  fetchAssetFundamentals,
  fetchAssetNews,
  fetchBenchmarkCandles,
  fetchOhlcv,
  InvalidSymbolError,
  MarketDataError,
  SymbolNotFoundError,
  validateSymbol,
} from "@/lib/marketData";
import { generateRecommendation } from "@/lib/recommendation";
import { getCryptoRegime, getEquityRegime } from "@/lib/regime";
import { parseSameOriginJson } from "@/lib/requestGuard";
import { parseHorizon, parseRegimeMode } from "@/lib/symbols";
import { parsePlaybookId } from "@/lib/tradingSkills";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status }
    );
  }

  const { symbol: rawSymbol, horizon: rawHorizon, regimeMode: rawRegimeMode, playbook: rawPlaybook } =
    parsed.data;

  let symbol: string;
  try {
    symbol = validateSymbol(typeof rawSymbol === "string" ? rawSymbol : "");
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Format simbol tidak valid.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const horizon = parseHorizon(
    typeof rawHorizon === "string" ? rawHorizon : null
  );
  if (!horizon) {
    return NextResponse.json(
      { error: "Parameter 'horizon' tidak valid." },
      { status: 400 }
    );
  }

  const regimeMode = parseRegimeMode(
    typeof rawRegimeMode === "string" ? rawRegimeMode : null
  );
  if (!regimeMode) {
    return NextResponse.json(
      { error: "Parameter 'regimeMode' tidak valid." },
      { status: 400 }
    );
  }

  const playbook = parsePlaybookId(rawPlaybook);
  if (!playbook) {
    return NextResponse.json(
      { error: "Parameter 'playbook' tidak valid." },
      { status: 400 }
    );
  }

  try {
    const category = detectCategory(symbol);
    const [ohlcv, regime, bench, rawFundamentals, news] = await Promise.all([
      fetchOhlcv(symbol, "5y"),
      category === "crypto" ? getCryptoRegime() : getEquityRegime(),
      fetchBenchmarkCandles(category, symbol, "5y"),
      fetchAssetFundamentals(symbol),
      fetchAssetNews(symbol),
    ]);

    const fundamentals =
      rawFundamentals.exchange || !ohlcv.meta.exchange
        ? rawFundamentals
        : {
            ...rawFundamentals,
            exchange: ohlcv.meta.exchange,
            available: true,
          };

    const quantRec = generateRecommendation(
      symbol,
      ohlcv.meta,
      ohlcv.candles,
      horizon,
      regime,
      fundamentals,
      {
        regimeMode,
        benchmarkCandles: bench.candles,
        benchmarkSymbol: bench.benchmarkSymbol,
        includeBacktest: true,
      }
    );

    const result = await generateAiAnalystOpinion({
      rec: quantRec,
      fundamentals,
      news,
      playbook,
    });

    return NextResponse.json(result, { status: 200 });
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
        : `Gagal membuat Opini AI Analis untuk ${symbol}.`;
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
