import type {
  DexConfig,
  DexExitConfig,
  DexFilterConfig,
  DexLlmGateConfig,
  DexPresetId,
  DexRiskConfig,
  DexTriggerConfig,
} from "./types";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const SPL_TOKEN_PROGRAM_ID =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export const DEX_PRESET_LABELS: Record<DexPresetId, string> = {
  conservative: "Konservatif",
  balanced: "Seimbang",
  aggressive: "Agresif",
  custom: "Kustom",
};

/**
 * Beginner presets matching Spec Section 6 verbatim.
 * Note: `minBuyRatio5m` is stored as a 0..1 fraction (0.55 = 55%).
 */
export const DEX_FILTER_PRESETS: Record<
  Exclude<DexPresetId, "custom">,
  DexFilterConfig
> = {
  conservative: {
    minLiquidityUsd: 50_000,
    minVolume5mUsd: 5_000,
    minVolume1hUsd: 25_000,
    minVolume24hUsd: 0,
    minMarketCapUsd: 150_000,
    maxMarketCapUsd: 20_000_000,
    minTokenAgeMinutes: 30,
    maxTokenAgeMinutes: 72 * 60,
    minTxns5m: 30,
    minBuyRatio5m: 0.55,
    maxPriceChange5mPct: 35,
    maxPriceChange1hPct: 120,
    minLiquidityToMcapRatioPct: 8,
    maxTop10HolderPct: 25,
    maxDevHolderPct: 5,
    maxBundlerHolderPct: 10,
    maxTransferFeePct: 3,
    maxRoundTripLossPct: 5,
    maxPriceImpactPct: 3,
  },
  balanced: {
    minLiquidityUsd: 25_000,
    minVolume5mUsd: 2_500,
    minVolume1hUsd: 12_000,
    minVolume24hUsd: 0,
    minMarketCapUsd: 75_000,
    maxMarketCapUsd: 10_000_000,
    minTokenAgeMinutes: 10,
    maxTokenAgeMinutes: 48 * 60,
    minTxns5m: 15,
    minBuyRatio5m: 0.52,
    maxPriceChange5mPct: 60,
    maxPriceChange1hPct: 200,
    minLiquidityToMcapRatioPct: 5,
    maxTop10HolderPct: 35,
    maxDevHolderPct: 8,
    maxBundlerHolderPct: 15,
    maxTransferFeePct: 3,
    maxRoundTripLossPct: 8,
    maxPriceImpactPct: 5,
  },
  aggressive: {
    minLiquidityUsd: 12_000,
    minVolume5mUsd: 1_000,
    minVolume1hUsd: 5_000,
    minVolume24hUsd: 0,
    minMarketCapUsd: 30_000,
    maxMarketCapUsd: 5_000_000,
    minTokenAgeMinutes: 3,
    maxTokenAgeMinutes: 24 * 60,
    minTxns5m: 8,
    minBuyRatio5m: 0.5,
    maxPriceChange5mPct: 100,
    maxPriceChange1hPct: 350,
    minLiquidityToMcapRatioPct: 3,
    maxTop10HolderPct: 45,
    maxDevHolderPct: 12,
    maxBundlerHolderPct: 25,
    maxTransferFeePct: 3,
    maxRoundTripLossPct: 12,
    maxPriceImpactPct: 8,
  },
};

export interface NumericBound {
  min: number;
  max: number;
}

/**
 * Hard server-side safety bounds enforced on both user overrides and AI Self-Learning proposals.
 */
export const DEX_FILTER_HARD_BOUNDS: Record<
  keyof DexFilterConfig,
  NumericBound
> = {
  minLiquidityUsd: { min: 5_000, max: 10_000_000 },
  minVolume5mUsd: { min: 250, max: 5_000_000 },
  minVolume1hUsd: { min: 1_000, max: 50_000_000 },
  minVolume24hUsd: { min: 0, max: 500_000_000 },
  minMarketCapUsd: { min: 10_000, max: 100_000_000 },
  maxMarketCapUsd: { min: 50_000, max: 1_000_000_000 },
  minTokenAgeMinutes: { min: 1, max: 10_080 },
  maxTokenAgeMinutes: { min: 15, max: 43_200 },
  minTxns5m: { min: 3, max: 5_000 },
  minBuyRatio5m: { min: 0.35, max: 0.95 },
  maxPriceChange5mPct: { min: 5, max: 250 },
  maxPriceChange1hPct: { min: 15, max: 600 },
  minLiquidityToMcapRatioPct: { min: 1, max: 80 },
  maxTop10HolderPct: { min: 5, max: 60 },
  maxDevHolderPct: { min: 0, max: 25 },
  maxBundlerHolderPct: { min: 0, max: 35 },
  maxTransferFeePct: { min: 0, max: 5 },
  maxRoundTripLossPct: { min: 1, max: 15 },
  maxPriceImpactPct: { min: 0.5, max: 15 },
};

const FILTER_KEYS = Object.keys(
  DEX_FILTER_HARD_BOUNDS
) as Array<keyof DexFilterConfig>;

export const DEFAULT_DEX_EXIT_CONFIG: DexExitConfig = {
  stopLossPct: -15,
  takeProfitPct: 35,
  partialTpEnabled: true,
  tp1Pct: 30,
  partialTpSellPct: 50,
  breakevenOffsetPct: 2,
  trailingStopEnabled: true,
  trailingStopPct: 15,
  trailingArmPct: 20,
  timeStopEnabled: true,
  maxHoldMinutes: 180,
  timeStopMinPnlPct: 5,
  monitorIntervalSec: 5,
  buySlippageBps: 200,
  sellSlippageBps: 300,
  emergencySlippageBps: 500,
  maxPriorityFeeLamports: 500_000,
};

export const DEFAULT_DEX_RISK_CONFIG: DexRiskConfig = {
  paperTradeSizeSol: 0.5,
  liveTradeSizeSol: 0.05,
  liveGasReserveSol: 0.03,
  maxConcurrentPositions: 3,
  paperMaxDailyLossPct: 5,
  liveMaxDailyLossSol: 0.15,
  maxConsecutiveLosses: 4,
  tokenCooldownMinutes: 60,
  approvalTtlSec: 90,
  maxApproveDriftPct: 8,
};

export const DEFAULT_DEX_LLM_GATE_CONFIG: DexLlmGateConfig = {
  mode: "advisory",
  timeoutMs: 8_000,
  blockOnCaution: false,
  failClosedPaper: false,
};

export const DEFAULT_DEX_TRIGGER_CONFIG: DexTriggerConfig = {
  dexScreenerPollSec: 8,
  mintDedupeMinutes: 15,
  heliusWsEnabled: false,
  heliusPrograms: ["raydium", "pumpswap", "meteora"],
};

export function createDefaultDexConfig(nowIso?: string): DexConfig {
  return {
    mode: "paper",
    liveAutoBuy: false,
    strictMobulaInPaper: false,
    activePresetId: "conservative",
    filter: { ...DEX_FILTER_PRESETS.conservative },
    exit: { ...DEFAULT_DEX_EXIT_CONFIG },
    risk: { ...DEFAULT_DEX_RISK_CONFIG },
    llmGate: { ...DEFAULT_DEX_LLM_GATE_CONFIG },
    trigger: {
      ...DEFAULT_DEX_TRIGGER_CONFIG,
      heliusPrograms: [...DEFAULT_DEX_TRIGGER_CONFIG.heliusPrograms],
    },
    paperInitialBalanceSol: 10,
    paperBalanceSol: 10,
    updatedAt: nowIso ?? new Date().toISOString(),
  };
}

export function clampFilterConfig(
  partial: Partial<DexFilterConfig>,
  base: DexFilterConfig
): { config: DexFilterConfig; clampedFields: string[] } {
  const next: DexFilterConfig = { ...base };
  const clampedFields: string[] = [];

  for (const key of FILTER_KEYS) {
    const bound = DEX_FILTER_HARD_BOUNDS[key];
    const hasPartial = partial[key] !== undefined;
    const raw = hasPartial ? partial[key] : base[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      const fallback =
        typeof base[key] === "number" && Number.isFinite(base[key])
          ? Math.min(bound.max, Math.max(bound.min, base[key]))
          : DEX_FILTER_PRESETS.conservative[key];
      next[key] = fallback;
      clampedFields.push(key);
      continue;
    }
    const clamped = Math.min(bound.max, Math.max(bound.min, raw));
    if (clamped !== raw) {
      clampedFields.push(key);
    }
    next[key] = clamped;
  }

  // Enforce range invariants after individual field clamping
  if (next.maxMarketCapUsd < next.minMarketCapUsd) {
    next.maxMarketCapUsd = Math.min(
      DEX_FILTER_HARD_BOUNDS.maxMarketCapUsd.max,
      Math.max(DEX_FILTER_HARD_BOUNDS.maxMarketCapUsd.min, next.minMarketCapUsd)
    );
    if (!clampedFields.includes("maxMarketCapUsd")) {
      clampedFields.push("maxMarketCapUsd");
    }
  }

  if (next.maxTokenAgeMinutes < next.minTokenAgeMinutes) {
    next.maxTokenAgeMinutes = Math.min(
      DEX_FILTER_HARD_BOUNDS.maxTokenAgeMinutes.max,
      Math.max(
        DEX_FILTER_HARD_BOUNDS.maxTokenAgeMinutes.min,
        next.minTokenAgeMinutes
      )
    );
    if (!clampedFields.includes("maxTokenAgeMinutes")) {
      clampedFields.push("maxTokenAgeMinutes");
    }
  }

  return { config: next, clampedFields };
}
