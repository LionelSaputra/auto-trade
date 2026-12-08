import { NextResponse } from "next/server";
import { StockDatabase } from "@/lib/stockBot/db";
import type { StockBotSnapshot } from "@/lib/stockBot/types";
import { callStockWorker } from "@/lib/stockBot/workerClient";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

function isSnapshot(value: unknown): value is StockBotSnapshot {
  const snap = value as Partial<StockBotSnapshot> | null;
  return Boolean(
    snap &&
      typeof snap.config === "object" &&
      typeof snap.run === "object" &&
      Array.isArray(snap.positions)
  );
}

export async function GET(): Promise<NextResponse> {
  const res = await callStockWorker<StockBotSnapshot>("/snapshot", {
    timeoutMs: 5_000,
  });
  if (res.online && res.status === 200 && isSnapshot(res.data)) {
    return NextResponse.json(
      { workerOnline: true, snapshot: res.data },
      { headers: NO_STORE }
    );
  }

  const db = new StockDatabase(undefined, { readonly: true });
  try {
    const snapshot = db.buildSnapshot({
      workerOnline: false,
      workerPid: null,
      workerUptimeSec: 0,
    });
    return NextResponse.json(
      {
        workerOnline: false,
        snapshot,
        workerError: res.online
          ? `Stock Worker merespons HTTP ${res.status}.`
          : res.error,
      },
      { headers: NO_STORE }
    );
  } finally {
    db.close();
  }
}
