import { NextResponse } from "next/server";
import { parseSameOriginJson } from "../requestGuard";
import { DexDatabase } from "./db";
import { buildDexSnapshotFromDb } from "./snapshot";
import { loadBurnerKeypairFromEnv } from "./solanaWallet";
import type { DexDashboardSnapshot, DexWalletPublicStatus } from "./types";
import { callDexWorker, readWorkerLock } from "./workerClient";

/** Server-only glue shared by /api/dex/* routes (worker online → forward, offline → SQLite). */

export const DEX_NO_STORE = { "Cache-Control": "no-store" } as const;

const SHORT_ACTION_TIMEOUT_MS = 20_000;
const LONG_ACTION_TIMEOUT_MS = 120_000;
const MAX_ID_LENGTH = 128;

export type DexOfflineHandlerResult = {
  status: number;
  body: { ok: boolean; error?: string } & Record<string, unknown>;
};
export type DexOfflineHandler = (
  db: DexDatabase,
  body: Record<string, unknown>
) => DexOfflineHandlerResult | Promise<DexOfflineHandlerResult>;

/** Burner wallet public status for the offline dashboard: public key only, never the secret. */
export function readOfflineWalletStatus(): DexWalletPublicStatus {
  const wallet = loadBurnerKeypairFromEnv();
  return {
    configured: wallet.configured,
    publicKey: wallet.publicKey,
    balanceSol: null,
    ...(wallet.error ? { error: wallet.error } : {}),
  };
}

export function buildOfflineSnapshot(db: DexDatabase): DexDashboardSnapshot {
  return buildDexSnapshotFromDb(db, {
    workerOnline: false,
    scannerRunning: false,
    positionMonitorActive: false,
    heliusWsConnected: false,
    solUsdPrice: null,
    walletStatus: readOfflineWalletStatus(),
    nowMs: Date.now(),
  });
}

export function readIdParam(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.trim() && value.length <= MAX_ID_LENGTH
    ? value.trim()
    : null;
}

export function badRequest(error: string): DexOfflineHandlerResult {
  return { status: 400, body: { ok: false, error } };
}

export function fromOpResult(
  res: { ok: true } | { ok: false; error: string },
  extra: Record<string, unknown> = {}
): DexOfflineHandlerResult {
  return res.ok
    ? { status: 200, body: { ok: true, ...extra } }
    : { status: 409, body: { ok: false, error: res.error } };
}

/**
 * POST handler for /api/dex/control and /api/dex/learning: same-origin JSON only,
 * forwarded to the worker; while NO worker holds the lock, the listed actions
 * run directly against SQLite, everything else answers 503.
 */
export async function handleDexActionRequest(
  request: Request,
  opts: {
    workerPath: "/control" | "/learning";
    longActions: ReadonlySet<string>;
    offlineHandlers: Readonly<Record<string, DexOfflineHandler>>;
  }
): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request, {
    invalidObjectError: "Payload aksi DEX harus berupa objek JSON.",
  });
  if (!parsed.ok) {
    return NextResponse.json(
      { ok: false, error: parsed.error },
      { status: parsed.status, headers: DEX_NO_STORE }
    );
  }
  const body = parsed.data;
  const action = body.action;
  if (typeof action !== "string" || !action.trim()) {
    return NextResponse.json(
      { ok: false, error: 'Parameter "action" wajib diisi.' },
      { status: 400, headers: DEX_NO_STORE }
    );
  }

  const res = await callDexWorker<Record<string, unknown>>(opts.workerPath, {
    method: "POST",
    body,
    timeoutMs: opts.longActions.has(action)
      ? LONG_ACTION_TIMEOUT_MS
      : SHORT_ACTION_TIMEOUT_MS,
  });
  if (res.online) {
    return NextResponse.json(
      { ...res.data, workerOnline: true },
      { status: res.status, headers: DEX_NO_STORE }
    );
  }

  const handler = Object.hasOwn(opts.offlineHandlers, action)
    ? opts.offlineHandlers[action]
    : undefined;
  // A live lock means the worker runs but did not answer: never write behind its back.
  if (!handler || readWorkerLock()) {
    return NextResponse.json(
      { ok: false, workerOnline: false, error: res.error },
      { status: 503, headers: DEX_NO_STORE }
    );
  }

  const db = new DexDatabase();
  try {
    const out = await handler(db, body);
    return NextResponse.json(
      { ...out.body, workerOnline: false, snapshot: buildOfflineSnapshot(db) },
      { status: out.status, headers: DEX_NO_STORE }
    );
  } catch (err) {
    console.error(
      `[dex-api] Aksi offline ${action} gagal: ${err instanceof Error ? err.message : String(err)}`
    );
    return NextResponse.json(
      { ok: false, workerOnline: false, error: "Gagal menjalankan aksi DEX secara offline." },
      { status: 500, headers: DEX_NO_STORE }
    );
  } finally {
    db.close();
  }
}
