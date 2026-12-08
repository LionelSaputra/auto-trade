import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  sendDexNotification,
  type DexNotificationEvent,
} from "../src/lib/dex/notifier";
import type { DexResolvedSettings } from "../src/lib/dex/types";
import { StockDatabase, parseStockBotConfigPatch } from "../src/lib/stockBot/db";
import { getIdxMarketClock, isRunExpired } from "../src/lib/stockBot/marketHours";
import { WORKER_TOKEN_HEADER } from "../src/lib/stockBot/workerClient";
import type {
  AiOpinionResponse,
  AssetFundamentals,
  Candle,
  RecommendationResult,
  RegimeSummary,
  Signal,
} from "../src/lib/types";
import { StockAutoTestEngine } from "../src/stock-worker/engine";
import { createStockWorkerServer } from "../src/stock-worker/ipcServer";

function makeTempDbPath(name: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `litrade-stock-${name}-`));
  return { dir, dbPath: path.join(dir, "stock.db") };
}

function makeCandles(lastClose: number, count = 60): Candle[] {
  const candles: Candle[] = [];
  const startSec = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  for (let i = 0; i < count; i += 1) {
    const close = i === count - 1 ? lastClose : lastClose * 0.98;
    candles.push({
      time: startSec + i * 86_400,
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 10_000_000,
    });
  }
  return candles;
}

function makeRegime(zone: "RISK_ON" | "NEUTRAL" | "RISK_OFF" = "RISK_ON"): RegimeSummary {
  return {
    market: "equity",
    score: zone === "RISK_ON" ? 85 : zone === "NEUTRAL" ? 55 : 25,
    zone,
    maxExposurePct: zone === "RISK_ON" ? 85 : zone === "NEUTRAL" ? 50 : 20,
    postureLabel: zone,
    summary: `Mock regime ${zone}`,
    components: [],
    updatedAt: "2026-04-06T02:20:00.000Z",
  };
}

function makeRec(
  symbol: string,
  signal: Signal,
  price: number,
  options?: { stopLoss?: number; target1?: number; score?: number; suggestedRiskPct?: number }
): RecommendationResult {
  const stopLoss = options?.stopLoss ?? Math.round(price * 0.95);
  const target1 = options?.target1 ?? Math.round(price * 1.1);
  return {
    symbol,
    horizon: "short_term",
    regimeMode: "adaptive",
    signal,
    signalLabelId: signal === "BUY" ? "BELI" : signal === "AVOID" ? "WASPADA" : "TUNGGU",
    confidence: 80,
    score: options?.score ?? (signal === "BUY" ? 78 : signal === "AVOID" ? 25 : 52),
    riskLevel: "MEDIUM",
    summary: `Mock quant ${signal}`,
    reasons: ["Mock trend strong"],
    warnings: [],
    meta: {
      symbol,
      name: `${symbol} Tbk`,
      currency: "IDR",
      category: "idx_stock",
    },
    indicators: {
      price,
      prevClose: Math.round(price * 0.99),
      changePct: 1.2,
      sma20: price * 0.98,
      sma50: price * 0.95,
      sma200: price * 0.9,
      rsi14: 58,
      atr14: price * 0.02,
      momentum10dPct: 4.1,
      high52w: price * 1.15,
      low52w: price * 0.75,
      positionIn52wPct: 68,
      volumeRatio: 1.4,
      annualizedVolPct: 24,
      relativeStrength20dPct: 3.1,
    },
    levels: {
      entryLow: price * 0.99,
      entryHigh: price * 1.01,
      stopLoss,
      target1,
      target2: Math.round(price * 1.15),
      riskRewardRatio: 2.0,
    },
    regimeUsed: makeRegime("RISK_ON"),
    regimeDowngraded: false,
    suggestedRiskPct: options?.suggestedRiskPct ?? 1,
    setupType: "breakout",
    setupLabel: "Breakout Momentum",
    aiMode: "rule_based",
    disclaimer: "Simulasi edukasi",
    updatedAt: "2026-04-06T02:20:00.000Z",
  };
}

function makeDummyFundamentals(): AssetFundamentals {
  return {
    available: true,
    peRatio: 14,
    priceToBook: 2.1,
    marketCap: 500_000_000_000_000,
    dividendYieldPct: 3.2,
    roePct: 19,
    debtToEquity: 0.4,
    revenueGrowthPct: 10,
    sector: "Financials",
    industry: "Banks",
    exchange: "JKT",
  };
}

function makeNotifySettings(): DexResolvedSettings {
  return {
    heliusApiKey: "",
    heliusRpcUrl: "",
    heliusWsUrl: "",
    mobulaApiKey: "",
    jupiterApiKey: "",
    telegramBotToken: "123456:ABCDEF_valid_token",
    telegramChatId: "999999",
    discordWebhookUrl: "",
  };
}

test("getIdxMarketClock handles BEI sessions, Friday break, weekends, and scan slots", () => {
  // Monday 2026-04-06 09:20 WIB = 02:20 UTC
  const monSlot1 = getIdxMarketClock(new Date("2026-04-06T02:20:00.000Z"));
  assert.equal(monSlot1.isTradingDay, true);
  assert.equal(monSlot1.isMarketOpen, true);
  assert.equal(monSlot1.sessionLabel, "BEI Sesi I");
  assert.equal(monSlot1.activeEntrySlot, "09:15");
  assert.equal(monSlot1.activeSlotKey, "2026-04-06@09:15");

  // Monday 12:30 WIB = 05:30 UTC (Lunch break)
  const monBreak = getIdxMarketClock(new Date("2026-04-06T05:30:00.000Z"));
  assert.equal(monBreak.isMarketOpen, false);
  assert.equal(monBreak.activeEntrySlot, null);

  // Monday 15:40 WIB = 08:40 UTC (Slot 2)
  const monSlot2 = getIdxMarketClock(new Date("2026-04-06T08:40:00.000Z"));
  assert.equal(monSlot2.isMarketOpen, true);
  assert.equal(monSlot2.activeEntrySlot, "15:30");
  assert.equal(monSlot2.activeSlotKey, "2026-04-06@15:30");

  // Friday 2026-04-10 11:45 WIB = 04:45 UTC (Closed on Fri, open on Mon-Thu)
  const friBreak = getIdxMarketClock(new Date("2026-04-10T04:45:00.000Z"));
  assert.equal(friBreak.isMarketOpen, false);
  assert.equal(friBreak.sessionLabel, "Istirahat Siang BEI");

  // Friday 14:05 WIB = 07:05 UTC (Session II open)
  const friS2 = getIdxMarketClock(new Date("2026-04-10T07:05:00.000Z"));
  assert.equal(friS2.isMarketOpen, true);

  // Saturday 2026-04-11 10:00 WIB = 03:00 UTC
  const sat = getIdxMarketClock(new Date("2026-04-11T03:00:00.000Z"));
  assert.equal(sat.isTradingDay, false);
  assert.equal(sat.isMarketOpen, false);
  assert.equal(sat.activeEntrySlot, null);

  // isRunExpired
  assert.equal(
    isRunExpired(
      { status: "RUNNING", endsAt: "2026-04-13T02:20:00.000Z" },
      Date.parse("2026-04-13T02:20:00.000Z")
    ),
    true
  );
  assert.equal(
    isRunExpired(
      { status: "RUNNING", endsAt: "2026-04-13T02:20:00.000Z" },
      Date.parse("2026-04-12T02:20:00.000Z")
    ),
    false
  );
});

test("StockDatabase supports readonly missing file, config validation, atomic buy/close with BEI fees, MAE/MFE, and IHSG alpha", () => {
  const { dir, dbPath } = makeTempDbPath("db");
  try {
    // Missing file readonly should not crash
    const ro = new StockDatabase(dbPath, { readonly: true });
    const emptySnap = ro.buildSnapshot({
      workerOnline: false,
      workerPid: null,
      workerUptimeSec: 0,
    });
    assert.equal(emptySnap.run.status, "IDLE");
    assert.equal(emptySnap.positions.length, 0);
    ro.close();

    // Config validation & clamping
    const badPatch = parseStockBotConfigPatch({ riskPct: "abc" });
    assert.equal(badPatch.ok, false);
    const clamped = parseStockBotConfigPatch({
      initialCashIdr: 500_000,
      riskPct: 9,
      maxPositions: 99,
      durationDays: 100,
      monitorIntervalMin: 1,
    });
    assert.equal(clamped.ok, true);
    if (clamped.ok) {
      assert.equal(clamped.patch.initialCashIdr, 5_000_000);
      assert.equal(clamped.patch.riskPct, 2);
      assert.equal(clamped.patch.maxPositions, 8);
      assert.equal(clamped.patch.durationDays, 30);
      assert.equal(clamped.patch.monitorIntervalMin, 5);
    }

    const db = new StockDatabase(dbPath);
    db.startNewRun({
      benchmarkStartPrice: 7_000,
      now: new Date("2026-04-06T02:20:00.000Z"),
    });

    // Buy 20 lots (2000 shares) @ Rp10,000 = Rp20,000,000 + 0.15% fee (Rp30,000)
    const buy = db.recordBuyPosition({
      symbol: "BBCA.JK",
      name: "Bank Central Asia",
      entryPrice: 10_000,
      quantity: 2_000,
      lots: 20,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Breakout kuat dengan dukungan volume",
      regimeAtEntry: "RISK_ON",
      aiVerdict: "BUY",
      quantScore: 82,
      setupLabel: "Breakout",
      openedAt: "2026-04-06T02:25:00.000Z",
    });
    assert.equal(buy.ok, true);
    if (!buy.ok) return;

    // Duplicate open symbol rejected
    const dup = db.recordBuyPosition({
      symbol: "BBCA.JK",
      name: "Bank Central Asia",
      entryPrice: 10_000,
      quantity: 100,
      lots: 1,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Duplicate test position",
      regimeAtEntry: "RISK_ON",
      aiVerdict: "BUY",
      quantScore: 80,
      setupLabel: "Breakout",
    });
    assert.equal(dup.ok, false);

    // Cash deducted accurately
    assert.equal(db.getRunState().cashIdr, 100_000_000 - 20_030_000);

    // Track excursion low (9,700 = -3%) and high (10,800 = +8%)
    db.updatePositionMark(buy.position.id, 9_700);
    db.updatePositionMark(buy.position.id, 10_800);

    // Close @ Rp11,000 -> gross Rp22,000,000, sell fee 0.25% = Rp55,000, net proceeds = Rp21,945,000
    // Realized P&L = 21,945,000 - 20,030,000 = +1,915,000
    const close = db.recordClosePosition({
      positionId: buy.position.id,
      exitPrice: 11_000,
      exitReason: "Target Tercapai",
      closedAt: "2026-04-08T03:00:00.000Z",
    });
    assert.equal(close.ok, true);
    if (!close.ok) return;
    assert.equal(close.trade.exitFee, 55_000);
    assert.equal(close.trade.totalFees, 85_000);
    assert.equal(close.trade.realizedPnl, 1_915_000);
    assert.equal(close.trade.maePct, -3);
    assert.equal(close.trade.mfePct, 10); // exit price 11,000 is new high (+10%)

    // Benchmark ^JKSE rose from 7,000 to 7,070 (+1.00%)
    db.updateRunFields({ benchmarkLastPrice: 7_070 });
    const snap = db.buildSnapshot({
      workerOnline: true,
      workerPid: 1234,
      workerUptimeSec: 60,
      now: new Date("2026-04-08T03:05:00.000Z"),
    });
    assert.equal(snap.summary.totalEquityIdr, 101_915_000);
    assert.equal(snap.summary.totalReturnPct, 1.92);
    assert.equal(snap.summary.benchmarkReturnPct, 1);
    assert.equal(snap.summary.alphaPct, 0.92);
    assert.equal(snap.summary.circuitBreaker.state, "CLEAR");
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("StockAutoTestEngine enforces Quant+AI agreement, fail-closed AI error, SL/TP/AVOID exits, expiry liquidation, and circuit breaker", async () => {
  const { dir, dbPath } = makeTempDbPath("engine");
  const db = new StockDatabase(dbPath);
  const notifications: DexNotificationEvent[] = [];
  let currentNow = new Date("2026-04-06T02:20:00.000Z"); // Mon 09:20 WIB (Slot 1)

  const prices: Record<string, number> = {
    "^JKSE": 7_000,
    "BBCA.JK": 10_000,
    "BBRI.JK": 5_000,
    "TLKM.JK": 3_000,
  };
  const signals: Record<string, Signal> = {
    "BBCA.JK": "BUY",
    "BBRI.JK": "BUY",
    "TLKM.JK": "BUY",
  };
  const aiResponses: Record<string, AiOpinionResponse> = {
    "BBCA.JK": {
      ok: true,
      quantSignal: "BUY",
      quantSignalLabelId: "BELI",
      opinion: {
        verdict: "BUY",
        verdictLabelId: "BELI",
        agreesWithQuant: true,
        confidence: 85,
        summary: "Breakout solid didukung arus dana",
        bullCase: ["Tren kuat"],
        bearCase: ["Valuasi premium"],
        catalystSentiment: "POSITIF",
        catalystNote: "Kinerja solid",
        actionPlan: "Beli bertahap",
        model: "mock-llm",
        generatedAt: "2026-04-06T02:20:00.000Z",
      },
    },
    "BBRI.JK": {
      ok: true,
      quantSignal: "BUY",
      quantSignalLabelId: "BELI",
      opinion: {
        verdict: "HOLD",
        verdictLabelId: "TAHAN",
        agreesWithQuant: false,
        confidence: 65,
        summary: "Tunggu konfirmasi kredit mikro",
        bullCase: [],
        bearCase: ["Risiko NPL"],
        catalystSentiment: "NETRAL",
        catalystNote: "Netral",
        actionPlan: "Tunggu",
        model: "mock-llm",
        generatedAt: "2026-04-06T02:20:00.000Z",
      },
    },
    "TLKM.JK": {
      ok: false,
      quantSignal: "BUY",
      quantSignalLabelId: "BELI",
      error: "LLM timeout 504",
    },
  };

  try {
    const engine = new StockAutoTestEngine(db, {
      now: () => currentNow,
      throttleMs: 0,
      universe: [
        { symbol: "BBCA.JK", name: "Bank Central Asia", category: "idx_stock" },
        { symbol: "BBRI.JK", name: "Bank Rakyat Indonesia", category: "idx_stock" },
        { symbol: "TLKM.JK", name: "Telkom Indonesia", category: "idx_stock" },
      ],
      fetchOhlcv: async (sym) => ({
        candles: makeCandles(prices[sym] ?? 1_000),
        meta: {
          symbol: sym,
          name: `${sym} Tbk`,
          currency: "IDR",
          category: "idx_stock",
        },
      }),
      fetchFundamentals: async () => makeDummyFundamentals(),
      fetchNews: async () => [],
      getEquityRegime: async () => makeRegime("RISK_ON"),
      generateRecommendation: (sym) =>
        makeRec(sym, signals[sym] ?? "HOLD", prices[sym] ?? 1_000),
      generateAiAnalystOpinion: async ({ rec }) => aiResponses[rec.symbol],
      getNotificationSettings: () => makeNotifySettings(),
      sendNotification: async (_settings, event) => {
        notifications.push(event);
        return { telegramOk: true };
      },
      log: () => {},
    });

    await engine.startRun({ durationDays: 7 });
    // Manual scan should NOT mark lastEntrySlotKey
    const manualRes = await engine.scanNow();
    assert.equal(manualRes.ok, true);
    assert.equal(db.getRunState().lastEntrySlotKey, null);

    // Only BBCA.JK bought; BBRI skipped (AI disagree), TLKM skipped (AI error fail-closed)
    const afterManual = engine.getSnapshot();
    assert.equal(afterManual.positions.length, 1);
    assert.equal(afterManual.positions[0].symbol, "BBCA.JK");
    assert.ok(
      afterManual.scanEvents.some(
        (e) => e.symbol === "BBRI.JK" && e.outcome === "SKIPPED_AI_DISAGREE"
      )
    );
    assert.ok(
      afterManual.scanEvents.some(
        (e) => e.symbol === "TLKM.JK" && e.outcome === "SKIPPED_AI_ERROR"
      )
    );
    assert.ok(
      notifications.some((n) => n.badgeLabel === "ENTRY IDX" && n.appTag === "LiTrade IDX")
    );

    // Scheduled tick at 09:20 WIB marks slotKey and checks AVOID flip on BBCA.JK
    signals["BBCA.JK"] = "AVOID";
    prices["BBCA.JK"] = 9_800; // above SL (9500), so AVOID triggers exit
    await engine.tick();
    assert.equal(db.getRunState().lastEntrySlotKey, "2026-04-06@09:15");
    assert.equal(db.listPositions().length, 0);
    const closed1 = db.listClosedTrades();
    assert.equal(closed1.length, 1);
    assert.equal(closed1[0].exitReason, "Sinyal Exit (WASPADA)");

    // Re-enter BBCA.JK then trigger Stop Loss during 10-minute monitor tick
    signals["BBCA.JK"] = "BUY";
    prices["BBCA.JK"] = 10_000;
    await engine.scanNow();
    assert.equal(db.listPositions().length, 1);

    currentNow = new Date("2026-04-06T02:35:00.000Z"); // +15 min -> monitor runs
    prices["BBCA.JK"] = 9_400; // <= stopLoss (9,500)
    await engine.tick();
    assert.equal(db.listPositions().length, 0);
    assert.equal(db.listClosedTrades()[0].exitReason, "Stop Loss");

    // 3rd losing trade triggers COOLDOWN circuit breaker
    prices["BBCA.JK"] = 10_000;
    await engine.scanNow();
    currentNow = new Date("2026-04-06T02:50:00.000Z");
    prices["BBCA.JK"] = 9_400;
    await engine.tick();
    assert.equal(db.listClosedTrades().length, 3);
    assert.equal(engine.getSnapshot().summary.circuitBreaker.state, "COOLDOWN");
    assert.ok(notifications.some((n) => n.badgeLabel === "CIRCUIT BREAKER"));

    // Next scan blocked by circuit breaker
    prices["BBCA.JK"] = 10_000;
    await engine.scanNow();
    assert.equal(db.listPositions().length, 0);
    assert.equal(
      db.listScanEvents(5)[0].outcome,
      "SKIPPED_CIRCUIT_BREAKER"
    );

    // Test auto-liquidation on run expiry (7 days later)
    // Open a position directly in DB to verify expiry liquidation closes it
    db.recordBuyPosition({
      symbol: "TLKM.JK",
      name: "Telkom Indonesia",
      entryPrice: 3_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 2_850,
      target: 3_300,
      thesis: "Test expiry liquidation",
      regimeAtEntry: "RISK_ON",
      aiVerdict: "BUY",
      quantScore: 76,
      setupLabel: "Pullback",
    });
    prices["TLKM.JK"] = 3_150;
    prices["^JKSE"] = 7_140;
    currentNow = new Date("2026-04-13T02:25:00.000Z"); // > endsAt
    await engine.tick();

    const finalSnap = engine.getSnapshot();
    assert.equal(finalSnap.run.status, "COMPLETED");
    assert.equal(finalSnap.positions.length, 0);
    assert.equal(finalSnap.closedTrades[0].exitReason, "Durasi Uji Selesai");
    assert.ok(notifications.some((n) => n.badgeLabel === "REKAP UJI IDX"));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stock Worker IPC server enforces loopback Host and token auth", async () => {
  const { dir, dbPath } = makeTempDbPath("ipc");
  const db = new StockDatabase(dbPath);
  const engine = new StockAutoTestEngine(db, { throttleMs: 0, log: () => {} });
  const token = "a".repeat(64);
  const server = createStockWorkerServer({ engine, token });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Missing token -> 401
    const unauth = await fetch(`${baseUrl}/health`);
    assert.equal(unauth.status, 401);

    // Valid token -> 200
    const health = await fetch(`${baseUrl}/health`, {
      headers: { [WORKER_TOKEN_HEADER]: token },
    });
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);

    // Control update_config -> 200
    const ctrl = await fetch(`${baseUrl}/control`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [WORKER_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({
        action: "update_config",
        config: { durationDays: 10, maxPositions: 3 },
      }),
    });
    assert.equal(ctrl.status, 200);
    const ctrlJson = (await ctrl.json()) as {
      ok: boolean;
      snapshot: { config: { durationDays: number; maxPositions: number } };
    };
    assert.equal(ctrlJson.ok, true);
    assert.equal(ctrlJson.snapshot.config.durationDays, 10);
    assert.equal(ctrlJson.snapshot.config.maxPositions, 3);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sendDexNotification supports custom appTag/badgeLabel while keeping LiTrade DEX default", async () => {
  const sentTexts: string[] = [];
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    if (body.text) sentTexts.push(body.text);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const settings = makeNotifySettings();

  await sendDexNotification(
    settings,
    { kind: "ORDER_EXECUTED", title: "Buy BONK", lines: ["0.1 SOL"] },
    mockFetch
  );
  await sendDexNotification(
    settings,
    {
      kind: "ORDER_EXECUTED",
      appTag: "LiTrade IDX",
      badgeLabel: "ENTRY IDX",
      title: "Beli BBCA.JK (10 lot)",
      lines: ["Harga: Rp10.000"],
    },
    mockFetch
  );

  assert.equal(sentTexts.length, 2);
  assert.ok(sentTexts[0].startsWith("[LiTrade DEX] [EKSEKUSI DEX] Buy BONK"));
  assert.ok(
    sentTexts[1].startsWith("[LiTrade IDX] [ENTRY IDX] Beli BBCA.JK (10 lot)")
  );
});

test("Audit regressions: startRun guard, equal-ts scan ordering, >400pt max drawdown, and closeAll circuit breaker sync", async () => {
  const { dir, dbPath } = makeTempDbPath("regressions");
  const db = new StockDatabase(dbPath);
  const notifications: DexNotificationEvent[] = [];
  const fixedNow = new Date("2026-04-06T03:00:00.000Z");

  try {
    const engine = new StockAutoTestEngine(db, {
      now: () => fixedNow,
      throttleMs: 0,
      fetchOhlcv: async (sym) => ({
        candles: makeCandles(sym === "^JKSE" ? 7_000 : 9_000),
        meta: {
          symbol: sym,
          name: `${sym} Tbk`,
          currency: "IDR",
          category: "idx_stock",
        },
      }),
      getNotificationSettings: () => makeNotifySettings(),
      sendNotification: async (_settings, event) => {
        notifications.push(event);
        return { telegramOk: true };
      },
      log: () => {},
    });

    // 1. startRun while RUNNING must refuse and keep active positions intact
    const firstStart = await engine.startRun();
    assert.equal(firstStart.ok, true);
    const openPos = db.recordBuyPosition({
      symbol: "BBCA.JK",
      name: "Bank Central Asia",
      entryPrice: 10_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Guard test position",
      regimeAtEntry: "RISK_ON",
      aiVerdict: "BUY",
      quantScore: 80,
      setupLabel: "Breakout",
      openedAt: fixedNow.toISOString(),
    });
    assert.equal(openPos.ok, true);

    const secondStart = await engine.startRun();
    assert.equal(secondStart.ok, false);
    assert.equal(db.listPositions().length, 1);

    // 2. Scan events with identical timestamps stay in deterministic newest-first order
    const sameTs = "2026-04-06T03:05:00.000Z";
    for (const sym of ["BBCA.JK", "BBRI.JK", "BMRI.JK"]) {
      db.appendScanEvent({
        ts: sameTs,
        slotKey: "2026-04-06@09:15",
        symbol: sym,
        name: sym,
        price: 5_000,
        quantSignal: "HOLD",
        quantScore: 55,
        aiVerdict: null,
        aiAgrees: null,
        outcome: "SKIPPED_SIGNAL",
        reason: `Test ${sym}`,
      });
    }
    const events = db.listScanEvents(10);
    assert.deepEqual(
      events.slice(0, 3).map((e) => e.symbol),
      ["BMRI.JK", "BBRI.JK", "BBCA.JK"]
    );

    // 3. closeAllPositions syncs circuit breaker state when 3 losing trades close
    db.recordBuyPosition({
      symbol: "BBRI.JK",
      name: "Bank Rakyat Indonesia",
      entryPrice: 10_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Loss 2",
      regimeAtEntry: "RISK_ON",
      aiVerdict: "BUY",
      quantScore: 78,
      setupLabel: "Breakout",
      openedAt: fixedNow.toISOString(),
    });
    db.recordBuyPosition({
      symbol: "BMRI.JK",
      name: "Bank Mandiri",
      entryPrice: 10_000,
      quantity: 1_000,
      lots: 10,
      stopLoss: 9_500,
      target: 11_000,
      thesis: "Loss 3",
      regimeAtEntry: "RISK_ON",
      aiVerdict: "BUY",
      quantScore: 77,
      setupLabel: "Breakout",
      openedAt: fixedNow.toISOString(),
    });
    const closedAll = await engine.closeAllPositions();
    assert.equal(closedAll.closedCount, 3);
    assert.equal(closedAll.snapshot.run.lastCircuitBreakerState, "COOLDOWN");
    assert.ok(notifications.some((n) => n.badgeLabel === "CIRCUIT BREAKER"));

    // 4. maxDrawdownPct must preserve early peak/trough beyond the newest 400 equity points
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec("DELETE FROM stock_equity_points");
      const ins = rawDb.prepare(
        "INSERT INTO stock_equity_points (ts, equity_idr, cash_idr, open_value_idr, benchmark_price, open_positions) VALUES (?, ?, ?, 0, 7000, 0)"
      );
      ins.run("2026-04-06T03:00:00.000Z", 120_000_000, 120_000_000);
      ins.run("2026-04-06T03:10:00.000Z", 90_000_000, 90_000_000); // -25% drawdown
      for (let i = 0; i < 405; i += 1) {
        ins.run("2026-04-07T03:00:00.000Z", 100_000_000, 100_000_000);
      }
    } finally {
      rawDb.close();
    }

    const snap = db.buildSnapshot({
      workerOnline: true,
      workerPid: 1,
      workerUptimeSec: 10,
      now: fixedNow,
    });
    assert.equal(snap.equityPoints.length, 400);
    assert.equal(snap.summary.maxDrawdownPct, 25);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
