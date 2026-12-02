import { NextRequest, NextResponse } from "next/server";
import {
  detectCategory,
  detectCurrency,
  fetchAssetFundamentals,
  fetchOhlcv,
} from "@/lib/marketData";
import { generateRecommendation } from "@/lib/recommendation";
import { getCryptoRegime, getEquityRegime } from "@/lib/regime";
import { getBenchmarkSymbol, parseHorizon, parseRegimeMode } from "@/lib/symbols";
import {
  SCREENER_UNIVERSES,
  type ScreenerApiResponse,
  type ScreenerItem,
  type ScreenerUniverseId,
  type Signal,
} from "@/lib/types";

export const dynamic = "force-dynamic";

const SIGNAL_RANK: Record<Signal, number> = {
  BUY: 0,
  HOLD: 1,
  AVOID: 2,
};

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        try {
          const value = await fn(items[idx], idx);
          results[idx] = { status: "fulfilled", value };
        } catch (reason) {
          results[idx] = { status: "rejected", reason };
        }
      }
    })
  );
  return results;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = request.nextUrl;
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

  const rawUniverse = searchParams.get("universe")?.trim() || "featured";
  if (!Object.hasOwn(SCREENER_UNIVERSES, rawUniverse)) {
    return NextResponse.json(
      {
        error:
          "Parameter 'universe' tidak valid. Gunakan 'featured', 'idx_lq45', 'us_leaders', atau 'crypto_macro'.",
      },
      { status: 400 }
    );
  }
  const universe = rawUniverse as ScreenerUniverseId;
  const targetAssets = SCREENER_UNIVERSES[universe].assets;

  try {
    const [
      equityRegime,
      cryptoRegime,
      jkseRes,
      spyRes,
      btcRes,
      settledResults,
      settledFundamentals,
    ] = await Promise.all([
      getEquityRegime(),
      getCryptoRegime(),
      fetchOhlcv("^JKSE", "5y").then((r) => r.candles, () => null),
      fetchOhlcv("SPY", "5y").then((r) => r.candles, () => null),
      fetchOhlcv("BTC-USD", "5y").then((r) => r.candles, () => null),
      Promise.allSettled(
        targetAssets.map((asset) => fetchOhlcv(asset.symbol, "5y"))
      ),
      horizon === "long_term"
        ? mapWithConcurrency(targetAssets, 4, (asset) => {
            const cat = asset.category ?? detectCategory(asset.symbol);
            return cat === "idx_stock" || cat === "us_stock"
              ? fetchAssetFundamentals(asset.symbol)
              : Promise.resolve(undefined);
          })
        : Promise.resolve(null),
    ]);

    const benchmarkMap: Record<string, typeof spyRes> = {
      "^JKSE": jkseRes,
      SPY: spyRes,
      "BTC-USD": btcRes,
    };

    const items: ScreenerItem[] = targetAssets.map((asset, idx) => {
      const settled = settledResults[idx];

      if (settled.status === "rejected") {
        const errMessage =
          settled.reason instanceof Error
            ? settled.reason.message
            : "Gagal memuat data pasar.";
        return {
          symbol: asset.symbol,
          name: asset.name,
          currency: detectCurrency(asset.symbol),
          category: asset.category ?? detectCategory(asset.symbol),
          price: 0,
          changePct: 0,
          signal: "HOLD",
          signalLabelId: "TUNGGU",
          score: 0,
          confidence: 0,
          riskLevel: "HIGH",
          rsi14: null,
          change10dPct: null,
          regimeDowngraded: false,
          summary: errMessage,
          error: errMessage,
        };
      }

      const { candles, meta } = settled.value;
      const regime =
        meta.category === "crypto" ? cryptoRegime : equityRegime;
      const benchmarkSymbol = getBenchmarkSymbol(meta.category, asset.symbol);
      const fundSettled = settledFundamentals ? settledFundamentals[idx] : null;
      const fundamentals =
        fundSettled && fundSettled.status === "fulfilled"
          ? fundSettled.value
          : undefined;

      // Strictly rule-based recommendation (no LLM call / no heavy backtest) so scan stays fast
      const rec = generateRecommendation(
        asset.symbol,
        meta,
        candles,
        horizon,
        regime,
        fundamentals,
        {
          regimeMode,
          benchmarkCandles: benchmarkMap[benchmarkSymbol] ?? null,
          benchmarkSymbol,
          includeBacktest: false,
        }
      );

      const vcpSig = rec.skillSignals?.find((s) => s.skillId === "vcp-screener");

      return {
        symbol: rec.symbol,
        name: rec.meta.name,
        currency: rec.meta.currency,
        category: rec.meta.category,
        price: rec.indicators.price,
        changePct: rec.indicators.changePct,
        signal: rec.signal,
        signalLabelId: rec.signalLabelId,
        score: rec.score,
        confidence: rec.confidence,
        riskLevel: rec.riskLevel,
        rsi14: rec.indicators.rsi14,
        change10dPct: rec.indicators.momentum10dPct,
        regimeDowngraded: rec.regimeDowngraded,
        summary: rec.summary,
        setupLabel: rec.setupLabel,
        relativeStrength20dPct: rec.indicators.relativeStrength20dPct ?? null,
        buyStyle: rec.buyStyle,
        vcpStatus: vcpSig?.status ?? "NA",
      };
    });

    items.sort((a, b) => {
      const aErr = a.error ? 1 : 0;
      const bErr = b.error ? 1 : 0;
      if (aErr !== bErr) return aErr - bErr;

      const sigDiff = SIGNAL_RANK[a.signal] - SIGNAL_RANK[b.signal];
      if (sigDiff !== 0) return sigDiff;

      const aScore = a.score ?? a.confidence;
      const bScore = b.score ?? b.confidence;
      if (bScore !== aScore) {
        return bScore - aScore;
      }

      return b.changePct - a.changePct;
    });

    const responseBody: ScreenerApiResponse = {
      items,
      horizon,
      regimeMode,
      universe,
      equityRegime,
      cryptoRegime,
      updatedAt: new Date().toISOString(),
    };

    return NextResponse.json(responseBody, { status: 200 });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Gagal menjalankan screener pasar.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
