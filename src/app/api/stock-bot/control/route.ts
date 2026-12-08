import { NextResponse } from "next/server";
import { parseSameOriginJson } from "@/lib/requestGuard";
import { StockDatabase, parseStockBotConfigPatch } from "@/lib/stockBot/db";
import type { StockBotSnapshot } from "@/lib/stockBot/types";
import {
  callStockWorker,
  readStockWorkerLock,
} from "@/lib/stockBot/workerClient";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const LONG_ACTIONS = new Set([
  "start",
  "stop",
  "scan_now",
  "close_all",
  "close_position",
]);

const VALID_ACTIONS = new Set([
  "start",
  "stop",
  "scan_now",
  "close_all",
  "close_position",
  "update_config",
  "reset",
]);

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status, headers: NO_STORE }
    );
  }

  const body = parsed.data;
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (!VALID_ACTIONS.has(action)) {
    return NextResponse.json(
      { error: `Aksi kontrol tidak valid: "${action}".` },
      { status: 400, headers: NO_STORE }
    );
  }

  const timeoutMs = LONG_ACTIONS.has(action) ? 120_000 : 15_000;
  const workerRes = await callStockWorker<
    { ok?: boolean; error?: string; snapshot?: StockBotSnapshot } & Record<
      string,
      unknown
    >
  >("/control", {
    method: "POST",
    body,
    timeoutMs,
  });

  if (workerRes.online) {
    return NextResponse.json(workerRes.data, {
      status: workerRes.status,
      headers: NO_STORE,
    });
  }

  // Allow safe offline config update / reset only when no live worker lock exists.
  if (
    (action === "update_config" || action === "reset") &&
    readStockWorkerLock() === null
  ) {
    const db = new StockDatabase();
    try {
      if (action === "update_config") {
        const cfgParsed = parseStockBotConfigPatch(body.config);
        if (!cfgParsed.ok) {
          return NextResponse.json(
            { ok: false, error: cfgParsed.error },
            { status: 400, headers: NO_STORE }
          );
        }
        db.updateConfig(cfgParsed.patch);
      } else {
        db.resetRun();
      }
      const snapshot = db.buildSnapshot({
        workerOnline: false,
        workerPid: null,
        workerUptimeSec: 0,
      });
      return NextResponse.json(
        { ok: true, offline: true, snapshot },
        { status: 200, headers: NO_STORE }
      );
    } finally {
      db.close();
    }
  }

  return NextResponse.json(
    {
      ok: false,
      error:
        workerRes.error ||
        "Stock Worker sedang offline. Jalankan `npm run dev:dex`, `npm run dev:stock`, atau `npm run stock:worker`.",
    },
    { status: 503, headers: NO_STORE }
  );
}
