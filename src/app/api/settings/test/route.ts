import { NextResponse } from "next/server";
import { testAiConnection } from "@/lib/aiNarrator";
import { SettingsValidationError } from "@/lib/aiSettings";
import { parseSameOriginJson } from "@/lib/requestGuard";
import type { AiSettingsUpdateInput, AiTestConnectionResult } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request, {
    allowEmpty: true,
    invalidObjectError: "Payload tes koneksi AI harus berupa objek JSON.",
  });
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status }
    );
  }

  const override = parsed.empty
    ? undefined
    : (parsed.data as AiSettingsUpdateInput);

  try {
    const result: AiTestConnectionResult = await testAiConnection(override);
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: "Gagal menjalankan tes koneksi AI." },
      { status: 500 }
    );
  }
}
