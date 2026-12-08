import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  computePerformanceDigest,
  computePortfolioRiskMetrics,
  estimateTradeFee,
  evaluateCircuitBreaker,
} from "../discipline";
import type {
  CircuitBreakerState,
  RegimeMode,
  RegimeZone,
  Signal,
} from "../types";
import { getIdxMarketClock } from "./marketHours";
import {
  createDefaultStockBotConfig,
  createDefaultStockBotRunState,
  type StockBotClosedTrade,
  type StockBotConfig,
  type StockBotConfigPatch,
  type StockBotEquityPoint,
  type StockBotPosition,
  type StockBotRunState,
  type StockBotRunStatus,
  type StockBotScanEvent,
  type StockBotScanOutcome,
  type StockBotSnapshot,
} from "./types";

const MAX_SCAN_EVENTS = 200;
const MAX_EQUITY_POINTS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function getStockDbPath(customPath?: string): string {
  const trimmed = customPath?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed;
  }
  return path.join(process.cwd(), ".litrade.stock.db");
}

export function parseStockBotConfigPatch(
  raw: unknown
): { ok: true; patch: StockBotConfigPatch } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Payload konfigurasi harus berupa objek." };
  }

  const input = raw as Record<string, unknown>;
  const patch: StockBotConfigPatch = {};

  if (input.initialCashIdr !== undefined) {
    if (
      typeof input.initialCashIdr !== "number" ||
      !Number.isFinite(input.initialCashIdr)
    ) {
      return { ok: false, error: "Modal awal harus berupa angka IDR valid." };
    }
    patch.initialCashIdr = Math.round(
      clamp(input.initialCashIdr, 5_000_000, 10_000_000_000)
    );
  }

  if (input.riskPct !== undefined) {
    if (typeof input.riskPct !== "number" || !Number.isFinite(input.riskPct)) {
      return { ok: false, error: "Risiko per trade harus berupa angka." };
    }
    patch.riskPct = round2(clamp(input.riskPct, 0.25, 2));
  }

  if (input.maxPositions !== undefined) {
    if (
      typeof input.maxPositions !== "number" ||
      !Number.isFinite(input.maxPositions)
    ) {
      return { ok: false, error: "Maksimal posisi harus berupa angka." };
    }
    patch.maxPositions = Math.round(clamp(input.maxPositions, 1, 8));
  }

  if (input.durationDays !== undefined) {
    if (
      typeof input.durationDays !== "number" ||
      !Number.isFinite(input.durationDays)
    ) {
      return { ok: false, error: "Durasi uji harus berupa angka hari." };
    }
    patch.durationDays = Math.round(clamp(input.durationDays, 1, 30));
  }

  if (input.regimeMode !== undefined) {
    if (input.regimeMode !== "adaptive" && input.regimeMode !== "strict") {
      return {
        ok: false,
        error: "Regime mode harus 'adaptive' atau 'strict'.",
      };
    }
    patch.regimeMode = input.regimeMode;
  }

  if (input.requireAiAgreement !== undefined) {
    if (typeof input.requireAiAgreement !== "boolean") {
      return {
        ok: false,
        error: "requireAiAgreement harus bernilai boolean.",
      };
    }
    patch.requireAiAgreement = input.requireAiAgreement;
  }

  if (input.monitorIntervalMin !== undefined) {
    if (
      typeof input.monitorIntervalMin !== "number" ||
      !Number.isFinite(input.monitorIntervalMin)
    ) {
      return {
        ok: false,
        error: "Interval monitor SL/TP harus berupa angka menit.",
      };
    }
    patch.monitorIntervalMin = Math.round(clamp(input.monitorIntervalMin, 5, 30));
  }

  return { ok: true, patch };
}

export interface RecordBuyInput {
  symbol: string;
  name: string;
  entryPrice: number;
  quantity: number;
  lots: number;
  stopLoss: number;
  target: number;
  thesis: string;
  regimeAtEntry: RegimeZone;
  aiVerdict: Signal | null;
  quantScore: number | null;
  setupLabel: string | null;
  openedAt?: string;
}

export interface RecordCloseInput {
  positionId: string;
  exitPrice: number;
  exitReason: string;
  postmortem?: string;
  closedAt?: string;
}

export class StockDatabase {
  private readonly db: DatabaseSync | null;
  private readonly readonlyMode: boolean;
  readonly dbPath: string;

  constructor(dbPath?: string, options?: { readonly?: boolean }) {
    this.dbPath = getStockDbPath(dbPath);
    this.readonlyMode = options?.readonly === true;

    if (this.readonlyMode && !fs.existsSync(this.dbPath)) {
      this.db = null;
      return;
    }

    if (!this.readonlyMode) {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath, {
      readOnly: this.readonlyMode,
    });
    this.db = db;

    db.exec("PRAGMA busy_timeout = 5000;");
    if (!this.readonlyMode) {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      this.initSchema();
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Ignore close errors
    }
  }

  private requireWritable(): DatabaseSync {
    if (!this.db || this.readonlyMode) {
      throw new Error("StockDatabase dibuka dalam mode read-only.");
    }
    return this.db;
  }

  private runInTransaction<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.requireWritable();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  private initSchema(): void {
    const db = this.requireWritable();
    db.exec(`
      CREATE TABLE IF NOT EXISTS stock_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        initial_cash_idr REAL NOT NULL,
        risk_pct REAL NOT NULL,
        max_positions INTEGER NOT NULL,
        duration_days INTEGER NOT NULL,
        regime_mode TEXT NOT NULL,
        require_ai_agreement INTEGER NOT NULL,
        monitor_interval_min INTEGER NOT NULL,
        universe_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stock_run (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        run_id TEXT,
        status TEXT NOT NULL,
        started_at TEXT,
        ends_at TEXT,
        finished_at TEXT,
        initial_cash_idr REAL NOT NULL,
        cash_idr REAL NOT NULL,
        benchmark_symbol TEXT NOT NULL,
        benchmark_start_price REAL,
        benchmark_last_price REAL,
        last_scan_at TEXT,
        last_monitor_at TEXT,
        last_entry_slot_key TEXT,
        last_regime_zone TEXT,
        last_regime_score REAL,
        last_circuit_breaker_state TEXT NOT NULL,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS stock_positions (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        entry_price REAL NOT NULL,
        current_price REAL NOT NULL,
        quantity INTEGER NOT NULL,
        lots INTEGER NOT NULL,
        stop_loss REAL NOT NULL,
        target REAL NOT NULL,
        thesis TEXT NOT NULL,
        regime_at_entry TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        entry_fee REAL NOT NULL,
        lowest_price_seen REAL NOT NULL,
        highest_price_seen REAL NOT NULL,
        ai_verdict TEXT,
        quant_score REAL,
        setup_label TEXT
      );

      CREATE TABLE IF NOT EXISTS stock_closed_trades (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        entry_price REAL NOT NULL,
        exit_price REAL NOT NULL,
        quantity INTEGER NOT NULL,
        lots INTEGER NOT NULL,
        stop_loss REAL NOT NULL,
        target REAL NOT NULL,
        thesis TEXT NOT NULL,
        regime_at_entry TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        closed_at TEXT NOT NULL,
        exit_reason TEXT NOT NULL,
        postmortem TEXT NOT NULL,
        realized_pnl REAL NOT NULL,
        realized_pnl_pct REAL NOT NULL,
        entry_fee REAL NOT NULL,
        exit_fee REAL NOT NULL,
        total_fees REAL NOT NULL,
        lowest_price_seen REAL NOT NULL,
        highest_price_seen REAL NOT NULL,
        mae_pct REAL NOT NULL,
        mfe_pct REAL NOT NULL,
        ai_verdict TEXT,
        quant_score REAL,
        setup_label TEXT
      );

      CREATE TABLE IF NOT EXISTS stock_scan_events (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        slot_key TEXT NOT NULL,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        price REAL NOT NULL,
        quant_signal TEXT,
        quant_score REAL,
        ai_verdict TEXT,
        ai_agrees INTEGER,
        outcome TEXT NOT NULL,
        reason TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_stock_scan_events_ts
        ON stock_scan_events (ts DESC);

      CREATE TABLE IF NOT EXISTS stock_equity_points (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        equity_idr REAL NOT NULL,
        cash_idr REAL NOT NULL,
        open_value_idr REAL NOT NULL,
        benchmark_price REAL,
        open_positions INTEGER NOT NULL
      );
    `);

    const cfgDefaults = createDefaultStockBotConfig();
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO stock_config (
        id, initial_cash_idr, risk_pct, max_positions, duration_days,
        regime_mode, require_ai_agreement, monitor_interval_min, universe_id, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      cfgDefaults.initialCashIdr,
      cfgDefaults.riskPct,
      cfgDefaults.maxPositions,
      cfgDefaults.durationDays,
      cfgDefaults.regimeMode,
      cfgDefaults.requireAiAgreement ? 1 : 0,
      cfgDefaults.monitorIntervalMin,
      cfgDefaults.universeId,
      nowIso
    );

    const runDefaults = createDefaultStockBotRunState(cfgDefaults.initialCashIdr);
    db.prepare(
      `INSERT OR IGNORE INTO stock_run (
        id, run_id, status, started_at, ends_at, finished_at,
        initial_cash_idr, cash_idr, benchmark_symbol,
        benchmark_start_price, benchmark_last_price,
        last_scan_at, last_monitor_at, last_entry_slot_key,
        last_regime_zone, last_regime_score, last_circuit_breaker_state, last_error
      ) VALUES (1, NULL, ?, NULL, NULL, NULL, ?, ?, '^JKSE', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'CLEAR', NULL)`
    ).run(runDefaults.status, runDefaults.initialCashIdr, runDefaults.cashIdr);
  }

  getConfig(): StockBotConfig {
    if (!this.db) return createDefaultStockBotConfig();
    try {
      const row = this.db
        .prepare("SELECT * FROM stock_config WHERE id = 1")
        .get() as Record<string, unknown> | undefined;
      if (!row) return createDefaultStockBotConfig();
      const defaults = createDefaultStockBotConfig();
      return {
        initialCashIdr: Number(row.initial_cash_idr) || defaults.initialCashIdr,
        riskPct: Number(row.risk_pct) || defaults.riskPct,
        maxPositions: Number(row.max_positions) || defaults.maxPositions,
        durationDays: Number(row.duration_days) || defaults.durationDays,
        regimeMode:
          row.regime_mode === "strict" ? "strict" : ("adaptive" as RegimeMode),
        requireAiAgreement: Number(row.require_ai_agreement) !== 0,
        monitorIntervalMin:
          Number(row.monitor_interval_min) || defaults.monitorIntervalMin,
        universeId: "idx_lq45",
      };
    } catch {
      return createDefaultStockBotConfig();
    }
  }

  updateConfig(patch: StockBotConfigPatch): StockBotConfig {
    return this.runInTransaction((db) => {
      const current = this.getConfig();
      const next: StockBotConfig = {
        ...current,
        ...patch,
        universeId: "idx_lq45",
      };
      const nowIso = new Date().toISOString();
      db.prepare(
        `UPDATE stock_config SET
          initial_cash_idr = ?,
          risk_pct = ?,
          max_positions = ?,
          duration_days = ?,
          regime_mode = ?,
          require_ai_agreement = ?,
          monitor_interval_min = ?,
          updated_at = ?
         WHERE id = 1`
      ).run(
        next.initialCashIdr,
        next.riskPct,
        next.maxPositions,
        next.durationDays,
        next.regimeMode,
        next.requireAiAgreement ? 1 : 0,
        next.monitorIntervalMin,
        nowIso
      );

      // If run is still IDLE with no positions/trades, mirror initialCashIdr cleanly
      const run = this.getRunState();
      if (run.status === "IDLE" && run.id === null) {
        db.prepare(
          "UPDATE stock_run SET initial_cash_idr = ?, cash_idr = ? WHERE id = 1"
        ).run(next.initialCashIdr, next.initialCashIdr);
      }

      return next;
    });
  }

  getRunState(): StockBotRunState {
    if (!this.db) {
      return createDefaultStockBotRunState(this.getConfig().initialCashIdr);
    }
    try {
      const row = this.db
        .prepare("SELECT * FROM stock_run WHERE id = 1")
        .get() as Record<string, unknown> | undefined;
      if (!row) {
        return createDefaultStockBotRunState(this.getConfig().initialCashIdr);
      }
      const status =
        row.status === "RUNNING" ||
        row.status === "STOPPED" ||
        row.status === "COMPLETED"
          ? (row.status as StockBotRunStatus)
          : "IDLE";
      const cbState =
        row.last_circuit_breaker_state === "COOLDOWN" ||
        row.last_circuit_breaker_state === "BLOCKED"
          ? (row.last_circuit_breaker_state as CircuitBreakerState)
          : "CLEAR";
      const regimeZone =
        row.last_regime_zone === "RISK_ON" ||
        row.last_regime_zone === "NEUTRAL" ||
        row.last_regime_zone === "RISK_OFF"
          ? (row.last_regime_zone as RegimeZone)
          : null;

      return {
        id: typeof row.run_id === "string" ? row.run_id : null,
        status,
        startedAt: typeof row.started_at === "string" ? row.started_at : null,
        endsAt: typeof row.ends_at === "string" ? row.ends_at : null,
        finishedAt:
          typeof row.finished_at === "string" ? row.finished_at : null,
        initialCashIdr: Number(row.initial_cash_idr) || 100_000_000,
        cashIdr: Number(row.cash_idr) || 0,
        benchmarkSymbol: "^JKSE",
        benchmarkStartPrice:
          typeof row.benchmark_start_price === "number"
            ? row.benchmark_start_price
            : null,
        benchmarkLastPrice:
          typeof row.benchmark_last_price === "number"
            ? row.benchmark_last_price
            : null,
        lastScanAt:
          typeof row.last_scan_at === "string" ? row.last_scan_at : null,
        lastMonitorAt:
          typeof row.last_monitor_at === "string" ? row.last_monitor_at : null,
        lastEntrySlotKey:
          typeof row.last_entry_slot_key === "string"
            ? row.last_entry_slot_key
            : null,
        lastRegimeZone: regimeZone,
        lastRegimeScore:
          typeof row.last_regime_score === "number"
            ? row.last_regime_score
            : null,
        lastCircuitBreakerState: cbState,
        lastError: typeof row.last_error === "string" ? row.last_error : null,
      };
    } catch {
      return createDefaultStockBotRunState();
    }
  }

  startNewRun(options?: {
    benchmarkStartPrice?: number | null;
    now?: Date;
  }): StockBotRunState {
    return this.runInTransaction((db) => {
      const cfg = this.getConfig();
      const now = options?.now ?? new Date();
      const startedAt = now.toISOString();
      const endsAt = new Date(
        now.getTime() + cfg.durationDays * DAY_MS
      ).toISOString();
      const runId = `idx_${crypto.randomUUID().slice(0, 8)}`;
      const benchPrice =
        typeof options?.benchmarkStartPrice === "number" &&
        Number.isFinite(options.benchmarkStartPrice) &&
        options.benchmarkStartPrice > 0
          ? options.benchmarkStartPrice
          : null;

      db.exec("DELETE FROM stock_positions");
      db.exec("DELETE FROM stock_closed_trades");
      db.exec("DELETE FROM stock_scan_events");
      db.exec("DELETE FROM stock_equity_points");

      db.prepare(
        `UPDATE stock_run SET
          run_id = ?,
          status = 'RUNNING',
          started_at = ?,
          ends_at = ?,
          finished_at = NULL,
          initial_cash_idr = ?,
          cash_idr = ?,
          benchmark_start_price = ?,
          benchmark_last_price = ?,
          last_scan_at = NULL,
          last_monitor_at = NULL,
          last_entry_slot_key = NULL,
          last_regime_zone = NULL,
          last_regime_score = NULL,
          last_circuit_breaker_state = 'CLEAR',
          last_error = NULL
         WHERE id = 1`
      ).run(
        runId,
        startedAt,
        endsAt,
        cfg.initialCashIdr,
        cfg.initialCashIdr,
        benchPrice,
        benchPrice
      );

      db.prepare(
        `INSERT INTO stock_equity_points (
          ts, equity_idr, cash_idr, open_value_idr, benchmark_price, open_positions
        ) VALUES (?, ?, ?, 0, ?, 0)`
      ).run(startedAt, cfg.initialCashIdr, cfg.initialCashIdr, benchPrice);

      return this.getRunState();
    });
  }

  updateRunFields(patch: {
    status?: StockBotRunStatus;
    finishedAt?: string | null;
    benchmarkStartPrice?: number | null;
    benchmarkLastPrice?: number | null;
    lastScanAt?: string | null;
    lastMonitorAt?: string | null;
    lastEntrySlotKey?: string | null;
    lastRegimeZone?: RegimeZone | null;
    lastRegimeScore?: number | null;
    lastCircuitBreakerState?: CircuitBreakerState;
    lastError?: string | null;
  }): StockBotRunState {
    const db = this.requireWritable();
    const sets: string[] = [];
    const params: (string | number | null)[] = [];

    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      params.push(patch.finishedAt);
    }
    if (patch.benchmarkStartPrice !== undefined) {
      sets.push("benchmark_start_price = ?");
      params.push(patch.benchmarkStartPrice);
    }
    if (patch.benchmarkLastPrice !== undefined) {
      sets.push("benchmark_last_price = ?");
      params.push(patch.benchmarkLastPrice);
    }
    if (patch.lastScanAt !== undefined) {
      sets.push("last_scan_at = ?");
      params.push(patch.lastScanAt);
    }
    if (patch.lastMonitorAt !== undefined) {
      sets.push("last_monitor_at = ?");
      params.push(patch.lastMonitorAt);
    }
    if (patch.lastEntrySlotKey !== undefined) {
      sets.push("last_entry_slot_key = ?");
      params.push(patch.lastEntrySlotKey);
    }
    if (patch.lastRegimeZone !== undefined) {
      sets.push("last_regime_zone = ?");
      params.push(patch.lastRegimeZone);
    }
    if (patch.lastRegimeScore !== undefined) {
      sets.push("last_regime_score = ?");
      params.push(patch.lastRegimeScore);
    }
    if (patch.lastCircuitBreakerState !== undefined) {
      sets.push("last_circuit_breaker_state = ?");
      params.push(patch.lastCircuitBreakerState);
    }
    if (patch.lastError !== undefined) {
      sets.push("last_error = ?");
      params.push(patch.lastError);
    }

    if (sets.length > 0) {
      db.prepare(`UPDATE stock_run SET ${sets.join(", ")} WHERE id = 1`).run(
        ...params
      );
    }
    return this.getRunState();
  }

  markRunFinished(
    status: "STOPPED" | "COMPLETED",
    nowIso: string = new Date().toISOString()
  ): StockBotRunState {
    return this.updateRunFields({ status, finishedAt: nowIso });
  }

  resetRun(): StockBotRunState {
    return this.runInTransaction((db) => {
      const cfg = this.getConfig();
      db.exec("DELETE FROM stock_positions");
      db.exec("DELETE FROM stock_closed_trades");
      db.exec("DELETE FROM stock_scan_events");
      db.exec("DELETE FROM stock_equity_points");
      db.prepare(
        `UPDATE stock_run SET
          run_id = NULL,
          status = 'IDLE',
          started_at = NULL,
          ends_at = NULL,
          finished_at = NULL,
          initial_cash_idr = ?,
          cash_idr = ?,
          benchmark_start_price = NULL,
          benchmark_last_price = NULL,
          last_scan_at = NULL,
          last_monitor_at = NULL,
          last_entry_slot_key = NULL,
          last_regime_zone = NULL,
          last_regime_score = NULL,
          last_circuit_breaker_state = 'CLEAR',
          last_error = NULL
         WHERE id = 1`
      ).run(cfg.initialCashIdr, cfg.initialCashIdr);
      return this.getRunState();
    });
  }

  listPositions(): StockBotPosition[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare("SELECT * FROM stock_positions ORDER BY opened_at DESC")
        .all() as Record<string, unknown>[];
      return rows.map((row) => this.mapPositionRow(row));
    } catch {
      return [];
    }
  }

  private mapPositionRow(row: Record<string, unknown>): StockBotPosition {
    const entryPrice = Number(row.entry_price) || 0;
    const currentPrice = Number(row.current_price) || entryPrice;
    const quantity = Number(row.quantity) || 0;
    const entryFee = Number(row.entry_fee) || 0;
    const costBasis = entryPrice * quantity + entryFee;
    const estExitFee = estimateTradeFee(
      currentPrice * quantity,
      "idx_stock",
      "sell"
    ).feeAmount;
    const unrealizedPnl = round2(
      currentPrice * quantity - estExitFee - costBasis
    );
    const unrealizedPnlPct =
      costBasis > 0 ? round2((unrealizedPnl / costBasis) * 100) : 0;

    return {
      id: String(row.id),
      symbol: String(row.symbol),
      name: String(row.name),
      currency: "IDR",
      category: "idx_stock",
      horizon: "short_term",
      entryPrice,
      currentPrice,
      quantity,
      lots: Number(row.lots) || Math.floor(quantity / 100),
      stopLoss: Number(row.stop_loss) || 0,
      target: Number(row.target) || 0,
      thesis: String(row.thesis ?? ""),
      regimeAtEntry: (row.regime_at_entry as RegimeZone) ?? "NEUTRAL",
      openedAt: String(row.opened_at),
      updatedAt: String(row.updated_at),
      entryFee,
      lowestPriceSeen: Number(row.lowest_price_seen) || entryPrice,
      highestPriceSeen: Number(row.highest_price_seen) || entryPrice,
      unrealizedPnl,
      unrealizedPnlPct,
      aiVerdict: (row.ai_verdict as Signal | null) ?? null,
      quantScore:
        typeof row.quant_score === "number" ? row.quant_score : null,
      setupLabel: typeof row.setup_label === "string" ? row.setup_label : null,
    };
  }

  recordBuyPosition(
    input: RecordBuyInput
  ): { ok: true; position: StockBotPosition } | { ok: false; error: string } {
    return this.runInTransaction((db) => {
      const symbol = input.symbol.trim().toUpperCase();
      if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0) {
        return { ok: false, error: "Harga entry tidak valid." };
      }
      if (!Number.isInteger(input.quantity) || input.quantity < 100) {
        return { ok: false, error: "Kuantitas saham IDX minimal 1 lot (100 lbr)." };
      }

      const existing = db
        .prepare("SELECT id FROM stock_positions WHERE symbol = ?")
        .get(symbol) as { id?: string } | undefined;
      if (existing) {
        return { ok: false, error: `Posisi terbuka untuk ${symbol} sudah ada.` };
      }

      const runRow = db
        .prepare("SELECT cash_idr FROM stock_run WHERE id = 1")
        .get() as { cash_idr?: number } | undefined;
      const currentCash = Number(runRow?.cash_idr ?? 0);

      const grossCost = round2(input.entryPrice * input.quantity);
      const entryFee = estimateTradeFee(grossCost, "idx_stock", "buy").feeAmount;
      const totalCost = round2(grossCost + entryFee);
      if (totalCost > currentCash + 1e-6) {
        return {
          ok: false,
          error: `Kas tidak mencukupi (butuh Rp${Math.round(totalCost).toLocaleString("id-ID")}, kas Rp${Math.round(currentCash).toLocaleString("id-ID")}).`,
        };
      }

      const id = `pos_${crypto.randomUUID().slice(0, 8)}`;
      const nowIso = input.openedAt ?? new Date().toISOString();
      const nextCash = round2(Math.max(0, currentCash - totalCost));

      db.prepare("UPDATE stock_run SET cash_idr = ? WHERE id = 1").run(nextCash);
      db.prepare(
        `INSERT INTO stock_positions (
          id, symbol, name, entry_price, current_price, quantity, lots,
          stop_loss, target, thesis, regime_at_entry, opened_at, updated_at,
          entry_fee, lowest_price_seen, highest_price_seen,
          ai_verdict, quant_score, setup_label
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        symbol,
        input.name,
        input.entryPrice,
        input.entryPrice,
        input.quantity,
        input.lots,
        input.stopLoss,
        input.target,
        input.thesis,
        input.regimeAtEntry,
        nowIso,
        nowIso,
        entryFee,
        input.entryPrice,
        input.entryPrice,
        input.aiVerdict,
        input.quantScore,
        input.setupLabel
      );

      const row = db
        .prepare("SELECT * FROM stock_positions WHERE id = ?")
        .get(id) as Record<string, unknown>;
      return { ok: true, position: this.mapPositionRow(row) };
    });
  }

  updatePositionMark(
    positionId: string,
    currentPrice: number,
    nowIso: string = new Date().toISOString()
  ): StockBotPosition | null {
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;
    return this.runInTransaction((db) => {
      const row = db
        .prepare("SELECT * FROM stock_positions WHERE id = ?")
        .get(positionId) as Record<string, unknown> | undefined;
      if (!row) return null;

      const prevLow = Number(row.lowest_price_seen) || currentPrice;
      const prevHigh = Number(row.highest_price_seen) || currentPrice;
      const nextLow = Math.min(prevLow, currentPrice);
      const nextHigh = Math.max(prevHigh, currentPrice);

      db.prepare(
        `UPDATE stock_positions SET
          current_price = ?,
          lowest_price_seen = ?,
          highest_price_seen = ?,
          updated_at = ?
         WHERE id = ?`
      ).run(currentPrice, nextLow, nextHigh, nowIso, positionId);

      const updated = db
        .prepare("SELECT * FROM stock_positions WHERE id = ?")
        .get(positionId) as Record<string, unknown>;
      return this.mapPositionRow(updated);
    });
  }

  recordClosePosition(
    input: RecordCloseInput
  ): { ok: true; trade: StockBotClosedTrade } | { ok: false; error: string } {
    return this.runInTransaction((db) => {
      const row = db
        .prepare("SELECT * FROM stock_positions WHERE id = ?")
        .get(input.positionId) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false, error: "Posisi terbuka tidak ditemukan." };
      }

      const pos = this.mapPositionRow(row);
      const exitPrice =
        Number.isFinite(input.exitPrice) && input.exitPrice > 0
          ? input.exitPrice
          : pos.currentPrice;
      const grossExit = round2(exitPrice * pos.quantity);
      const exitFee = estimateTradeFee(grossExit, "idx_stock", "sell").feeAmount;
      const netProceeds = round2(Math.max(0, grossExit - exitFee));
      const entryFee = pos.entryFee ?? 0;
      const totalFees = round2(entryFee + exitFee);
      const totalCost = round2(pos.entryPrice * pos.quantity + entryFee);
      const realizedPnl = round2(netProceeds - totalCost);
      const realizedPnlPct =
        totalCost > 0 ? round2((realizedPnl / totalCost) * 100) : 0;

      const lowSeen = Math.min(pos.lowestPriceSeen ?? pos.entryPrice, exitPrice);
      const highSeen = Math.max(
        pos.highestPriceSeen ?? pos.entryPrice,
        exitPrice
      );
      const maePct =
        pos.entryPrice > 0
          ? round2(((lowSeen - pos.entryPrice) / pos.entryPrice) * 100)
          : 0;
      const mfePct =
        pos.entryPrice > 0
          ? round2(((highSeen - pos.entryPrice) / pos.entryPrice) * 100)
          : 0;

      const closedAt = input.closedAt ?? new Date().toISOString();
      const postmortem =
        input.postmortem?.trim() ||
        `Auto-exit (${input.exitReason}) di harga Rp${Math.round(exitPrice).toLocaleString("id-ID")} (net P&L ${realizedPnlPct >= 0 ? "+" : ""}${realizedPnlPct.toFixed(2)}%, fee Rp${Math.round(totalFees).toLocaleString("id-ID")}).`;

      const runRow = db
        .prepare("SELECT cash_idr FROM stock_run WHERE id = 1")
        .get() as { cash_idr?: number } | undefined;
      const nextCash = round2((Number(runRow?.cash_idr) || 0) + netProceeds);

      db.prepare("UPDATE stock_run SET cash_idr = ? WHERE id = 1").run(nextCash);
      db.prepare("DELETE FROM stock_positions WHERE id = ?").run(pos.id);
      db.prepare(
        `INSERT INTO stock_closed_trades (
          id, symbol, name, entry_price, exit_price, quantity, lots,
          stop_loss, target, thesis, regime_at_entry, opened_at, closed_at,
          exit_reason, postmortem, realized_pnl, realized_pnl_pct,
          entry_fee, exit_fee, total_fees, lowest_price_seen, highest_price_seen,
          mae_pct, mfe_pct, ai_verdict, quant_score, setup_label
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        pos.id,
        pos.symbol,
        pos.name,
        pos.entryPrice,
        exitPrice,
        pos.quantity,
        pos.lots ?? Math.floor(pos.quantity / 100),
        pos.stopLoss,
        pos.target,
        pos.thesis,
        pos.regimeAtEntry,
        pos.openedAt,
        closedAt,
        input.exitReason,
        postmortem,
        realizedPnl,
        realizedPnlPct,
        entryFee,
        exitFee,
        totalFees,
        lowSeen,
        highSeen,
        maePct,
        mfePct,
        pos.aiVerdict,
        pos.quantScore,
        pos.setupLabel
      );

      const trade: StockBotClosedTrade = {
        id: pos.id,
        symbol: pos.symbol,
        name: pos.name,
        currency: "IDR",
        category: "idx_stock",
        horizon: "short_term",
        entryPrice: pos.entryPrice,
        exitPrice,
        quantity: pos.quantity,
        lots: pos.lots,
        stopLoss: pos.stopLoss,
        target: pos.target,
        thesis: pos.thesis,
        regimeAtEntry: pos.regimeAtEntry,
        openedAt: pos.openedAt,
        closedAt,
        exitReason: input.exitReason,
        postmortem,
        realizedPnl,
        realizedPnlPct,
        entryFee,
        exitFee,
        totalFees,
        lowestPriceSeen: lowSeen,
        highestPriceSeen: highSeen,
        maePct,
        mfePct,
        aiVerdict: pos.aiVerdict,
        quantScore: pos.quantScore,
        setupLabel: pos.setupLabel,
      };
      return { ok: true, trade };
    });
  }

  listClosedTrades(): StockBotClosedTrade[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare("SELECT * FROM stock_closed_trades ORDER BY closed_at DESC")
        .all() as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        symbol: String(row.symbol),
        name: String(row.name),
        currency: "IDR",
        category: "idx_stock",
        horizon: "short_term",
        entryPrice: Number(row.entry_price) || 0,
        exitPrice: Number(row.exit_price) || 0,
        quantity: Number(row.quantity) || 0,
        lots: Number(row.lots) || 0,
        stopLoss: Number(row.stop_loss) || 0,
        target: Number(row.target) || 0,
        thesis: String(row.thesis ?? ""),
        regimeAtEntry: (row.regime_at_entry as RegimeZone) ?? "NEUTRAL",
        openedAt: String(row.opened_at),
        closedAt: String(row.closed_at),
        exitReason: String(row.exit_reason ?? ""),
        postmortem: String(row.postmortem ?? ""),
        realizedPnl: Number(row.realized_pnl) || 0,
        realizedPnlPct: Number(row.realized_pnl_pct) || 0,
        entryFee: Number(row.entry_fee) || 0,
        exitFee: Number(row.exit_fee) || 0,
        totalFees: Number(row.total_fees) || 0,
        lowestPriceSeen: Number(row.lowest_price_seen) || 0,
        highestPriceSeen: Number(row.highest_price_seen) || 0,
        maePct: Number(row.mae_pct) || 0,
        mfePct: Number(row.mfe_pct) || 0,
        aiVerdict: (row.ai_verdict as Signal | null) ?? null,
        quantScore:
          typeof row.quant_score === "number" ? row.quant_score : null,
        setupLabel:
          typeof row.setup_label === "string" ? row.setup_label : null,
      }));
    } catch {
      return [];
    }
  }

  appendScanEvent(
    event: Omit<StockBotScanEvent, "id" | "ts"> & { ts?: string }
  ): StockBotScanEvent {
    return this.runInTransaction((db) => {
      const id = `evt_${crypto.randomUUID().slice(0, 8)}`;
      const ts = event.ts ?? new Date().toISOString();
      db.prepare(
        `INSERT INTO stock_scan_events (
          id, ts, slot_key, symbol, name, price,
          quant_signal, quant_score, ai_verdict, ai_agrees, outcome, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        ts,
        event.slotKey,
        event.symbol,
        event.name,
        event.price,
        event.quantSignal,
        event.quantScore,
        event.aiVerdict,
        event.aiAgrees === null ? null : event.aiAgrees ? 1 : 0,
        event.outcome,
        event.reason
      );

      db.prepare(
        `DELETE FROM stock_scan_events
         WHERE id NOT IN (
           SELECT id FROM stock_scan_events ORDER BY ts DESC, rowid DESC LIMIT ?
         )`
      ).run(MAX_SCAN_EVENTS);

      return { id, ts, ...event };
    });
  }

  listScanEvents(limit = 100): StockBotScanEvent[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM stock_scan_events ORDER BY ts DESC, rowid DESC LIMIT ?"
        )
        .all(clamp(limit, 1, MAX_SCAN_EVENTS)) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        ts: String(row.ts),
        slotKey: String(row.slot_key),
        symbol: String(row.symbol),
        name: String(row.name),
        price: Number(row.price) || 0,
        quantSignal: (row.quant_signal as Signal | null) ?? null,
        quantScore:
          typeof row.quant_score === "number" ? row.quant_score : null,
        aiVerdict: (row.ai_verdict as Signal | null) ?? null,
        aiAgrees:
          row.ai_agrees === null || row.ai_agrees === undefined
            ? null
            : Number(row.ai_agrees) === 1,
        outcome: String(row.outcome) as StockBotScanOutcome,
        reason: String(row.reason ?? ""),
      }));
    } catch {
      return [];
    }
  }

  recordEquityPoint(point: {
    ts?: string;
    benchmarkPrice?: number | null;
  }): StockBotEquityPoint {
    return this.runInTransaction((db) => {
      const run = this.getRunState();
      const positions = this.listPositions();
      const openValueIdr = round2(
        positions.reduce((sum, p) => {
          const gross = p.currentPrice * p.quantity;
          const estSellFee = estimateTradeFee(gross, "idx_stock", "sell").feeAmount;
          return sum + Math.max(0, gross - estSellFee);
        }, 0)
      );
      const equityIdr = round2(run.cashIdr + openValueIdr);
      const ts = point.ts ?? new Date().toISOString();
      const benchPrice =
        point.benchmarkPrice !== undefined
          ? point.benchmarkPrice
          : run.benchmarkLastPrice;

      db.prepare(
        `INSERT INTO stock_equity_points (
          ts, equity_idr, cash_idr, open_value_idr, benchmark_price, open_positions
        ) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(ts, equityIdr, run.cashIdr, openValueIdr, benchPrice, positions.length);

      db.prepare(
        `DELETE FROM stock_equity_points
         WHERE id NOT IN (
           SELECT id FROM stock_equity_points ORDER BY id DESC LIMIT ?
         )`
      ).run(MAX_EQUITY_POINTS);

      return {
        ts,
        equityIdr,
        cashIdr: run.cashIdr,
        openValueIdr,
        benchmarkPrice: benchPrice ?? null,
        openPositions: positions.length,
      };
    });
  }

  listEquityPoints(limit = 500): StockBotEquityPoint[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM stock_equity_points ORDER BY id DESC LIMIT ?
           ) ORDER BY id ASC`
        )
        .all(clamp(limit, 1, MAX_EQUITY_POINTS)) as Record<string, unknown>[];
      return rows.map((row) => ({
        ts: String(row.ts),
        equityIdr: Number(row.equity_idr) || 0,
        cashIdr: Number(row.cash_idr) || 0,
        openValueIdr: Number(row.open_value_idr) || 0,
        benchmarkPrice:
          typeof row.benchmark_price === "number" ? row.benchmark_price : null,
        openPositions: Number(row.open_positions) || 0,
      }));
    } catch {
      return [];
    }
  }

  buildSnapshot(meta: {
    workerOnline: boolean;
    workerPid: number | null;
    workerUptimeSec: number;
    now?: Date;
  }): StockBotSnapshot {
    const now = meta.now ?? new Date();
    const config = this.getConfig();
    const run = this.getRunState();
    const positions = this.listPositions();
    const closedTrades = this.listClosedTrades();
    const scanEvents = this.listScanEvents(100);
    const equityPoints = this.listEquityPoints(400);

    const livePrices: Record<string, number> = {};
    let openNetValueIdr = 0;
    let unrealizedPnlIdr = 0;
    let openEntryFees = 0;
    for (const pos of positions) {
      livePrices[pos.symbol.toUpperCase()] = pos.currentPrice;
      const gross = pos.currentPrice * pos.quantity;
      const estSellFee = estimateTradeFee(gross, "idx_stock", "sell").feeAmount;
      openNetValueIdr += Math.max(0, gross - estSellFee);
      unrealizedPnlIdr += pos.unrealizedPnl;
      openEntryFees += pos.entryFee ?? 0;
    }

    const totalEquityIdr = round2(run.cashIdr + openNetValueIdr);
    const totalReturnIdr = round2(totalEquityIdr - run.initialCashIdr);
    const totalReturnPct =
      run.initialCashIdr > 0
        ? round2((totalReturnIdr / run.initialCashIdr) * 100)
        : 0;
    const realizedPnlIdr = round2(
      closedTrades.reduce((sum, t) => sum + t.realizedPnl, 0)
    );
    const closedFees = closedTrades.reduce(
      (sum, t) => sum + (t.totalFees ?? 0),
      0
    );
    const totalFeesIdr = round2(closedFees + openEntryFees);

    let benchmarkReturnPct: number | null = null;
    let alphaPct: number | null = null;
    if (
      run.benchmarkStartPrice &&
      run.benchmarkStartPrice > 0 &&
      run.benchmarkLastPrice &&
      run.benchmarkLastPrice > 0
    ) {
      benchmarkReturnPct = round2(
        ((run.benchmarkLastPrice - run.benchmarkStartPrice) /
          run.benchmarkStartPrice) *
          100
      );
      alphaPct = round2(totalReturnPct - benchmarkReturnPct);
    }

    let peak = run.initialCashIdr;
    let maxDrawdownPct = 0;
    const allEquityRows = this.db
      ? (this.db
          .prepare("SELECT equity_idr FROM stock_equity_points ORDER BY id ASC")
          .all() as { equity_idr?: unknown }[])
      : [];
    for (const row of allEquityRows) {
      const eq = Number(row.equity_idr) || 0;
      if (eq > peak) peak = eq;
      if (peak > 0) {
        const dd = ((peak - eq) / peak) * 100;
        if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      }
    }
    if (totalEquityIdr > peak) peak = totalEquityIdr;
    if (peak > 0) {
      const dd = ((peak - totalEquityIdr) / peak) * 100;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
    }

    const maxExpPct =
      run.lastRegimeZone === "RISK_ON"
        ? 85
        : run.lastRegimeZone === "RISK_OFF"
          ? 20
          : 50;
    const riskMetrics = computePortfolioRiskMetrics(
      { cashIDR: run.cashIdr, cashUSD: 0, positions },
      livePrices,
      1,
      maxExpPct
    );

    const digest = computePerformanceDigest(closedTrades);
    // Pass initialCashIdr with usdIdrRate=1 so IDR drawdown percentages match exact IDR equity.
    const circuitBreaker = evaluateCircuitBreaker(
      closedTrades,
      run.initialCashIdr,
      1,
      now
    );

    return {
      workerOnline: meta.workerOnline,
      workerPid: meta.workerPid,
      workerUptimeSec: meta.workerUptimeSec,
      marketClock: getIdxMarketClock(now),
      config,
      run,
      positions,
      closedTrades,
      scanEvents,
      equityPoints,
      summary: {
        totalEquityIdr,
        cashIdr: round2(run.cashIdr),
        openMarketValueIdr: round2(openNetValueIdr),
        totalReturnIdr,
        totalReturnPct,
        realizedPnlIdr,
        unrealizedPnlIdr: round2(unrealizedPnlIdr),
        totalFeesIdr,
        benchmarkReturnPct,
        alphaPct,
        maxDrawdownPct: round2(maxDrawdownPct),
        activeExposurePct: riskMetrics.activeExposurePct,
        portfolioHeatPct: riskMetrics.portfolioHeatPct,
        digest,
        circuitBreaker,
      },
      updatedAt: now.toISOString(),
    };
  }
}
