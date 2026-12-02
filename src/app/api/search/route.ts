import { NextRequest, NextResponse } from "next/server";
import { searchTickers } from "@/lib/marketData";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const q = request.nextUrl.searchParams.get("q") ?? "";
  if (q.trim().length < 1) {
    return NextResponse.json({ results: [] }, { status: 200 });
  }

  const results = await searchTickers(q);
  return NextResponse.json({ results }, { status: 200 });
}
