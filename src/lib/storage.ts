import { estimateTradeFee } from "@/lib/discipline";
import { isValidSymbol } from "./symbols";
import {
  DEFAULT_WATCHLIST,
  type AssetCategory,
  type ClosedTrade,
  type Currency,
  type Horizon,
  type PaperPosition,
  type RegimeZone,
} from "@/lib/types";

export const WATCHLIST_STORAGE_KEY = "litrade_v1_watchlist";
export const WALLET_STORAGE_KEY = "litrade_v1_paper_wallet";

export const INITIAL_CASH_IDR = 100_000_000;
export const INITIAL_CASH_USD = 10_000;

const VALID_CATEGORIES = new Set<AssetCategory>([
  "idx_stock",
  "us_stock",
  "crypto",
  "commodity",
]);
const VALID_CURRENCIES = new Set<Currency>(["IDR", "USD"]);
const VALID_HORIZONS = new Set<Horizon>(["short_term", "long_term"]);
const VALID_REGIMES = new Set<RegimeZone>(["RISK_ON", "NEUTRAL", "RISK_OFF"]);

export interface WatchlistEntry {
  symbol: string;
  name?: string;
  category?: AssetCategory;
}

export interface PaperWallet {
  cashIDR: number;
  cashUSD: number;
  positions: PaperPosition[];
  closedTrades: ClosedTrade[];
}

export interface BackupPayload {
  version: 1;
  exportedAt: string;
  watchlist: WatchlistEntry[];
  wallet: PaperWallet;
}

export interface OpenPositionInput {
  symbol: string;
  name: string;
  currency: Currency;
  category: AssetCategory;
  horizon: Horizon;
  entryPrice: number;
  quantity: number;
  lots: number | null;
  stopLoss: number;
  target: number;
  thesis: string;
  regimeAtEntry: RegimeZone;
}

export interface ClosePositionInput {
  positionId: string;
  exitPrice: number;
  exitReason: string;
  postmortem: string;
}

function isBrowser(): boolean {
  return (
    typeof window !== "undefined" && typeof window.localStorage !== "undefined"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNeg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFinitePos(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function getDefaultWatchlist(): WatchlistEntry[] {
  return DEFAULT_WATCHLIST.map((item) => ({
    symbol: item.symbol,
    name: item.name,
    category: item.category,
  }));
}

export function createDefaultWallet(): PaperWallet {
  return {
    cashIDR: INITIAL_CASH_IDR,
    cashUSD: INITIAL_CASH_USD,
    positions: [],
    closedTrades: [],
  };
}

export function loadWatchlist(): WatchlistEntry[] {
  if (!isBrowser()) return getDefaultWatchlist();

  try {
    const raw = window.localStorage.getItem(WATCHLIST_STORAGE_KEY);
    if (!raw) return getDefaultWatchlist();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return getDefaultWatchlist();
    }
    const cleaned: WatchlistEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (
        isRecord(item) &&
        typeof item.symbol === "string"
      ) {
        const sym = item.symbol.trim().toUpperCase();
        if (isValidSymbol(sym) && !seen.has(sym)) {
          seen.add(sym);
          const category =
            typeof item.category === "string" &&
            VALID_CATEGORIES.has(item.category as AssetCategory)
              ? (item.category as AssetCategory)
              : undefined;
          cleaned.push({
            symbol: sym,
            name: typeof item.name === "string" ? item.name : undefined,
            category,
          });
        }
      }
    }
    return cleaned.length > 0 ? cleaned : getDefaultWatchlist();
  } catch {
    return getDefaultWatchlist();
  }
}

export function saveWatchlist(items: WatchlistEntry[]): boolean {
  if (!isBrowser()) return true;
  try {
    window.localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

export function addWatchlistItem(
  current: WatchlistEntry[],
  entry: WatchlistEntry
): WatchlistEntry[] {
  const symbol = entry.symbol.trim().toUpperCase();
  if (!isValidSymbol(symbol)) return current;

  const exists = current.some((item) => item.symbol.toUpperCase() === symbol);
  if (exists) {
    const updated = current.map((item) =>
      item.symbol.toUpperCase() === symbol
        ? {
            symbol,
            name: entry.name ?? item.name,
            category: entry.category ?? item.category,
          }
        : item
    );
    saveWatchlist(updated);
    return updated;
  }

  const next: WatchlistEntry[] = [
    ...current,
    {
      symbol,
      name: entry.name,
      category: entry.category,
    },
  ];
  saveWatchlist(next);
  return next;
}

export function removeWatchlistItem(
  current: WatchlistEntry[],
  symbol: string
): WatchlistEntry[] {
  const target = symbol.trim().toUpperCase();
  const next = current.filter((item) => item.symbol.toUpperCase() !== target);
  saveWatchlist(next);
  return next;
}

export function resetWatchlist(): WatchlistEntry[] {
  const defaults = getDefaultWatchlist();
  saveWatchlist(defaults);
  return defaults;
}

export function loadPaperWallet(): PaperWallet {
  if (!isBrowser()) return createDefaultWallet();

  try {
    const raw = window.localStorage.getItem(WALLET_STORAGE_KEY);
    if (!raw) return createDefaultWallet();
    const parsed = JSON.parse(raw) as Partial<PaperWallet>;
    const cashIDR =
      typeof parsed.cashIDR === "number" && Number.isFinite(parsed.cashIDR)
        ? Math.max(0, parsed.cashIDR)
        : INITIAL_CASH_IDR;
    const cashUSD =
      typeof parsed.cashUSD === "number" && Number.isFinite(parsed.cashUSD)
        ? Math.max(0, parsed.cashUSD)
        : INITIAL_CASH_USD;

    const positions: PaperPosition[] = [];
    const seenPosIds = new Set<string>();
    if (Array.isArray(parsed.positions)) {
      for (let i = 0; i < parsed.positions.length; i++) {
        const checked = sanitizePosition(parsed.positions[i], i);
        if (checked.ok && !seenPosIds.has(checked.value.id)) {
          seenPosIds.add(checked.value.id);
          positions.push(checked.value);
        }
      }
    }

    const closedTrades: ClosedTrade[] = [];
    const seenClosedIds = new Set<string>();
    if (Array.isArray(parsed.closedTrades)) {
      for (let i = 0; i < parsed.closedTrades.length; i++) {
        const checked = sanitizeClosedTrade(parsed.closedTrades[i], i);
        if (checked.ok && !seenClosedIds.has(checked.value.id)) {
          seenClosedIds.add(checked.value.id);
          closedTrades.push(checked.value);
        }
      }
    }

    return {
      cashIDR,
      cashUSD,
      positions,
      closedTrades,
    };
  } catch {
    return createDefaultWallet();
  }
}

export function savePaperWallet(wallet: PaperWallet): boolean {
  if (!isBrowser()) return true;
  try {
    window.localStorage.setItem(WALLET_STORAGE_KEY, JSON.stringify(wallet));
    return true;
  } catch {
    return false;
  }
}

export function openPaperPosition(
  wallet: PaperWallet,
  input: OpenPositionInput
):
  | { ok: true; wallet: PaperWallet; position: PaperPosition }
  | { ok: false; error: string } {
  const symbol =
    typeof input.symbol === "string" ? input.symbol.trim().toUpperCase() : "";
  if (!isValidSymbol(symbol)) {
    return { ok: false, error: "Simbol aset tidak valid." };
  }
  if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0) {
    return { ok: false, error: "Harga entry tidak valid." };
  }
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) {
    return { ok: false, error: "Jumlah beli harus lebih dari 0." };
  }
  if (
    !Number.isFinite(input.stopLoss) ||
    input.stopLoss <= 0 ||
    input.stopLoss >= input.entryPrice
  ) {
    return {
      ok: false,
      error: "Harga stop-loss harus lebih besar dari 0 dan lebih rendah dari harga entry.",
    };
  }
  if (!Number.isFinite(input.target) || input.target <= input.entryPrice) {
    return {
      ok: false,
      error: "Harga target harus lebih tinggi daripada harga entry.",
    };
  }

  let lots: number | null = input.lots;
  if (input.category === "idx_stock") {
    if (input.quantity < 100 || input.quantity % 100 !== 0) {
      return {
        ok: false,
        error: "Jumlah saham IDX harus kelipatan 1 lot (100 lembar).",
      };
    }
    lots = Math.round(input.quantity / 100);
  }

  const cost = input.entryPrice * input.quantity;
  const { feeAmount: entryFee } = estimateTradeFee(cost, input.category, "buy");
  const totalOutlay = cost + entryFee;
  const availableCash =
    input.currency === "IDR" ? wallet.cashIDR : wallet.cashUSD;

  if (totalOutlay > availableCash + 1e-6) {
    return {
      ok: false,
      error: `Saldo virtual ${input.currency} tidak mencukupi untuk membuka posisi ini (termasuk estimasi biaya transaksi).`,
    };
  }

  const position: PaperPosition = {
    id: `pos_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    symbol,
    name: input.name,
    currency: input.currency,
    category: input.category,
    horizon: input.horizon,
    entryPrice: input.entryPrice,
    quantity: input.quantity,
    lots,
    stopLoss: input.stopLoss,
    target: input.target,
    thesis: input.thesis.trim() || "Mengikuti analisis LiTrade",
    regimeAtEntry: input.regimeAtEntry,
    openedAt: new Date().toISOString(),
    entryFee,
    lowestPriceSeen: input.entryPrice,
    highestPriceSeen: input.entryPrice,
  };

  const nextWallet: PaperWallet = {
    ...wallet,
    cashIDR:
      input.currency === "IDR"
        ? Math.max(0, wallet.cashIDR - totalOutlay)
        : wallet.cashIDR,
    cashUSD:
      input.currency === "USD"
        ? Math.max(0, wallet.cashUSD - totalOutlay)
        : wallet.cashUSD,
    positions: [position, ...wallet.positions],
  };

  savePaperWallet(nextWallet);
  return { ok: true, wallet: nextWallet, position };
}

export function closePaperPosition(
  wallet: PaperWallet,
  input: ClosePositionInput
):
  | { ok: true; wallet: PaperWallet; trade: ClosedTrade }
  | { ok: false; error: string } {
  const pos = wallet.positions.find((p) => p.id === input.positionId);
  if (!pos) {
    return { ok: false, error: "Posisi tidak ditemukan." };
  }
  if (!Number.isFinite(input.exitPrice) || input.exitPrice <= 0) {
    return { ok: false, error: "Harga keluar harus lebih dari 0." };
  }

  const entryValue = pos.entryPrice * pos.quantity;
  const exitValue = input.exitPrice * pos.quantity;
  const entryFee = isFiniteNonNeg(pos.entryFee) ? pos.entryFee : 0;
  const { feeAmount: exitFee } = estimateTradeFee(
    exitValue,
    pos.category,
    "sell"
  );
  const totalFees = entryFee + exitFee;
  const netProceeds = Math.max(0, exitValue - exitFee);
  const realizedPnl = (input.exitPrice - pos.entryPrice) * pos.quantity - totalFees;
  const costBasis = entryValue + entryFee;
  const realizedPnlPct = costBasis > 0 ? (realizedPnl / costBasis) * 100 : 0;

  const minSeen = Math.min(
    isFinitePos(pos.lowestPriceSeen) ? pos.lowestPriceSeen : pos.entryPrice,
    pos.entryPrice,
    input.exitPrice
  );
  const maxSeen = Math.max(
    isFinitePos(pos.highestPriceSeen) ? pos.highestPriceSeen : pos.entryPrice,
    pos.entryPrice,
    input.exitPrice
  );
  const maePct =
    pos.entryPrice > 0
      ? Math.round(((minSeen - pos.entryPrice) / pos.entryPrice) * 10_000) / 100
      : 0;
  const mfePct =
    pos.entryPrice > 0
      ? Math.round(((maxSeen - pos.entryPrice) / pos.entryPrice) * 10_000) / 100
      : 0;

  const closedTrade: ClosedTrade = {
    ...pos,
    entryFee,
    exitPrice: input.exitPrice,
    closedAt: new Date().toISOString(),
    exitReason: input.exitReason.trim() || "Manual",
    postmortem:
      input.postmortem.trim() ||
      "Belum ada catatan evaluasi — tambahkan pelajaran di trade berikutnya.",
    realizedPnl,
    realizedPnlPct,
    exitFee,
    totalFees,
    maePct,
    mfePct,
  };

  const nextWallet: PaperWallet = {
    ...wallet,
    cashIDR:
      pos.currency === "IDR" ? wallet.cashIDR + netProceeds : wallet.cashIDR,
    cashUSD:
      pos.currency === "USD" ? wallet.cashUSD + netProceeds : wallet.cashUSD,
    positions: wallet.positions.filter((p) => p.id !== pos.id),
    closedTrades: [closedTrade, ...wallet.closedTrades],
  };

  savePaperWallet(nextWallet);
  return { ok: true, wallet: nextWallet, trade: closedTrade };
}

export interface UpdatePositionLevelsInput {
  positionId: string;
  stopLoss: number;
  target: number;
}

export interface PartialClosePositionInput {
  positionId: string;
  exitPrice: number;
  closeRatio?: number;
  moveSlToBreakeven?: boolean;
  postmortem?: string;
}

export function partialClosePaperPosition(
  wallet: PaperWallet,
  input: PartialClosePositionInput
):
  | {
      ok: true;
      wallet: PaperWallet;
      trade: ClosedTrade;
      remainingPosition: PaperPosition;
    }
  | { ok: false; error: string } {
  const pos = wallet.positions.find((p) => p.id === input.positionId);
  if (!pos) {
    return { ok: false, error: "Posisi terbuka tidak ditemukan." };
  }
  if (!Number.isFinite(input.exitPrice) || input.exitPrice <= 0) {
    return { ok: false, error: "Harga partial take-profit harus lebih dari 0." };
  }
  const ratio =
    typeof input.closeRatio === "number" &&
    Number.isFinite(input.closeRatio) &&
    input.closeRatio > 0 &&
    input.closeRatio < 1
      ? input.closeRatio
      : 0.5;

  const isIdx = pos.category === "idx_stock";
  let closeQty = 0;
  let closeLots: number | null = null;
  let remQty = 0;
  let remLots: number | null = null;

  if (isIdx) {
    const totalLots = pos.lots ?? Math.floor(pos.quantity / 100);
    if (totalLots < 2) {
      return {
        ok: false,
        error: "Minimal 2 lot saham IDX untuk melakukan Partial Take Profit.",
      };
    }
    closeLots = Math.max(1, Math.min(totalLots - 1, Math.floor(totalLots * ratio)));
    remLots = totalLots - closeLots;
    closeQty = closeLots * 100;
    remQty = remLots * 100;
  } else {
    const precision = pos.quantity < 1 ? 1_000_000 : 10_000;
    closeQty = Math.floor(pos.quantity * ratio * precision + 1e-9) / precision;
    remQty = Math.round((pos.quantity - closeQty) * precision) / precision;
    if (closeQty <= 0 || remQty <= 0) {
      return {
        ok: false,
        error: "Ukuran posisi terlalu kecil untuk dibagi (Partial Take Profit).",
      };
    }
  }

  const origEntryFee = isFiniteNonNeg(pos.entryFee) ? pos.entryFee : 0;
  const closedFraction = pos.quantity > 0 ? closeQty / pos.quantity : ratio;
  const closedEntryFee = Math.round(origEntryFee * closedFraction * 100) / 100;
  const remEntryFee = Math.max(
    0,
    Math.round((origEntryFee - closedEntryFee) * 100) / 100
  );

  const exitValue = input.exitPrice * closeQty;
  const { feeAmount: exitFee } = estimateTradeFee(
    exitValue,
    pos.category,
    "sell"
  );
  const totalFees = closedEntryFee + exitFee;
  const netProceeds = Math.max(0, exitValue - exitFee);
  const realizedPnl =
    (input.exitPrice - pos.entryPrice) * closeQty - totalFees;
  const costBasis = pos.entryPrice * closeQty + closedEntryFee;
  const realizedPnlPct = costBasis > 0 ? (realizedPnl / costBasis) * 100 : 0;

  const minSeen = Math.min(
    isFinitePos(pos.lowestPriceSeen) ? pos.lowestPriceSeen : pos.entryPrice,
    pos.entryPrice,
    input.exitPrice
  );
  const maxSeen = Math.max(
    isFinitePos(pos.highestPriceSeen) ? pos.highestPriceSeen : pos.entryPrice,
    pos.entryPrice,
    input.exitPrice
  );
  const maePct =
    pos.entryPrice > 0
      ? Math.round(((minSeen - pos.entryPrice) / pos.entryPrice) * 10_000) / 100
      : 0;
  const mfePct =
    pos.entryPrice > 0
      ? Math.round(((maxSeen - pos.entryPrice) / pos.entryPrice) * 10_000) / 100
      : 0;

  const nextStopLoss =
    input.moveSlToBreakeven &&
    pos.entryPrice < pos.target &&
    pos.stopLoss < pos.entryPrice
      ? pos.currency === "IDR"
        ? Math.round(pos.entryPrice)
        : pos.entryPrice
      : pos.stopLoss;
  const didMoveSlToBe = nextStopLoss !== pos.stopLoss;

  const closedSlice: ClosedTrade = {
    ...pos,
    id: `${pos.id}_ptp_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 6)}`,
    quantity: closeQty,
    lots: closeLots,
    entryFee: closedEntryFee,
    exitPrice: input.exitPrice,
    closedAt: new Date().toISOString(),
    exitReason: `Partial TP (${Math.round(closedFraction * 100)}%)`,
    postmortem:
      input.postmortem?.trim() ||
      (didMoveSlToBe
        ? "Mengamankan sebagian profit & menggeser SL sisa posisi ke Breakeven."
        : "Mengamankan sebagian profit di area target."),
    realizedPnl,
    realizedPnlPct,
    exitFee,
    totalFees,
    maePct,
    mfePct,
  };

  const remainingPosition: PaperPosition = {
    ...pos,
    quantity: remQty,
    lots: remLots,
    entryFee: remEntryFee,
    stopLoss: nextStopLoss,
    lowestPriceSeen: minSeen,
    highestPriceSeen: maxSeen,
  };

  const nextWallet: PaperWallet = {
    ...wallet,
    cashIDR:
      pos.currency === "IDR" ? wallet.cashIDR + netProceeds : wallet.cashIDR,
    cashUSD:
      pos.currency === "USD" ? wallet.cashUSD + netProceeds : wallet.cashUSD,
    positions: wallet.positions.map((p) =>
      p.id === pos.id ? remainingPosition : p
    ),
    closedTrades: [closedSlice, ...wallet.closedTrades],
  };

  savePaperWallet(nextWallet);
  return { ok: true, wallet: nextWallet, trade: closedSlice, remainingPosition };
}

export function syncPositionExcursions(
  wallet: PaperWallet,
  livePrices: Record<string, number>
): { wallet: PaperWallet; changed: boolean } {
  if (wallet.positions.length === 0) {
    return { wallet, changed: false };
  }

  let changed = false;
  const nextPositions = wallet.positions.map((pos) => {
    const live = livePrices[pos.symbol.toUpperCase()];
    if (typeof live !== "number" || !Number.isFinite(live) || live <= 0) {
      return pos;
    }
    const prevLow = isFinitePos(pos.lowestPriceSeen)
      ? pos.lowestPriceSeen
      : pos.entryPrice;
    const prevHigh = isFinitePos(pos.highestPriceSeen)
      ? pos.highestPriceSeen
      : pos.entryPrice;
    const nextLow = Math.min(prevLow, live);
    const nextHigh = Math.max(prevHigh, live);
    if (
      nextLow !== pos.lowestPriceSeen ||
      nextHigh !== pos.highestPriceSeen
    ) {
      changed = true;
      return {
        ...pos,
        lowestPriceSeen: nextLow,
        highestPriceSeen: nextHigh,
      };
    }
    return pos;
  });

  if (!changed) {
    return { wallet, changed: false };
  }

  const nextWallet: PaperWallet = {
    ...wallet,
    positions: nextPositions,
  };
  savePaperWallet(nextWallet);
  return { wallet: nextWallet, changed: true };
}

export function updatePaperPositionLevels(
  wallet: PaperWallet,
  input: UpdatePositionLevelsInput
):
  | { ok: true; wallet: PaperWallet; position: PaperPosition }
  | { ok: false; error: string } {
  const pos = wallet.positions.find((p) => p.id === input.positionId);
  if (!pos) {
    return { ok: false, error: "Posisi terbuka tidak ditemukan." };
  }
  if (!Number.isFinite(input.stopLoss) || input.stopLoss <= 0) {
    return { ok: false, error: "Stop-Loss harus lebih dari 0." };
  }
  if (!Number.isFinite(input.target) || input.target <= 0) {
    return { ok: false, error: "Target Profit harus lebih dari 0." };
  }
  if (input.stopLoss >= input.target) {
    return {
      ok: false,
      error: "Stop-Loss harus lebih rendah daripada Target Profit.",
    };
  }

  const updatedPos: PaperPosition = {
    ...pos,
    stopLoss: input.stopLoss,
    target: input.target,
  };

  const nextWallet: PaperWallet = {
    ...wallet,
    positions: wallet.positions.map((p) =>
      p.id === pos.id ? updatedPos : p
    ),
  };

  savePaperWallet(nextWallet);
  return { ok: true, wallet: nextWallet, position: updatedPos };
}

export function resetPaperWallet(): PaperWallet {
  const fresh = createDefaultWallet();
  savePaperWallet(fresh);
  return fresh;
}

export function exportBackupJson(
  watchlist: WatchlistEntry[],
  wallet: PaperWallet
): string {
  const payload: BackupPayload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    watchlist,
    wallet,
  };
  return JSON.stringify(payload, null, 2);
}

function sanitizePosition(
  raw: unknown,
  idx: number
): { ok: true; value: PaperPosition } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Posisi #${idx + 1} pada file backup bukan objek valid.`,
    };
  }

  const symbol =
    typeof raw.symbol === "string" ? raw.symbol.trim().toUpperCase() : "";
  if (!isValidSymbol(symbol)) {
    return {
      ok: false,
      error: `Simbol posisi #${idx + 1} tidak valid.`,
    };
  }

  if (
    typeof raw.currency !== "string" ||
    !VALID_CURRENCIES.has(raw.currency as Currency)
  ) {
    return {
      ok: false,
      error: `Mata uang posisi ${symbol} tidak valid.`,
    };
  }

  if (
    typeof raw.category !== "string" ||
    !VALID_CATEGORIES.has(raw.category as AssetCategory)
  ) {
    return {
      ok: false,
      error: `Kategori aset posisi ${symbol} tidak valid.`,
    };
  }

  if (
    typeof raw.horizon !== "string" ||
    !VALID_HORIZONS.has(raw.horizon as Horizon)
  ) {
    return {
      ok: false,
      error: `Horizon posisi ${symbol} tidak valid.`,
    };
  }

  if (
    typeof raw.regimeAtEntry !== "string" ||
    !VALID_REGIMES.has(raw.regimeAtEntry as RegimeZone)
  ) {
    return {
      ok: false,
      error: `Regime entry posisi ${symbol} tidak valid.`,
    };
  }

  if (!isFinitePos(raw.entryPrice) || !isFinitePos(raw.quantity)) {
    return {
      ok: false,
      error: `Harga entry atau jumlah posisi ${symbol} tidak valid.`,
    };
  }

  if (!isFiniteNonNeg(raw.stopLoss) || !isFiniteNonNeg(raw.target)) {
    return {
      ok: false,
      error: `Stop-loss atau target posisi ${symbol} tidak valid.`,
    };
  }

  let lots: number | null;
  if (raw.category === "idx_stock") {
    if (raw.quantity < 100 || raw.quantity % 100 !== 0) {
      return {
        ok: false,
        error: `Jumlah saham IDX posisi ${symbol} harus kelipatan 100 lembar (1 lot).`,
      };
    }
    lots = Math.round(raw.quantity / 100);
  } else {
    lots = null;
  }

  const id =
    typeof raw.id === "string" && raw.id.trim().length > 0
      ? raw.id.trim().slice(0, 80)
      : `pos_imp_${idx}_${Date.now()}`;

  const name =
    typeof raw.name === "string" && raw.name.trim().length > 0
      ? raw.name.trim().slice(0, 120)
      : symbol;

  const thesis =
    typeof raw.thesis === "string" ? raw.thesis.trim().slice(0, 1000) : "";

  const openedAt =
    typeof raw.openedAt === "string" && !Number.isNaN(Date.parse(raw.openedAt))
      ? raw.openedAt
      : new Date().toISOString();

  const position: PaperPosition = {
    id,
    symbol,
    name,
    currency: raw.currency as Currency,
    category: raw.category as AssetCategory,
    horizon: raw.horizon as Horizon,
    entryPrice: raw.entryPrice,
    quantity: raw.quantity,
    lots,
    stopLoss: raw.stopLoss,
    target: raw.target,
    thesis,
    regimeAtEntry: raw.regimeAtEntry as RegimeZone,
    openedAt,
  };

  if (isFiniteNonNeg(raw.entryFee)) {
    position.entryFee = raw.entryFee;
  }
  if (isFinitePos(raw.lowestPriceSeen)) {
    position.lowestPriceSeen = raw.lowestPriceSeen;
  }
  if (isFinitePos(raw.highestPriceSeen)) {
    position.highestPriceSeen = raw.highestPriceSeen;
  }

  return { ok: true, value: position };
}

function sanitizeClosedTrade(
  raw: unknown,
  idx: number
): { ok: true; value: ClosedTrade } | { ok: false; error: string } {
  const base = sanitizePosition(raw, idx);
  if (!base.ok) {
    return {
      ok: false,
      error: base.error.replace("Posisi", "Riwayat trade"),
    };
  }

  const rec = raw as Record<string, unknown>;
  if (!isFinitePos(rec.exitPrice)) {
    return {
      ok: false,
      error: `Harga exit riwayat trade ${base.value.symbol} tidak valid.`,
    };
  }

  if (
    typeof rec.realizedPnl !== "number" ||
    !Number.isFinite(rec.realizedPnl) ||
    typeof rec.realizedPnlPct !== "number" ||
    !Number.isFinite(rec.realizedPnlPct)
  ) {
    return {
      ok: false,
      error: `Nilai P&L riwayat trade ${base.value.symbol} tidak valid.`,
    };
  }

  const closedAt =
    typeof rec.closedAt === "string" && !Number.isNaN(Date.parse(rec.closedAt))
      ? rec.closedAt
      : new Date().toISOString();

  const exitReason =
    typeof rec.exitReason === "string" && rec.exitReason.trim().length > 0
      ? rec.exitReason.trim().slice(0, 120)
      : "Manual";

  const postmortem =
    typeof rec.postmortem === "string"
      ? rec.postmortem.trim().slice(0, 2000)
      : "";

  const closed: ClosedTrade = {
    ...base.value,
    exitPrice: rec.exitPrice,
    closedAt,
    exitReason,
    postmortem,
    realizedPnl: rec.realizedPnl,
    realizedPnlPct: rec.realizedPnlPct,
  };

  if (isFiniteNonNeg(rec.exitFee)) {
    closed.exitFee = rec.exitFee;
  }
  if (isFiniteNonNeg(rec.totalFees)) {
    closed.totalFees = rec.totalFees;
  }
  if (typeof rec.maePct === "number" && Number.isFinite(rec.maePct)) {
    closed.maePct = rec.maePct;
  }
  if (typeof rec.mfePct === "number" && Number.isFinite(rec.mfePct)) {
    closed.mfePct = rec.mfePct;
  }

  return { ok: true, value: closed };
}

const MAX_BACKUP_JSON_BYTES = 2_000_000;

export function importBackupJson(
  rawJson: string
):
  | { ok: true; watchlist: WatchlistEntry[]; wallet: PaperWallet }
  | { ok: false; error: string } {
  try {
    if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
      return { ok: false, error: "File backup kosong." };
    }
    if (rawJson.length > MAX_BACKUP_JSON_BYTES) {
      return {
        ok: false,
        error: "Ukuran file backup melebihi batas maksimal (2 MB).",
      };
    }

    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) {
      return { ok: false, error: "Struktur JSON backup tidak valid." };
    }

    if (parsed.version !== 1) {
      return {
        ok: false,
        error: "Versi backup tidak dikenali (hanya mendukung version: 1).",
      };
    }

    if (!Array.isArray(parsed.watchlist)) {
      return {
        ok: false,
        error: "Field 'watchlist' harus berupa array.",
      };
    }

    const watchlist: WatchlistEntry[] = [];
    const seenSymbols = new Set<string>();
    for (const item of parsed.watchlist) {
      if (!isRecord(item) || typeof item.symbol !== "string") {
        return {
          ok: false,
          error: "Format item pada 'watchlist' tidak valid.",
        };
      }
      const sym = item.symbol.trim().toUpperCase();
      if (!isValidSymbol(sym)) {
        return {
          ok: false,
          error: `Simbol watchlist "${item.symbol}" tidak valid.`,
        };
      }
      if (seenSymbols.has(sym)) continue;
      seenSymbols.add(sym);

      const category =
        typeof item.category === "string" &&
        VALID_CATEGORIES.has(item.category as AssetCategory)
          ? (item.category as AssetCategory)
          : undefined;
      const name =
        typeof item.name === "string" && item.name.trim().length > 0
          ? item.name.trim().slice(0, 120)
          : undefined;

      watchlist.push({ symbol: sym, name, category });
    }

    if (!isRecord(parsed.wallet)) {
      return {
        ok: false,
        error: "Field 'wallet' tidak ditemukan atau tidak valid.",
      };
    }

    const rawWallet = parsed.wallet;
    if (!isFiniteNonNeg(rawWallet.cashIDR) || !isFiniteNonNeg(rawWallet.cashUSD)) {
      return {
        ok: false,
        error: "Saldo kas IDR/USD pada backup harus berupa angka valid (>= 0).",
      };
    }

    if (!Array.isArray(rawWallet.positions)) {
      return {
        ok: false,
        error: "Field 'wallet.positions' harus berupa array.",
      };
    }

    if (!Array.isArray(rawWallet.closedTrades)) {
      return {
        ok: false,
        error: "Field 'wallet.closedTrades' harus berupa array.",
      };
    }

    const positions: PaperPosition[] = [];
    const seenPosIds = new Set<string>();
    for (let i = 0; i < rawWallet.positions.length; i++) {
      const checked = sanitizePosition(rawWallet.positions[i], i);
      if (!checked.ok) return checked;
      if (seenPosIds.has(checked.value.id)) {
        return {
          ok: false,
          error: `Backup memiliki ID posisi duplikat ("${checked.value.id}").`,
        };
      }
      seenPosIds.add(checked.value.id);
      positions.push(checked.value);
    }

    const closedTrades: ClosedTrade[] = [];
    const seenClosedIds = new Set<string>();
    for (let i = 0; i < rawWallet.closedTrades.length; i++) {
      const checked = sanitizeClosedTrade(rawWallet.closedTrades[i], i);
      if (!checked.ok) return checked;
      if (seenClosedIds.has(checked.value.id)) {
        return {
          ok: false,
          error: `Backup memiliki ID riwayat transaksi duplikat ("${checked.value.id}").`,
        };
      }
      seenClosedIds.add(checked.value.id);
      closedTrades.push(checked.value);
    }

    return {
      ok: true,
      watchlist: watchlist.length > 0 ? watchlist : getDefaultWatchlist(),
      wallet: {
        cashIDR: rawWallet.cashIDR,
        cashUSD: rawWallet.cashUSD,
        positions,
        closedTrades,
      },
    };
  } catch {
    return {
      ok: false,
      error: "File bukan JSON yang valid. Pastikan Anda memilih file backup LiTrade (.json).",
    };
  }
}

function escapeCsvText(raw: string): string {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatCsvNumber(value: number, maxDecimals = 4): string {
  if (!Number.isFinite(value)) return "0";
  return String(Number(value.toFixed(maxDecimals)));
}

export function exportJournalCsv(closedTrades: ClosedTrade[]): string {
  const headers = [
    "Tanggal Buka",
    "Tanggal Tutup",
    "Simbol",
    "Horizon",
    "Mata Uang",
    "Harga Entry",
    "Harga Exit",
    "Jumlah",
    "Total Fee",
    "P&L Bersih",
    "P&L %",
    "MAE (%)",
    "MFE (%)",
    "Alasan Keluar",
    "Regime Entry",
    "Thesis",
    "Postmortem",
  ];

  const rows: string[] = [headers.map(escapeCsvText).join(",")];

  for (const trade of closedTrades) {
    const entryFee = isFiniteNonNeg(trade.entryFee) ? trade.entryFee : 0;
    const exitFee = isFiniteNonNeg(trade.exitFee) ? trade.exitFee : 0;
    const totalFees = isFiniteNonNeg(trade.totalFees)
      ? trade.totalFees
      : entryFee + exitFee;

    const cells = [
      escapeCsvText(trade.openedAt ?? ""),
      escapeCsvText(trade.closedAt ?? ""),
      escapeCsvText(trade.symbol ?? ""),
      escapeCsvText(
        trade.horizon === "short_term" ? "Jangka Pendek" : "Jangka Panjang"
      ),
      escapeCsvText(trade.currency ?? ""),
      formatCsvNumber(trade.entryPrice, 4),
      formatCsvNumber(trade.exitPrice, 4),
      formatCsvNumber(trade.quantity, 6),
      formatCsvNumber(totalFees, 4),
      formatCsvNumber(trade.realizedPnl, 4),
      formatCsvNumber(trade.realizedPnlPct, 2),
      typeof trade.maePct === "number" && Number.isFinite(trade.maePct)
        ? formatCsvNumber(trade.maePct, 2)
        : "",
      typeof trade.mfePct === "number" && Number.isFinite(trade.mfePct)
        ? formatCsvNumber(trade.mfePct, 2)
        : "",
      escapeCsvText(trade.exitReason ?? ""),
      escapeCsvText(trade.regimeAtEntry ?? ""),
      escapeCsvText(trade.thesis ?? ""),
      escapeCsvText(trade.postmortem ?? ""),
    ];
    rows.push(cells.join(","));
  }

  return rows.join("\n");
}
