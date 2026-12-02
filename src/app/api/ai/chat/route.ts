import { NextRequest, NextResponse } from "next/server";
import { chatWithAi, InvalidChatRequestError } from "@/lib/aiNarrator";
import { parseSameOriginJson } from "@/lib/requestGuard";
import type {
  AiChatContext,
  AiChatMessage,
  AiChatResponse,
} from "@/lib/types";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status }
    );
  }

  const record = parsed.data;
  if (record.history !== undefined && !Array.isArray(record.history)) {
    return NextResponse.json(
      { error: "Field 'history' harus berupa array." },
      { status: 400 }
    );
  }

  const history: AiChatMessage[] = Array.isArray(record.history)
    ? (record.history as AiChatMessage[])
    : [];

  const context: AiChatContext | undefined =
    record.context &&
    typeof record.context === "object" &&
    !Array.isArray(record.context)
      ? (record.context as AiChatContext)
      : undefined;

  try {
    const response: AiChatResponse = await chatWithAi({
      message: record.message as string,
      history,
      context,
    });
    return NextResponse.json(response, { status: 200 });
  } catch (err) {
    if (err instanceof InvalidChatRequestError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message =
      err instanceof Error ? err.message : "Gagal memproses pertanyaan AI.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
