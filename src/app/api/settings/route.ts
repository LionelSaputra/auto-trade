import { NextResponse } from "next/server";
import {
  getPublicAiSettings,
  saveAiSettings,
  saveDexSettings,
  SettingsValidationError,
} from "@/lib/aiSettings";
import type { DexSettingsUpdateInput } from "@/lib/dex/types";
import { parseSameOriginJson } from "@/lib/requestGuard";
import type { AiSettingsPublic, AiSettingsUpdateInput } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET(): Promise<NextResponse> {
  const settings: AiSettingsPublic = getPublicAiSettings();
  return NextResponse.json(settings, { status: 200, headers: NO_STORE });
}

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request, {
    invalidObjectError: "Payload pengaturan AI harus berupa objek JSON.",
  });
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status, headers: NO_STORE }
    );
  }

  try {
    // DEX-tab save: touch only the dex block so env-derived AI values are never persisted.
    const keys = Object.keys(parsed.data);
    if (keys.length === 1 && keys[0] === "dex") {
      saveDexSettings(parsed.data.dex as DexSettingsUpdateInput);
      return NextResponse.json(getPublicAiSettings(), { status: 200, headers: NO_STORE });
    }
    const saved: AiSettingsPublic = saveAiSettings(
      parsed.data as AiSettingsUpdateInput
    );
    return NextResponse.json(saved, { status: 200, headers: NO_STORE });
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400, headers: NO_STORE });
    }
    return NextResponse.json(
      { error: "Gagal menyimpan pengaturan AI lokal." },
      { status: 500, headers: NO_STORE }
    );
  }
}
