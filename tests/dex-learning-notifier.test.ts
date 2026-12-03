import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { saveAiSettings } from "../src/lib/aiSettings";
import { DexDatabase } from "../src/lib/dex/db";
import { DEX_NOTIFICATION_TIMEOUT_MS, sendDexNotification } from "../src/lib/dex/notifier";
import {
  DEX_FILTER_PRESETS,
  SPL_TOKEN_PROGRAM_ID,
} from "../src/lib/dex/presets";
import {
  applyLearningProposal,
  computeDeterministicLearningStats,
  generateLearningProposal,
  rollbackFilterVersion,
} from "../src/lib/dex/selfLearning";
import type {
  DexClosedTrade,
  DexEntrySnapshot,
  DexMode,
  DexResolvedSettings,
} from "../src/lib/dex/types";

function makeTempPath(prefix: string, ext: string): string {
  return path.join(
    os.tmpdir(),
    `${prefix}-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}${ext}`
  );
}

function cleanupDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
}

function cleanupFile(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function makeSnapshot(opts: {
  mint: string;
  symbol: string;
  liquidityUsd: number;
  ageMinutes: number;
  buys5m: number;
  sells5m: number;
  top10ExLpPct: number;
  verdict: "PASS" | "CAUTION" | "REJECT" | null;
  openedAtIso: string;
}): DexEntrySnapshot {
  const openedMs = Date.parse(opts.openedAtIso);
  return {
    metrics: {
      mint: opts.mint,
      symbol: opts.symbol,
      name: `${opts.symbol} Token`,
      pairAddress: `Pair_${opts.symbol}`,
      dexId: "raydium",
      priceUsd: 0.002,
      priceNative: 0.00001,
      liquidityUsd: opts.liquidityUsd,
      volume5mUsd: 10_000,
      volume1hUsd: 45_000,
      volume24hUsd: 180_000,
      fdvUsd: 600_000,
      marketCapUsd: 600_000,
      buys5m: opts.buys5m,
      sells5m: opts.sells5m,
      buys1h: opts.buys5m * 4,
      sells1h: opts.sells5m * 4,
      priceChange5mPct: 12,
      priceChange1hPct: 35,
      pairCreatedAtMs: openedMs - opts.ageMinutes * 60_000,
      hasSocials: true,
      source: "dexscreener_profile",
      fetchedAt: opts.openedAtIso,
    },
    safety: {
      passed: true,
      corePassed: true,
      failedReasons: [],
      warnings: [],
      helius: {
        mint: opts.mint,
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
        isToken2022: false,
        decimals: 6,
        supplyRaw: "1000000000000",
        mintAuthority: null,
        freezeAuthority: null,
        extensions: [],
        hasPermanentDelegate: false,
        isNonTransferable: false,
        hasTransferHook: false,
        transferFeePct: 0,
        top10RawPct: opts.top10ExLpPct + 5,
        top10ExLpPct: opts.top10ExLpPct,
        excludedLpVaultCount: 1,
        largestHolderPct: 4.5,
      },
      mobula: {
        available: true,
        isHoneypot: false,
        devHoldingsPct: 1.5,
        insidersHoldingsPct: 2.0,
        bundlersHoldingsPct: 3.0,
        snipersHoldingsPct: 1.0,
        top10HoldingsPct: opts.top10ExLpPct,
        buyTaxPct: 0,
        sellTaxPct: 0,
        lpLockedPct: 90,
        holdersCount: 800,
      },
      buyInLamports: "500000000",
      buyOutAmountRaw: "1000000000",
      sellOutLamports: "490000000",
      roundTripLossPct: 2.0,
      buyPriceImpactPct: 0.5,
      sellPriceImpactPct: 0.5,
      checkedAt: opts.openedAtIso,
    },
    llm: opts.verdict
      ? {
          verdict: opts.verdict,
          confidence: 75,
          riskFlags: [],
          summaryId: "Token cukup likuid dengan distribusi wajar.",
          evaluatedAt: opts.openedAtIso,
        }
      : null,
  };
}

function makeClosedTrade(overrides: {
  id: string;
  positionId: string;
  mode?: DexMode;
  symbol?: string;
  isPartialSlice?: boolean;
  entrySol: number;
  realizedPnlSol: number;
  realizedPnlPct: number;
  maePct: number;
  mfePct: number;
  holdMinutes: number;
  exitReason: string;
  openedAt: string;
  closedAt: string;
  liquidityUsd?: number;
  ageMinutes?: number;
  buys5m?: number;
  sells5m?: number;
  top10ExLpPct?: number;
  verdict?: "PASS" | "CAUTION" | "REJECT" | null;
}): DexClosedTrade {
  const symbol = overrides.symbol ?? `TOK_${overrides.positionId}`;
  const mint = `Mint_${overrides.positionId}`;
  const snapshot = makeSnapshot({
    mint,
    symbol,
    liquidityUsd: overrides.liquidityUsd ?? 60_000,
    ageMinutes: overrides.ageMinutes ?? 45,
    buys5m: overrides.buys5m ?? 60,
    sells5m: overrides.sells5m ?? 40,
    top10ExLpPct: overrides.top10ExLpPct ?? 20,
    verdict: overrides.verdict === undefined ? "PASS" : overrides.verdict,
    openedAtIso: overrides.openedAt,
  });

  const exitSol = overrides.entrySol + overrides.realizedPnlSol;
  return {
    id: overrides.id,
    positionId: overrides.positionId,
    mode: overrides.mode ?? "paper",
    mint,
    symbol,
    name: `${symbol} Token`,
    isPartialSlice: overrides.isPartialSlice,
    entrySol: overrides.entrySol,
    grossExitSol: exitSol + 0.002,
    feesSol: 0.002,
    rentRecoveredSol: 0,
    exitSol,
    realizedPnlSol: overrides.realizedPnlSol,
    realizedPnlPct: overrides.realizedPnlPct,
    maePct: overrides.maePct,
    mfePct: overrides.mfePct,
    holdMinutes: overrides.holdMinutes,
    exitReason: overrides.exitReason,
    entryTxSig: null,
    exitTxSig: null,
    ataClosed: false,
    entrySnapshot: snapshot,
    openedAt: overrides.openedAt,
    closedAt: overrides.closedAt,
  };
}

function makeTwelveLogicalTradesWithPartialSlices(): DexClosedTrade[] {
  const trades: DexClosedTrade[] = [];
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

  // Position 1: split across PARTIAL_TP1 (+30%) and TRAILING_STOP (+50%) => 1 logical WIN (+0.20 SOL on 0.50 SOL = +40%)
  const opened1 = new Date(baseMs).toISOString();
  trades.push(
    makeClosedTrade({
      id: "t1_p1",
      positionId: "pos_01",
      symbol: "ALPHA",
      isPartialSlice: true,
      entrySol: 0.25,
      realizedPnlSol: 0.075,
      realizedPnlPct: 30,
      maePct: -3,
      mfePct: 32,
      holdMinutes: 15,
      exitReason: "PARTIAL_TP1",
      openedAt: opened1,
      closedAt: new Date(baseMs + 15 * 60_000).toISOString(),
      liquidityUsd: 180_000, // >=150k
      ageMinutes: 200, // >=180m
      buys5m: 70,
      sells5m: 30, // 0.70 => >=0.65
      top10ExLpPct: 18, // <=25%
      verdict: "PASS",
    }),
    makeClosedTrade({
      id: "t1_p2",
      positionId: "pos_01",
      symbol: "ALPHA",
      isPartialSlice: false,
      entrySol: 0.25,
      realizedPnlSol: 0.125,
      realizedPnlPct: 50,
      maePct: -5,
      mfePct: 62,
      holdMinutes: 45,
      exitReason: "TRAILING_STOP",
      openedAt: opened1,
      closedAt: new Date(baseMs + 45 * 60_000).toISOString(),
      liquidityUsd: 180_000,
      ageMinutes: 200,
      buys5m: 70,
      sells5m: 30,
      top10ExLpPct: 18,
      verdict: "PASS",
    })
  );

  // Position 2: split across PARTIAL_TP1 (+30%) and BREAKEVEN_SL (+2%) => 1 logical WIN (+0.08 SOL on 0.50 SOL = +16%)
  const opened2 = new Date(baseMs + 3_600_000).toISOString();
  trades.push(
    makeClosedTrade({
      id: "t2_p1",
      positionId: "pos_02",
      symbol: "BETA",
      isPartialSlice: true,
      entrySol: 0.25,
      realizedPnlSol: 0.075,
      realizedPnlPct: 30,
      maePct: -4,
      mfePct: 31,
      holdMinutes: 10,
      exitReason: "PARTIAL_TP1",
      openedAt: opened2,
      closedAt: new Date(baseMs + 3_600_000 + 10 * 60_000).toISOString(),
      liquidityUsd: 80_000, // 50k-150k
      ageMinutes: 60, // 30m-180m
      buys5m: 60,
      sells5m: 40, // 0.60 => 0.55-0.65
      top10ExLpPct: 24, // <=25%
      verdict: "PASS",
    }),
    makeClosedTrade({
      id: "t2_p2",
      positionId: "pos_02",
      symbol: "BETA",
      isPartialSlice: false,
      entrySol: 0.25,
      realizedPnlSol: 0.005,
      realizedPnlPct: 2,
      maePct: -6,
      mfePct: 35,
      holdMinutes: 30,
      exitReason: "BREAKEVEN_SL",
      openedAt: opened2,
      closedAt: new Date(baseMs + 3_600_000 + 30 * 60_000).toISOString(),
      liquidityUsd: 80_000,
      ageMinutes: 60,
      buys5m: 60,
      sells5m: 40,
      top10ExLpPct: 24,
      verdict: "PASS",
    })
  );

  // Remaining 10 single-slice logical trades covering all buckets (total = 12 logical trades, 14 rows)
  const specs: Array<{
    posId: string;
    symbol: string;
    pnlSol: number;
    pnlPct: number;
    mae: number;
    mfe: number;
    hold: number;
    reason: string;
    liq: number;
    age: number;
    buys: number;
    sells: number;
    top10: number;
    verdict: "PASS" | "CAUTION" | "REJECT" | null;
  }> = [
    { posId: "pos_03", symbol: "GAMMA", pnlSol: 0.15, pnlPct: 30, mae: -2, mfe: 34, hold: 25, reason: "TAKE_PROFIT", liq: 160_000, age: 190, buys: 70, sells: 30, top10: 20, verdict: "PASS" },
    { posId: "pos_04", symbol: "DELTA", pnlSol: 0.10, pnlPct: 20, mae: -5, mfe: 24, hold: 40, reason: "TRAILING_STOP", liq: 95_000, age: 90, buys: 62, sells: 38, top10: 25, verdict: "PASS" },
    { posId: "pos_05", symbol: "EPS", pnlSol: 0.05, pnlPct: 10, mae: -6, mfe: 15, hold: 50, reason: "TIME_STOP", liq: 55_000, age: 45, buys: 58, sells: 42, top10: 28, verdict: "CAUTION" },
    { posId: "pos_06", symbol: "ZETA", pnlSol: -0.075, pnlPct: -15, mae: -16, mfe: 3, hold: 12, reason: "HARD_SL", liq: 18_000, age: 5, buys: 45, sells: 55, top10: 42, verdict: "REJECT" },
    { posId: "pos_07", symbol: "ETA", pnlSol: -0.075, pnlPct: -15, mae: -17, mfe: 1, hold: 8, reason: "HARD_SL", liq: 20_000, age: 8, buys: 50, sells: 50, top10: 38, verdict: "CAUTION" },
    { posId: "pos_08", symbol: "THETA", pnlSol: -0.075, pnlPct: -15, mae: -15, mfe: 4, hold: 20, reason: "HARD_SL", liq: 35_000, age: 18, buys: 52, sells: 48, top10: 32, verdict: "CAUTION" },
    { posId: "pos_09", symbol: "IOTA", pnlSol: -0.075, pnlPct: -15, mae: -18, mfe: 2, hold: 15, reason: "HARD_SL", liq: 40_000, age: 25, buys: 54, sells: 46, top10: 30, verdict: null },
    { posId: "pos_10", symbol: "KAPPA", pnlSol: 0.12, pnlPct: 24, mae: -3, mfe: 28, hold: 35, reason: "TRAILING_STOP", liq: 120_000, age: 120, buys: 68, sells: 32, top10: 22, verdict: "PASS" },
    { posId: "pos_11", symbol: "LAMBDA", pnlSol: -0.05, pnlPct: -10, mae: -12, mfe: 5, hold: 180, reason: "TIME_STOP", liq: 30_000, age: 15, buys: 56, sells: 44, top10: 35, verdict: null },
    { posId: "pos_12", symbol: "MU", pnlSol: -0.10, pnlPct: -20, mae: -22, mfe: 0, hold: 6, reason: "HARD_SL", liq: 15_000, age: 4, buys: 40, sells: 60, top10: 44, verdict: "REJECT" },
  ];

  specs.forEach((s, idx) => {
    const start = baseMs + (idx + 2) * 3_600_000;
    trades.push(
      makeClosedTrade({
        id: `t_${s.posId}`,
        positionId: s.posId,
        symbol: s.symbol,
        isPartialSlice: false,
        entrySol: 0.5,
        realizedPnlSol: s.pnlSol,
        realizedPnlPct: s.pnlPct,
        maePct: s.mae,
        mfePct: s.mfe,
        holdMinutes: s.hold,
        exitReason: s.reason,
        openedAt: new Date(start).toISOString(),
        closedAt: new Date(start + s.hold * 60_000).toISOString(),
        liquidityUsd: s.liq,
        ageMinutes: s.age,
        buys5m: s.buys,
        sells5m: s.sells,
        top10ExLpPct: s.top10,
        verdict: s.verdict,
      })
    );
  });

  return trades;
}

describe("DEX Guided Self-Learning Engine", () => {
  it("groups partial TP slices + final close by positionId and computes deterministic bucket stats", () => {
    const trades = makeTwelveLogicalTradesWithPartialSlices();
    assert.equal(trades.length, 14);

    const stats = computeDeterministicLearningStats(trades);
    assert.equal(stats.totalSlices, 14);
    assert.equal(stats.logicalTrades, 12);
    assert.equal(stats.wins, 6);
    assert.equal(stats.losses, 6);
    assert.equal(stats.winRatePct, 50);

    // Total PnL SOL:
    // Wins: pos_01 (+0.20) + pos_02 (+0.08) + pos_03 (+0.15) + pos_04 (+0.10) + pos_05 (+0.05) + pos_10 (+0.12) = +0.70
    // Losses: pos_06 (-0.075) + pos_07 (-0.075) + pos_08 (-0.075) + pos_09 (-0.075) + pos_11 (-0.05) + pos_12 (-0.10) = -0.45
    assert.ok(Math.abs(stats.totalPnlSol - 0.25) < 1e-6);
    assert.ok(Math.abs(stats.grossProfitSol - 0.7) < 1e-6);
    assert.ok(Math.abs(stats.grossLossSol - 0.45) < 1e-6);
    assert.ok(stats.profitFactor !== null && Math.abs(stats.profitFactor - 0.7 / 0.45) < 1e-3);

    // MAE/MFE/Hold for pos_01 uses min MAE (-5), max MFE (62), max hold (45)
    // Avg hold = (45+30+25+40+50+12+8+20+15+35+180+6)/12 = 466/12 = 38.83
    assert.ok(Math.abs(stats.avgHoldMinutes - 466 / 12) < 0.05);

    // Liquidity buckets
    const liqMap = new Map(stats.byLiquidityUsd.map((b) => [b.bucket, b]));
    assert.equal(liqMap.get("<25k")?.trades, 3);
    assert.equal(liqMap.get("<25k")?.wins, 0);
    assert.equal(liqMap.get("25k-50k")?.trades, 3);
    assert.equal(liqMap.get("50k-150k")?.trades, 4);
    assert.equal(liqMap.get(">=150k")?.trades, 2);
    assert.equal(liqMap.get(">=150k")?.winRatePct, 100);

    // Token age buckets
    const ageMap = new Map(stats.byTokenAgeMinutes.map((b) => [b.bucket, b]));
    assert.equal(ageMap.get("<10m")?.trades, 3);
    assert.equal(ageMap.get("10m-30m")?.trades, 3);
    assert.equal(ageMap.get("30m-180m")?.trades, 4);
    assert.equal(ageMap.get(">=180m")?.trades, 2);

    // Buy ratio 5m buckets
    const buyMap = new Map(stats.byBuyRatio5m.map((b) => [b.bucket, b]));
    assert.equal(buyMap.get("<0.55")?.trades, 5);
    assert.equal(buyMap.get("0.55-0.65")?.trades, 4);
    assert.equal(buyMap.get(">=0.65")?.trades, 3);

    // Top-10 holder % buckets
    const top10Map = new Map(stats.byTop10HolderPct.map((b) => [b.bucket, b]));
    assert.equal(top10Map.get("<=25%")?.trades, 5);
    assert.equal(top10Map.get("25%-35%")?.trades, 4);
    assert.equal(top10Map.get(">35%")?.trades, 3);

    // LLM verdict buckets
    const llmMap = new Map(stats.byLlmVerdict.map((b) => [b.bucket, b]));
    assert.equal(llmMap.get("PASS")?.trades, 5);
    assert.equal(llmMap.get("CAUTION")?.trades, 3);
    assert.equal(llmMap.get("REJECT")?.trades, 2);
    assert.equal(llmMap.get("NONE")?.trades, 2);

    // Exit reason uses final close reason (PARTIAL_TP1 does not double-count as separate trade)
    const exitMap = new Map(stats.byExitReason.map((b) => [b.bucket, b]));
    assert.equal(exitMap.get("PARTIAL_TP1"), undefined);
    assert.equal(exitMap.get("TRAILING_STOP")?.trades, 3);
    assert.equal(exitMap.get("HARD_SL")?.trades, 5);
    assert.equal(exitMap.get("BREAKEVEN_SL")?.trades, 1);
  });

  it("enforces minimum 10 logical closed trades even if partial slices exceed 10 rows", async () => {
    const dbPath = makeTempPath("litrade-sl-min", ".db");
    const settingsPath = makeTempPath("litrade-sl-min-settings", ".json");
    const db = new DexDatabase(dbPath);
    try {
      // Insert 9 logical positions, where 3 have 2 slices each => 12 DB rows, only 9 logical trades!
      const allTrades = makeTwelveLogicalTradesWithPartialSlices();
      const ninePositions = allTrades.filter((t) =>
        [
          "pos_01",
          "pos_02",
          "pos_03",
          "pos_04",
          "pos_05",
          "pos_06",
          "pos_07",
          "pos_08",
          "pos_09",
        ].includes(t.positionId)
      );
      assert.equal(ninePositions.length, 11);
      for (const trade of ninePositions) {
        db.insertClosedTrade(trade);
      }

      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-ant-test-secret-1234567890",
          model: "claude-3-5-sonnet-latest",
        },
        settingsPath
      );

      let fetchCalled = false;
      const res = await generateLearningProposal({
        db,
        modeFilter: "paper",
        settingsFilePath: settingsPath,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error("should not call LLM under 10 logical trades");
        },
      });

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.match(res.error, /Minimal 10 trade tertutup/);
      }
      assert.equal(fetchCalled, false);
    } finally {
      db.close();
      cleanupDbFiles(dbPath);
      cleanupFile(settingsPath);
    }
  });

  it("clamps extreme LLM proposals, strips Core Safety overrides, caps lessons at 3, warns < 20, and supports Apply + 1-click Rollback", async () => {
    const dbPath = makeTempPath("litrade-sl-apply", ".db");
    const settingsPath = makeTempPath("litrade-sl-apply-settings", ".json");
    const db = new DexDatabase(dbPath);
    try {
      for (const trade of makeTwelveLogicalTradesWithPartialSlices()) {
        db.insertClosedTrade(trade);
      }

      // Customize starting filter slightly so we verify rollback restores EXACT pre-proposal state (not just default)
      const initialCfg = db.getConfig();
      const preProposalConfig = db.saveConfig({
        ...initialCfg,
        activePresetId: "balanced",
        filter: {
          ...DEX_FILTER_PRESETS.balanced,
          minLiquidityUsd: 30_000,
          maxTop10HolderPct: 32,
        },
        exit: {
          ...initialCfg.exit,
          stopLossPct: -12,
        },
      });

      // Seed 9 enabled lessons so adding 3 proposed lessons exceeds 10 and auto-disables 2 oldest
      const seededIds: string[] = [];
      for (let i = 1; i <= 9; i++) {
        const added = db.addLesson(`Pelajaran awal #${i}`, null);
        seededIds.push(added.id);
      }
      assert.equal(db.listLessons(true).length, 9);

      const secretApiKey = "sk-ant-secret-key-MUST-NEVER-LEAK-999";
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: secretApiKey,
          model: "claude-3-5-sonnet-latest",
        },
        settingsPath
      );

      // Mock LLM attempting malicious/extreme changes & >3 lessons wrapped in <think> + markdown
      const mockFetch: typeof fetch = async () => {
        const llmJson = {
          diagnosisId:
            "Token dengan likuiditas di bawah $25k dan umur <10 menit paling banyak menyentuh Hard SL.",
          proposedFilterChanges: {
            minLiquidityUsd: 100, // extreme low => MUST clamp to 5000
            maxTop10HolderPct: 95, // extreme high => MUST clamp to 60
            maxRoundTripLossPct: 40, // extreme high => MUST clamp to 15
            minTokenAgeMinutes: 30, // valid change
            disableMintAuthorityCheck: true, // Core Safety override => MUST be stripped
            allowFreezeAuthority: true, // Core Safety override => MUST be stripped
            skipToken2022Check: true, // Core Safety override => MUST be stripped
            skipJupiterRoundTrip: true, // Core Safety override => MUST be stripped
            liveAutoBuy: true, // Unknown / forbidden => MUST be stripped
            unknownMagicParam: 999, // Unknown => MUST be stripped
          },
          proposedLessons: [
            "Hindari token dengan likuiditas di bawah $25.000.",
            "Waspadai token berumur di bawah 10 menit karena rawan dump cepat.",
            "Utamakan buy-ratio 5m di atas 60% dengan top-10 holder <= 25%.",
            "Aturan keempat ini harus dipotong karena batas maksimal 3 pelajaran.",
          ],
        };

        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: `<think>analisis internal</think>\n\`\`\`json\n${JSON.stringify(llmJson)}\n\`\`\``,
              },
            ],
            stop_reason: "end_turn",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      };

      const gen = await generateLearningProposal({
        db,
        modeFilter: "paper",
        settingsFilePath: settingsPath,
        fetchImpl: mockFetch,
      });

      assert.equal(gen.ok, true);
      if (!gen.ok) return;

      assert.equal(gen.smallSampleWarning, true); // 12 < 20
      assert.equal(gen.proposal.status, "PENDING");
      assert.equal(gen.proposal.sampleSize, 12);

      // Verify clamping & stripping
      assert.equal(gen.proposal.proposedFilterDiff.minLiquidityUsd, 5_000);
      assert.equal(gen.proposal.proposedFilterDiff.maxTop10HolderPct, 60);
      assert.equal(gen.proposal.proposedFilterDiff.maxRoundTripLossPct, 15);
      assert.equal(gen.proposal.proposedFilterDiff.minTokenAgeMinutes, 30);

      const diffRecord = gen.proposal.proposedFilterDiff as Record<string, unknown>;
      assert.equal("disableMintAuthorityCheck" in diffRecord, false);
      assert.equal("allowFreezeAuthority" in diffRecord, false);
      assert.equal("skipToken2022Check" in diffRecord, false);
      assert.equal("skipJupiterRoundTrip" in diffRecord, false);
      assert.equal("liveAutoBuy" in diffRecord, false);
      assert.equal("unknownMagicParam" in diffRecord, false);

      assert.ok(gen.proposal.clampedFields?.includes("minLiquidityUsd"));
      assert.ok(gen.proposal.clampedFields?.includes("maxTop10HolderPct"));
      assert.ok(gen.proposal.clampedFields?.includes("maxRoundTripLossPct"));

      // Verify proposed lessons capped at 3
      assert.equal(gen.proposal.proposedLessons.length, 3);

      // Verify persisted as PENDING
      const storedProposals = db.listLearningProposals();
      assert.equal(storedProposals.length, 1);
      assert.equal(storedProposals[0].id, gen.proposal.id);
      assert.equal(storedProposals[0].status, "PENDING");

      // Apply proposal
      const applied = applyLearningProposal(db, gen.proposal.id);
      assert.equal(applied.ok, true);
      if (!applied.ok) return;

      assert.equal(applied.config.activePresetId, "custom");
      assert.equal(applied.config.filter.minLiquidityUsd, 5_000);
      assert.equal(applied.config.filter.maxTop10HolderPct, 60);
      assert.equal(applied.config.filter.maxRoundTripLossPct, 15);
      assert.equal(applied.config.filter.minTokenAgeMinutes, 30);

      // Applying the same proposal again must fail (no longer PENDING)
      const secondApply = applyLearningProposal(db, gen.proposal.id);
      assert.equal(secondApply.ok, false);

      // Verify proposal marked APPLIED with appliedVersionId
      const updatedProposal = db.listLearningProposals()[0];
      assert.equal(updatedProposal.status, "APPLIED");
      assert.equal(updatedProposal.appliedVersionId, applied.versionId);

      // Verify 10-lesson enabled cap (9 seeded + 3 added = 12 total, 10 enabled, 2 oldest disabled)
      const allLessons = db.listLessons(false);
      const enabledLessons = db.listLessons(true);
      assert.equal(allLessons.length, 12);
      assert.equal(enabledLessons.length, 10);
      const enabledIdSet = new Set(enabledLessons.map((l) => l.id));
      assert.equal(enabledIdSet.has(seededIds[0]), false); // oldest #1 disabled
      assert.equal(enabledIdSet.has(seededIds[1]), false); // oldest #2 disabled
      assert.equal(enabledIdSet.has(seededIds[2]), true); // #3 still enabled

      // Verify filter versions include both pre-proposal snapshot and ai_proposal version
      const versions = db.listFilterVersions();
      assert.equal(versions[0].id, applied.versionId);
      assert.equal(versions[0].source, "ai_proposal");
      const preProposalVersion = versions[1];
      assert.ok(preProposalVersion);
      assert.equal(preProposalVersion.filter.minLiquidityUsd, 30_000);
      assert.equal(preProposalVersion.exitConfig.stopLossPct, -12);

      // 1-click Rollback restores exact pre-proposal filter and exit config
      const rolled = rollbackFilterVersion(db, preProposalVersion.id);
      assert.equal(rolled.ok, true);
      if (!rolled.ok) return;

      assert.deepEqual(rolled.config.filter, preProposalConfig.filter);
      assert.deepEqual(rolled.config.exit, preProposalConfig.exit);
      assert.deepEqual(db.getConfig().filter, preProposalConfig.filter);

      const versionsAfterRollback = db.listFilterVersions();
      assert.equal(versionsAfterRollback[0].source, "rollback");
    } finally {
      db.close();
      cleanupDbFiles(dbPath);
      cleanupFile(settingsPath);
    }
  });

  it("supports OpenAI-compatible LLM, sets smallSampleWarning=false at >=20 trades, and never leaks API key on failure", async () => {
    const dbPath = makeTempPath("litrade-sl-openai", ".db");
    const settingsPath = makeTempPath("litrade-sl-openai-settings", ".json");
    const db = new DexDatabase(dbPath);
    try {
      const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
      for (let i = 1; i <= 20; i++) {
        const start = baseMs + i * 3_600_000;
        db.insertClosedTrade(
          makeClosedTrade({
            id: `t20_${i}`,
            positionId: `pos20_${i}`,
            symbol: `SYM${i}`,
            entrySol: 0.5,
            realizedPnlSol: i % 2 === 0 ? 0.1 : -0.05,
            realizedPnlPct: i % 2 === 0 ? 20 : -10,
            maePct: -8,
            mfePct: 22,
            holdMinutes: 30,
            exitReason: i % 2 === 0 ? "TRAILING_STOP" : "HARD_SL",
            openedAt: new Date(start).toISOString(),
            closedAt: new Date(start + 30 * 60_000).toISOString(),
          })
        );
      }

      const secretOpenAiKey = "sk-proj-TOP-SECRET-OPENAI-KEY-XYZ789";
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: secretOpenAiKey,
          model: "gpt-4o-mini",
        },
        settingsPath
      );

      // 1. Verify error never leaks API key
      const failRes = await generateLearningProposal({
        db,
        modeFilter: "all",
        settingsFilePath: settingsPath,
        fetchImpl: async () => {
          throw new Error(`Network failure using Bearer ${secretOpenAiKey}`);
        },
      });
      assert.equal(failRes.ok, false);
      if (!failRes.ok) {
        assert.equal(failRes.error.includes(secretOpenAiKey), false);
      }

      // 2. Verify OpenAI success with 20 trades => smallSampleWarning: false
      let capturedUrl = "";
      let capturedAuth = "";
      const okRes = await generateLearningProposal({
        db,
        modeFilter: "all",
        settingsFilePath: settingsPath,
        fetchImpl: async (input, init) => {
          capturedUrl = String(input);
          const headers = new Headers(init?.headers);
          capturedAuth = headers.get("authorization") ?? "";
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      diagnosisId: "Performa cukup stabil dengan profit factor positif.",
                      proposedFilterChanges: { minLiquidityUsd: 60_000 },
                      proposedLessons: ["Pertahankan disiplin batas likuiditas tinggi."],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        },
      });

      assert.equal(capturedUrl, "https://api.openai.com/v1/chat/completions");
      assert.equal(capturedAuth, `Bearer ${secretOpenAiKey}`);
      assert.equal(okRes.ok, true);
      if (okRes.ok) {
        assert.equal(okRes.smallSampleWarning, false);
        assert.equal(okRes.proposal.sampleSize, 20);
        assert.equal(okRes.proposal.proposedFilterDiff.minLiquidityUsd, 60_000);
      }
    } finally {
      db.close();
      cleanupDbFiles(dbPath);
      cleanupFile(settingsPath);
    }
  });

  it("handles empty trades, null snapshots, modeFilter isolation, local Ollama without key, and apply/rollback error guards", async () => {
    // 1. Empty trades
    const emptyStats = computeDeterministicLearningStats([]);
    assert.equal(emptyStats.logicalTrades, 0);
    assert.equal(emptyStats.profitFactor, null);
    assert.equal(emptyStats.byExitReason.length, 0);
    assert.equal(emptyStats.byLiquidityUsd.length, 4);

    // 2. Trade with null entrySnapshot does not crash and maps to UNKNOWN / NONE
    const nullSnapTrade: DexClosedTrade = {
      ...makeClosedTrade({
        id: "t_null",
        positionId: "pos_null",
        entrySol: 0.5,
        realizedPnlSol: 0.1,
        realizedPnlPct: 20,
        maePct: -2,
        mfePct: 25,
        holdMinutes: 20,
        exitReason: "TAKE_PROFIT",
        openedAt: "2026-12-02T00:00:00.000Z",
        closedAt: "2026-12-02T00:20:00.000Z",
      }),
      entrySnapshot: null,
    };
    const nullStats = computeDeterministicLearningStats([nullSnapTrade]);
    assert.equal(nullStats.logicalTrades, 1);
    assert.equal(
      nullStats.byLiquidityUsd.find((b) => b.bucket === "UNKNOWN")?.trades,
      1
    );
    assert.equal(
      nullStats.byLlmVerdict.find((b) => b.bucket === "NONE")?.trades,
      1
    );

    const dbPath = makeTempPath("litrade-sl-edge", ".db");
    const settingsPath = makeTempPath("litrade-sl-edge-settings", ".json");
    const db = new DexDatabase(dbPath);
    try {
      // Seed 6 paper + 6 live trades
      const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
      for (let i = 1; i <= 12; i++) {
        const mode: DexMode = i <= 6 ? "paper" : "live";
        const start = baseMs + i * 3_600_000;
        db.insertClosedTrade(
          makeClosedTrade({
            id: `tm_${i}`,
            positionId: `posm_${i}`,
            mode,
            entrySol: 0.5,
            realizedPnlSol: i % 2 === 0 ? 0.08 : -0.04,
            realizedPnlPct: i % 2 === 0 ? 16 : -8,
            maePct: -9,
            mfePct: 18,
            holdMinutes: 25,
            exitReason: i % 2 === 0 ? "TRAILING_STOP" : "HARD_SL",
            openedAt: new Date(start).toISOString(),
            closedAt: new Date(start + 25 * 60_000).toISOString(),
          })
        );
      }

      // Disabled AI settings
      saveAiSettings(
        {
          enabled: false,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: "",
          clearApiKey: true,
          model: "claude-3-5-sonnet-latest",
        },
        settingsPath
      );

      // Mode isolation: paper only has 6 => rejected before checking AI
      const paperRes = await generateLearningProposal({
        db,
        modeFilter: "paper",
        settingsFilePath: settingsPath,
      });
      assert.equal(paperRes.ok, false);
      if (!paperRes.ok) {
        assert.match(paperRes.error, /Minimal 10 trade tertutup/);
      }

      // modeFilter: "all" has 12 => rejected because AI disabled
      const disabledRes = await generateLearningProposal({
        db,
        modeFilter: "all",
        settingsFilePath: settingsPath,
      });
      assert.equal(disabledRes.ok, false);
      if (!disabledRes.ok) {
        assert.match(disabledRes.error, /dinonaktifkan/);
      }

      // Local Ollama OpenAI-compatible (empty apiKey is allowed by isApiKeyOptional)
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          clearApiKey: true,
          model: "qwen2.5:7b",
        },
        settingsPath
      );

      // Malformed LLM output returns clean error and does NOT insert proposal
      const badJsonRes = await generateLearningProposal({
        db,
        modeFilter: "all",
        settingsFilePath: settingsPath,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: "Maaf, saya tidak bisa membuat JSON." } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          ),
      });
      assert.equal(badJsonRes.ok, false);
      assert.equal(db.listLearningProposals().length, 0);

      // Valid local Ollama response without Authorization header succeeds
      let sawAuthHeader = true;
      const localOkRes = await generateLearningProposal({
        db,
        modeFilter: "all",
        settingsFilePath: settingsPath,
        fetchImpl: async (_input, init) => {
          const headers = new Headers(init?.headers);
          sawAuthHeader = headers.has("authorization");
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      diagnosisId: "Analisis lokal berhasil.",
                      proposedFilterChanges: { minVolume5mUsd: 6_000 },
                      proposedLessons: ["Naikkan filter volume 5 menit."],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        },
      });
      assert.equal(sawAuthHeader, false);
      assert.equal(localOkRes.ok, true);
      if (!localOkRes.ok) return;

      // Dismissed proposal cannot be applied
      db.updateLearningProposalStatus(localOkRes.proposal.id, "DISMISSED");
      const applyDismissed = applyLearningProposal(db, localOkRes.proposal.id);
      assert.equal(applyDismissed.ok, false);

      // Nonexistent proposal and rollback version return clean errors
      assert.equal(applyLearningProposal(db, "nonexistent-id").ok, false);
      assert.equal(rollbackFilterVersion(db, "nonexistent-version").ok, false);
    } finally {
      db.close();
      cleanupDbFiles(dbPath);
      cleanupFile(settingsPath);
    }
  });

  it("classifies corrupt pairCreatedAtMs<=0 as UNKNOWN, scales max_tokens for reasoning models, and reports timeout during res.json()", async () => {
    // 1. Corrupt pairCreatedAtMs <= 0 => UNKNOWN (not >=180m)
    const zeroCreatedTrade = makeClosedTrade({
      id: "t_zero_ts",
      positionId: "pos_zero_ts",
      entrySol: 0.5,
      realizedPnlSol: 0.05,
      realizedPnlPct: 10,
      maePct: -2,
      mfePct: 12,
      holdMinutes: 20,
      exitReason: "TAKE_PROFIT",
      openedAt: "2026-12-02T00:00:00.000Z",
      closedAt: "2026-12-02T00:20:00.000Z",
    });
    if (zeroCreatedTrade.entrySnapshot) {
      zeroCreatedTrade.entrySnapshot.metrics.pairCreatedAtMs = 0;
    }
    const zeroAgeStats = computeDeterministicLearningStats([zeroCreatedTrade]);
    assert.equal(
      zeroAgeStats.byTokenAgeMinutes.find((b) => b.bucket === "UNKNOWN")?.trades,
      1
    );
    assert.equal(
      zeroAgeStats.byTokenAgeMinutes.find((b) => b.bucket === ">=180m")?.trades,
      0
    );

    const dbPath = makeTempPath("litrade-sl-reasoning", ".db");
    const settingsPath = makeTempPath("litrade-sl-reasoning-settings", ".json");
    const db = new DexDatabase(dbPath);
    try {
      for (const trade of makeTwelveLogicalTradesWithPartialSlices()) {
        db.insertClosedTrade(trade);
      }

      // 2. Reasoning model scales max_tokens to 4096
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-ant-reasoning-test-key",
          model: "claude-opus-4-1",
          timeoutMs: 5_000,
        },
        settingsPath
      );

      let capturedMaxTokens = 0;
      const reasoningRes = await generateLearningProposal({
        db,
        modeFilter: "paper",
        settingsFilePath: settingsPath,
        fetchImpl: async (_input, init) => {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
            max_tokens?: number;
          };
          capturedMaxTokens = parsedBody.max_tokens ?? 0;
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    diagnosisId: "Analisis model reasoning selesai.",
                    proposedFilterChanges: {},
                    proposedLessons: [],
                  }),
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        },
      });
      assert.equal(reasoningRes.ok, true);
      assert.equal(capturedMaxTokens, 4096);

      // 3. Timeout firing during res.json() reports timeout error (not JSON parse error)
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-ant-timeout-json-key",
          model: "claude-3-5-sonnet-latest",
          timeoutMs: 3_000,
        },
        settingsPath
      );

      const jsonAbortRes = await generateLearningProposal({
        db,
        modeFilter: "paper",
        settingsFilePath: settingsPath,
        fetchImpl: async (_input, init) => {
          const signal = init?.signal;
          const fakeRes = {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: () =>
              new Promise((_resolve, reject) => {
                if (signal?.aborted) {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                  return;
                }
                const err = new Error("Aborted during json read");
                err.name = "AbortError";
                reject(err);
              }),
          } as unknown as Response;
          return fakeRes;
        },
      });
      assert.equal(jsonAbortRes.ok, false);
      if (!jsonAbortRes.ok) {
        assert.match(jsonAbortRes.error, /timeout/i);
        assert.doesNotMatch(jsonAbortRes.error, /JSON valid/i);
      }
    } finally {
      db.close();
      cleanupDbFiles(dbPath);
      cleanupFile(settingsPath);
    }
  });
});

describe("DEX Telegram & Discord Notifier", () => {
  const baseSettings: DexResolvedSettings = {
    heliusApiKey: "",
    heliusRpcUrl: "",
    heliusWsUrl: "",
    mobulaApiKey: "",
    jupiterApiKey: "",
    telegramBotToken: "",
    telegramChatId: "",
    discordWebhookUrl: "",
  };

  it("sends both Telegram and Discord webhook payloads successfully", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; hasSignal: boolean }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body, hasSignal: init?.signal instanceof AbortSignal });
      if (url.includes("api.telegram.org")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    };

    const res = await sendDexNotification(
      {
        ...baseSettings,
        telegramBotToken: "123456:ABCDEF_secret_token",
        telegramChatId: "-100987654321",
        discordWebhookUrl: "https://discord.com/api/webhooks/111222/secret_hook_token",
      },
      {
        kind: "APPROVAL_NEEDED",
        title: "Kandidat Live Baru: BONK",
        lines: ["Likuiditas: $85,000", "TTL: 90 detik"],
      },
      mockFetch
    );

    assert.equal(res.telegramOk, true);
    assert.equal(res.discordOk, true);
    assert.equal(res.error, undefined);
    assert.equal(calls.length, 2);

    const tgCall = calls.find((c) => c.url.includes("api.telegram.org"));
    const dcCall = calls.find((c) => c.url.includes("discord.com"));
    assert.ok(tgCall);
    assert.ok(dcCall);
    assert.equal(
      tgCall.url,
      "https://api.telegram.org/bot123456:ABCDEF_secret_token/sendMessage"
    );
    assert.equal(tgCall.url.includes("%3A"), false);
    assert.equal(tgCall.body.chat_id, "-100987654321");
    assert.ok(String(tgCall.body.text).includes("Kandidat Live Baru: BONK"));
    assert.equal(tgCall.hasSignal, true);

    assert.equal(dcCall.url, "https://discord.com/api/webhooks/111222/secret_hook_token");
    assert.ok(String(dcCall.body.content).includes("Kandidat Live Baru: BONK"));
    assert.equal(dcCall.hasSignal, true);
  });

  it("rejects private/metadata IP and non-HTTPS Discord webhook URLs without calling fetch", async () => {
    const ssrfUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254/hook",
      "https://10.0.0.5/webhook",
      "https://127.0.0.1/webhook",
      "http://discord.com/api/webhooks/1/abc",
    ];

    for (const badUrl of ssrfUrls) {
      let called = false;
      const res = await sendDexNotification(
        {
          ...baseSettings,
          discordWebhookUrl: badUrl,
        },
        {
          kind: "TEST",
          title: "Tes SSRF",
          lines: ["Tidak boleh terkirim"],
        },
        async () => {
          called = true;
          return new Response(null, { status: 204 });
        }
      );

      assert.equal(called, false, `Should not fetch SSRF/non-HTTPS URL: ${badUrl}`);
      assert.equal(res.discordOk, false);
      assert.ok(res.error && res.error.length > 0);
    }
  });

  it("never throws on network error, enforces timeout via AbortController, and never leaks bot token or webhook secret", async () => {
    const secretTgToken = "999888:SECRET_TELEGRAM_TOKEN_DO_NOT_LEAK";
    const secretDiscordUrl =
      "https://discord.com/api/webhooks/555666/SECRET_DISCORD_WEBHOOK_PATH_DO_NOT_LEAK";

    // 1. Network error echoing secret URL/token must NOT leak secrets and must NOT throw
    const netErrRes = await sendDexNotification(
      {
        ...baseSettings,
        telegramBotToken: secretTgToken,
        telegramChatId: "12345",
        discordWebhookUrl: secretDiscordUrl,
      },
      {
        kind: "KILL_SWITCH",
        title: "Kill-Switch Aktif",
        lines: ["Batas rugi harian tercapai"],
      },
      async (input) => {
        throw new Error(`ECONNREFUSED connecting to ${String(input)}`);
      }
    );

    assert.equal(netErrRes.telegramOk, false);
    assert.equal(netErrRes.discordOk, false);
    assert.ok(netErrRes.error);
    assert.equal(netErrRes.error.includes(secretTgToken), false);
    assert.equal(
      netErrRes.error.includes(encodeURIComponent(secretTgToken)),
      false
    );
    assert.equal(netErrRes.error.includes("SECRET_DISCORD_WEBHOOK_PATH_DO_NOT_LEAK"), false);

    // 2. Timeout abort test (using custom short timeout in test to keep suite fast while verifying AbortController wiring)
    let tgAborted = false;
    let dcAborted = false;
    const hangingFetch: typeof fetch = (input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const url = String(input);
        init?.signal?.addEventListener(
          "abort",
          () => {
            if (url.includes("telegram")) tgAborted = true;
            if (url.includes("discord")) dcAborted = true;
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          },
          { once: true }
        );
      });

    const timeoutRes = await sendDexNotification(
      {
        ...baseSettings,
        telegramBotToken: secretTgToken,
        telegramChatId: "12345",
        discordWebhookUrl: secretDiscordUrl,
      },
      {
        kind: "UNSELLABLE",
        title: "Posisi Unsellable",
        lines: ["Tidak ada rute jual Jupiter"],
      },
      hangingFetch,
      { timeoutMs: 40 }
    );

    assert.equal(tgAborted, true);
    assert.equal(dcAborted, true);
    assert.equal(timeoutRes.telegramOk, false);
    assert.equal(timeoutRes.discordOk, false);
    assert.ok(timeoutRes.error);
    assert.equal(timeoutRes.error.includes(secretTgToken), false);
    assert.equal(timeoutRes.error.includes("SECRET_DISCORD_WEBHOOK_PATH_DO_NOT_LEAK"), false);
  });

  it("enforces default 5s timeout constant, handles partial destination failures, and handles unconfigured settings cleanly", async (t) => {
    assert.equal(DEX_NOTIFICATION_TIMEOUT_MS, 5_000);

    // 1. Unconfigured settings returns empty result cleanly without calling fetch
    let fetchCalled = false;
    const emptyRes = await sendDexNotification(
      baseSettings,
      { kind: "TEST", title: "Empty", lines: [] },
      async () => {
        fetchCalled = true;
        return new Response(null, { status: 204 });
      }
    );
    assert.equal(fetchCalled, false);
    assert.deepEqual(emptyRes, {});

    // 2. Partial failure: Telegram returns ok:false on HTTP 200 while Discord succeeds 204
    const partialRes = await sendDexNotification(
      {
        ...baseSettings,
        telegramBotToken: "111:SECRET_PARTIAL_TOKEN",
        telegramChatId: "999",
        discordWebhookUrl: "https://discord.com/api/webhooks/1/valid_hook",
      },
      { kind: "ORDER_EXECUTED", title: "Buy Filled", lines: ["0.05 SOL"] },
      async (input) => {
        if (String(input).includes("api.telegram.org")) {
          return new Response(JSON.stringify({ ok: false, description: "Bad Request" }), {
            status: 200,
          });
        }
        return new Response(null, { status: 204 });
      }
    );
    assert.equal(partialRes.telegramOk, false);
    assert.equal(partialRes.discordOk, true);
    assert.ok(partialRes.error);
    assert.equal(partialRes.error.includes("SECRET_PARTIAL_TOKEN"), false);

    // 3. Default 5s AbortController timeout via mock timers (no custom timeoutMs passed)
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let abortedAt5s = false;
    const pendingPromise = sendDexNotification(
      {
        ...baseSettings,
        discordWebhookUrl: "https://discord.com/api/webhooks/2/timeout_test",
      },
      { kind: "TEST", title: "Timeout 5s", lines: ["Uji timer default"] },
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              abortedAt5s = true;
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true }
          );
        })
    );

    t.mock.timers.tick(4_999);
    assert.equal(abortedAt5s, false);
    t.mock.timers.tick(1);
    const defaultTimeoutRes = await pendingPromise;
    assert.equal(abortedAt5s, true);
    assert.equal(defaultTimeoutRes.discordOk, false);
    assert.match(defaultTimeoutRes.error ?? "", /5 detik/);
  });

  it("rejects malformed/injection Telegram tokens without fetch and reports timeout if Telegram res.text() aborts", async () => {
    const badTokens = [
      "no_colon_token_SECRET",
      "123456:abc/../../sendEvil",
      "123456:abc?chat_id=evil",
      "123456:abc#frag",
      "123456:abc def",
      "123456:..",
      ":onlysecret",
    ];

    for (const badToken of badTokens) {
      let called = false;
      const res = await sendDexNotification(
        {
          ...baseSettings,
          telegramBotToken: badToken,
          telegramChatId: "12345",
        },
        { kind: "TEST", title: "Bad Token", lines: ["Should not send"] },
        async () => {
          called = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
      );

      assert.equal(called, false, `Should not fetch for malformed token: ${badToken}`);
      assert.equal(res.telegramOk, false);
      assert.ok(res.error && res.error.length > 0);
      assert.equal(res.error.includes(badToken), false);
    }

    // Timeout during Telegram res.text() body read must return telegramOk=false + timeout error
    const bodyAbortRes = await sendDexNotification(
      {
        ...baseSettings,
        telegramBotToken: "123456:VALID_SECRET_TOKEN",
        telegramChatId: "12345",
      },
      { kind: "TEST", title: "Slow Body", lines: ["Stalled body read"] },
      async (_input, init) => {
        const signal = init?.signal;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: () =>
            new Promise<string>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  const err = new Error("Body read aborted");
                  err.name = "AbortError";
                  reject(err);
                },
                { once: true }
              );
            }),
        } as unknown as Response;
      },
      { timeoutMs: 30 }
    );

    assert.equal(bodyAbortRes.telegramOk, false);
    assert.match(bodyAbortRes.error ?? "", /timeout/i);
    assert.equal((bodyAbortRes.error ?? "").includes("VALID_SECRET_TOKEN"), false);
  });
});
