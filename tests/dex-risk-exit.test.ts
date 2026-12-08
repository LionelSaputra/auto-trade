import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_DEX_EXIT_CONFIG,
  DEFAULT_DEX_RISK_CONFIG,
  DEX_FILTER_PRESETS,
  SPL_TOKEN_PROGRAM_ID,
} from "../src/lib/dex/presets";
import {
  computeApprovalDriftPct,
  computeModeDailyPnlSol,
  computeRemainingEntrySol,
  evaluateKillSwitch,
  evaluatePositionExit,
  evaluatePreEntryRisk,
  getLocalDayKey,
} from "../src/lib/dex/riskAndExit";
import type {
  DexClosedTrade,
  DexExitConfig,
  DexMode,
  DexModeState,
  DexPosition,
  DexRiskConfig,
} from "../src/lib/dex/types";

function makeModeState(overrides: Partial<DexModeState> = {}): DexModeState {
  return {
    mode: "paper",
    killSwitchActive: false,
    killSwitchReason: null,
    dayKey: "2026-12-03",
    startOfDayEquitySol: 10,
    consecutiveLosses: 0,
    updatedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

function makePosition(overrides: Partial<DexPosition> = {}): DexPosition {
  const mode: DexMode = overrides.mode ?? "paper";
  const entrySol = overrides.entrySol ?? (mode === "live" ? 0.05 : 0.5);
  return {
    id: "pos-1",
    mode,
    status: "OPEN",
    mint: "MintAlpha1111111111111111111111111111111111",
    symbol: "ALPHA",
    name: "Alpha Token",
    pairAddress: "PairAlpha1111111111111111111111111111111111",
    decimals: 6,
    tokenProgramId: SPL_TOKEN_PROGRAM_ID,
    ataAddress: null,
    entryPriceUsd: 0.01,
    entrySol,
    entryFeesSol: 0.0005,
    initialTokenAmount: "1000000001",
    remainingTokenAmount: "1000000001",
    currentValueSol: entrySol,
    unrealizedPnlPct: 0,
    peakPnlPct: 0,
    lowestPnlPct: 0,
    stopLossPct: DEFAULT_DEX_EXIT_CONFIG.stopLossPct,
    tp1Hit: false,
    trailingActive: false,
    entryTxSig: null,
    pendingTxSig: null,
    exitRetryCount: 0,
    lastExitError: null,
    entrySnapshot: {
      metrics: {
        mint: "MintAlpha1111111111111111111111111111111111",
        symbol: "ALPHA",
        name: "Alpha Token",
        pairAddress: "PairAlpha1111111111111111111111111111111111",
        dexId: "raydium",
        priceUsd: 0.01,
        liquidityUsd: DEX_FILTER_PRESETS.conservative.minLiquidityUsd,
        volume5mUsd: 10_000,
        volume1hUsd: 40_000,
        volume24hUsd: 200_000,
        fdvUsd: 500_000,
        marketCapUsd: 500_000,
        buys5m: 40,
        sells5m: 20,
        buys1h: 120,
        sells1h: 80,
        priceChange5mPct: 8,
        priceChange1hPct: 25,
        pairCreatedAtMs: Date.parse("2026-12-03T05:00:00.000Z"),
        hasSocials: true,
        fetchedAt: "2026-12-03T07:00:00.000Z",
      },
      safety: {
        passed: true,
        corePassed: true,
        failedReasons: [],
        warnings: [],
        helius: null,
        mobula: null,
        buyInLamports: "500000000",
        buyOutAmountRaw: "1000000001",
        sellOutLamports: "490000000",
        roundTripLossPct: 2,
        buyPriceImpactPct: 0.5,
        sellPriceImpactPct: 0.5,
        checkedAt: "2026-12-03T07:00:00.000Z",
      },
      llm: null,
    },
    openedAt: "2026-12-03T07:00:00.000Z",
    updatedAt: "2026-12-03T07:00:00.000Z",
    ...overrides,
  };
}

function makeClosedTrade(
  overrides: Partial<DexClosedTrade> = {}
): DexClosedTrade {
  return {
    id: "trade-1",
    positionId: "pos-closed-1",
    mode: "paper",
    mint: "MintClosed111111111111111111111111111111111",
    symbol: "CLOSED",
    entrySol: 0.5,
    grossExitSol: 0.55,
    feesSol: 0.001,
    rentRecoveredSol: 0,
    exitSol: 0.549,
    realizedPnlSol: 0.049,
    realizedPnlPct: 9.8,
    maePct: -2,
    mfePct: 12,
    holdMinutes: 25,
    exitReason: "Take-Profit",
    entryTxSig: null,
    exitTxSig: null,
    ataClosed: false,
    entrySnapshot: null,
    openedAt: "2026-12-03T06:00:00.000Z",
    closedAt: new Date(2026, 11, 3, 12, 0, 0).toISOString(),
    ...overrides,
  };
}

describe("getLocalDayKey", () => {
  it("formats YYYY-MM-DD strictly in local PC timezone with zero padding", () => {
    const localDate = new Date(2026, 0, 5, 23, 59, 59);
    assert.equal(getLocalDayKey(localDate), "2026-01-05");

    const localMidnight = new Date(2026, 11, 3, 0, 1, 0);
    assert.equal(getLocalDayKey(localMidnight), "2026-12-03");
  });
});

describe("computeModeDailyPnlSol & evaluateKillSwitch", () => {
  it("counts parked UNSELLABLE and EXIT_FAILED positions as -100% remaining cost basis and trips Live Kill-Switch at -0.15 SOL", () => {
    const today = new Date(2026, 11, 3, 14, 0, 0);
    const dayKey = getLocalDayKey(today);

    const parkedLivePositions: DexPosition[] = [
      makePosition({
        id: "live-rug-1",
        mode: "live",
        status: "UNSELLABLE",
        entrySol: 0.05,
        initialTokenAmount: "1000000",
        remainingTokenAmount: "1000000",
        // Even if stale currentValueSol is non-zero, parked UNSELLABLE must be valued at -100%
        currentValueSol: 0.04,
      }),
      makePosition({
        id: "live-rug-2",
        mode: "live",
        status: "UNSELLABLE",
        entrySol: 0.05,
        initialTokenAmount: "1000000",
        remainingTokenAmount: "1000000",
        currentValueSol: 0,
      }),
      makePosition({
        id: "live-failed-3",
        mode: "live",
        status: "EXIT_FAILED",
        entrySol: 0.05,
        initialTokenAmount: "1000000",
        remainingTokenAmount: "1000000",
        currentValueSol: 0.02,
      }),
      // Paper gain must be strictly isolated and never offset Live losses
      makePosition({
        id: "paper-moon-1",
        mode: "paper",
        status: "OPEN",
        entrySol: 0.5,
        initialTokenAmount: "1000000",
        remainingTokenAmount: "1000000",
        currentValueSol: 5.0,
      }),
    ];

    const pnl = computeModeDailyPnlSol({
      mode: "live",
      dayKey,
      closedTradesToday: [
        // Paper realized profit must be ignored for Live mode
        makeClosedTrade({
          id: "paper-win",
          mode: "paper",
          realizedPnlSol: 2.0,
          closedAt: today.toISOString(),
        }),
      ],
      openAndParkedPositions: parkedLivePositions,
    });

    assert.equal(pnl.realizedSol, 0);
    assert.equal(pnl.unrealizedSol, -0.15);
    assert.equal(pnl.totalDailyPnlSol, -0.15);

    const ksLive = evaluateKillSwitch({
      mode: "live",
      state: makeModeState({
        mode: "live",
        dayKey,
        startOfDayEquitySol: 1.0,
        consecutiveLosses: 0,
      }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      totalDailyPnlSol: pnl.totalDailyPnlSol,
    });
    assert.equal(ksLive.triggered, true);
    assert.ok(ksLive.reason && ksLive.reason.length > 0);

    // Paper mode remains completely healthy and untriggered
    const paperPnl = computeModeDailyPnlSol({
      mode: "paper",
      dayKey,
      closedTradesToday: [
        makeClosedTrade({
          id: "paper-win",
          mode: "paper",
          realizedPnlSol: 2.0,
          closedAt: today.toISOString(),
        }),
      ],
      openAndParkedPositions: parkedLivePositions,
    });
    assert.equal(paperPnl.realizedSol, 2.0);
    assert.equal(paperPnl.unrealizedSol, 4.5);
    assert.equal(paperPnl.totalDailyPnlSol, 6.5);

    const ksPaper = evaluateKillSwitch({
      mode: "paper",
      state: makeModeState({ mode: "paper", dayKey, startOfDayEquitySol: 10 }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      totalDailyPnlSol: paperPnl.totalDailyPnlSol,
    });
    assert.equal(ksPaper.triggered, false);
    assert.equal(ksPaper.reason, null);
  });

  it("filters closedTradesToday by local dayKey and computes remaining proportional basis on post-TP1 positions", () => {
    const today = new Date(2026, 11, 3, 15, 0, 0);
    const yesterday = new Date(2026, 11, 2, 15, 0, 0);
    const dayKey = getLocalDayKey(today);

    const postTp1Unsellable = makePosition({
      id: "pos-partial-rug",
      mode: "paper",
      status: "UNSELLABLE",
      entrySol: 0.5,
      initialTokenAmount: "1000000000",
      remainingTokenAmount: "500000000",
      currentValueSol: 0,
      tp1Hit: true,
    });

    const openPos = makePosition({
      id: "pos-open",
      mode: "paper",
      status: "OPEN",
      entrySol: 0.5,
      initialTokenAmount: "1000000000",
      remainingTokenAmount: "1000000000",
      currentValueSol: 0.6,
    });

    const exitingPos = makePosition({
      id: "pos-exiting",
      mode: "paper",
      status: "EXITING",
      entrySol: 0.5,
      initialTokenAmount: "1000000000",
      remainingTokenAmount: "1000000000",
      currentValueSol: 0.55,
    });

    const pnl = computeModeDailyPnlSol({
      mode: "paper",
      dayKey,
      closedTradesToday: [
        makeClosedTrade({
          id: "t-yesterday",
          mode: "paper",
          realizedPnlSol: -5.0,
          closedAt: yesterday.toISOString(),
        }),
        makeClosedTrade({
          id: "t-today-tp1",
          mode: "paper",
          realizedPnlSol: 0.075,
          closedAt: today.toISOString(),
        }),
      ],
      openAndParkedPositions: [postTp1Unsellable, openPos, exitingPos],
    });

    // Realized: +0.075 (yesterday -5.0 excluded)
    // Unrealized: -0.25 (50% remaining basis of UNSELLABLE) + 0.10 (OPEN) + 0.05 (EXITING) = -0.10
    assert.equal(pnl.realizedSol, 0.075);
    assert.equal(pnl.unrealizedSol, -0.1);
    assert.equal(pnl.totalDailyPnlSol, -0.025);
  });

  it("evaluates Paper percentage kill-switch, consecutive loss cap, and latched kill-switch state", () => {
    const risk: DexRiskConfig = { ...DEFAULT_DEX_RISK_CONFIG };

    // Paper -5% of 10 SOL = -0.5 SOL -> triggers
    const paperLossTrip = evaluateKillSwitch({
      mode: "paper",
      state: makeModeState({ mode: "paper", startOfDayEquitySol: 10 }),
      risk,
      totalDailyPnlSol: -0.5,
    });
    assert.equal(paperLossTrip.triggered, true);
    assert.ok(paperLossTrip.reason);

    // Floating point precision check: -0.35 / 7 * 100 === -5%
    const paperFloatBoundary = evaluateKillSwitch({
      mode: "paper",
      state: makeModeState({ mode: "paper", startOfDayEquitySol: 7 }),
      risk,
      totalDailyPnlSol: -0.35,
    });
    assert.equal(paperFloatBoundary.triggered, true);

    // Paper -4.9% -> does NOT trigger
    const paperSafe = evaluateKillSwitch({
      mode: "paper",
      state: makeModeState({ mode: "paper", startOfDayEquitySol: 10 }),
      risk,
      totalDailyPnlSol: -0.49,
    });
    assert.equal(paperSafe.triggered, false);
    assert.equal(paperSafe.reason, null);

    // Consecutive losses >= 4 triggers in both Paper and Live
    const streakTrip = evaluateKillSwitch({
      mode: "live",
      state: makeModeState({ mode: "live", consecutiveLosses: 4 }),
      risk,
      totalDailyPnlSol: -0.02,
    });
    assert.equal(streakTrip.triggered, true);
    assert.ok(streakTrip.reason?.includes("4"));

    // Already-active kill-switch stays latched
    const latched = evaluateKillSwitch({
      mode: "paper",
      state: makeModeState({
        mode: "paper",
        killSwitchActive: true,
        killSwitchReason: "Kill-Switch manual/sebelumnya",
      }),
      risk,
      totalDailyPnlSol: 0.2,
    });
    assert.equal(latched.triggered, true);
    assert.equal(latched.reason, "Kill-Switch manual/sebelumnya");

    // Zero startOfDayEquitySol does not cause division-by-zero NaN trigger
    const zeroEquity = evaluateKillSwitch({
      mode: "paper",
      state: makeModeState({ mode: "paper", startOfDayEquitySol: 0 }),
      risk,
      totalDailyPnlSol: -0.1,
    });
    assert.equal(zeroEquity.triggered, false);
  });
});

describe("evaluatePreEntryRisk", () => {
  const nowMs = Date.parse("2026-12-03T10:00:00.000Z");

  it("counts parked UNSELLABLE and EXIT_FAILED slots toward maxConcurrentPositions and isolates modes", () => {
    const positions: DexPosition[] = [
      makePosition({ id: "l1", mode: "live", status: "OPEN", mint: "Mint1" }),
      makePosition({
        id: "l2",
        mode: "live",
        status: "UNSELLABLE",
        mint: "Mint2",
      }),
      makePosition({
        id: "l3",
        mode: "live",
        status: "EXIT_FAILED",
        mint: "Mint3",
      }),
    ];

    // Live has 3/3 slots occupied (1 OPEN + 1 UNSELLABLE + 1 EXIT_FAILED) -> blocked
    const liveBlocked = evaluatePreEntryRisk({
      mode: "live",
      mint: "Mint4",
      state: makeModeState({ mode: "live" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: positions,
      lastTradedAtIso: null,
      availableSol: 1.0,
      nowMs,
    });
    assert.equal(liveBlocked.allowed, false);
    assert.ok(liveBlocked.reason);

    // Paper mode is strictly isolated — 3 Live positions must NOT block Paper entry
    const paperAllowed = evaluatePreEntryRisk({
      mode: "paper",
      mint: "Mint4",
      state: makeModeState({ mode: "paper" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: positions,
      lastTradedAtIso: null,
      availableSol: 10.0,
      nowMs,
    });
    assert.equal(paperAllowed.allowed, true);
  });

  it("enforces Live gas reserve guard (0.03 SOL) and Paper SOL trade size check", () => {
    // 0.079 - 0.05 = 0.029 < 0.03 reserve -> BLOCKED
    const liveInsufficientReserve = evaluatePreEntryRisk({
      mode: "live",
      mint: "MintNew",
      state: makeModeState({ mode: "live" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 0.079,
      nowMs,
    });
    assert.equal(liveInsufficientReserve.allowed, false);
    assert.ok(liveInsufficientReserve.reason);

    // Exact boundary: 0.08 - 0.05 = 0.03 === reserve -> ALLOWED
    const liveExactReserve = evaluatePreEntryRisk({
      mode: "live",
      mint: "MintNew",
      state: makeModeState({ mode: "live" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 0.08,
      nowMs,
    });
    assert.equal(liveExactReserve.allowed, true);

    // Paper mode: exact 0.5 SOL trade size allowed, 0.499 SOL blocked
    const paperExact = evaluatePreEntryRisk({
      mode: "paper",
      mint: "MintNew",
      state: makeModeState({ mode: "paper" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 0.5,
      nowMs,
    });
    assert.equal(paperExact.allowed, true);

    const paperShort = evaluatePreEntryRisk({
      mode: "paper",
      mint: "MintNew",
      state: makeModeState({ mode: "paper" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 0.499,
      nowMs,
    });
    assert.equal(paperShort.allowed, false);
  });

  it("blocks active kill-switch, duplicate mint in same mode, and active token cooldown", () => {
    // Active Kill-Switch blocks entry
    const ksBlocked = evaluatePreEntryRisk({
      mode: "paper",
      mint: "MintFresh",
      state: makeModeState({
        mode: "paper",
        killSwitchActive: true,
        killSwitchReason: "Batas rugi harian tercapai",
      }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 10,
      nowMs,
    });
    assert.equal(ksBlocked.allowed, false);
    assert.ok(ksBlocked.reason?.includes("Kill-Switch"));

    // Duplicate mint blocked in same mode, even if parked UNSELLABLE
    const dupBlocked = evaluatePreEntryRisk({
      mode: "live",
      mint: "MintDup",
      state: makeModeState({ mode: "live" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [
        makePosition({
          id: "dup-1",
          mode: "live",
          status: "UNSELLABLE",
          mint: "MintDup",
        }),
      ],
      lastTradedAtIso: null,
      availableSol: 1.0,
      nowMs,
    });
    assert.equal(dupBlocked.allowed, false);

    // Same mint is allowed in Paper mode when only held in Live mode
    const crossModeAllowed = evaluatePreEntryRisk({
      mode: "paper",
      mint: "MintDup",
      state: makeModeState({ mode: "paper" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [
        makePosition({
          id: "dup-1",
          mode: "live",
          status: "OPEN",
          mint: "MintDup",
        }),
      ],
      lastTradedAtIso: null,
      availableSol: 10,
      nowMs,
    });
    assert.equal(crossModeAllowed.allowed, true);

    // Cooldown: 30 min elapsed < 60 min -> blocked
    const cooldownBlocked = evaluatePreEntryRisk({
      mode: "paper",
      mint: "MintCool",
      state: makeModeState({ mode: "paper" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: new Date(nowMs - 30 * 60_000).toISOString(),
      availableSol: 10,
      nowMs,
    });
    assert.equal(cooldownBlocked.allowed, false);
    assert.ok(cooldownBlocked.reason?.toLowerCase().includes("cooldown"));

    // Cooldown elapsed: exact 60 min -> allowed
    const cooldownCleared = evaluatePreEntryRisk({
      mode: "paper",
      mint: "MintCool",
      state: makeModeState({ mode: "paper" }),
      risk: DEFAULT_DEX_RISK_CONFIG,
      modePositions: [],
      lastTradedAtIso: new Date(nowMs - 60 * 60_000).toISOString(),
      availableSol: 10,
      nowMs,
    });
    assert.equal(cooldownCleared.allowed, true);
  });
});

describe("computeApprovalDriftPct", () => {
  it("computes BigInt-safe positive drift when token gets more expensive and negative when cheaper", () => {
    // Fewer tokens for same SOL => token got more expensive => positive drift
    assert.equal(computeApprovalDriftPct("1000000", "900000"), 10);
    assert.equal(computeApprovalDriftPct("1000000", "920000"), 8);
    assert.ok(computeApprovalDriftPct("1000000", "919999") > 8);
    assert.equal(computeApprovalDriftPct("1000000", "1000000"), 0);
    // More tokens for same SOL => token got cheaper => negative drift
    assert.equal(computeApprovalDriftPct("1000000", "1100000"), -10);
    // Huge > MAX_SAFE_INTEGER BigInt values
    assert.equal(
      computeApprovalDriftPct(
        "1000000000000000000000000",
        "900000000000000000000000"
      ),
      10
    );
    // Zero fresh output => 100% drift
    assert.equal(computeApprovalDriftPct("1000000", "0"), 100);
    // Fail-closed on invalid/zero approval amount
    assert.equal(computeApprovalDriftPct("0", "900000"), Number.POSITIVE_INFINITY);
    assert.equal(
      computeApprovalDriftPct("not-a-number", "900000"),
      Number.POSITIVE_INFINITY
    );
  });
});

describe("evaluatePositionExit (24/7 TP/SL State Machine)", () => {
  const exitConfig: DexExitConfig = { ...DEFAULT_DEX_EXIT_CONFIG };
  const openedAt = "2026-12-03T07:00:00.000Z";
  const openedMs = Date.parse(openedAt);

  it("executes exact BigInt Partial TP1 split on odd token supply, moves SL to breakeven, and evaluates post-TP1 PnL against remaining cost basis", () => {
    const initialPos = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1000000001",
      remainingTokenAmount: "1000000001",
      stopLossPct: -15,
      tp1Hit: false,
      trailingActive: false,
      peakPnlPct: 12,
      lowestPnlPct: -4,
      openedAt,
    });

    // +30% gain => 0.65 SOL
    const tp1Res = evaluatePositionExit({
      position: initialPos,
      currentValueSol: 0.65,
      exitConfig,
      nowMs: openedMs + 15 * 60_000,
    });

    assert.equal(tp1Res.action, "PARTIAL_TP1");
    assert.equal(tp1Res.sellAmountRaw, "500000000");
    assert.equal(tp1Res.unrealizedPnlPct, 30);
    assert.equal(tp1Res.updatedPeakPnlPct, 30);
    assert.equal(tp1Res.updatedLowestPnlPct, -4);
    assert.equal(tp1Res.nextTp1Hit, true);
    assert.equal(tp1Res.nextStopLossPct, 2);
    assert.equal(tp1Res.nextTrailingActive, true);
    assert.ok(tp1Res.reason);

    // Exact BigInt remainder with zero float drift
    const remainingBigInt =
      BigInt(initialPos.remainingTokenAmount) - BigInt(tp1Res.sellAmountRaw!);
    assert.equal(remainingBigInt.toString(), "500000001");

    // Post-TP1 position with remaining "500000001"
    const postTp1Pos = makePosition({
      ...initialPos,
      remainingTokenAmount: remainingBigInt.toString(),
      stopLossPct: tp1Res.nextStopLossPct,
      tp1Hit: tp1Res.nextTp1Hit,
      trailingActive: tp1Res.nextTrailingActive,
      peakPnlPct: tp1Res.updatedPeakPnlPct,
      lowestPnlPct: tp1Res.updatedLowestPnlPct,
    });

    const remainingBasisSol = computeRemainingEntrySol(postTp1Pos);
    assert.ok(Math.abs(remainingBasisSol - 0.25000000025) < 1e-10);

    // Immediately after TP1 at unchanged +30% price, MUST be +30% HOLD (NOT falsely -35% Hard SL!)
    const holdAfterTp1 = evaluatePositionExit({
      position: postTp1Pos,
      currentValueSol: remainingBasisSol * 1.3,
      exitConfig,
      nowMs: openedMs + 16 * 60_000,
    });
    assert.equal(holdAfterTp1.action, "HOLD");
    assert.ok(Math.abs(holdAfterTp1.unrealizedPnlPct - 30) < 1e-6);

    // Price rallies to +60% -> updates peakPnlPct to 60 and holds
    const peakRes = evaluatePositionExit({
      position: postTp1Pos,
      currentValueSol: remainingBasisSol * 1.6,
      exitConfig,
      nowMs: openedMs + 25 * 60_000,
    });
    assert.equal(peakRes.action, "HOLD");
    assert.ok(Math.abs(peakRes.unrealizedPnlPct - 60) < 1e-6);
    assert.ok(Math.abs(peakRes.updatedPeakPnlPct - 60) < 1e-6);

    // Price drops from +60% to +44% (drawdown 16% >= 15% trailingStopPct) -> SELL_ALL remaining "500000001"
    const trailingPos = makePosition({
      ...postTp1Pos,
      peakPnlPct: peakRes.updatedPeakPnlPct,
    });
    const trailRes = evaluatePositionExit({
      position: trailingPos,
      currentValueSol: remainingBasisSol * 1.44,
      exitConfig,
      nowMs: openedMs + 30 * 60_000,
    });
    assert.equal(trailRes.action, "SELL_ALL");
    assert.equal(trailRes.sellAmountRaw, "500000001");
    assert.ok(Math.abs(trailRes.unrealizedPnlPct - 44) < 1e-6);
    assert.ok(trailRes.reason?.toLowerCase().includes("trailing"));
  });

  it("handles huge > MAX_SAFE_INTEGER odd BigInt token amounts cleanly without precision loss", () => {
    const hugePos = makePosition({
      entrySol: 1.0,
      initialTokenAmount: "999999999999999999999999",
      remainingTokenAmount: "999999999999999999999999",
      openedAt,
    });

    const res = evaluatePositionExit({
      position: hugePos,
      currentValueSol: 1.35,
      exitConfig,
      nowMs: openedMs + 5 * 60_000,
    });
    assert.equal(res.action, "PARTIAL_TP1");
    assert.equal(res.sellAmountRaw, "499999999999999999999999");
    assert.equal(
      (
        BigInt(hugePos.remainingTokenAmount) - BigInt(res.sellAmountRaw!)
      ).toString(),
      "500000000000000000000000"
    );
  });

  it("triggers Hard Stop-Loss and post-TP1 Breakeven Stop-Loss cleanly", () => {
    const pos = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1000000",
      remainingTokenAmount: "1000000",
      stopLossPct: -15,
      openedAt,
    });

    // Exact -15% => 0.425 SOL
    const hardSl = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.425,
      exitConfig,
      nowMs: openedMs + 10 * 60_000,
    });
    assert.equal(hardSl.action, "SELL_ALL");
    assert.equal(hardSl.sellAmountRaw, "1000000");
    assert.equal(hardSl.unrealizedPnlPct, -15);
    assert.equal(hardSl.updatedLowestPnlPct, -15);
    assert.ok(hardSl.reason?.toLowerCase().includes("stop-loss"));

    // Post-TP1 Breakeven SL (+2%)
    const postTp1 = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1000000",
      remainingTokenAmount: "500000",
      stopLossPct: 2,
      tp1Hit: true,
      trailingActive: true,
      peakPnlPct: 30,
      openedAt,
    });
    // Remaining basis is 0.25 SOL; +1.5% is 0.25375 SOL (<= +2% breakeven SL)
    const beSl = evaluatePositionExit({
      position: postTp1,
      currentValueSol: 0.25375,
      exitConfig,
      nowMs: openedMs + 20 * 60_000,
    });
    assert.equal(beSl.action, "SELL_ALL");
    assert.equal(beSl.sellAmountRaw, "500000");
    assert.ok(beSl.reason?.toLowerCase().includes("breakeven"));
  });

  it("supports Full Take-Profit when partialTpEnabled is false and trailing arming via trailingArmPct", () => {
    const fullTpConfig: DexExitConfig = {
      ...exitConfig,
      partialTpEnabled: false,
      takeProfitPct: 35,
      trailingStopEnabled: true,
      trailingArmPct: 20,
      trailingStopPct: 15,
    };

    const pos = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1000000",
      remainingTokenAmount: "1000000",
      openedAt,
    });

    // Hits +24% -> arms trailing stop without exiting
    const armed = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.62,
      exitConfig: fullTpConfig,
      nowMs: openedMs + 10 * 60_000,
    });
    assert.equal(armed.action, "HOLD");
    assert.equal(armed.nextTrailingActive, true);
    assert.equal(armed.updatedPeakPnlPct, 24);

    // Hits +35% -> Full Take-Profit SELL_ALL
    const fullTp = evaluatePositionExit({
      position: { ...pos, trailingActive: true, peakPnlPct: 24 },
      currentValueSol: 0.675,
      exitConfig: fullTpConfig,
      nowMs: openedMs + 15 * 60_000,
    });
    assert.equal(fullTp.action, "SELL_ALL");
    assert.equal(fullTp.sellAmountRaw, "1000000");
    assert.ok(fullTp.reason?.toLowerCase().includes("take-profit"));
  });

  it("triggers Time-Stop only when held >= maxHoldMinutes, TP1 not hit, and PnL is stagnant", () => {
    const pos = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1000000",
      remainingTokenAmount: "1000000",
      tp1Hit: false,
      openedAt,
    });

    // 179 minutes held -> HOLD
    const beforeLimit = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.505, // +1% stagnant
      exitConfig,
      nowMs: openedMs + 179 * 60_000,
    });
    assert.equal(beforeLimit.action, "HOLD");

    // 180 minutes held, stagnant +1% (< timeStopMinPnlPct 5%) -> SELL_ALL Time-Stop
    const atLimit = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.505,
      exitConfig,
      nowMs: openedMs + 180 * 60_000,
    });
    assert.equal(atLimit.action, "SELL_ALL");
    assert.equal(atLimit.sellAmountRaw, "1000000");
    assert.ok(atLimit.reason?.toLowerCase().includes("time-stop"));

    // 180 minutes held, healthy +12% (>= timeStopMinPnlPct 5%) -> HOLD
    const healthyGain = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.56,
      exitConfig,
      nowMs: openedMs + 180 * 60_000,
    });
    assert.equal(healthyGain.action, "HOLD");

    // 200 minutes held, but TP1 already hit -> HOLD (Time-Stop does not apply after TP1)
    const afterTp1 = evaluatePositionExit({
      position: makePosition({
        ...pos,
        remainingTokenAmount: "500000",
        tp1Hit: true,
        stopLossPct: 2,
      }),
      currentValueSol: 0.26, // +4% on 0.25 remaining basis
      exitConfig,
      nowMs: openedMs + 200 * 60_000,
    });
    assert.equal(afterTp1.action, "HOLD");

    // Disabled timeStopEnabled never triggers Time-Stop
    const disabledTimeStop = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.505,
      exitConfig: { ...exitConfig, timeStopEnabled: false },
      nowMs: openedMs + 300 * 60_000,
    });
    assert.equal(disabledTimeStop.action, "HOLD");
  });

  it("respects trailingStopEnabled: false on both TP1 and trailing drawdown checks", () => {
    const noTrailConfig: DexExitConfig = {
      ...exitConfig,
      trailingStopEnabled: false,
    };

    const pos = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1000000",
      remainingTokenAmount: "1000000",
      openedAt,
    });

    // TP1 hits, moves SL to breakeven, but keeps trailingActive false
    const tp1NoTrail = evaluatePositionExit({
      position: pos,
      currentValueSol: 0.65,
      exitConfig: noTrailConfig,
      nowMs: openedMs + 10 * 60_000,
    });
    assert.equal(tp1NoTrail.action, "PARTIAL_TP1");
    assert.equal(tp1NoTrail.nextStopLossPct, 2);
    assert.equal(tp1NoTrail.nextTrailingActive, false);

    // Drawdown from peak does not trigger trailing stop when trailingStopEnabled is false
    const holdNoTrail = evaluatePositionExit({
      position: makePosition({
        ...pos,
        remainingTokenAmount: "500000",
        tp1Hit: true,
        stopLossPct: 2,
        trailingActive: true,
        peakPnlPct: 60,
      }),
      currentValueSol: 0.25 * 1.4, // +40% (20% drawdown from 60% peak)
      exitConfig: noTrailConfig,
      nowMs: openedMs + 20 * 60_000,
    });
    assert.equal(holdNoTrail.action, "HOLD");
    assert.equal(holdNoTrail.nextTrailingActive, false);
  });

  it("handles zero remaining tokens and indivisible 1-unit dust safely", () => {
    const zeroPos = makePosition({
      remainingTokenAmount: "0",
      openedAt,
    });
    const zeroRes = evaluatePositionExit({
      position: zeroPos,
      currentValueSol: 0,
      exitConfig,
      nowMs: openedMs + 10 * 60_000,
    });
    assert.equal(zeroRes.action, "HOLD");

    // 1 raw atomic unit at TP1 cannot split 50% to 0 -> sells full "1" as SELL_ALL
    const dustPos = makePosition({
      entrySol: 0.5,
      initialTokenAmount: "1",
      remainingTokenAmount: "1",
      openedAt,
    });
    const dustRes = evaluatePositionExit({
      position: dustPos,
      currentValueSol: 0.7, // +40%
      exitConfig,
      nowMs: openedMs + 10 * 60_000,
    });
    assert.equal(dustRes.action, "SELL_ALL");
    assert.equal(dustRes.sellAmountRaw, "1");
  });

  it("rejects non-finite or negative liveGasReserveSol and holds on non-finite/negative currentValueSol", () => {
    const nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const nanReserve = evaluatePreEntryRisk({
      mode: "live",
      mint: "MintLiveBadReserve",
      state: makeModeState({ mode: "live" }),
      risk: { ...DEFAULT_DEX_RISK_CONFIG, liveGasReserveSol: Number.NaN },
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 5,
      nowMs,
    });
    assert.equal(nanReserve.allowed, false);
    assert.match(nanReserve.reason ?? "", /cadangan gas/i);

    const negReserve = evaluatePreEntryRisk({
      mode: "live",
      mint: "MintLiveNegReserve",
      state: makeModeState({ mode: "live" }),
      risk: { ...DEFAULT_DEX_RISK_CONFIG, liveGasReserveSol: -0.05 },
      modePositions: [],
      lastTradedAtIso: null,
      availableSol: 5,
      nowMs,
    });
    assert.equal(negReserve.allowed, false);

    const pos = makePosition({
      entrySol: 0.5,
      unrealizedPnlPct: 12.5,
      peakPnlPct: 20,
      lowestPnlPct: -4,
      openedAt,
    });

    for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, -0.1]) {
      const res = evaluatePositionExit({
        position: pos,
        currentValueSol: badVal,
        exitConfig,
        nowMs: openedMs + 10 * 60_000,
      });
      assert.equal(res.action, "HOLD");
      assert.equal(res.unrealizedPnlPct, 12.5);
      assert.equal(res.updatedPeakPnlPct, 20);
      assert.equal(res.updatedLowestPnlPct, -4);
    }

    // Finite 0 still represents a total collapse (-100%) and triggers HARD_STOP_LOSS.
    const zeroVal = evaluatePositionExit({
      position: pos,
      currentValueSol: 0,
      exitConfig,
      nowMs: openedMs + 10 * 60_000,
    });
    assert.equal(zeroVal.action, "SELL_ALL");
    assert.match(zeroVal.reason ?? "", /Hard Stop-Loss/i);
    assert.equal(zeroVal.unrealizedPnlPct, -100);
  });
});
