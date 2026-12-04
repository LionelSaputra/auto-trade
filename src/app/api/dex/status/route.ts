import { NextResponse } from "next/server";
import {
  buildOfflineSnapshot,
  DEX_NO_STORE,
} from "@/lib/dex/apiBridge";
import { DexDatabase } from "@/lib/dex/db";
import type { DexDashboardSnapshot } from "@/lib/dex/types";
import { callDexWorker } from "@/lib/dex/workerClient";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function isSnapshot(value: unknown): value is DexDashboardSnapshot {
  const snap = value as Partial<DexDashboardSnapshot> | null;
  return Boolean(snap && typeof snap.config === "object" && Array.isArray(snap.positions));
}

export async function GET(): Promise<NextResponse> {
  const res = await callDexWorker<DexDashboardSnapshot>("/snapshot", {
    timeoutMs: 5_000,
  });
  if (res.online && res.status === 200 && isSnapshot(res.data)) {
    return NextResponse.json(
      { workerOnline: true, snapshot: res.data, walletStatus: res.data.walletStatus },
      { headers: DEX_NO_STORE }
    );
  }

  // Worker offline: read-only view of the last persisted state.
  const db = new DexDatabase(undefined, { readonly: true });
  try {
    const snapshot = buildOfflineSnapshot(db);
    return NextResponse.json(
      {
        workerOnline: false,
        snapshot,
        walletStatus: snapshot.walletStatus,
        workerError: res.online
          ? `DEX Worker merespons HTTP ${res.status}.`
          : res.error,
      },
      { headers: DEX_NO_STORE }
    );
  } finally {
    db.close();
  }
}
