import { NextResponse } from "next/server";
import { getLlmStatus } from "@/lib/aiNarrator";
import type { LlmStatusResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  const status: LlmStatusResponse = getLlmStatus();
  return NextResponse.json(status, { status: 200 });
}
