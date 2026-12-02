import { NextResponse } from "next/server";
import { SettingsValidationError } from "@/lib/aiSettings";
import { testMarketDataConnection } from "@/lib/marketData";
import { parseSameOriginJson } from "@/lib/requestGuard";
import type { MarketDataProvider } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request, {
    allowEmpty: true,
    invalidObjectError: "Payload tes Data Pasar harus berupa objek JSON.",
  });
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status }
    );
  }

  const body = parsed.data;

  try {
    const res = await testMarketDataConnection({
      marketDataProvider: body.marketDataProvider as
        | MarketDataProvider
        | undefined,
      marketDataApiKey:
        typeof body.marketDataApiKey === "string"
          ? body.marketDataApiKey
          : undefined,
      clearMarketDataApiKey: body.clearMarketDataApiKey === true,
    });
    return NextResponse.json(res, { status: 200 });
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: "Gagal menguji koneksi Data Pasar." },
      { status: 500 }
    );
  }
}
