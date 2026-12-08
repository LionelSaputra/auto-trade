import type { DexDatabase } from "./db";
import { computeModeDailyPnlSol, getLocalDayKey } from "./riskAndExit";
import type {
  DexClosedTrade,
  DexDashboardSnapshot,
  DexMode,
  DexWalletPublicStatus,
} from "./types";

export interface DexSnapshotRuntime {
  workerOnline: boolean;
  scannerRunning: boolean;
  positionMonitorActive: boolean;
  heliusWsConnected: boolean;
  solUsdPrice: number | null;
  walletStatus: DexWalletPublicStatus;
  nowMs: number;
}

/** Note marker written by boot recovery when a live buy may have landed without a tracked position. */
export const UNTRACKED_BUY_MARKER = "TANPA SL/TP";
const UNTRACKED_BUY_WINDOW_MS = 7 * 86_400_000;

/** Trades closed since local midnight (or strictly after a kill-switch reset today): shared by dashboard and kill switch. */
export function listTodayClosedTrades(
  db: DexDatabase,
  nowMs: number,
  mode?: DexMode,
  killSwitchResetAt?: string | null
): DexClosedTrade[] {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  if (killSwitchResetAt) {
    const resetMs = Date.parse(killSwitchResetAt);
    if (Number.isFinite(resetMs) && resetMs >= midnight.getTime()) {
      return db.listClosedTrades({ mode, afterIso: killSwitchResetAt });
    }
  }
  return db.listClosedTrades({ mode, sinceIso: midnight.toISOString() });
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
  const paperState = db.getModeState("paper", dayKey);
  const liveState = db.getModeState("live", dayKey);
  const dailyPnl = (mode: "paper" | "live", killSwitchResetAt?: string | null) =>
    computeModeDailyPnlSol({
      mode,
      dayKey,
      closedTradesToday: listTodayClosedTrades(
        db,
        runtime.nowMs,
        mode,
        killSwitchResetAt
      ),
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
      paper: paperState,
      live: liveState,
    },
    dailyPnl: {
      paper: dailyPnl("paper", paperState.killSwitchResetAt),
      live: dailyPnl("live", liveState.killSwitchResetAt),
    },
    walletStatus: runtime.walletStatus,
    positions,
    // Stale rows stay PENDING in the DB until the worker expires them.
    pendingApprovals: db
      .listPendingApprovals("PENDING")
      .filter((a) => Date.parse(a.expiresAt) > runtime.nowMs),
    // Approvals exist only for live buys, so every FAILED row is a live one.
    untrackedLiveBuys: db
      .listPendingApprovals("FAILED")
      .filter(
        (a) =>
          a.note?.includes(UNTRACKED_BUY_MARKER) &&
          a.resolvedAt !== null &&
          runtime.nowMs - Date.parse(a.resolvedAt) < UNTRACKED_BUY_WINDOW_MS
      ),
    recentScanEvents: db.listScanEvents(100),
    closedTrades,
    filterVersions: db.listFilterVersions(50),
    learningProposals: db.listLearningProposals(25),
    lessons: db.listLessons(false),
    updatedAt: new Date(runtime.nowMs).toISOString(),
  };
}
