import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DexDatabase } from "../src/lib/dex/db";
import { buildDexSnapshotFromDb, UNTRACKED_BUY_MARKER } from "../src/lib/dex/snapshot";
import type { DexPendingApproval } from "../src/lib/dex/types";

const DAY_MS = 86_400_000;

function addApproval(
  db: DexDatabase,
  id: string,
  status: DexPendingApproval["status"],
  note: string
): void {
  db.createPendingApproval({
    id,
    mint: `Mint${id}`,
    symbol: id.toUpperCase(),
    name: id,
    pairAddress: `Pair${id}`,
    tradeSizeSol: 0.05,
    quote: {} as DexPendingApproval["quote"],
    metrics: {} as DexPendingApproval["metrics"],
    safety: {} as DexPendingApproval["safety"],
    llm: null,
    status: "APPROVING",
    note: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  db.resolvePendingApproval(id, status, note);
}

function untrackedIds(db: DexDatabase, nowMs: number): string[] {
  return buildDexSnapshotFromDb(db, {
    workerOnline: false,
    scannerRunning: false,
    positionMonitorActive: false,
    heliusWsConnected: false,
    solUsdPrice: null,
    walletStatus: { configured: false, publicKey: null, balanceSol: null },
    nowMs,
  }).untrackedLiveBuys.map((a) => a.id);
}

describe("snapshot untrackedLiveBuys", () => {
  it("lists only FAILED approvals carrying the TANPA SL/TP marker, resolved in the last 7 days", () => {
    const db = new DexDatabase(":memory:");
    try {
      addApproval(db, "landed", "FAILED", `Beli Live X terkonfirmasi: token ada di burner wallet ${UNTRACKED_BUY_MARKER}. Jual manual.`);
      addApproval(db, "onchainfail", "FAILED", "Transaksi beli gagal on-chain (tx: sig).");
      addApproval(db, "notsent", "FAILED", "Worker berhenti sebelum transaksi beli dikirim.");
      addApproval(db, "rejected", "REJECTED", `catatan ${UNTRACKED_BUY_MARKER}`);
      addApproval(db, "approved", "APPROVED", `catatan ${UNTRACKED_BUY_MARKER}`);

      assert.deepEqual(untrackedIds(db, Date.now()), ["landed"]);
      assert.deepEqual(untrackedIds(db, Date.now() + 6 * DAY_MS), ["landed"]);
      assert.deepEqual(untrackedIds(db, Date.now() + 8 * DAY_MS), []);
      assert.equal(UNTRACKED_BUY_MARKER, "TANPA SL/TP");
    } finally {
      db.close();
    }
  });
});
