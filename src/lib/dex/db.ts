import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { createDefaultDexConfig } from "./presets";
import type {
  DexClosedTrade,
  DexConfig,
  DexEntrySnapshot,
  DexExitConfig,
  DexFilterConfig,
  DexFilterVersion,
  DexLearningProposal,
  DexLessonMemory,
  DexLlmGateConfig,
  DexLlmVerdict,
  DexMode,
  DexModeState,
  DexPairSnapshot,
  DexPendingApproval,
  DexPendingApprovalStatus,
  DexPosition,
  DexPositionStatus,
  DexPresetId,
  DexRiskConfig,
  DexSafetyReport,
  DexScanEvent,
  DexScanSource,
  DexScanStage,
  DexTriggerConfig,
  JupiterQuoteResponse,
} from "./types";

export interface DexDatabaseOptions {
  readonly?: boolean;
}

export type ClaimApprovalResult =
  | { ok: true; item: DexPendingApproval }
  | { ok: false; reason: "NOT_FOUND" | "ALREADY_RESOLVED" | "EXPIRED" };

type SqlRow = Record<string, SQLOutputValue>;

const INITIAL_FILTER_VERSION_ID = "fv_v1_initial";
const INITIAL_FILTER_VERSION_LABEL = "v1 — Preset Konservatif";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dex_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
  live_auto_buy INTEGER NOT NULL DEFAULT 0,
  strict_mobula_in_paper INTEGER NOT NULL DEFAULT 0,
  active_preset_id TEXT NOT NULL,
  filter_json TEXT NOT NULL,
  exit_config_json TEXT NOT NULL,
  risk_config_json TEXT NOT NULL,
  llm_gate_config_json TEXT NOT NULL,
  trigger_config_json TEXT NOT NULL,
  paper_initial_balance_sol REAL NOT NULL DEFAULT 10,
  paper_balance_sol REAL NOT NULL DEFAULT 10,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mode_state (
  mode TEXT PRIMARY KEY CHECK (mode IN ('paper', 'live')),
  kill_switch_active INTEGER NOT NULL DEFAULT 0,
  kill_switch_reason TEXT,
  kill_switch_reset_at TEXT,
  day_key TEXT NOT NULL,
  start_of_day_equity_sol REAL NOT NULL DEFAULT 0,
  consecutive_losses INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS filter_versions (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('preset', 'manual', 'ai_proposal', 'rollback')),
  filter_json TEXT NOT NULL,
  exit_config_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_filter_versions_created_at
  ON filter_versions (created_at DESC);

CREATE TABLE IF NOT EXISTS scan_events (
  id TEXT PRIMARY KEY,
  mint TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  stage TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
  reasons_json TEXT NOT NULL,
  metrics_json TEXT,
  safety_json TEXT,
  llm_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scan_events_created_at
  ON scan_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scan_events_mint_created_at
  ON scan_events (mint, created_at DESC);

CREATE TABLE IF NOT EXISTS pending_approvals (
  id TEXT PRIMARY KEY,
  mint TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  pair_address TEXT NOT NULL,
  trade_size_sol REAL NOT NULL,
  quote_json TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  safety_json TEXT NOT NULL,
  llm_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVING', 'APPROVED', 'REJECTED', 'EXPIRED', 'FAILED')),
  note TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_approvals_status_expires
  ON pending_approvals (status, expires_at);

CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'EXITING', 'EXIT_FAILED', 'UNSELLABLE')),
  mint TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  pair_address TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  token_program_id TEXT NOT NULL,
  ata_address TEXT,
  entry_price_usd REAL NOT NULL,
  entry_sol REAL NOT NULL,
  entry_fees_sol REAL NOT NULL,
  initial_token_amount TEXT NOT NULL,
  remaining_token_amount TEXT NOT NULL,
  current_value_sol REAL NOT NULL,
  unrealized_pnl_pct REAL NOT NULL,
  peak_pnl_pct REAL NOT NULL,
  lowest_pnl_pct REAL NOT NULL,
  stop_loss_pct REAL NOT NULL,
  tp1_hit INTEGER NOT NULL DEFAULT 0,
  trailing_active INTEGER NOT NULL DEFAULT 0,
  entry_tx_sig TEXT,
  pending_tx_sig TEXT,
  exit_retry_count INTEGER NOT NULL DEFAULT 0,
  last_exit_error TEXT,
  entry_snapshot_json TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_positions_mode_status
  ON positions (mode, status);
CREATE INDEX IF NOT EXISTS idx_positions_mode_mint
  ON positions (mode, mint);

CREATE TABLE IF NOT EXISTS closed_trades (
  id TEXT PRIMARY KEY,
  position_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('paper', 'live')),
  mint TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT,
  is_partial_slice INTEGER,
  sold_token_amount TEXT,
  entry_sol REAL NOT NULL,
  gross_exit_sol REAL NOT NULL,
  fees_sol REAL NOT NULL,
  rent_recovered_sol REAL NOT NULL,
  exit_sol REAL NOT NULL,
  realized_pnl_sol REAL NOT NULL,
  realized_pnl_pct REAL NOT NULL,
  mae_pct REAL NOT NULL,
  mfe_pct REAL NOT NULL,
  hold_minutes REAL NOT NULL,
  exit_reason TEXT NOT NULL,
  entry_tx_sig TEXT,
  exit_tx_sig TEXT,
  ata_closed INTEGER NOT NULL DEFAULT 0,
  entry_snapshot_json TEXT,
  opened_at TEXT NOT NULL,
  closed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_closed_trades_mode_closed_at
  ON closed_trades (mode, closed_at DESC);
CREATE INDEX IF NOT EXISTS idx_closed_trades_mode_mint_closed_at
  ON closed_trades (mode, mint, closed_at DESC);
CREATE INDEX IF NOT EXISTS idx_closed_trades_position_id
  ON closed_trades (position_id);

CREATE TABLE IF NOT EXISTS learning_proposals (
  id TEXT PRIMARY KEY,
  mode_filter TEXT NOT NULL CHECK (mode_filter IN ('paper', 'live', 'all')),
  sample_size INTEGER NOT NULL,
  stats_json TEXT NOT NULL,
  diagnosis_id TEXT NOT NULL,
  proposed_filter_diff_json TEXT NOT NULL,
  clamped_fields_json TEXT,
  proposed_lessons_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'DISMISSED')),
  applied_version_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_learning_proposals_created_at
  ON learning_proposals (created_at DESC);

CREATE TABLE IF NOT EXISTS lesson_memory (
  id TEXT PRIMARY KEY,
  rule_text TEXT NOT NULL,
  source_proposal_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lesson_memory_enabled_created_at
  ON lesson_memory (enabled, created_at DESC);
`;

export function getDexDbPath(filePath?: string): string {
  const trimmed = filePath?.trim();
  return trimmed && trimmed.length > 0
    ? trimmed
    : path.join(process.cwd(), ".litrade.dex.db");
}

function normalizeIsoTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : iso;
}

function sanitizeLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return fallback;
  }
  return Math.max(0, Math.floor(limit));
}

function asString(value: SQLOutputValue | undefined, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: SQLOutputValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: SQLOutputValue | undefined, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return fallback;
}

function asBoolean(value: SQLOutputValue | undefined): boolean {
  return asNumber(value, 0) !== 0;
}

function safeJsonParse<T>(value: SQLOutputValue | undefined, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function cloneConfig(config: DexConfig, updatedAt: string): DexConfig {
  return {
    mode: config.mode,
    liveAutoBuy: Boolean(config.liveAutoBuy),
    strictMobulaInPaper: Boolean(config.strictMobulaInPaper),
    activePresetId: config.activePresetId,
    filter: { ...config.filter },
    exit: { ...config.exit },
    risk: { ...config.risk },
    llmGate: { ...config.llmGate },
    trigger: {
      ...config.trigger,
      heliusPrograms: [...config.trigger.heliusPrograms],
    },
    paperInitialBalanceSol: config.paperInitialBalanceSol,
    paperBalanceSol: config.paperBalanceSol,
    updatedAt,
  };
}

export class DexDatabase {
  private readonly filePath: string;
  private readonly isReadonly: boolean;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(filePath?: string, options?: DexDatabaseOptions) {
    this.filePath = getDexDbPath(filePath);
    this.isReadonly = Boolean(options?.readonly);

    if (this.isReadonly) {
      if (this.filePath === ":memory:" || !fs.existsSync(this.filePath)) {
        // Gracefully operate in virtual-default mode without creating any file on disk.
        this.db = null;
        return;
      }
      const roDb = new DatabaseSync(this.filePath, {
        readOnly: true,
        timeout: 5000,
      });
      try {
        const tableCheck = roDb
          .prepare(
            "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'dex_config'"
          )
          .get();
        if (asNumber(tableCheck?.cnt, 0) === 0) {
          roDb.close();
          this.db = null;
          return;
        }
        this.db = roDb;
        return;
      } catch (err) {
        try {
          roDb.close();
        } catch {
          // Ignore close error while unwinding failed readonly open
        }
        throw err;
      }
    }

    if (this.filePath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    }

    const rwDb = new DatabaseSync(this.filePath, { timeout: 5000 });
    try {
      this.db = rwDb;
      rwDb.exec("PRAGMA journal_mode = WAL;");
      rwDb.exec("PRAGMA busy_timeout = 5000;");
      rwDb.exec(SCHEMA_SQL);
      this.migrateSchema(rwDb);
      this.seedInitialState(rwDb);
    } catch (err) {
      this.db = null;
      try {
        rwDb.close();
      } catch {
        // Ignore close error while unwinding failed writable open
      }
      throw err;
    }
  }

  private migrateSchema(db: DatabaseSync): void {
    const modeStateCols = db.prepare("PRAGMA table_info(mode_state)").all();
    const hasResetCol = modeStateCols.some(
      (col) => asString(col.name) === "kill_switch_reset_at"
    );
    if (!hasResetCol) {
      db.exec("ALTER TABLE mode_state ADD COLUMN kill_switch_reset_at TEXT;");
    }
  }

  close(): void {
    this.closed = true;
    if (this.db && this.db.isOpen) {
      this.db.close();
    }
    this.db = null;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private assertWritable(): DatabaseSync {
    if (this.isReadonly) {
      throw new Error("DexDatabase dibuka dalam mode read-only");
    }
    if (this.closed || !this.db || !this.db.isOpen) {
      throw new Error("Koneksi DexDatabase sudah ditutup");
    }
    return this.db;
  }

  private getReadableDb(): DatabaseSync | null {
    if (this.closed) {
      throw new Error("Koneksi DexDatabase sudah ditutup");
    }
    if (!this.db || !this.db.isOpen) {
      return null;
    }
    return this.db;
  }

  private withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      db.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        if (db.isTransaction) {
          db.exec("ROLLBACK;");
        }
      } catch {
        // Ignore rollback errors after original failure
      }
      throw error;
    }
  }

  private seedInitialState(db: DatabaseSync): void {
    this.withImmediateTransaction(db, () => {
      const nowIso = new Date().toISOString();
      const defaults = createDefaultDexConfig(nowIso);

      db.prepare(
        `INSERT OR IGNORE INTO dex_config (
          id, mode, live_auto_buy, strict_mobula_in_paper, active_preset_id,
          filter_json, exit_config_json, risk_config_json, llm_gate_config_json,
          trigger_config_json, paper_initial_balance_sol, paper_balance_sol, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        defaults.mode,
        defaults.liveAutoBuy ? 1 : 0,
        defaults.strictMobulaInPaper ? 1 : 0,
        defaults.activePresetId,
        JSON.stringify(defaults.filter),
        JSON.stringify(defaults.exit),
        JSON.stringify(defaults.risk),
        JSON.stringify(defaults.llmGate),
        JSON.stringify(defaults.trigger),
        defaults.paperInitialBalanceSol,
        defaults.paperBalanceSol,
        defaults.updatedAt
      );

      const versionCountRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM filter_versions")
        .get();
      if (asNumber(versionCountRow?.cnt, 0) === 0) {
        db.prepare(
          `INSERT OR IGNORE INTO filter_versions (
            id, label, source, filter_json, exit_config_json, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          INITIAL_FILTER_VERSION_ID,
          INITIAL_FILTER_VERSION_LABEL,
          "preset",
          JSON.stringify(defaults.filter),
          JSON.stringify(defaults.exit),
          "Snapshot awal otomatis saat inisialisasi database DEX.",
          nowIso
        );
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------

  getConfig(): DexConfig {
    const db = this.getReadableDb();
    if (!db) {
      return createDefaultDexConfig();
    }
    const row = db.prepare("SELECT * FROM dex_config WHERE id = 1").get();
    if (!row) {
      return createDefaultDexConfig();
    }
    return this.hydrateConfig(row);
  }

  saveConfig(config: DexConfig): DexConfig {
    const db = this.assertWritable();
    const updatedAt = new Date().toISOString();
    const next = cloneConfig(config, updatedAt);

    db.prepare(
      `INSERT INTO dex_config (
        id, mode, live_auto_buy, strict_mobula_in_paper, active_preset_id,
        filter_json, exit_config_json, risk_config_json, llm_gate_config_json,
        trigger_config_json, paper_initial_balance_sol, paper_balance_sol, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        mode = excluded.mode,
        live_auto_buy = excluded.live_auto_buy,
        strict_mobula_in_paper = excluded.strict_mobula_in_paper,
        active_preset_id = excluded.active_preset_id,
        filter_json = excluded.filter_json,
        exit_config_json = excluded.exit_config_json,
        risk_config_json = excluded.risk_config_json,
        llm_gate_config_json = excluded.llm_gate_config_json,
        trigger_config_json = excluded.trigger_config_json,
        paper_initial_balance_sol = excluded.paper_initial_balance_sol,
        paper_balance_sol = excluded.paper_balance_sol,
        updated_at = excluded.updated_at`
    ).run(
      next.mode,
      next.liveAutoBuy ? 1 : 0,
      next.strictMobulaInPaper ? 1 : 0,
      next.activePresetId,
      JSON.stringify(next.filter),
      JSON.stringify(next.exit),
      JSON.stringify(next.risk),
      JSON.stringify(next.llmGate),
      JSON.stringify(next.trigger),
      next.paperInitialBalanceSol,
      next.paperBalanceSol,
      next.updatedAt
    );

    return next;
  }

  resetBootEphemeralFlags(): void {
    const db = this.assertWritable();
    const updatedAt = new Date().toISOString();
    db.prepare(
      "UPDATE dex_config SET live_auto_buy = 0, updated_at = ? WHERE id = 1"
    ).run(updatedAt);
  }

  private hydrateConfig(row: SqlRow): DexConfig {
    const updatedAt = asString(row.updated_at, new Date().toISOString());
    const defaults = createDefaultDexConfig(updatedAt);
    const parsedFilter = safeJsonParse<Partial<DexFilterConfig>>(
      row.filter_json,
      {}
    );
    const parsedExit = safeJsonParse<Partial<DexExitConfig>>(
      row.exit_config_json,
      {}
    );
    const parsedRisk = safeJsonParse<Partial<DexRiskConfig>>(
      row.risk_config_json,
      {}
    );
    const parsedLlm = safeJsonParse<Partial<DexLlmGateConfig>>(
      row.llm_gate_config_json,
      {}
    );
    const parsedTrigger = safeJsonParse<Partial<DexTriggerConfig>>(
      row.trigger_config_json,
      {}
    );
    const mode = asString(row.mode) === "live" ? "live" : "paper";
    const presetRaw = asString(row.active_preset_id);
    const activePresetId: DexPresetId =
      presetRaw === "conservative" ||
      presetRaw === "balanced" ||
      presetRaw === "aggressive" ||
      presetRaw === "custom"
        ? presetRaw
        : "conservative";

    return {
      mode,
      liveAutoBuy: asBoolean(row.live_auto_buy),
      strictMobulaInPaper: asBoolean(row.strict_mobula_in_paper),
      activePresetId,
      filter: { ...defaults.filter, ...parsedFilter },
      exit: { ...defaults.exit, ...parsedExit },
      risk: { ...defaults.risk, ...parsedRisk },
      llmGate: { ...defaults.llmGate, ...parsedLlm },
      trigger: {
        ...defaults.trigger,
        ...parsedTrigger,
        heliusPrograms: Array.isArray(parsedTrigger.heliusPrograms)
          ? [...parsedTrigger.heliusPrograms]
          : [...defaults.trigger.heliusPrograms],
      },
      paperInitialBalanceSol: asNumber(
        row.paper_initial_balance_sol,
        defaults.paperInitialBalanceSol
      ),
      paperBalanceSol: asNumber(row.paper_balance_sol, defaults.paperBalanceSol),
      updatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Mode State (Strict Paper vs Live Isolation + Daily Rollover)
  // ---------------------------------------------------------------------------

  private computePaperStartOfDayEquitySol(db: DatabaseSync | null): number {
    const cfg = this.getConfig();
    if (!db) {
      return cfg.paperBalanceSol;
    }
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(current_value_sol), 0) AS open_mtm
         FROM positions
         WHERE mode = 'paper' AND status IN ('OPEN', 'EXITING')`
      )
      .get();
    const openMtm = asNumber(row?.open_mtm, 0);
    return Math.max(0, cfg.paperBalanceSol + openMtm);
  }

  getModeState(mode: DexMode, todayKey: string): DexModeState {
    const db = this.getReadableDb();
    const nowIso = new Date().toISOString();

    if (!db) {
      return {
        mode,
        killSwitchActive: false,
        killSwitchReason: null,
        killSwitchResetAt: null,
        dayKey: todayKey,
        startOfDayEquitySol:
          mode === "paper" ? createDefaultDexConfig().paperInitialBalanceSol : 0,
        consecutiveLosses: 0,
        updatedAt: nowIso,
      };
    }

    const row = db
      .prepare("SELECT * FROM mode_state WHERE mode = ?")
      .get(mode);

    if (row && asString(row.day_key) === todayKey) {
      return this.hydrateModeState(row);
    }

    const startOfDayEquitySol =
      mode === "paper"
        ? this.computePaperStartOfDayEquitySol(db)
        : row
          ? asNumber(row.start_of_day_equity_sol, 0)
          : 0;

    const rolledState: DexModeState = {
      mode,
      killSwitchActive: false,
      killSwitchReason: null,
      killSwitchResetAt: null,
      dayKey: todayKey,
      startOfDayEquitySol,
      consecutiveLosses: 0,
      updatedAt: nowIso,
    };

    if (!this.isReadonly) {
      this.saveModeState(rolledState);
    }

    return rolledState;
  }

  saveModeState(state: DexModeState): void {
    const db = this.assertWritable();
    const updatedAt = state.updatedAt || new Date().toISOString();

    db.prepare(
      `INSERT INTO mode_state (
        mode, kill_switch_active, kill_switch_reason, kill_switch_reset_at, day_key,
        start_of_day_equity_sol, consecutive_losses, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mode) DO UPDATE SET
        kill_switch_active = excluded.kill_switch_active,
        kill_switch_reason = excluded.kill_switch_reason,
        kill_switch_reset_at = excluded.kill_switch_reset_at,
        day_key = excluded.day_key,
        start_of_day_equity_sol = excluded.start_of_day_equity_sol,
        consecutive_losses = excluded.consecutive_losses,
        updated_at = excluded.updated_at`
    ).run(
      state.mode,
      state.killSwitchActive ? 1 : 0,
      state.killSwitchReason ?? null,
      state.killSwitchResetAt ?? null,
      state.dayKey,
      state.startOfDayEquitySol,
      state.consecutiveLosses,
      updatedAt
    );
  }

  private hydrateModeState(row: SqlRow): DexModeState {
    return {
      mode: asString(row.mode) === "live" ? "live" : "paper",
      killSwitchActive: asBoolean(row.kill_switch_active),
      killSwitchReason: asNullableString(row.kill_switch_reason),
      killSwitchResetAt: asNullableString(row.kill_switch_reset_at),
      dayKey: asString(row.day_key),
      startOfDayEquitySol: asNumber(row.start_of_day_equity_sol, 0),
      consecutiveLosses: asNumber(row.consecutive_losses, 0),
      updatedAt: asString(row.updated_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Filter Versions (1-Click Rollback Snapshots)
  // ---------------------------------------------------------------------------

  saveFilterVersion(
    input: Omit<DexFilterVersion, "id" | "createdAt">
  ): DexFilterVersion {
    const db = this.assertWritable();
    const version: DexFilterVersion = {
      id: crypto.randomUUID(),
      label: input.label,
      source: input.source,
      filter: { ...input.filter },
      exitConfig: { ...input.exitConfig },
      note: input.note,
      createdAt: new Date().toISOString(),
    };

    db.prepare(
      `INSERT INTO filter_versions (
        id, label, source, filter_json, exit_config_json, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      version.id,
      version.label,
      version.source,
      JSON.stringify(version.filter),
      JSON.stringify(version.exitConfig),
      version.note,
      version.createdAt
    );

    return version;
  }

  listFilterVersions(limit?: number): DexFilterVersion[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }
    const capped = sanitizeLimit(limit, 50);
    if (capped === 0) {
      return [];
    }
    const rows = db
      .prepare(
        "SELECT * FROM filter_versions ORDER BY created_at DESC, rowid DESC LIMIT ?"
      )
      .all(capped);
    return rows.map((row) => this.hydrateFilterVersion(row));
  }

  getFilterVersion(id: string): DexFilterVersion | null {
    const db = this.getReadableDb();
    if (!db) {
      return null;
    }
    const row = db
      .prepare("SELECT * FROM filter_versions WHERE id = ?")
      .get(id);
    return row ? this.hydrateFilterVersion(row) : null;
  }

  private hydrateFilterVersion(row: SqlRow): DexFilterVersion {
    const defaults = createDefaultDexConfig();
    const parsedFilter = safeJsonParse<Partial<DexFilterConfig>>(
      row.filter_json,
      {}
    );
    const parsedExit = safeJsonParse<Partial<DexExitConfig>>(
      row.exit_config_json,
      {}
    );
    const sourceRaw = asString(row.source);
    const source: DexFilterVersion["source"] =
      sourceRaw === "preset" ||
      sourceRaw === "manual" ||
      sourceRaw === "ai_proposal" ||
      sourceRaw === "rollback"
        ? sourceRaw
        : "manual";

    return {
      id: asString(row.id),
      label: asString(row.label),
      source,
      filter: { ...defaults.filter, ...parsedFilter },
      exitConfig: { ...defaults.exit, ...parsedExit },
      note: asString(row.note),
      createdAt: asString(row.created_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Scan Events (Pipeline Audit Trail + Pruning)
  // ---------------------------------------------------------------------------

  insertScanEvent(ev: Omit<DexScanEvent, "id" | "createdAt">): DexScanEvent {
    const db = this.assertWritable();
    const record: DexScanEvent = {
      id: crypto.randomUUID(),
      mint: ev.mint,
      symbol: ev.symbol,
      name: ev.name,
      source: ev.source,
      stage: ev.stage,
      mode: ev.mode,
      reasons: [...ev.reasons],
      metrics: ev.metrics,
      safety: ev.safety,
      llm: ev.llm,
      createdAt: new Date().toISOString(),
    };

    db.prepare(
      `INSERT INTO scan_events (
        id, mint, symbol, name, source, stage, mode,
        reasons_json, metrics_json, safety_json, llm_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.mint,
      record.symbol,
      record.name,
      record.source,
      record.stage,
      record.mode,
      JSON.stringify(record.reasons),
      record.metrics ? JSON.stringify(record.metrics) : null,
      record.safety ? JSON.stringify(record.safety) : null,
      record.llm ? JSON.stringify(record.llm) : null,
      record.createdAt
    );

    return record;
  }

  listScanEvents(limit?: number): DexScanEvent[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }
    const capped = sanitizeLimit(limit, 100);
    if (capped === 0) {
      return [];
    }
    const rows = db
      .prepare(
        "SELECT * FROM scan_events ORDER BY created_at DESC, rowid DESC LIMIT ?"
      )
      .all(capped);
    return rows.map((row) => this.hydrateScanEvent(row));
  }

  pruneScanEvents(maxRows = 20_000, maxAgeDays = 14): number {
    const db = this.assertWritable();
    const safeMaxRows = Math.max(0, Math.floor(maxRows));
    const safeMaxAgeDays = Math.max(0, maxAgeDays);
    const cutoffIso = new Date(
      Date.now() - safeMaxAgeDays * 86_400_000
    ).toISOString();

    return this.withImmediateTransaction(db, () => {
      const ageRes = db
        .prepare("DELETE FROM scan_events WHERE created_at < ?")
        .run(cutoffIso);

      let capDeleted = 0;
      if (safeMaxRows === 0) {
        const allRes = db.prepare("DELETE FROM scan_events").run();
        capDeleted = Number(allRes.changes);
      } else {
        const capRes = db
          .prepare(
            `DELETE FROM scan_events
             WHERE rowid NOT IN (
               SELECT rowid FROM scan_events
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
             )`
          )
          .run(safeMaxRows);
        capDeleted = Number(capRes.changes);
      }

      return Number(ageRes.changes) + capDeleted;
    });
  }

  private hydrateScanEvent(row: SqlRow): DexScanEvent {
    return {
      id: asString(row.id),
      mint: asString(row.mint),
      symbol: asString(row.symbol),
      name: asString(row.name),
      source: asString(row.source) as DexScanSource,
      stage: asString(row.stage) as DexScanStage,
      mode: asString(row.mode) === "live" ? "live" : "paper",
      reasons: safeJsonParse<string[]>(row.reasons_json, []),
      metrics:
        row.metrics_json != null
          ? safeJsonParse<DexPairSnapshot | null>(row.metrics_json, null)
          : null,
      safety:
        row.safety_json != null
          ? safeJsonParse<DexSafetyReport | null>(row.safety_json, null)
          : null,
      llm:
        row.llm_json != null
          ? safeJsonParse<DexLlmVerdict | null>(row.llm_json, null)
          : null,
      createdAt: asString(row.created_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Pending Approvals (Live Semi-Auto Queue + Atomic Claim Lock)
  // ---------------------------------------------------------------------------

  createPendingApproval(
    item: Omit<DexPendingApproval, "createdAt" | "resolvedAt">
  ): DexPendingApproval {
    const db = this.assertWritable();
    const createdAt = new Date().toISOString();
    const normalizedExpiresAt = normalizeIsoTimestamp(item.expiresAt);
    const id = item.id?.trim() ? item.id : crypto.randomUUID();
    const record: DexPendingApproval = {
      id,
      mint: item.mint,
      symbol: item.symbol,
      name: item.name,
      pairAddress: item.pairAddress,
      tradeSizeSol: item.tradeSizeSol,
      quote: item.quote,
      metrics: item.metrics,
      safety: item.safety,
      llm: item.llm,
      status: item.status,
      note: item.note ?? null,
      expiresAt: normalizedExpiresAt,
      createdAt,
      resolvedAt: null,
    };

    db.prepare(
      `INSERT INTO pending_approvals (
        id, mint, symbol, name, pair_address, trade_size_sol,
        quote_json, metrics_json, safety_json, llm_json,
        status, note, expires_at, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.mint,
      record.symbol,
      record.name,
      record.pairAddress,
      record.tradeSizeSol,
      JSON.stringify(record.quote),
      JSON.stringify(record.metrics),
      JSON.stringify(record.safety),
      record.llm ? JSON.stringify(record.llm) : null,
      record.status,
      record.note ?? null,
      record.expiresAt,
      record.createdAt,
      record.resolvedAt
    );

    return record;
  }

  listPendingApprovals(
    status?: DexPendingApproval["status"]
  ): DexPendingApproval[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }
    const rows = status
      ? db
          .prepare(
            "SELECT * FROM pending_approvals WHERE status = ? ORDER BY created_at DESC, rowid DESC"
          )
          .all(status)
      : db
          .prepare(
            "SELECT * FROM pending_approvals ORDER BY created_at DESC, rowid DESC"
          )
          .all();
    return rows.map((row) => this.hydratePendingApproval(row));
  }

  claimApprovalForExecution(id: string, nowIso: string): ClaimApprovalResult {
    const db = this.assertWritable();
    const normalizedNow = normalizeIsoTimestamp(nowIso);

    const updateRes = db
      .prepare(
        `UPDATE pending_approvals
         SET status = 'APPROVING'
         WHERE id = ? AND status = 'PENDING' AND expires_at > ?`
      )
      .run(id, normalizedNow);

    if (Number(updateRes.changes) === 1) {
      const claimedRow = db
        .prepare("SELECT * FROM pending_approvals WHERE id = ?")
        .get(id);
      if (!claimedRow) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      return { ok: true, item: this.hydratePendingApproval(claimedRow) };
    }

    const existing = db
      .prepare("SELECT status, expires_at FROM pending_approvals WHERE id = ?")
      .get(id);

    if (!existing) {
      return { ok: false, reason: "NOT_FOUND" };
    }

    const existingStatus = asString(existing.status) as DexPendingApprovalStatus;
    if (existingStatus === "EXPIRED" || existingStatus === "PENDING") {
      return { ok: false, reason: "EXPIRED" };
    }

    return { ok: false, reason: "ALREADY_RESOLVED" };
  }

  resolvePendingApproval(
    id: string,
    status: DexPendingApproval["status"],
    note?: string
  ): void {
    const db = this.assertWritable();
    const resolvedAt =
      status === "PENDING" || status === "APPROVING"
        ? null
        : new Date().toISOString();

    if (note === undefined) {
      db.prepare(
        "UPDATE pending_approvals SET status = ?, resolved_at = ? WHERE id = ?"
      ).run(status, resolvedAt, id);
      return;
    }

    db.prepare(
      "UPDATE pending_approvals SET status = ?, note = ?, resolved_at = ? WHERE id = ?"
    ).run(status, note, resolvedAt, id);
  }

  expireStaleApprovals(nowIso: string): number {
    const db = this.assertWritable();
    const normalizedNow = normalizeIsoTimestamp(nowIso);
    const res = db
      .prepare(
        `UPDATE pending_approvals
         SET status = 'EXPIRED', resolved_at = ?
         WHERE status = 'PENDING' AND expires_at <= ?`
      )
      .run(normalizedNow, normalizedNow);
    return Number(res.changes);
  }

  private hydratePendingApproval(row: SqlRow): DexPendingApproval {
    return {
      id: asString(row.id),
      mint: asString(row.mint),
      symbol: asString(row.symbol),
      name: asString(row.name),
      pairAddress: asString(row.pair_address),
      tradeSizeSol: asNumber(row.trade_size_sol, 0),
      quote: safeJsonParse<JupiterQuoteResponse>(
        row.quote_json,
        {} as JupiterQuoteResponse
      ),
      metrics: safeJsonParse<DexPairSnapshot>(
        row.metrics_json,
        {} as DexPairSnapshot
      ),
      safety: safeJsonParse<DexSafetyReport>(
        row.safety_json,
        {} as DexSafetyReport
      ),
      llm:
        row.llm_json != null
          ? safeJsonParse<DexLlmVerdict | null>(row.llm_json, null)
          : null,
      status: asString(row.status) as DexPendingApprovalStatus,
      note: asNullableString(row.note),
      expiresAt: asString(row.expires_at),
      createdAt: asString(row.created_at),
      resolvedAt: asNullableString(row.resolved_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Positions (Open, Exiting, Exit-Failed, Unsellable)
  // ---------------------------------------------------------------------------

  upsertPosition(pos: DexPosition): void {
    const db = this.assertWritable();
    const updatedAt = pos.updatedAt || new Date().toISOString();

    db.prepare(
      `INSERT INTO positions (
        id, mode, status, mint, symbol, name, pair_address, decimals,
        token_program_id, ata_address, entry_price_usd, entry_sol, entry_fees_sol,
        initial_token_amount, remaining_token_amount, current_value_sol,
        unrealized_pnl_pct, peak_pnl_pct, lowest_pnl_pct, stop_loss_pct,
        tp1_hit, trailing_active, entry_tx_sig, pending_tx_sig,
        exit_retry_count, last_exit_error, entry_snapshot_json, opened_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        mode = excluded.mode,
        status = excluded.status,
        mint = excluded.mint,
        symbol = excluded.symbol,
        name = excluded.name,
        pair_address = excluded.pair_address,
        decimals = excluded.decimals,
        token_program_id = excluded.token_program_id,
        ata_address = excluded.ata_address,
        entry_price_usd = excluded.entry_price_usd,
        entry_sol = excluded.entry_sol,
        entry_fees_sol = excluded.entry_fees_sol,
        initial_token_amount = excluded.initial_token_amount,
        remaining_token_amount = excluded.remaining_token_amount,
        current_value_sol = excluded.current_value_sol,
        unrealized_pnl_pct = excluded.unrealized_pnl_pct,
        peak_pnl_pct = excluded.peak_pnl_pct,
        lowest_pnl_pct = excluded.lowest_pnl_pct,
        stop_loss_pct = excluded.stop_loss_pct,
        tp1_hit = excluded.tp1_hit,
        trailing_active = excluded.trailing_active,
        entry_tx_sig = excluded.entry_tx_sig,
        pending_tx_sig = excluded.pending_tx_sig,
        exit_retry_count = excluded.exit_retry_count,
        last_exit_error = excluded.last_exit_error,
        entry_snapshot_json = excluded.entry_snapshot_json,
        opened_at = excluded.opened_at,
        updated_at = excluded.updated_at`
    ).run(
      pos.id,
      pos.mode,
      pos.status,
      pos.mint,
      pos.symbol,
      pos.name,
      pos.pairAddress,
      pos.decimals,
      pos.tokenProgramId,
      pos.ataAddress ?? null,
      pos.entryPriceUsd,
      pos.entrySol,
      pos.entryFeesSol,
      String(pos.initialTokenAmount),
      String(pos.remainingTokenAmount),
      pos.currentValueSol,
      pos.unrealizedPnlPct,
      pos.peakPnlPct,
      pos.lowestPnlPct,
      pos.stopLossPct,
      pos.tp1Hit ? 1 : 0,
      pos.trailingActive ? 1 : 0,
      pos.entryTxSig ?? null,
      pos.pendingTxSig ?? null,
      pos.exitRetryCount,
      pos.lastExitError ?? null,
      JSON.stringify(pos.entrySnapshot),
      pos.openedAt,
      updatedAt
    );
  }

  listPositions(filter?: {
    mode?: DexMode;
    statuses?: DexPositionStatus[];
  }): DexPosition[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.mode) {
      clauses.push("mode = ?");
      params.push(filter.mode);
    }

    if (filter?.statuses !== undefined) {
      if (filter.statuses.length === 0) {
        return [];
      }
      const placeholders = filter.statuses.map(() => "?").join(", ");
      clauses.push(`status IN (${placeholders})`);
      params.push(...filter.statuses);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT * FROM positions ${where} ORDER BY opened_at DESC, rowid DESC`
      )
      .all(...params);

    return rows.map((row) => this.hydratePosition(row));
  }

  getPosition(id: string): DexPosition | null {
    const db = this.getReadableDb();
    if (!db) {
      return null;
    }
    const row = db.prepare("SELECT * FROM positions WHERE id = ?").get(id);
    return row ? this.hydratePosition(row) : null;
  }

  deletePosition(id: string): void {
    const db = this.assertWritable();
    db.prepare("DELETE FROM positions WHERE id = ?").run(id);
  }

  private hydratePosition(row: SqlRow): DexPosition {
    return {
      id: asString(row.id),
      mode: asString(row.mode) === "live" ? "live" : "paper",
      status: asString(row.status) as DexPositionStatus,
      mint: asString(row.mint),
      symbol: asString(row.symbol),
      name: asString(row.name),
      pairAddress: asString(row.pair_address),
      decimals: asNumber(row.decimals, 0),
      tokenProgramId: asString(row.token_program_id),
      ataAddress: asNullableString(row.ata_address),
      entryPriceUsd: asNumber(row.entry_price_usd, 0),
      entrySol: asNumber(row.entry_sol, 0),
      entryFeesSol: asNumber(row.entry_fees_sol, 0),
      initialTokenAmount: asString(row.initial_token_amount, "0"),
      remainingTokenAmount: asString(row.remaining_token_amount, "0"),
      currentValueSol: asNumber(row.current_value_sol, 0),
      unrealizedPnlPct: asNumber(row.unrealized_pnl_pct, 0),
      peakPnlPct: asNumber(row.peak_pnl_pct, 0),
      lowestPnlPct: asNumber(row.lowest_pnl_pct, 0),
      stopLossPct: asNumber(row.stop_loss_pct, 0),
      tp1Hit: asBoolean(row.tp1_hit),
      trailingActive: asBoolean(row.trailing_active),
      entryTxSig: asNullableString(row.entry_tx_sig),
      pendingTxSig: asNullableString(row.pending_tx_sig),
      exitRetryCount: asNumber(row.exit_retry_count, 0),
      lastExitError: asNullableString(row.last_exit_error),
      entrySnapshot: safeJsonParse<DexEntrySnapshot>(
        row.entry_snapshot_json,
        {} as DexEntrySnapshot
      ),
      openedAt: asString(row.opened_at),
      updatedAt: asString(row.updated_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Closed Trades (Immutable Trade Journal)
  // ---------------------------------------------------------------------------

  insertClosedTrade(trade: DexClosedTrade): void {
    const db = this.assertWritable();

    db.prepare(
      `INSERT INTO closed_trades (
        id, position_id, mode, mint, symbol, name, is_partial_slice,
        sold_token_amount, entry_sol, gross_exit_sol, fees_sol,
        rent_recovered_sol, exit_sol, realized_pnl_sol, realized_pnl_pct,
        mae_pct, mfe_pct, hold_minutes, exit_reason, entry_tx_sig,
        exit_tx_sig, ata_closed, entry_snapshot_json, opened_at, closed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )`
    ).run(
      trade.id,
      trade.positionId,
      trade.mode,
      trade.mint,
      trade.symbol,
      trade.name ?? null,
      trade.isPartialSlice === undefined ? null : trade.isPartialSlice ? 1 : 0,
      trade.soldTokenAmount !== undefined ? String(trade.soldTokenAmount) : null,
      trade.entrySol,
      trade.grossExitSol,
      trade.feesSol,
      trade.rentRecoveredSol,
      trade.exitSol,
      trade.realizedPnlSol,
      trade.realizedPnlPct,
      trade.maePct,
      trade.mfePct,
      trade.holdMinutes,
      trade.exitReason,
      trade.entryTxSig ?? null,
      trade.exitTxSig ?? null,
      trade.ataClosed ? 1 : 0,
      trade.entrySnapshot ? JSON.stringify(trade.entrySnapshot) : null,
      trade.openedAt,
      trade.closedAt
    );
  }

  listClosedTrades(filter?: {
    mode?: DexMode;
    limit?: number;
    /** Only trades with closed_at >= this ISO timestamp (index range scan). */
    sinceIso?: string;
    /** Only trades with closed_at > this ISO timestamp (strict cutoff, e.g. post kill-switch reset). */
    afterIso?: string;
  }): DexClosedTrade[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    let sql = "SELECT * FROM closed_trades";

    if (filter?.mode) {
      clauses.push("mode = ?");
      params.push(filter.mode);
    }
    if (filter?.sinceIso) {
      clauses.push("closed_at >= ?");
      params.push(normalizeIsoTimestamp(filter.sinceIso));
    }
    if (filter?.afterIso) {
      clauses.push("closed_at > ?");
      params.push(normalizeIsoTimestamp(filter.afterIso));
    }
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(" AND ")}`;
    }

    sql += " ORDER BY closed_at DESC, rowid DESC";

    if (filter?.limit !== undefined) {
      const capped = sanitizeLimit(filter.limit, 0);
      if (capped === 0) {
        return [];
      }
      sql += " LIMIT ?";
      params.push(capped);
    }

    const rows = db.prepare(sql).all(...params);
    return rows.map((row) => this.hydrateClosedTrade(row));
  }

  /** Net realized PnL over every journaled slice of one position (TP1 slice + final exit). */
  sumRealizedPnlSolForPosition(positionId: string): number {
    const db = this.getReadableDb();
    if (!db) {
      return 0;
    }
    const row = db
      .prepare(
        "SELECT COALESCE(SUM(realized_pnl_sol), 0) AS total FROM closed_trades WHERE position_id = ?"
      )
      .get(positionId);
    return asNumber(row?.total, 0);
  }

  getLastTradedAt(mode: DexMode, mint: string): string | null {
    const db = this.getReadableDb();
    if (!db) {
      return null;
    }
    const row = db
      .prepare(
        `SELECT closed_at FROM closed_trades
         WHERE mode = ? AND mint = ?
         ORDER BY closed_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(mode, mint);
    return row ? asNullableString(row.closed_at) : null;
  }

  private hydrateClosedTrade(row: SqlRow): DexClosedTrade {
    const trade: DexClosedTrade = {
      id: asString(row.id),
      positionId: asString(row.position_id),
      mode: asString(row.mode) === "live" ? "live" : "paper",
      mint: asString(row.mint),
      symbol: asString(row.symbol),
      entrySol: asNumber(row.entry_sol, 0),
      grossExitSol: asNumber(row.gross_exit_sol, 0),
      feesSol: asNumber(row.fees_sol, 0),
      rentRecoveredSol: asNumber(row.rent_recovered_sol, 0),
      exitSol: asNumber(row.exit_sol, 0),
      realizedPnlSol: asNumber(row.realized_pnl_sol, 0),
      realizedPnlPct: asNumber(row.realized_pnl_pct, 0),
      maePct: asNumber(row.mae_pct, 0),
      mfePct: asNumber(row.mfe_pct, 0),
      holdMinutes: asNumber(row.hold_minutes, 0),
      exitReason: asString(row.exit_reason),
      entryTxSig: asNullableString(row.entry_tx_sig),
      exitTxSig: asNullableString(row.exit_tx_sig),
      ataClosed: asBoolean(row.ata_closed),
      entrySnapshot:
        row.entry_snapshot_json != null
          ? safeJsonParse<DexEntrySnapshot | null>(
              row.entry_snapshot_json,
              null
            )
          : null,
      openedAt: asString(row.opened_at),
      closedAt: asString(row.closed_at),
    };

    if (row.name != null) {
      trade.name = asString(row.name);
    }
    if (row.is_partial_slice != null) {
      trade.isPartialSlice = asBoolean(row.is_partial_slice);
    }
    if (row.sold_token_amount != null) {
      trade.soldTokenAmount = asString(row.sold_token_amount);
    }

    return trade;
  }

  // ---------------------------------------------------------------------------
  // Learning Proposals
  // ---------------------------------------------------------------------------

  insertLearningProposal(p: DexLearningProposal): void {
    const db = this.assertWritable();

    db.prepare(
      `INSERT INTO learning_proposals (
        id, mode_filter, sample_size, stats_json, diagnosis_id,
        proposed_filter_diff_json, clamped_fields_json, proposed_lessons_json,
        status, applied_version_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      p.id,
      p.modeFilter,
      p.sampleSize,
      JSON.stringify(p.stats),
      p.diagnosisId,
      JSON.stringify(p.proposedFilterDiff),
      p.clampedFields !== undefined ? JSON.stringify(p.clampedFields) : null,
      JSON.stringify(p.proposedLessons),
      p.status,
      p.appliedVersionId ?? null,
      p.createdAt
    );
  }

  listLearningProposals(limit?: number): DexLearningProposal[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }
    const capped = sanitizeLimit(limit, 50);
    if (capped === 0) {
      return [];
    }
    const rows = db
      .prepare(
        "SELECT * FROM learning_proposals ORDER BY created_at DESC, rowid DESC LIMIT ?"
      )
      .all(capped);
    return rows.map((row) => this.hydrateLearningProposal(row));
  }

  updateLearningProposalStatus(
    id: string,
    status: DexLearningProposal["status"],
    appliedVersionId?: string | null
  ): void {
    const db = this.assertWritable();
    if (appliedVersionId === undefined) {
      db.prepare("UPDATE learning_proposals SET status = ? WHERE id = ?").run(
        status,
        id
      );
      return;
    }
    db.prepare(
      "UPDATE learning_proposals SET status = ?, applied_version_id = ? WHERE id = ?"
    ).run(status, appliedVersionId, id);
  }

  private hydrateLearningProposal(row: SqlRow): DexLearningProposal {
    const modeFilterRaw = asString(row.mode_filter);
    const modeFilter: DexLearningProposal["modeFilter"] =
      modeFilterRaw === "paper" ||
      modeFilterRaw === "live" ||
      modeFilterRaw === "all"
        ? modeFilterRaw
        : "all";
    const statusRaw = asString(row.status);
    const status: DexLearningProposal["status"] =
      statusRaw === "PENDING" ||
      statusRaw === "APPLIED" ||
      statusRaw === "DISMISSED"
        ? statusRaw
        : "PENDING";

    const proposal: DexLearningProposal = {
      id: asString(row.id),
      modeFilter,
      sampleSize: asNumber(row.sample_size, 0),
      stats: safeJsonParse<Record<string, unknown>>(row.stats_json, {}),
      diagnosisId: asString(row.diagnosis_id),
      proposedFilterDiff: safeJsonParse<Partial<DexFilterConfig>>(
        row.proposed_filter_diff_json,
        {}
      ),
      proposedLessons: safeJsonParse<string[]>(row.proposed_lessons_json, []),
      status,
      appliedVersionId: asNullableString(row.applied_version_id),
      createdAt: asString(row.created_at),
    };

    if (row.clamped_fields_json != null) {
      proposal.clampedFields = safeJsonParse<string[]>(
        row.clamped_fields_json,
        []
      );
    }

    return proposal;
  }

  // ---------------------------------------------------------------------------
  // Lesson Memory
  // ---------------------------------------------------------------------------

  listLessons(onlyEnabled = false): DexLessonMemory[] {
    const db = this.getReadableDb();
    if (!db) {
      return [];
    }
    const rows = onlyEnabled
      ? db
          .prepare(
            "SELECT * FROM lesson_memory WHERE enabled = 1 ORDER BY created_at DESC, rowid DESC"
          )
          .all()
      : db
          .prepare(
            "SELECT * FROM lesson_memory ORDER BY created_at DESC, rowid DESC"
          )
          .all();
    return rows.map((row) => this.hydrateLesson(row));
  }

  addLesson(
    ruleText: string,
    sourceProposalId: string | null = null
  ): DexLessonMemory {
    const db = this.assertWritable();
    const lesson: DexLessonMemory = {
      id: crypto.randomUUID(),
      ruleText: ruleText.trim(),
      sourceProposalId: sourceProposalId ?? null,
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    db.prepare(
      `INSERT INTO lesson_memory (id, rule_text, source_proposal_id, enabled, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      lesson.id,
      lesson.ruleText,
      lesson.sourceProposalId,
      1,
      lesson.createdAt
    );

    return lesson;
  }

  setLessonEnabled(id: string, enabled: boolean): void {
    const db = this.assertWritable();
    db.prepare("UPDATE lesson_memory SET enabled = ? WHERE id = ?").run(
      enabled ? 1 : 0,
      id
    );
  }

  deleteLesson(id: string): void {
    const db = this.assertWritable();
    db.prepare("DELETE FROM lesson_memory WHERE id = ?").run(id);
  }

  private hydrateLesson(row: SqlRow): DexLessonMemory {
    return {
      id: asString(row.id),
      ruleText: asString(row.rule_text),
      sourceProposalId: asNullableString(row.source_proposal_id),
      enabled: asBoolean(row.enabled),
      createdAt: asString(row.created_at),
    };
  }
}
