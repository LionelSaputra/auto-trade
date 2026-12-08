import type { DexDatabase } from "./db";
import {
  clampFilterConfig,
  DEX_FILTER_HARD_BOUNDS,
  DEX_FILTER_PRESETS,
  DEX_PRESET_LABELS,
  type NumericBound,
} from "./presets";
import type {
  DexConfig,
  DexExitConfig,
  DexFilterConfig,
  DexHeliusProgramId,
  DexLlmGateConfig,
  DexPresetId,
  DexRiskConfig,
  DexTriggerConfig,
} from "./types";

/**
 * Shared, client-safe (type-only DB import) config mutation rules used by the
 * worker IPC server AND the Next.js routes when the worker is offline.
 */

export interface ConfigBound extends NumericBound {
  integer?: boolean;
}

type NumericKeys<T> = {
  [K in keyof T]-?: T[K] extends number ? K : never;
}[keyof T];

export const DEX_EXIT_BOUNDS = {
  stopLossPct: { min: -90, max: -1 },
  takeProfitPct: { min: 1, max: 1_000 },
  tp1Pct: { min: 1, max: 1_000 },
  partialTpSellPct: { min: 5, max: 95 },
  breakevenOffsetPct: { min: 0, max: 20 },
  trailingStopPct: { min: 1, max: 90 },
  trailingArmPct: { min: 1, max: 1_000 },
  maxHoldMinutes: { min: 5, max: 10_080, integer: true },
  timeStopMinPnlPct: { min: -50, max: 100 },
  monitorIntervalSec: { min: 3, max: 15, integer: true },
  buySlippageBps: { min: 10, max: 1_500, integer: true },
  sellSlippageBps: { min: 10, max: 2_000, integer: true },
  emergencySlippageBps: { min: 50, max: 3_000, integer: true },
  maxPriorityFeeLamports: { min: 0, max: 5_000_000, integer: true },
} satisfies Record<NumericKeys<DexExitConfig>, ConfigBound>;

export const DEX_RISK_BOUNDS = {
  paperTradeSizeSol: { min: 0.01, max: 100 },
  liveTradeSizeSol: { min: 0.001, max: 5 },
  liveGasReserveSol: { min: 0.03, max: 5 },
  maxConcurrentPositions: { min: 1, max: 10, integer: true },
  paperMaxDailyLossPct: { min: 0.5, max: 50 },
  liveMaxDailyLossSol: { min: 0.005, max: 10 },
  maxConsecutiveLosses: { min: 1, max: 20, integer: true },
  tokenCooldownMinutes: { min: 0, max: 1_440, integer: true },
  approvalTtlSec: { min: 30, max: 300, integer: true },
  maxApproveDriftPct: { min: 1, max: 25 },
} satisfies Record<NumericKeys<DexRiskConfig>, ConfigBound>;

export const DEX_LLM_GATE_BOUNDS = {
  timeoutMs: { min: 4_000, max: 15_000, integer: true },
} satisfies Record<NumericKeys<DexLlmGateConfig>, ConfigBound>;

export const DEX_TRIGGER_BOUNDS = {
  dexScreenerPollSec: { min: 5, max: 30 },
  mintDedupeMinutes: { min: 1, max: 1_440, integer: true },
} satisfies Record<NumericKeys<DexTriggerConfig>, ConfigBound>;

/** UI warns (but still allows) live trade sizes above this value. */
export const LIVE_TRADE_SIZE_WARNING_SOL = 0.5;

export const DEX_HELIUS_PROGRAM_IDS: readonly DexHeliusProgramId[] = [
  "raydium",
  "pumpswap",
  "meteora",
];

const PRESET_IDS: readonly DexPresetId[] = [
  "conservative",
  "balanced",
  "aggressive",
  "custom",
];
const LLM_GATE_MODES: readonly DexLlmGateConfig["mode"][] = [
  "off",
  "advisory",
  "veto",
];
const EXIT_BOOLEAN_KEYS = [
  "partialTpEnabled",
  "trailingStopEnabled",
  "timeStopEnabled",
] as const;
const LLM_BOOLEAN_KEYS = ["blockOnCaution", "failClosedPaper"] as const;

export interface DexConfigPatch {
  strictMobulaInPaper?: boolean;
  activePresetId?: DexPresetId;
  filter?: Partial<DexFilterConfig>;
  exit?: Partial<DexExitConfig>;
  risk?: Partial<DexRiskConfig>;
  llmGate?: Partial<DexLlmGateConfig>;
  trigger?: Partial<DexTriggerConfig>;
}

export type DexConfigOpResult =
  | { ok: true; config: DexConfig }
  | { ok: false; error: string };

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseSection(
  raw: unknown,
  section: string,
  numericKeys: readonly string[],
  booleanKeys: readonly string[],
  custom: Record<string, (value: unknown) => unknown> = {}
): ParseResult<Record<string, unknown>> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: `Bagian "${section}" harus berupa objek.` };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (numericKeys.includes(key)) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, error: `${section}.${key} harus berupa angka.` };
      }
      out[key] = value;
    } else if (booleanKeys.includes(key)) {
      if (typeof value !== "boolean") {
        return { ok: false, error: `${section}.${key} harus bernilai true/false.` };
      }
      out[key] = value;
    } else if (Object.hasOwn(custom, key)) {
      const parsed = custom[key](value);
      if (parsed === undefined) {
        return { ok: false, error: `${section}.${key} tidak valid.` };
      }
      out[key] = parsed;
    } else {
      return {
        ok: false,
        error: `Field konfigurasi tidak dikenal: ${section}.${key}.`,
      };
    }
  }
  return { ok: true, value: out };
}

function parseHeliusPrograms(value: unknown): DexHeliusProgramId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: DexHeliusProgramId[] = [];
  for (const item of value) {
    if (!DEX_HELIUS_PROGRAM_IDS.includes(item as DexHeliusProgramId)) {
      return undefined;
    }
    if (!out.includes(item as DexHeliusProgramId)) {
      out.push(item as DexHeliusProgramId);
    }
  }
  return out;
}

/**
 * Strict trust-boundary validation for `update_config` payloads.
 * `mode` / `liveAutoBuy` / balances are deliberately NOT patchable here: they
 * have dedicated, risk-acknowledged actions.
 */
export function parseDexConfigPatch(
  input: unknown
): { ok: true; patch: DexConfigPatch } | { ok: false; error: string } {
  if (!isPlainObject(input)) {
    return { ok: false, error: "Patch konfigurasi DEX harus berupa objek JSON." };
  }

  const patch: DexConfigPatch = {};
  for (const [key, value] of Object.entries(input)) {
    let parsed: ParseResult<Record<string, unknown>>;
    switch (key) {
      case "strictMobulaInPaper":
        if (typeof value !== "boolean") {
          return { ok: false, error: "strictMobulaInPaper harus bernilai true/false." };
        }
        patch.strictMobulaInPaper = value;
        continue;
      case "activePresetId":
        if (!PRESET_IDS.includes(value as DexPresetId)) {
          return { ok: false, error: "activePresetId tidak dikenal." };
        }
        patch.activePresetId = value as DexPresetId;
        continue;
      case "filter":
        parsed = parseSection(value, "filter", Object.keys(DEX_FILTER_HARD_BOUNDS), []);
        if (!parsed.ok) return parsed;
        patch.filter = parsed.value as Partial<DexFilterConfig>;
        continue;
      case "exit":
        parsed = parseSection(value, "exit", Object.keys(DEX_EXIT_BOUNDS), EXIT_BOOLEAN_KEYS);
        if (!parsed.ok) return parsed;
        patch.exit = parsed.value as Partial<DexExitConfig>;
        continue;
      case "risk":
        parsed = parseSection(value, "risk", Object.keys(DEX_RISK_BOUNDS), []);
        if (!parsed.ok) return parsed;
        patch.risk = parsed.value as Partial<DexRiskConfig>;
        continue;
      case "llmGate":
        parsed = parseSection(value, "llmGate", Object.keys(DEX_LLM_GATE_BOUNDS), LLM_BOOLEAN_KEYS, {
          mode: (v) => (LLM_GATE_MODES.includes(v as DexLlmGateConfig["mode"]) ? v : undefined),
        });
        if (!parsed.ok) return parsed;
        patch.llmGate = parsed.value as Partial<DexLlmGateConfig>;
        continue;
      case "trigger":
        parsed = parseSection(value, "trigger", Object.keys(DEX_TRIGGER_BOUNDS), ["heliusWsEnabled"], {
          heliusPrograms: parseHeliusPrograms,
        });
        if (!parsed.ok) return parsed;
        patch.trigger = parsed.value as Partial<DexTriggerConfig>;
        continue;
      default:
        return { ok: false, error: `Field konfigurasi tidak dikenal: ${key}.` };
    }
  }
  return { ok: true, patch };
}

function clampSection<T extends object>(
  merged: T,
  fallback: T,
  bounds: Record<string, ConfigBound>,
  section: string,
  clampedFields: string[]
): T {
  const next = { ...merged } as Record<string, unknown>;
  for (const [key, bound] of Object.entries(bounds)) {
    const raw = next[key];
    const base = (fallback as Record<string, unknown>)[key];
    let value =
      typeof raw === "number" && Number.isFinite(raw)
        ? raw
        : typeof base === "number" && Number.isFinite(base)
          ? base
          : bound.min;
    if (bound.integer) value = Math.round(value);
    const clamped = Math.min(bound.max, Math.max(bound.min, value));
    if (clamped !== raw) clampedFields.push(`${section}.${key}`);
    next[key] = clamped;
  }
  return next as T;
}

/** Merges a validated patch into the current config, clamping every number to hard bounds. */
export function mergeDexConfigPatch(
  current: DexConfig,
  patch: DexConfigPatch
): { config: DexConfig; clampedFields: string[] } {
  const clampedFields: string[] = [];

  let filter = current.filter;
  if (patch.filter) {
    const res = clampFilterConfig(patch.filter, current.filter);
    filter = res.config;
    clampedFields.push(...res.clampedFields.map((f) => `filter.${f}`));
  }

  let exit = current.exit;
  if (patch.exit) {
    exit = clampSection({ ...current.exit, ...patch.exit }, current.exit, DEX_EXIT_BOUNDS, "exit", clampedFields);
    // Panic-sell slippage must never be tighter than the normal sell slippage.
    if (exit.emergencySlippageBps < exit.sellSlippageBps) {
      exit = { ...exit, emergencySlippageBps: exit.sellSlippageBps };
      clampedFields.push("exit.emergencySlippageBps");
    }
  }

  const risk = patch.risk
    ? clampSection({ ...current.risk, ...patch.risk }, current.risk, DEX_RISK_BOUNDS, "risk", clampedFields)
    : current.risk;

  const llmGate = patch.llmGate
    ? clampSection({ ...current.llmGate, ...patch.llmGate }, current.llmGate, DEX_LLM_GATE_BOUNDS, "llmGate", clampedFields)
    : current.llmGate;

  const trigger = patch.trigger
    ? clampSection(
        {
          ...current.trigger,
          ...patch.trigger,
          heliusPrograms: [...(patch.trigger.heliusPrograms ?? current.trigger.heliusPrograms)],
        },
        current.trigger,
        DEX_TRIGGER_BOUNDS,
        "trigger",
        clampedFields
      )
    : current.trigger;

  const config: DexConfig = {
    ...current,
    strictMobulaInPaper: patch.strictMobulaInPaper ?? current.strictMobulaInPaper,
    activePresetId:
      patch.activePresetId ?? (patch.filter ? "custom" : current.activePresetId),
    filter,
    exit,
    risk,
    llmGate,
    trigger,
  };
  return { config, clampedFields };
}

export function applyDexConfigPatchToDb(
  db: DexDatabase,
  patch: DexConfigPatch
): { config: DexConfig; clampedFields: string[] } {
  const { config, clampedFields } = mergeDexConfigPatch(db.getConfig(), patch);
  const saved = db.saveConfig(config);
  if (patch.filter || patch.exit) {
    db.saveFilterVersion({
      label: "Pembaruan Manual",
      source: "manual",
      filter: saved.filter,
      exitConfig: saved.exit,
      note: "Konfigurasi filter/exit diperbarui secara manual.",
    });
  }
  return { config: saved, clampedFields };
}

export function applyDexPresetToDb(
  db: DexDatabase,
  presetId: Exclude<DexPresetId, "custom">
): DexConfigOpResult {
  if (!Object.hasOwn(DEX_FILTER_PRESETS, presetId)) {
    return { ok: false, error: `Preset tidak dikenal: ${String(presetId)}` };
  }
  const label = DEX_PRESET_LABELS[presetId];
  const saved = db.saveConfig({
    ...db.getConfig(),
    activePresetId: presetId,
    filter: { ...DEX_FILTER_PRESETS[presetId] },
  });
  db.saveFilterVersion({
    label: `Preset ${label}`,
    source: "preset",
    filter: saved.filter,
    exitConfig: saved.exit,
    note: `Menerapkan preset ${label}.`,
  });
  return { ok: true, config: saved };
}

export function resetPaperWalletInDb(
  db: DexDatabase,
  opts: { todayKey: string; nowIso: string; initialBalanceSol?: number }
): DexConfigOpResult {
  const paperPositions = db.listPositions({ mode: "paper" });
  if (paperPositions.length > 0) {
    return {
      ok: false,
      error: `Masih ada ${paperPositions.length} posisi Paper terbuka/terparkir. Jual (Panic Sell) atau Tandai Rug semua posisi Paper sebelum reset saldo.`,
    };
  }
  const { initialBalanceSol } = opts;
  if (
    initialBalanceSol !== undefined &&
    (typeof initialBalanceSol !== "number" ||
      !Number.isFinite(initialBalanceSol) ||
      initialBalanceSol <= 0 ||
      initialBalanceSol > 1_000)
  ) {
    return { ok: false, error: "Saldo awal Paper harus di antara 0 dan 1.000 SOL." };
  }

  const current = db.getConfig();
  const target =
    initialBalanceSol !== undefined
      ? Math.round(initialBalanceSol * 1e9) / 1e9
      : current.paperInitialBalanceSol;
  const saved = db.saveConfig({
    ...current,
    paperInitialBalanceSol: target,
    paperBalanceSol: target,
  });
  const state = db.getModeState("paper", opts.todayKey);
  db.saveModeState({
    ...state,
    killSwitchActive: false,
    killSwitchReason: null,
    killSwitchResetAt: opts.nowIso,
    startOfDayEquitySol: target,
    consecutiveLosses: 0,
    updatedAt: opts.nowIso,
  });
  return { ok: true, config: saved };
}
