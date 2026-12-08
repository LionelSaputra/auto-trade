import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { DexDatabase, getDexDbPath } from "../src/lib/dex/db";
import {
  createDefaultDexConfig,
  DEX_FILTER_PRESETS,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
} from "../src/lib/dex/presets";
import type {
  DexClosedTrade,
  DexEntrySnapshot,
  DexLearningProposal,
  DexPairSnapshot,
  DexPosition,
  DexSafetyReport,
  JupiterQuoteResponse,
} from "../src/lib/dex/types";

function makeTempDbPath(label: string): string {
  return path.join(
    os.tmpdir(),
    `litrade-dex-db-${label}-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}.db`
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

function makeSamplePair(mint = "MintAlpha1111111111111111111111111111111111"): DexPairSnapshot {
  return {
    mint,
    symbol: "ALPHA",
    name: "Alpha Token",
    pairAddress: "PairAlpha1111111111111111111111111111111111",
    dexId: "raydium",
    priceUsd: 0.00125,
    priceNative: 0.000008,
    liquidityUsd: 85_000,
    volume5mUsd: 12_000,
    volume1hUsd: 60_000,
    volume24hUsd: 240_000,
    fdvUsd: 500_000,
    marketCapUsd: 500_000,
    buys5m: 45,
    sells5m: 20,
    buys1h: 180,
    sells1h: 110,
    priceChange5mPct: 8.5,
    priceChange1hPct: 24.0,
    pairCreatedAtMs: Date.parse("2026-12-03T05:00:00.000Z"),
    hasSocials: true,
    source: "dexscreener_profile",
    fetchedAt: "2026-12-03T07:00:00.000Z",
  };
}

function makeSampleSafety(): DexSafetyReport {
  return {
    passed: true,
    corePassed: true,
    failedReasons: [],
    warnings: [],
    helius: {
      mint: "MintAlpha1111111111111111111111111111111111",
      tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      isToken2022: false,
      decimals: 6,
      supplyRaw: "1000000000000000",
      mintAuthority: null,
      freezeAuthority: null,
      extensions: [],
      hasPermanentDelegate: false,
      isNonTransferable: false,
      hasTransferHook: false,
      transferFeePct: 0,
      top10RawPct: 24.5,
      top10ExLpPct: 14.2,
      excludedLpVaultCount: 1,
      largestHolderPct: 4.1,
    },
    mobula: {
      available: true,
      isHoneypot: false,
      devHoldingsPct: 1.5,
      insidersHoldingsPct: 2.0,
      bundlersHoldingsPct: 3.1,
      snipersHoldingsPct: 1.2,
      top10HoldingsPct: 15.0,
      buyTaxPct: 0,
      sellTaxPct: 0,
      lpLockedPct: 95,
      holdersCount: 1200,
    },
    buyInLamports: "50000000",
    buyOutAmountRaw: "123456789012345678",
    sellOutLamports: "49100000",
    roundTripLossPct: 1.8,
    buyPriceImpactPct: 0.4,
    sellPriceImpactPct: 0.45,
    checkedAt: "2026-12-03T07:00:01.000Z",
  };
}

function makeSampleQuote(outputMint = "MintAlpha1111111111111111111111111111111111"): JupiterQuoteResponse {
  return {
    inputMint: SOL_MINT,
    inAmount: "50000000",
    outputMint,
    outAmount: "9876543210987654321",
    otherAmountThreshold: "9679012346767901234",
    swapMode: "ExactIn",
    slippageBps: 200,
    priceImpactPct: "0.0042",
    routePlan: [{ swapInfo: { label: "Raydium" } }],
  };
}

function makeSampleSnapshot(mint?: string): DexEntrySnapshot {
  return {
    metrics: makeSamplePair(mint),
    safety: makeSampleSafety(),
    llm: {
      verdict: "PASS",
      confidence: 82,
      riskFlags: [],
      summaryId: "Likuiditas sehat dan otoritas mint/freeze sudah dicabut.",
      model: "gpt-4o-mini",
      latencyMs: 920,
      evaluatedAt: "2026-12-03T07:00:02.000Z",
    },
  };
}

function makeSamplePosition(overrides: Partial<DexPosition> = {}): DexPosition {
  const mint = overrides.mint ?? "MintAlpha1111111111111111111111111111111111";
  return {
    id: "pos-1",
    mode: "paper",
    status: "OPEN",
    mint,
    symbol: "ALPHA",
    name: "Alpha Token",
    pairAddress: "PairAlpha1111111111111111111111111111111111",
    decimals: 9,
    tokenProgramId: SPL_TOKEN_PROGRAM_ID,
    ataAddress: "AtaAlpha11111111111111111111111111111111111",
    entryPriceUsd: 0.00125,
    entrySol: 0.5,
    entryFeesSol: 0.0005,
    // Intentionally > Number.MAX_SAFE_INTEGER to verify exact TEXT/BigInt round-trip
    initialTokenAmount: "18446744073709551615",
    remainingTokenAmount: "18446744073709551615",
    currentValueSol: 0.56,
    unrealizedPnlPct: 12.0,
    peakPnlPct: 15.0,
    lowestPnlPct: -2.0,
    stopLossPct: -15,
    tp1Hit: false,
    trailingActive: false,
    entryTxSig: null,
    pendingTxSig: null,
    exitRetryCount: 0,
    lastExitError: null,
    entrySnapshot: makeSampleSnapshot(mint),
    openedAt: "2026-12-03T07:00:05.000Z",
    updatedAt: "2026-12-03T07:05:00.000Z",
    ...overrides,
  };
}

function makeSampleClosedTrade(overrides: Partial<DexClosedTrade> = {}): DexClosedTrade {
  const mint = overrides.mint ?? "MintAlpha1111111111111111111111111111111111";
  return {
    id: "trade-1",
    positionId: "pos-1",
    mode: "paper",
    mint,
    symbol: "ALPHA",
    name: "Alpha Token",
    isPartialSlice: false,
    soldTokenAmount: "18446744073709551615",
    entrySol: 0.5,
    grossExitSol: 0.66,
    feesSol: 0.001,
    rentRecoveredSol: 0.00204,
    exitSol: 0.66104,
    realizedPnlSol: 0.16104,
    realizedPnlPct: 32.208,
    maePct: -4.2,
    mfePct: 35.1,
    holdMinutes: 22.5,
    exitReason: "Take-Profit",
    entryTxSig: "sig_entry_1",
    exitTxSig: "sig_exit_1",
    ataClosed: true,
    entrySnapshot: makeSampleSnapshot(mint),
    openedAt: "2026-12-03T07:00:05.000Z",
    closedAt: "2026-12-03T07:22:35.000Z",
    ...overrides,
  };
}

describe("DexDatabase (node:sqlite Persistence Layer)", () => {
  it("resolves default and custom DB paths via getDexDbPath", () => {
    assert.equal(getDexDbPath(), path.join(process.cwd(), ".litrade.dex.db"));
    assert.equal(getDexDbPath("   "), path.join(process.cwd(), ".litrade.dex.db"));
    const custom = makeTempDbPath("path-check");
    assert.equal(getDexDbPath(custom), custom);
  });

  it("bootstraps all 9 tables with WAL mode, default config, and initial v1 filter version without duplicating seed on reopen", () => {
    const tmpDb = makeTempDbPath("bootstrap");
    let db: DexDatabase | null = null;
    let raw: DatabaseSync | null = null;
    let reopened: DexDatabase | null = null;
    try {
      db = new DexDatabase(tmpDb);

      const cfg = db.getConfig();
      const defaults = createDefaultDexConfig(cfg.updatedAt);
      assert.deepEqual(cfg, defaults);

      const versions = db.listFilterVersions();
      assert.equal(versions.length, 1);
      assert.equal(versions[0].label, "v1 — Preset Konservatif");
      assert.equal(versions[0].source, "preset");
      assert.deepEqual(versions[0].filter, defaults.filter);
      assert.deepEqual(versions[0].exitConfig, defaults.exit);

      db.close();
      db = null;

      // Inspect raw SQLite schema & journal mode directly
      raw = new DatabaseSync(tmpDb, { readOnly: true });
      const journalRow = raw.prepare("PRAGMA journal_mode").get() as
        | { journal_mode?: string }
        | undefined;
      assert.equal(journalRow?.journal_mode?.toLowerCase(), "wal");

      const tables = raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all()
        .map((r) => String(r.name));
      assert.deepEqual(tables, [
        "closed_trades",
        "dex_config",
        "filter_versions",
        "learning_proposals",
        "lesson_memory",
        "mode_state",
        "pending_approvals",
        "positions",
        "scan_events",
      ]);
      raw.close();
      raw = null;

      // Reopening must not duplicate the seeded v1 filter version
      reopened = new DexDatabase(tmpDb);
      assert.equal(reopened.listFilterVersions().length, 1);
    } finally {
      reopened?.close();
      raw?.close();
      db?.close();
      cleanupDbFiles(tmpDb);
    }
  });

  it("persists saveConfig changes and resetBootEphemeralFlags forces liveAutoBuy = false while preserving mode and presets", () => {
    const tmpDb = makeTempDbPath("config-boot");
    let db: DexDatabase | null = null;
    try {
      db = new DexDatabase(tmpDb);
      const initial = db.getConfig();
      const updated = db.saveConfig({
        ...initial,
        mode: "live",
        liveAutoBuy: true,
        strictMobulaInPaper: true,
        activePresetId: "balanced",
        filter: { ...DEX_FILTER_PRESETS.balanced },
        paperBalanceSol: 8.75,
      });

      assert.equal(updated.mode, "live");
      assert.equal(updated.liveAutoBuy, true);
      assert.equal(updated.strictMobulaInPaper, true);
      assert.equal(updated.activePresetId, "balanced");
      assert.equal(updated.paperBalanceSol, 8.75);

      db.resetBootEphemeralFlags();

      const afterReset = db.getConfig();
      assert.equal(afterReset.liveAutoBuy, false);
      assert.equal(afterReset.mode, "live");
      assert.equal(afterReset.strictMobulaInPaper, true);
      assert.equal(afterReset.activePresetId, "balanced");
      assert.deepEqual(afterReset.filter, DEX_FILTER_PRESETS.balanced);
      assert.equal(afterReset.paperBalanceSol, 8.75);
    } finally {
      db?.close();
      cleanupDbFiles(tmpDb);
    }
  });

  it("isolates Paper and Live mode_state strictly and auto-rolls over on new dayKey", () => {
    const tmpDb = makeTempDbPath("mode-state");
    let db: DexDatabase | null = null;
    try {
      db = new DexDatabase(tmpDb);

      const paperDay1 = db.getModeState("paper", "2026-12-03");
      const liveDay1 = db.getModeState("live", "2026-12-03");
      assert.equal(paperDay1.mode, "paper");
      assert.equal(paperDay1.dayKey, "2026-12-03");
      assert.equal(paperDay1.killSwitchActive, false);
      assert.equal(paperDay1.startOfDayEquitySol, 10);
      assert.equal(liveDay1.mode, "live");
      assert.equal(liveDay1.killSwitchActive, false);
      assert.equal(liveDay1.startOfDayEquitySol, 0);

      // Trigger Paper Kill-Switch -> Live MUST remain completely untouched
      db.saveModeState({
        ...paperDay1,
        killSwitchActive: true,
        killSwitchReason: "Loss harian -5.2% melewati batas -5%",
        consecutiveLosses: 4,
      });

      const paperTriggered = db.getModeState("paper", "2026-12-03");
      const liveStillClean = db.getModeState("live", "2026-12-03");
      assert.equal(paperTriggered.killSwitchActive, true);
      assert.equal(paperTriggered.consecutiveLosses, 4);
      assert.equal(liveStillClean.killSwitchActive, false);
      assert.equal(liveStillClean.killSwitchReason, null);
      assert.equal(liveStillClean.consecutiveLosses, 0);

      // Update Paper cash + open MTM and trigger Live kill-switch too
      const cfg = db.getConfig();
      db.saveConfig({ ...cfg, paperBalanceSol: 8.5 });
      db.upsertPosition(
        makeSamplePosition({
          id: "pos-paper-open",
          mode: "paper",
          status: "OPEN",
          currentValueSol: 0.7,
        })
      );
      db.upsertPosition(
        makeSamplePosition({
          id: "pos-paper-unsellable",
          mode: "paper",
          status: "UNSELLABLE",
          mint: "MintRug111111111111111111111111111111111111",
          currentValueSol: 0.5, // Parked UNSELLABLE must not inflate start-of-day equity
        })
      );
      db.saveModeState({
        ...liveStillClean,
        killSwitchActive: true,
        killSwitchReason: "Live loss -0.16 SOL",
        consecutiveLosses: 3,
      });

      // Roll over ONLY Paper to next day -> Paper resets & recalculates startOfDayEquitySol (8.5 + 0.7 = 9.2), Live stays on 2026-12-03
      const paperDay2 = db.getModeState("paper", "2026-12-04");
      assert.equal(paperDay2.dayKey, "2026-12-04");
      assert.equal(paperDay2.killSwitchActive, false);
      assert.equal(paperDay2.killSwitchReason, null);
      assert.equal(paperDay2.consecutiveLosses, 0);
      assert.ok(Math.abs(paperDay2.startOfDayEquitySol - 9.2) < 1e-9);

      const liveStillDay1 = db.getModeState("live", "2026-12-03");
      assert.equal(liveStillDay1.killSwitchActive, true);
      assert.equal(liveStillDay1.consecutiveLosses, 3);

      // Rolling over Live to 2026-12-04 resets Live cleanly
      const liveDay2 = db.getModeState("live", "2026-12-04");
      assert.equal(liveDay2.dayKey, "2026-12-04");
      assert.equal(liveDay2.killSwitchActive, false);
      assert.equal(liveDay2.killSwitchReason, null);
      assert.equal(liveDay2.consecutiveLosses, 0);
    } finally {
      db?.close();
      cleanupDbFiles(tmpDb);
    }
  });

  it("claims pending approvals atomically across concurrent connections and distinguishes NOT_FOUND, ALREADY_RESOLVED, EXPIRED", () => {
    const tmpDb = makeTempDbPath("approvals");
    let db1: DexDatabase | null = null;
    let db2: DexDatabase | null = null;
    try {
      db1 = new DexDatabase(tmpDb);
      db2 = new DexDatabase(tmpDb);

      // Unknown ID -> NOT_FOUND
      assert.deepEqual(
        db1.claimApprovalForExecution("missing-id", "2026-12-03T07:01:00.000Z"),
        { ok: false, reason: "NOT_FOUND" }
      );

      // Create active pending approval
      const active = db1.createPendingApproval({
        id: "appr-active",
        mint: "MintAlpha1111111111111111111111111111111111",
        symbol: "ALPHA",
        name: "Alpha Token",
        pairAddress: "PairAlpha1111111111111111111111111111111111",
        tradeSizeSol: 0.05,
        quote: makeSampleQuote(),
        metrics: makeSamplePair(),
        safety: makeSampleSafety(),
        llm: makeSampleSnapshot().llm,
        status: "PENDING",
        note: null,
        expiresAt: "2026-12-03T07:02:30.000Z",
      });
      assert.equal(active.status, "PENDING");
      assert.equal(active.resolvedAt, null);

      // First claim succeeds
      const firstClaim = db1.claimApprovalForExecution(
        "appr-active",
        "2026-12-03T07:01:00.000Z"
      );
      assert.equal(firstClaim.ok, true);
      if (firstClaim.ok) {
        assert.equal(firstClaim.item.status, "APPROVING");
        assert.equal(firstClaim.item.quote.outAmount, "9876543210987654321");
      }

      // Second concurrent claim from a second connection fails with ALREADY_RESOLVED
      const secondClaim = db2.claimApprovalForExecution(
        "appr-active",
        "2026-12-03T07:01:01.000Z"
      );
      assert.deepEqual(secondClaim, { ok: false, reason: "ALREADY_RESOLVED" });

      // Resolve approval -> APPROVED
      db1.resolvePendingApproval("appr-active", "APPROVED", "tx:sig123");
      const approvedList = db1.listPendingApprovals("APPROVED");
      assert.equal(approvedList.length, 1);
      assert.equal(approvedList[0].note, "tx:sig123");
      assert.ok(approvedList[0].resolvedAt !== null);

      // Claiming already-APPROVED fails with ALREADY_RESOLVED
      assert.deepEqual(
        db1.claimApprovalForExecution("appr-active", "2026-12-03T07:01:05.000Z"),
        { ok: false, reason: "ALREADY_RESOLVED" }
      );

      // Create another pending approval to test EXPIRED boundary (including non-.000Z ISO normalization)
      db1.createPendingApproval({
        id: "appr-expiring",
        mint: "MintBeta11111111111111111111111111111111111",
        symbol: "BETA",
        name: "Beta Token",
        pairAddress: "PairBeta11111111111111111111111111111111111",
        tradeSizeSol: 0.05,
        quote: makeSampleQuote("MintBeta11111111111111111111111111111111111"),
        metrics: makeSamplePair("MintBeta11111111111111111111111111111111111"),
        safety: makeSampleSafety(),
        llm: null,
        status: "PENDING",
        expiresAt: "2026-12-03T07:05:00Z",
      });

      // Exact boundary equality (nowIso === expiresAt) -> EXPIRED
      assert.deepEqual(
        db1.claimApprovalForExecution("appr-expiring", "2026-12-03T07:05:00.000Z"),
        { ok: false, reason: "EXPIRED" }
      );
      // Past expiry -> EXPIRED
      assert.deepEqual(
        db1.claimApprovalForExecution("appr-expiring", "2026-12-03T07:06:00.000Z"),
        { ok: false, reason: "EXPIRED" }
      );

      // Add a still-valid PENDING and an in-flight APPROVING approval to verify expireStaleApprovals scope
      db1.createPendingApproval({
        id: "appr-fresh",
        mint: "MintGamma1111111111111111111111111111111111",
        symbol: "GAMMA",
        name: "Gamma Token",
        pairAddress: "PairGamma1111111111111111111111111111111111",
        tradeSizeSol: 0.05,
        quote: makeSampleQuote("MintGamma1111111111111111111111111111111111"),
        metrics: makeSamplePair("MintGamma1111111111111111111111111111111111"),
        safety: makeSampleSafety(),
        llm: null,
        status: "PENDING",
        expiresAt: "2026-12-03T07:10:00.000Z",
      });
      db1.createPendingApproval({
        id: "appr-inflight",
        mint: "MintDelta1111111111111111111111111111111111",
        symbol: "DELTA",
        name: "Delta Token",
        pairAddress: "PairDelta1111111111111111111111111111111111",
        tradeSizeSol: 0.05,
        quote: makeSampleQuote("MintDelta1111111111111111111111111111111111"),
        metrics: makeSamplePair("MintDelta1111111111111111111111111111111111"),
        safety: makeSampleSafety(),
        llm: null,
        status: "PENDING",
        expiresAt: "2026-12-03T07:05:30.000Z",
      });
      assert.equal(
        db1.claimApprovalForExecution("appr-inflight", "2026-12-03T07:05:00.000Z").ok,
        true
      );

      // expireStaleApprovals at 07:06:00 should ONLY expire appr-expiring (not appr-fresh, not appr-inflight)
      const expiredCount = db1.expireStaleApprovals("2026-12-03T07:06:00.000Z");
      assert.equal(expiredCount, 1);
      assert.equal(db1.listPendingApprovals("EXPIRED").length, 1);
      assert.equal(db1.listPendingApprovals("EXPIRED")[0].id, "appr-expiring");
      assert.equal(db1.listPendingApprovals("PENDING").length, 1);
      assert.equal(db1.listPendingApprovals("PENDING")[0].id, "appr-fresh");
      assert.equal(db1.listPendingApprovals("APPROVING").length, 1);
      assert.equal(db1.listPendingApprovals("APPROVING")[0].id, "appr-inflight");

      // Claiming already-EXPIRED returns EXPIRED
      assert.deepEqual(
        db1.claimApprovalForExecution("appr-expiring", "2026-12-03T07:06:05.000Z"),
        { ok: false, reason: "EXPIRED" }
      );
    } finally {
      db2?.close();
      db1?.close();
      cleanupDbFiles(tmpDb);
    }
  });

  it("inserts, lists, and prunes scan_events by both row cap and max age", () => {
    const tmpDb = makeTempDbPath("scan-events");
    let db: DexDatabase | null = null;
    let raw: DatabaseSync | null = null;
    try {
      db = new DexDatabase(tmpDb);

      const insertedIds: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const ev = db.insertScanEvent({
          mint: `MintScan${i}`,
          symbol: `SYM${i}`,
          name: `Token ${i}`,
          source: "dexscreener_profile",
          stage: "FILTER_REJECTED",
          mode: "paper",
          reasons: [`Likuiditas rendah #${i}`],
          metrics: makeSamplePair(`MintScan${i}`),
          safety: null,
          llm: null,
        });
        insertedIds.push(ev.id);
      }

      // Prune to keep 5 newest
      const prunedByCap = db.pruneScanEvents(5, 14);
      assert.equal(prunedByCap, 5);

      const remaining = db.listScanEvents(20);
      assert.equal(remaining.length, 5);
      // Newest first: SYM10, SYM9, SYM8, SYM7, SYM6
      assert.deepEqual(
        remaining.map((e) => e.symbol),
        ["SYM10", "SYM9", "SYM8", "SYM7", "SYM6"]
      );

      // Backdate 2 rows beyond 14 days to verify age-based pruning
      raw = new DatabaseSync(tmpDb);
      const oldDate = new Date(Date.now() - 20 * 86_400_000).toISOString();
      raw
        .prepare("UPDATE scan_events SET created_at = ? WHERE symbol IN ('SYM6', 'SYM7')")
        .run(oldDate);
      raw.close();
      raw = null;

      const prunedByAge = db.pruneScanEvents(20_000, 14);
      assert.equal(prunedByAge, 2);
      assert.deepEqual(
        db.listScanEvents(20).map((e) => e.symbol),
        ["SYM10", "SYM9", "SYM8"]
      );
    } finally {
      raw?.close();
      db?.close();
      cleanupDbFiles(tmpDb);
    }
  });

  it("supports full CRUD for positions, closed_trades, filter_versions, learning_proposals, and lesson_memory", () => {
    const tmpDb = makeTempDbPath("crud");
    let db: DexDatabase | null = null;
    try {
      db = new DexDatabase(tmpDb);

      // Positions (upsert, update, filters, BigInt string fidelity, delete)
      const p1 = makeSamplePosition({ id: "pos-p1", mode: "paper", status: "OPEN" });
      const p2 = makeSamplePosition({
        id: "pos-l1",
        mode: "live",
        status: "UNSELLABLE",
        mint: "MintLive11111111111111111111111111111111111",
        tp1Hit: true,
        trailingActive: true,
        pendingTxSig: "sig_pending_1",
        exitRetryCount: 3,
        lastExitError: "No Jupiter route",
      });
      db.upsertPosition(p1);
      db.upsertPosition(p2);

      const loadedP1 = db.getPosition("pos-p1");
      assert.deepEqual(loadedP1, p1);
      assert.equal(loadedP1?.initialTokenAmount, "18446744073709551615");

      // Update existing position
      db.upsertPosition({
        ...p1,
        remainingTokenAmount: "9223372036854775808",
        tp1Hit: true,
        trailingActive: true,
        stopLossPct: 2,
      });
      assert.equal(db.getPosition("pos-p1")?.remainingTokenAmount, "9223372036854775808");
      assert.equal(db.getPosition("pos-p1")?.tp1Hit, true);

      assert.equal(db.listPositions().length, 2);
      assert.equal(db.listPositions({ mode: "live" }).length, 1);
      assert.equal(db.listPositions({ statuses: ["OPEN"] }).length, 1);
      assert.equal(db.listPositions({ mode: "live", statuses: ["UNSELLABLE"] }).length, 1);
      assert.deepEqual(db.listPositions({ statuses: [] }), []);

      db.deletePosition("pos-p1");
      assert.equal(db.getPosition("pos-p1"), null);
      assert.equal(db.listPositions().length, 1);

      // Closed trades & mode-isolated getLastTradedAt
      const t1 = makeSampleClosedTrade({
        id: "tr-1",
        mode: "paper",
        mint: "MintShared",
        closedAt: "2026-12-03T07:10:00.000Z",
      });
      const t2 = makeSampleClosedTrade({
        id: "tr-2",
        mode: "paper",
        mint: "MintShared",
        isPartialSlice: true,
        closedAt: "2026-12-03T07:20:00.000Z",
      });
      const t3 = makeSampleClosedTrade({
        id: "tr-3",
        mode: "live",
        mint: "MintShared",
        closedAt: "2026-12-03T07:05:00.000Z",
      });
      db.insertClosedTrade(t1);
      db.insertClosedTrade(t2);
      db.insertClosedTrade(t3);

      assert.equal(db.listClosedTrades().length, 3);
      assert.equal(db.listClosedTrades({ mode: "paper" }).length, 2);
      assert.equal(db.listClosedTrades({ mode: "paper", limit: 1 })[0].id, "tr-2");
      assert.deepEqual(db.listClosedTrades({ mode: "live" })[0], t3);
      assert.equal(db.getLastTradedAt("paper", "MintShared"), "2026-12-03T07:20:00.000Z");
      assert.equal(db.getLastTradedAt("live", "MintShared"), "2026-12-03T07:05:00.000Z");
      assert.equal(db.getLastTradedAt("paper", "MintNeverTraded"), null);

      // Filter versions
      const savedVersion = db.saveFilterVersion({
        label: "v2 — Preset Seimbang",
        source: "manual",
        filter: { ...DEX_FILTER_PRESETS.balanced },
        exitConfig: { ...db.getConfig().exit },
        note: "Penyesuaian manual",
      });
      assert.deepEqual(db.getFilterVersion(savedVersion.id), savedVersion);
      assert.equal(db.getFilterVersion("unknown-version"), null);
      const versions = db.listFilterVersions(5);
      assert.equal(versions.length, 2);
      assert.equal(versions[0].id, savedVersion.id);

      // Learning proposals
      const proposal: DexLearningProposal = {
        id: "prop-1",
        modeFilter: "paper",
        sampleSize: 15,
        stats: { winRate: 0.4, expectancySol: -0.02 },
        diagnosisId: "Terlalu banyak entry di likuiditas tipis.",
        proposedFilterDiff: { minLiquidityUsd: 60_000 },
        clampedFields: ["maxTop10HolderPct"],
        proposedLessons: ["Hindari token dengan rasio beli < 58%."],
        status: "PENDING",
        appliedVersionId: null,
        createdAt: "2026-12-03T08:00:00.000Z",
      };
      db.insertLearningProposal(proposal);
      assert.deepEqual(db.listLearningProposals()[0], proposal);

      db.updateLearningProposalStatus("prop-1", "APPLIED", savedVersion.id);
      const updatedProp = db.listLearningProposals()[0];
      assert.equal(updatedProp.status, "APPLIED");
      assert.equal(updatedProp.appliedVersionId, savedVersion.id);

      // Updating status without appliedVersionId preserves existing appliedVersionId
      db.updateLearningProposalStatus("prop-1", "DISMISSED");
      const dismissedProp = db.listLearningProposals()[0];
      assert.equal(dismissedProp.status, "DISMISSED");
      assert.equal(dismissedProp.appliedVersionId, savedVersion.id);

      // Lesson memory
      const l1 = db.addLesson("Waspadai token umur < 15 menit saat volume tipis.", "prop-1");
      const l2 = db.addLesson("Prioritaskan likuiditas >= $50k.", null);
      assert.equal(l1.enabled, true);
      assert.equal(l1.sourceProposalId, "prop-1");
      assert.equal(db.listLessons().length, 2);
      assert.equal(db.listLessons(true).length, 2);

      db.setLessonEnabled(l1.id, false);
      assert.equal(db.listLessons(true).length, 1);
      assert.equal(db.listLessons(true)[0].id, l2.id);
      assert.equal(db.listLessons(false).length, 2);

      db.deleteLesson(l1.id);
      assert.equal(db.listLessons().length, 1);
    } finally {
      db?.close();
      cleanupDbFiles(tmpDb);
    }
  });

  it("handles readonly mode cleanly for missing, empty, and live concurrent WAL databases including virtual day rollover", () => {
    const missingDb = makeTempDbPath("readonly-missing");
    const emptyDb = makeTempDbPath("readonly-empty");
    const liveDb = makeTempDbPath("readonly-live");
    let missingReader: DexDatabase | null = null;
    let emptyReader: DexDatabase | null = null;
    let writer: DexDatabase | null = null;
    let liveReader: DexDatabase | null = null;
    try {
      // 1. Missing DB file: must NOT create a file on disk and must return defaults/empty arrays
      missingReader = new DexDatabase(missingDb, { readonly: true });
      assert.equal(fs.existsSync(missingDb), false);
      assert.equal(missingReader.getConfig().mode, "paper");
      assert.equal(missingReader.getConfig().paperInitialBalanceSol, 10);
      assert.equal(missingReader.getModeState("paper", "2026-12-03").startOfDayEquitySol, 10);
      assert.equal(missingReader.getModeState("live", "2026-12-03").startOfDayEquitySol, 0);
      assert.deepEqual(missingReader.listFilterVersions(), []);
      assert.equal(missingReader.getFilterVersion("any"), null);
      assert.deepEqual(missingReader.listScanEvents(), []);
      assert.deepEqual(missingReader.listPendingApprovals(), []);
      assert.deepEqual(missingReader.listPositions(), []);
      assert.equal(missingReader.getPosition("any"), null);
      assert.deepEqual(missingReader.listClosedTrades(), []);
      assert.equal(missingReader.getLastTradedAt("paper", "any"), null);
      assert.deepEqual(missingReader.listLearningProposals(), []);
      assert.deepEqual(missingReader.listLessons(), []);
      assert.throws(() => missingReader!.resetBootEphemeralFlags(), /read-only/i);
      assert.equal(fs.existsSync(missingDb), false);

      // 2. Existing 0-byte uninitialized file: readonly returns defaults gracefully
      fs.writeFileSync(emptyDb, "");
      emptyReader = new DexDatabase(emptyDb, { readonly: true });
      assert.equal(emptyReader.getConfig().mode, "paper");
      assert.deepEqual(emptyReader.listPositions(), []);

      // 3. Existing WAL DB with active writer open: readonly reader sees committed positions/trades cleanly
      writer = new DexDatabase(liveDb);
      const pos = makeSamplePosition({ id: "pos-ro-1", currentValueSol: 0.6 });
      const trade = makeSampleClosedTrade({ id: "tr-ro-1" });
      writer.upsertPosition(pos);
      writer.insertClosedTrade(trade);
      writer.addLesson("Lesson terlihat di reader.");
      writer.saveModeState({
        mode: "paper",
        killSwitchActive: true,
        killSwitchReason: "Loss hari kemarin",
        dayKey: "2026-12-03",
        startOfDayEquitySol: 10,
        consecutiveLosses: 4,
        updatedAt: "2026-12-03T23:55:00.000Z",
      });

      liveReader = new DexDatabase(liveDb, { readonly: true });
      assert.equal(liveReader.listPositions().length, 1);
      assert.equal(liveReader.getPosition("pos-ro-1")?.symbol, "ALPHA");
      assert.equal(liveReader.listClosedTrades().length, 1);
      assert.equal(liveReader.listClosedTrades()[0].id, "tr-ro-1");
      assert.equal(liveReader.listLessons(true).length, 1);

      // Same day reads persisted Kill-Switch; next day rolls over in memory without writing
      assert.equal(liveReader.getModeState("paper", "2026-12-03").killSwitchActive, true);
      const roRolled = liveReader.getModeState("paper", "2026-12-04");
      assert.equal(roRolled.dayKey, "2026-12-04");
      assert.equal(roRolled.killSwitchActive, false);
      assert.equal(roRolled.consecutiveLosses, 0);
      assert.ok(Math.abs(roRolled.startOfDayEquitySol - 10.6) < 1e-9);
      assert.throws(() => liveReader!.deletePosition("pos-ro-1"), /read-only/i);

      // close() is idempotent and subsequent reads fail loudly instead of returning silent defaults
      liveReader.close();
      liveReader.close();
      assert.throws(() => liveReader!.listPositions(), /sudah ditutup/i);
      assert.throws(() => liveReader!.getConfig(), /sudah ditutup/i);
      liveReader = null;
    } finally {
      liveReader?.close();
      writer?.close();
      emptyReader?.close();
      missingReader?.close();
      cleanupDbFiles(liveDb);
      cleanupDbFiles(emptyDb);
      cleanupDbFiles(missingDb);
    }
  });

  it("closes leaked handle on corrupt readonly file and supports strict afterIso filtering", () => {
    const corruptDb = makeTempDbPath("corrupt-ro");
    const cutDb = makeTempDbPath("after-iso");
    let db: DexDatabase | null = null;
    try {
      fs.writeFileSync(corruptDb, "NOT A VALID SQLITE FILE HEADER");
      assert.throws(() => new DexDatabase(corruptDb, { readonly: true }));
      // Must be removable immediately on Windows (no leaked SQLite handle).
      fs.unlinkSync(corruptDb);
      assert.equal(fs.existsSync(corruptDb), false);

      db = new DexDatabase(cutDb);
      db.insertClosedTrade(
        makeSampleClosedTrade({ id: "cut-1", closedAt: "2026-12-03T10:00:00.000Z" })
      );
      db.insertClosedTrade(
        makeSampleClosedTrade({ id: "cut-2", closedAt: "2026-12-03T10:00:00.001Z" })
      );
      const after = db.listClosedTrades({ afterIso: "2026-12-03T10:00:00.000Z" });
      assert.deepEqual(
        after.map((t) => t.id),
        ["cut-2"]
      );
      db.close();
      assert.throws(() => db!.listClosedTrades(), /sudah ditutup/i);
      db = null;
    } finally {
      db?.close();
      cleanupDbFiles(corruptDb);
      cleanupDbFiles(cutDb);
    }
  });

  it("migrates legacy mode_state table missing kill_switch_reset_at on open", () => {
    const legacyDb = makeTempDbPath("legacy-migrate");
    let raw: DatabaseSync | null = null;
    let db: DexDatabase | null = null;
    let reopened: DexDatabase | null = null;
    try {
      raw = new DatabaseSync(legacyDb);
      raw.exec(`
        CREATE TABLE mode_state (
          mode TEXT PRIMARY KEY CHECK (mode IN ('paper', 'live')),
          kill_switch_active INTEGER NOT NULL DEFAULT 0,
          kill_switch_reason TEXT,
          day_key TEXT NOT NULL,
          start_of_day_equity_sol REAL NOT NULL DEFAULT 0,
          consecutive_losses INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        INSERT INTO mode_state (
          mode, kill_switch_active, kill_switch_reason, day_key,
          start_of_day_equity_sol, consecutive_losses, updated_at
        ) VALUES ('paper', 1, 'Loss lama', '2026-12-08', 10, 2, '2026-12-08T01:00:00.000Z');
      `);
      raw.close();
      raw = null;

      db = new DexDatabase(legacyDb);
      const before = db.getModeState("paper", "2026-12-08");
      assert.equal(before.killSwitchActive, true);
      assert.equal(before.killSwitchResetAt, null);

      const resetIso = "2026-12-08T02:30:00.000Z";
      db.saveModeState({
        ...before,
        killSwitchActive: false,
        killSwitchReason: null,
        killSwitchResetAt: resetIso,
        consecutiveLosses: 0,
        updatedAt: resetIso,
      });
      db.close();
      db = null;

      reopened = new DexDatabase(legacyDb);
      const after = reopened.getModeState("paper", "2026-12-08");
      assert.equal(after.killSwitchActive, false);
      assert.equal(after.killSwitchResetAt, resetIso);
    } finally {
      if (raw?.isOpen) raw.close();
      db?.close();
      reopened?.close();
      cleanupDbFiles(legacyDb);
    }
  });
});
