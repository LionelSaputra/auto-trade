import { NextResponse } from "next/server";
import { fetchUsdIdrRate } from "@/lib/marketData";
import { getCryptoRegime, getEquityRegime } from "@/lib/regime";
import type { RegimeApiResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const [equity, crypto, fx] = await Promise.all([
      getEquityRegime(),
      getCryptoRegime(),
      fetchUsdIdrRate(),
    ]);

    const body: RegimeApiResponse = {
      equity,
      crypto,
      usdIdrRate: fx.rate,
      usdIdrFallback: fx.isFallback,
      updatedAt: new Date().toISOString(),
    };

    return NextResponse.json(body, { status: 200 });
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Gagal memuat status regime pasar saat ini.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
