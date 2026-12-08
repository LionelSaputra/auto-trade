import type {
  DexClosedTrade,
  DexExitConfig,
  DexMode,
  DexModeDailyPnl,
  DexModeState,
  DexPosition,
  DexRiskConfig,
} from "./types";

const UNSIGNED_INT_RE = /^\d+$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const RATIO_SCALE = 1_000_000_000_000n;
const DRIFT_PCT_SCALE = 1_000_000n;

export interface ComputeModeDailyPnlInput {
  mode: DexMode;
  dayKey: string;
  closedTradesToday: DexClosedTrade[];
  openAndParkedPositions: DexPosition[];
}

export interface EvaluateKillSwitchInput {
  mode: DexMode;
  state: DexModeState;
  risk: DexRiskConfig;
  totalDailyPnlSol: number;
}

export interface KillSwitchEvaluation {
  triggered: boolean;
  reason: string | null;
}

export interface EvaluatePreEntryRiskInput {
  mode: DexMode;
  mint: string;
  state: DexModeState;
  risk: DexRiskConfig;
  modePositions: DexPosition[];
  lastTradedAtIso: string | null;
  availableSol: number;
  nowMs?: number;
}

export interface PreEntryRiskEvaluation {
  allowed: boolean;
  reason?: string;
}

export interface EvaluatePositionExitInput {
  position: DexPosition;
  currentValueSol: number;
  exitConfig: DexExitConfig;
  nowMs?: number;
}

export interface PositionExitEvaluation {
  action: "HOLD" | "PARTIAL_TP1" | "SELL_ALL";
  reason?: string;
  sellAmountRaw?: string;
  unrealizedPnlPct: number;
  updatedPeakPnlPct: number;
  updatedLowestPnlPct: number;
  nextStopLossPct: number;
  nextTp1Hit: boolean;
  nextTrailingActive: boolean;
}

function parseStrictNonNegativeBigInt(raw: string): bigint | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!UNSIGNED_INT_RE.test(trimmed)) {
    return null;
  }
  return BigInt(trimmed);
}

function parseStrictPositiveBigInt(raw: string): bigint | null {
  const parsed = parseStrictNonNegativeBigInt(raw);
  if (parsed === null || parsed <= 0n) {
    return null;
  }
  return parsed;
}

function cleanFloat(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const abs = Math.abs(value);
  if (abs >= 1e9) {
    return Object.is(value, -0) ? 0 : value;
  }
  let factor = 1e12;
  if (abs >= 1e6) {
    factor = 1e6;
  } else if (abs >= 1e3) {
    factor = 1e9;
  }
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function extractLocalDayKey(isoOrDayKey: string): string | null {
  if (typeof isoOrDayKey !== "string") {
    return null;
  }
  const trimmed = isoOrDayKey.trim();
  if (DAY_KEY_RE.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return getLocalDayKey(parsed);
}

/**
 * Returns YYYY-MM-DD in the local PC timezone (never UTC-truncated).
 */
export function getLocalDayKey(now: Date = new Date()): string {
  const safeDate = Number.isNaN(now.getTime()) ? new Date() : now;
  const year = String(safeDate.getFullYear()).padStart(4, "0");
  const month = String(safeDate.getMonth() + 1).padStart(2, "0");
  const day = String(safeDate.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Computes the proportional SOL cost basis for the remaining SPL tokens of a position
 * using BigInt scaled ratios so partial TP1 exits do not distort remaining PnL.
 */
export function computeRemainingEntrySol(
  position: Pick<
    DexPosition,
    "entrySol" | "initialTokenAmount" | "remainingTokenAmount"
  >
): number {
  if (!Number.isFinite(position.entrySol) || position.entrySol <= 0) {
    return 0;
  }

  const remaining = parseStrictNonNegativeBigInt(position.remainingTokenAmount);
  if (remaining === null || remaining === 0n) {
    return 0;
  }

  const initial = parseStrictNonNegativeBigInt(position.initialTokenAmount);
  if (initial === null || initial === 0n) {
    return cleanFloat(position.entrySol);
  }

  if (remaining === initial) {
    return cleanFloat(position.entrySol);
  }

  const scaledRatio = (remaining * RATIO_SCALE + initial / 2n) / initial;
  const ratio = Number(scaledRatio) / Number(RATIO_SCALE);
  return cleanFloat(position.entrySol * ratio);
}

/**
 * Computes strictly mode-isolated daily realized + unrealized PnL in SOL.
 * Parked UNSELLABLE / EXIT_FAILED positions are conservatively valued as -100%
 * unrealized loss on their remaining proportional SOL cost basis.
 */
export function computeModeDailyPnlSol(
  input: ComputeModeDailyPnlInput
): DexModeDailyPnl {
  let realizedSol = 0;
  for (const trade of input.closedTradesToday) {
    if (trade.mode !== input.mode) {
      continue;
    }
    if (extractLocalDayKey(trade.closedAt) !== input.dayKey) {
      continue;
    }
    if (Number.isFinite(trade.realizedPnlSol)) {
      realizedSol += trade.realizedPnlSol;
    }
  }

  let unrealizedSol = 0;
  for (const pos of input.openAndParkedPositions) {
    if (pos.mode !== input.mode) {
      continue;
    }
    const remainingEntrySol = computeRemainingEntrySol(pos);
    if (pos.status === "UNSELLABLE" || pos.status === "EXIT_FAILED") {
      unrealizedSol -= remainingEntrySol;
      continue;
    }
    const currentValueSol = Number.isFinite(pos.currentValueSol)
      ? Math.max(0, pos.currentValueSol)
      : 0;
    unrealizedSol += currentValueSol - remainingEntrySol;
  }

  const cleanRealized = cleanFloat(realizedSol);
  const cleanUnrealized = cleanFloat(unrealizedSol);
  return {
    realizedSol: cleanRealized,
    unrealizedSol: cleanUnrealized,
    totalDailyPnlSol: cleanFloat(cleanRealized + cleanUnrealized),
  };
}

/**
 * Evaluates whether the mode-specific Daily Loss or Consecutive Loss Kill-Switch should trip.
 */
export function evaluateKillSwitch(
  input: EvaluateKillSwitchInput
): KillSwitchEvaluation {
  const { mode, state, risk, totalDailyPnlSol } = input;

  if (state.killSwitchActive) {
    return {
      triggered: true,
      reason:
        state.killSwitchReason && state.killSwitchReason.trim().length > 0
          ? state.killSwitchReason
          : `Kill-Switch mode ${mode.toUpperCase()} sedang aktif`,
    };
  }

  if (!Number.isFinite(totalDailyPnlSol)) {
    return {
      triggered: true,
      reason: `Data PnL harian mode ${mode.toUpperCase()} tidak valid`,
    };
  }

  if (mode === "paper") {
    if (
      risk.paperMaxDailyLossPct > 0 &&
      Number.isFinite(state.startOfDayEquitySol) &&
      state.startOfDayEquitySol > 0
    ) {
      const dailyPnlPct = cleanFloat(
        (totalDailyPnlSol / state.startOfDayEquitySol) * 100
      );
      if (dailyPnlPct <= -risk.paperMaxDailyLossPct) {
        return {
          triggered: true,
          reason: `Batas rugi harian Paper tercapai (${dailyPnlPct.toFixed(2)}% <= -${risk.paperMaxDailyLossPct}%)`,
        };
      }
    }
  } else {
    if (
      risk.liveMaxDailyLossSol > 0 &&
      cleanFloat(totalDailyPnlSol) <= -risk.liveMaxDailyLossSol
    ) {
      return {
        triggered: true,
        reason: `Batas rugi harian Live tercapai (${totalDailyPnlSol.toFixed(4)} SOL <= -${risk.liveMaxDailyLossSol.toFixed(4)} SOL)`,
      };
    }
  }

  if (
    risk.maxConsecutiveLosses > 0 &&
    state.consecutiveLosses >= risk.maxConsecutiveLosses
  ) {
    return {
      triggered: true,
      reason: `Batas kalah beruntun tercapai (${state.consecutiveLosses}/${risk.maxConsecutiveLosses} trade rugi berturut-turut)`,
    };
  }

  return { triggered: false, reason: null };
}

/**
 * Evaluates all pre-entry risk guardrails strictly isolated to the target mode.
 * Parked UNSELLABLE / EXIT_FAILED positions continue occupying slots until written off.
 */
export function evaluatePreEntryRisk(
  input: EvaluatePreEntryRiskInput
): PreEntryRiskEvaluation {
  const { mode, state, risk, lastTradedAtIso, availableSol } = input;
  const normalizedMint = input.mint.trim();

  if (!normalizedMint) {
    return { allowed: false, reason: "Alamat mint token tidak valid" };
  }

  if (state.killSwitchActive) {
    const detail =
      state.killSwitchReason && state.killSwitchReason.trim().length > 0
        ? state.killSwitchReason
        : "batas risiko harian tercapai";
    return {
      allowed: false,
      reason: `Kill-Switch aktif (${mode.toUpperCase()}): ${detail}`,
    };
  }

  const activePositionsForMode = input.modePositions.filter(
    (pos) => pos.mode === mode
  );

  if (activePositionsForMode.length >= risk.maxConcurrentPositions) {
    const parkedCount = activePositionsForMode.filter(
      (pos) => pos.status === "UNSELLABLE" || pos.status === "EXIT_FAILED"
    ).length;
    const parkedNote =
      parkedCount > 0
        ? ` (termasuk ${parkedCount} posisi parked UNSELLABLE/EXIT_FAILED)`
        : "";
    return {
      allowed: false,
      reason: `Slot posisi ${mode.toUpperCase()} penuh (${activePositionsForMode.length}/${risk.maxConcurrentPositions})${parkedNote}`,
    };
  }

  if (activePositionsForMode.some((pos) => pos.mint.trim() === normalizedMint)) {
    return {
      allowed: false,
      reason: `Posisi untuk mint ini sudah terbuka/parked di mode ${mode.toUpperCase()}`,
    };
  }

  if (lastTradedAtIso && risk.tokenCooldownMinutes > 0) {
    const lastMs = Date.parse(lastTradedAtIso);
    if (Number.isFinite(lastMs)) {
      const nowMs = input.nowMs ?? Date.now();
      const elapsedMinutes = (nowMs - lastMs) / 60_000;
      if (elapsedMinutes < risk.tokenCooldownMinutes) {
        const remainingMinutes = Math.max(
          1,
          Math.ceil(risk.tokenCooldownMinutes - elapsedMinutes)
        );
        return {
          allowed: false,
          reason: `Token masih dalam masa cooldown (${remainingMinutes} menit tersisa dari ${risk.tokenCooldownMinutes} menit)`,
        };
      }
    }
  }

  if (!Number.isFinite(availableSol) || availableSol < 0) {
    return {
      allowed: false,
      reason: `Saldo SOL mode ${mode.toUpperCase()} tidak valid`,
    };
  }

  if (mode === "live") {
    if (!Number.isFinite(risk.liveTradeSizeSol) || risk.liveTradeSizeSol <= 0) {
      return {
        allowed: false,
        reason: "Ukuran trade SOL Live harus lebih besar dari 0",
      };
    }
    if (
      !Number.isFinite(risk.liveGasReserveSol) ||
      risk.liveGasReserveSol < 0
    ) {
      return {
        allowed: false,
        reason: "Cadangan gas SOL Live tidak valid",
      };
    }
    const gasReserve = risk.liveGasReserveSol;
    const requiredSol = cleanFloat(risk.liveTradeSizeSol + gasReserve);
    if (cleanFloat(availableSol) < requiredSol) {
      return {
        allowed: false,
        reason: `Saldo SOL Live tidak cukup (${availableSol.toFixed(4)} SOL < butuh ${requiredSol.toFixed(4)} SOL termasuk cadangan gas ${gasReserve.toFixed(4)} SOL)`,
      };
    }
  } else {
    if (
      !Number.isFinite(risk.paperTradeSizeSol) ||
      risk.paperTradeSizeSol <= 0
    ) {
      return {
        allowed: false,
        reason: "Ukuran trade SOL Paper harus lebih besar dari 0",
      };
    }
    const requiredSol = cleanFloat(risk.paperTradeSizeSol);
    if (cleanFloat(availableSol) < requiredSol) {
      return {
        allowed: false,
        reason: `Saldo SOL Paper tidak cukup (${availableSol.toFixed(4)} SOL < ukuran trade ${requiredSol.toFixed(4)} SOL)`,
      };
    }
  }

  return { allowed: true };
}

/**
 * BigInt-safe approval price drift percentage.
 * Returns a positive percentage when the token became MORE expensive (fewer tokens
 * received for the same SOL input: e.g. "1000000" -> "900000" returns +10).
 * Fails closed with +Infinity on malformed or non-positive approvalOutAmount.
 */
export function computeApprovalDriftPct(
  approvalOutAmount: string,
  freshOutAmount: string
): number {
  const approval = parseStrictPositiveBigInt(approvalOutAmount);
  const fresh = parseStrictNonNegativeBigInt(freshOutAmount);
  if (approval === null || fresh === null) {
    return Number.POSITIVE_INFINITY;
  }
  if (approval === fresh) {
    return 0;
  }

  const diff = approval - fresh;
  const absDiff = diff < 0n ? -diff : diff;
  const scaledPct =
    (absDiff * 100n * DRIFT_PCT_SCALE + approval / 2n) / approval;
  const signedScaled = diff < 0n ? -scaledPct : scaledPct;
  const pct = Number(signedScaled) / Number(DRIFT_PCT_SCALE);
  return Object.is(pct, -0) ? 0 : pct;
}

/**
 * Deterministic 24/7 TP/SL exit state machine for an open DEX position.
 * Uses BigInt exact slicing for Partial TP1 and evaluates PnL strictly against the
 * remaining proportional SOL cost basis.
 */
export function evaluatePositionExit(
  input: EvaluatePositionExitInput
): PositionExitEvaluation {
  const { position, currentValueSol, exitConfig } = input;
  const activeStopLossPct = Number.isFinite(position.stopLossPct)
    ? position.stopLossPct
    : exitConfig.stopLossPct;

  const remainingRaw = parseStrictNonNegativeBigInt(
    position.remainingTokenAmount
  );
  if (remainingRaw === null || remainingRaw === 0n) {
    return {
      action: "HOLD",
      unrealizedPnlPct: 0,
      updatedPeakPnlPct: position.peakPnlPct,
      updatedLowestPnlPct: position.lowestPnlPct,
      nextStopLossPct: activeStopLossPct,
      nextTp1Hit: position.tp1Hit,
      nextTrailingActive: exitConfig.trailingStopEnabled
        ? position.trailingActive
        : false,
    };
  }

  if (!Number.isFinite(currentValueSol) || currentValueSol < 0) {
    return {
      action: "HOLD",
      unrealizedPnlPct: position.unrealizedPnlPct,
      updatedPeakPnlPct: position.peakPnlPct,
      updatedLowestPnlPct: position.lowestPnlPct,
      nextStopLossPct: activeStopLossPct,
      nextTp1Hit: position.tp1Hit,
      nextTrailingActive: exitConfig.trailingStopEnabled
        ? position.trailingActive
        : false,
    };
  }

  const remainingEntrySol = computeRemainingEntrySol(position);
  const safeCurrentValueSol = currentValueSol;

  const unrealizedPnlPct =
    remainingEntrySol > 0
      ? cleanFloat(
          ((safeCurrentValueSol - remainingEntrySol) / remainingEntrySol) * 100
        )
      : 0;

  const updatedPeakPnlPct = Math.max(position.peakPnlPct, unrealizedPnlPct);
  const updatedLowestPnlPct = Math.min(position.lowestPnlPct, unrealizedPnlPct);

  const nextTrailingActive =
    exitConfig.trailingStopEnabled &&
    (position.trailingActive ||
      (exitConfig.trailingArmPct > 0 &&
        unrealizedPnlPct >= exitConfig.trailingArmPct));

  // 1. Hard Stop-Loss / Breakeven Stop-Loss (highest priority capital protection)
  if (unrealizedPnlPct <= activeStopLossPct) {
    const label =
      position.tp1Hit && activeStopLossPct >= 0
        ? "Breakeven Stop-Loss"
        : "Hard Stop-Loss";
    return {
      action: "SELL_ALL",
      reason: `${label} (${unrealizedPnlPct.toFixed(2)}% <= ${activeStopLossPct}%)`,
      sellAmountRaw: remainingRaw.toString(),
      unrealizedPnlPct,
      updatedPeakPnlPct,
      updatedLowestPnlPct,
      nextStopLossPct: activeStopLossPct,
      nextTp1Hit: position.tp1Hit,
      nextTrailingActive,
    };
  }

  // 2. Partial TP1 (exact BigInt slicing, moves SL to breakeven, arms trailing)
  if (
    exitConfig.partialTpEnabled &&
    !position.tp1Hit &&
    unrealizedPnlPct >= exitConfig.tp1Pct
  ) {
    const sellPct = Math.round(exitConfig.partialTpSellPct);
    const nextStopLossPct = Math.max(
      activeStopLossPct,
      exitConfig.breakevenOffsetPct
    );
    const nextTrailingAfterTp1 = exitConfig.trailingStopEnabled;

    if (sellPct >= 100) {
      return {
        action: "SELL_ALL",
        reason: `Take-Profit TP1 100% (${unrealizedPnlPct.toFixed(2)}% >= +${exitConfig.tp1Pct}%)`,
        sellAmountRaw: remainingRaw.toString(),
        unrealizedPnlPct,
        updatedPeakPnlPct,
        updatedLowestPnlPct,
        nextStopLossPct,
        nextTp1Hit: true,
        nextTrailingActive: nextTrailingAfterTp1,
      };
    }

    if (sellPct > 0) {
      const sellRaw = (remainingRaw * BigInt(sellPct)) / 100n;
      if (sellRaw === 0n) {
        return {
          action: "SELL_ALL",
          reason: `Take-Profit (${unrealizedPnlPct.toFixed(2)}% >= +${exitConfig.tp1Pct}%, sisa token tidak dapat dipecah)`,
          sellAmountRaw: remainingRaw.toString(),
          unrealizedPnlPct,
          updatedPeakPnlPct,
          updatedLowestPnlPct,
          nextStopLossPct,
          nextTp1Hit: true,
          nextTrailingActive: nextTrailingAfterTp1,
        };
      }
      return {
        action: "PARTIAL_TP1",
        reason: `Partial TP1 (${unrealizedPnlPct.toFixed(2)}% >= +${exitConfig.tp1Pct}%, jual ${sellPct}%)`,
        sellAmountRaw: sellRaw.toString(),
        unrealizedPnlPct,
        updatedPeakPnlPct,
        updatedLowestPnlPct,
        nextStopLossPct,
        nextTp1Hit: true,
        nextTrailingActive: nextTrailingAfterTp1,
      };
    }
  }

  // 3. Full Take-Profit (when Partial TP is disabled)
  if (
    !exitConfig.partialTpEnabled &&
    unrealizedPnlPct >= exitConfig.takeProfitPct
  ) {
    return {
      action: "SELL_ALL",
      reason: `Take-Profit (${unrealizedPnlPct.toFixed(2)}% >= +${exitConfig.takeProfitPct}%)`,
      sellAmountRaw: remainingRaw.toString(),
      unrealizedPnlPct,
      updatedPeakPnlPct,
      updatedLowestPnlPct,
      nextStopLossPct: activeStopLossPct,
      nextTp1Hit: position.tp1Hit,
      nextTrailingActive,
    };
  }

  // 4. Trailing Stop (once armed by TP1 or trailingArmPct)
  if (
    exitConfig.trailingStopEnabled &&
    nextTrailingActive &&
    exitConfig.trailingStopPct > 0
  ) {
    const drawdownFromPeakPct = cleanFloat(
      updatedPeakPnlPct - unrealizedPnlPct
    );
    if (drawdownFromPeakPct >= exitConfig.trailingStopPct) {
      return {
        action: "SELL_ALL",
        reason: `Trailing Stop (turun ${drawdownFromPeakPct.toFixed(2)}% dari puncak +${updatedPeakPnlPct.toFixed(2)}%)`,
        sellAmountRaw: remainingRaw.toString(),
        unrealizedPnlPct,
        updatedPeakPnlPct,
        updatedLowestPnlPct,
        nextStopLossPct: activeStopLossPct,
        nextTp1Hit: position.tp1Hit,
        nextTrailingActive,
      };
    }
  }

  // 5. Time-Stop (free capital from stagnant tokens that haven't reached TP1)
  if (
    exitConfig.timeStopEnabled &&
    !position.tp1Hit &&
    exitConfig.maxHoldMinutes > 0
  ) {
    const openedMs = Date.parse(position.openedAt);
    if (Number.isFinite(openedMs)) {
      const nowMs = input.nowMs ?? Date.now();
      const heldMinutes = Math.max(0, (nowMs - openedMs) / 60_000);
      const minPnlThreshold = Number.isFinite(exitConfig.timeStopMinPnlPct)
        ? exitConfig.timeStopMinPnlPct
        : 0;
      if (
        heldMinutes >= exitConfig.maxHoldMinutes &&
        unrealizedPnlPct < minPnlThreshold
      ) {
        return {
          action: "SELL_ALL",
          reason: `Time-Stop (ditahan ${Math.floor(heldMinutes)} menit >= ${exitConfig.maxHoldMinutes} menit, PnL ${unrealizedPnlPct.toFixed(2)}% < ${minPnlThreshold}%)`,
          sellAmountRaw: remainingRaw.toString(),
          unrealizedPnlPct,
          updatedPeakPnlPct,
          updatedLowestPnlPct,
          nextStopLossPct: activeStopLossPct,
          nextTp1Hit: position.tp1Hit,
          nextTrailingActive,
        };
      }
    }
  }

  return {
    action: "HOLD",
    unrealizedPnlPct,
    updatedPeakPnlPct,
    updatedLowestPnlPct,
    nextStopLossPct: activeStopLossPct,
    nextTp1Hit: position.tp1Hit,
    nextTrailingActive,
  };
}
