import { NextResponse } from "next/server";
import {
  getPublicAiSettings,
  saveAiSettings,
  SettingsValidationError,
} from "@/lib/aiSettings";
import { parseSameOriginJson } from "@/lib/requestGuard";
import type { AiSettingsPublic, AiSettingsUpdateInput } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  const settings: AiSettingsPublic = getPublicAiSettings();
  return NextResponse.json(settings, { status: 200 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request, {
    invalidObjectError: "Payload pengaturan AI harus berupa objek JSON.",
  });
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status }
    );
  }

  try {
    const saved: AiSettingsPublic = saveAiSettings(
      parsed.data as AiSettingsUpdateInput
    );
    return NextResponse.json(saved, { status: 200 });
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: "Gagal menyimpan pengaturan AI lokal." },
      { status: 500 }
    );
  }
}
