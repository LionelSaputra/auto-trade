import type { DexDatabase } from "./db";
import { computeModeDailyPnlSol, getLocalDayKey } from "./riskAndExit";
import type { DexDashboardSnapshot, DexWalletPublicStatus } from "./types";

export interface DexSnapshotRuntime {
  workerOnline: boolean;
  scannerRunning: boolean;
  positionMonitorActive: boolean;
  heliusWsConnected: boolean;
  solUsdPrice: number | null;
  walletStatus: DexWalletPublicStatus;
  nowMs: number;
}

/**
 * Dashboard snapshot from the SQLite state. Used by the live worker and by
 * /api/dex/status (read-only DB) while the worker is offline. Never contains secrets.
 */
export function buildDexSnapshotFromDb(
  db: DexDatabase,
  runtime: DexSnapshotRuntime
): DexDashboardSnapshot {
  const dayKey = getLocalDayKey(new Date(runtime.nowMs));
  const positions = db.listPositions();
  const closedTrades = db.listClosedTrades({ limit: 200 });
  const dailyPnl = (mode: "paper" | "live") =>
    computeModeDailyPnlSol({
      mode,
      dayKey,
      closedTradesToday: closedTrades,
      openAndParkedPositions: positions,
    });

  return {
    workerOnline: runtime.workerOnline,
    scannerRunning: runtime.scannerRunning,
    positionMonitorActive: runtime.positionMonitorActive,
    heliusWsConnected: runtime.heliusWsConnected,
    solUsdPrice: runtime.solUsdPrice,
    config: db.getConfig(),
    modeStates: {
      paper: db.getModeState("paper", dayKey),
      live: db.getModeState("live", dayKey),
    },
    dailyPnl: { paper: dailyPnl("paper"), live: dailyPnl("live") },
    walletStatus: runtime.walletStatus,
    positions,
    // Stale rows stay PENDING in the DB until the worker expires them.
    pendingApprovals: db
      .listPendingApprovals("PENDING")
      .filter((a) => Date.parse(a.expiresAt) > runtime.nowMs),
    recentScanEvents: db.listScanEvents(100),
    closedTrades,
    filterVersions: db.listFilterVersions(50),
    learningProposals: db.listLearningProposals(25),
    lessons: db.listLessons(false),
    updatedAt: new Date(runtime.nowMs).toISOString(),
  };
}
