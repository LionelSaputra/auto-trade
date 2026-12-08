import { formatNumber } from "@/lib/format";
import type {
  DexClosedTrade,
  DexDashboardSnapshot,
  DexMode,
  DexScanStage,
  DexSseMessage,
  DexWalletPublicStatus,
} from "@/lib/dex/types";

/** Browser-side contract for the DEX Bot UI (talks only to Next.js /api/dex/* routes). */

export type DexControlAction =
  | "start"
  | "stop"
  | "set_mode"
  | "set_live_auto_buy"
  | "update_config"
  | "apply_preset"
  | "reset_kill_switch"
  | "reset_paper_wallet"
  | "approve_buy"
  | "reject_buy"
  | "panic_sell"
  | "retry_sell"
  | "write_off_rug"
  | "reclaim_rent";

export type DexLearningAction =
  | "run_analysis"
  | "apply_proposal"
  | "dismiss_proposal"
  | "rollback_version"
  | "toggle_lesson"
  | "delete_lesson";

export interface DexStatusResponse {
  workerOnline: boolean;
  snapshot: DexDashboardSnapshot;
  walletStatus: DexWalletPublicStatus;
  workerError?: string;
}

export interface DexActionResponse {
  ok: boolean;
  error?: string;
  workerOnline?: boolean;
  snapshot?: DexDashboardSnapshot;
  [key: string]: unknown;
}

/** Props shared by every DEX Bot sub-tab; DexBotPanel owns the state. */
export interface DexSubTabProps {
  snapshot: DexDashboardSnapshot;
  workerOnline: boolean;
  /** Keys of the actions in flight (e.g. "approve_buy:<id>"), for disabling buttons. */
  busyKeys: ReadonlySet<string>;
  runControl: (
    action: DexControlAction,
    params?: Record<string, unknown>,
    busyKey?: string
  ) => Promise<DexActionResponse>;
  runLearning: (
    action: DexLearningAction,
    params?: Record<string, unknown>,
    busyKey?: string
  ) => Promise<DexActionResponse>;
  /** Shows a dismissible banner at the top of the DEX Bot panel. */
  notify: (tone: "ok" | "warn" | "error", text: string) => void;
}

/** Shared Banknote Intaglio button styles for the DEX Bot UI. */
const BTN_BASE =
  "inline-flex items-center justify-center gap-1.5 rounded-sm px-3 py-1.5 text-xs font-bold transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";
export const DEX_BTN = {
  neutral: `${BTN_BASE} border border-[#cfc5b0] bg-[#ebe5d6] text-[#14221c] hover:bg-[#f3ebd9]`,
  primary: `${BTN_BASE} border border-[#157347] bg-[#157347] text-[#fffdf8] hover:bg-[#0f5b38]`,
  danger: `${BTN_BASE} border border-[#b91c1c] bg-[#b91c1c] text-[#fffdf8] hover:bg-[#991b1b]`,
  dangerSoft: `${BTN_BASE} border border-[#b91c1c]/45 bg-[#fcecec] text-[#991b1b] hover:bg-[#f8d7d7]`,
  copper: `${BTN_BASE} border border-[#b45309] bg-[#fdf5e6] text-[#854d0e] hover:bg-[#f3ebd9]`,
} as const;

export const WORKER_REQUIRED_TITLE = "Butuh DEX Worker aktif (npm run dev:dex).";

export function solscanUrl(kind: "tx" | "token" | "account", id: string): string {
  return `https://solscan.io/${kind}/${encodeURIComponent(id)}`;
}

export const DEX_WORKER_OFFLINE_HINT =
  "DEX Worker belum aktif — jalankan `npm run dev:dex` atau `npm run dex:worker`.";

export const DEX_MODE_LABELS: Record<DexMode, string> = {
  paper: "PAPER — Virtual",
  live: "LIVE — Uang Asli",
};

export const DEX_STAGE_LABELS: Record<DexScanStage, string> = {
  FILTER_REJECTED: "Filter",
  SAFETY_REJECTED: "Safety",
  LLM_REJECTED: "LLM",
  PENDING_APPROVAL: "Antre Approve",
  EXECUTED: "Eksekusi",
  SKIPPED_RISK: "Risiko",
};

async function postJson(
  url: string,
  body: Record<string, unknown>
): Promise<DexActionResponse> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as Partial<DexActionResponse>;
    if (!res.ok || data.ok === false) {
      return {
        ...data,
        ok: false,
        error:
          typeof data.error === "string" && data.error
            ? data.error
            : `Permintaan gagal (HTTP ${res.status}).`,
      };
    }
    return { ...data, ok: true };
  } catch {
    return { ok: false, error: "Tidak dapat menghubungi server LiTrade." };
  }
}

export function postDexControl(
  action: DexControlAction,
  params: Record<string, unknown> = {}
): Promise<DexActionResponse> {
  return postJson("/api/dex/control", { ...params, action });
}

export function postDexLearning(
  action: DexLearningAction,
  params: Record<string, unknown> = {}
): Promise<DexActionResponse> {
  return postJson("/api/dex/learning", { ...params, action });
}

export async function fetchDexStatus(): Promise<DexStatusResponse> {
  const res = await fetch("/api/dex/status", { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Gagal memuat status DEX Bot (HTTP ${res.status}).`);
  }
  return (await res.json()) as DexStatusResponse;
}

export function parseDexSseMessage(raw: string): DexSseMessage | null {
  try {
    const msg = JSON.parse(raw) as DexSseMessage | null;
    return msg && typeof msg === "object" && typeof msg.type === "string"
      ? msg
      : null;
  } catch {
    return null;
  }
}

export function formatSol(
  value: number | null | undefined,
  maxDecimals = 4
): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${formatNumber(value, maxDecimals)} SOL`
    : "-";
}

export function formatSignedSol(
  value: number | null | undefined,
  maxDecimals = 4
): string {
  const text = formatSol(value, maxDecimals);
  return typeof value === "number" && value > 0 && text !== "-"
    ? `+${text}`
    : text;
}

/** Formats a raw SPL integer string using BigInt so large supplies never lose precision. */
export function formatTokenAmount(
  raw: string,
  decimals: number,
  maxFractionDigits = 4
): string {
  let amount: bigint;
  try {
    amount = BigInt(raw);
  } catch {
    return "-";
  }
  const safeDecimals =
    Number.isInteger(decimals) && decimals > 0 ? Math.min(decimals, 30) : 0;
  const negative = amount < BigInt(0);
  if (negative) amount = -amount;
  const base = BigInt(10) ** BigInt(safeDecimals);
  const whole = amount / base;
  const fraction =
    safeDecimals > 0
      ? (amount % base)
          .toString()
          .padStart(safeDecimals, "0")
          .slice(0, Math.max(0, maxFractionDigits))
          .replace(/0+$/, "")
      : "";
  return `${negative ? "-" : ""}${whole.toLocaleString("id-ID")}${
    fraction ? `,${fraction}` : ""
  }`;
}

export function shortAddress(
  address: string | null | undefined,
  head = 4,
  tail = 4
): string {
  if (!address) return "-";
  return address.length <= head + tail + 1
    ? address
    : `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function pnlTextClass(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) {
    return "text-[#5c584e]";
  }
  return value > 0 ? "text-[#157347]" : "text-[#b91c1c]";
}

/** Groups partial-TP slices by positionId so UI tabs share one logical-trade summary. */
export function summarizeClosedTrades(trades: DexClosedTrade[]): {
  logicalTrades: number;
  wins: number;
  winRatePct: number;
  netPnlSol: number;
  fees: number;
  rent: number;
} {
  const byPosition = new Map<string, number>();
  let fees = 0;
  let rent = 0;
  for (const t of trades) {
    byPosition.set(t.positionId, (byPosition.get(t.positionId) ?? 0) + t.realizedPnlSol);
    fees += t.feesSol;
    rent += t.rentRecoveredSol;
  }
  const totals = [...byPosition.values()];
  const wins = totals.filter((v) => v > 0).length;
  return {
    logicalTrades: totals.length,
    wins,
    winRatePct: totals.length > 0 ? (wins / totals.length) * 100 : 0,
    netPnlSol: totals.reduce((sum, v) => sum + v, 0),
    fees,
    rent,
  };
}
