"use client";

import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Briefcase,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Flame,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Upload,
  Wallet,
} from "lucide-react";
import { computePortfolioRiskMetrics } from "@/lib/discipline";
import type { CircuitBreakerStatus, Signal } from "@/lib/types";
import {
  exportBackupJson,
  exportJournalCsv,
  importBackupJson,
  type ClosePositionInput,
  type PaperWallet,
  type PartialClosePositionInput,
  type UpdatePositionLevelsInput,
  type WatchlistEntry,
} from "@/lib/storage";
import {
  formatNumber,
  formatPct,
  formatPrice,
  formatSignedPrice,
} from "@/lib/format";
import EquityCurveChart from "@/components/EquityCurveChart";
import OpenPositionsSection from "@/components/OpenPositionsSection";
import TradeJournalSection from "@/components/TradeJournalSection";

interface PaperPortfolioPanelProps {
  wallet: PaperWallet;
  watchlist: WatchlistEntry[];
  circuitBreaker: CircuitBreakerStatus;
  maxExposurePct: number;
  usdIdrRate: number;
  usdIdrFallback: boolean;
  livePrices: Record<string, number>;
  liveSignals?: Record<string, { signal: Signal; signalLabelId: string }>;
  refreshingPrices: boolean;
  onRefreshPrices: () => void;
  onClosePosition: (
    input: ClosePositionInput
  ) => { ok: boolean; error?: string };
  onPartialClosePosition?: (
    input: PartialClosePositionInput
  ) => { ok: boolean; error?: string };
  onUpdatePositionLevels: (
    input: UpdatePositionLevelsInput
  ) => { ok: boolean; error?: string };
  onResetWallet: () => void;
  onImportBackup: (data: {
    watchlist: WatchlistEntry[];
    wallet: PaperWallet;
  }) => void;
  onSelectAsset?: (symbol: string) => void;
}

function downloadBlob(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function todayStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

export default function PaperPortfolioPanel({
  wallet,
  watchlist,
  circuitBreaker,
  maxExposurePct,
  usdIdrRate,
  usdIdrFallback,
  livePrices,
  liveSignals,
  refreshingPrices,
  onRefreshPrices,
  onClosePosition,
  onPartialClosePosition,
  onUpdatePositionLevels,
  onResetWallet,
  onImportBackup,
  onSelectAsset,
}: PaperPortfolioPanelProps) {
  const [confirmReset, setConfirmReset] = useState(false);
  const [backupToast, setBackupToast] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const safeRate =
    Number.isFinite(usdIdrRate) && usdIdrRate > 0 ? usdIdrRate : 16_000;

  const stats = useMemo(() => {
    let openCostIdr = 0;
    let openValueIdr = 0;
    let openCostUsd = 0;
    let openValueUsd = 0;

    for (const pos of wallet.positions) {
      const rawLive = livePrices[pos.symbol.toUpperCase()];
      const latest =
        typeof rawLive === "number" && Number.isFinite(rawLive) && rawLive > 0
          ? rawLive
          : pos.entryPrice;
      const entryFee =
        typeof pos.entryFee === "number" &&
        Number.isFinite(pos.entryFee) &&
        pos.entryFee >= 0
          ? pos.entryFee
          : 0;
      const cost = pos.entryPrice * pos.quantity + entryFee;
      const val = latest * pos.quantity;
      if (pos.currency === "IDR") {
        openCostIdr += cost;
        openValueIdr += val;
      } else {
        openCostUsd += cost;
        openValueUsd += val;
      }
    }

    const unrealizedIdrOnly = openValueIdr - openCostIdr;
    const unrealizedUsdOnly = openValueUsd - openCostUsd;
    const totalUnrealizedInIdr =
      unrealizedIdrOnly + unrealizedUsdOnly * safeRate;
    const totalOpenCostInIdr = openCostIdr + openCostUsd * safeRate;
    const totalUnrealizedPct =
      totalOpenCostInIdr > 0
        ? (totalUnrealizedInIdr / totalOpenCostInIdr) * 100
        : 0;

    const totalEquityInIdr =
      wallet.cashIDR + openValueIdr + (wallet.cashUSD + openValueUsd) * safeRate;
    const totalEquityInUsd = totalEquityInIdr / safeRate;

    let realizedIdrOnly = 0;
    let realizedUsdOnly = 0;

    for (const trade of wallet.closedTrades) {
      if (trade.currency === "IDR") {
        realizedIdrOnly += trade.realizedPnl;
      } else {
        realizedUsdOnly += trade.realizedPnl;
      }
    }

    const totalRealizedInIdr = realizedIdrOnly + realizedUsdOnly * safeRate;

    return {
      totalEquityInIdr,
      totalEquityInUsd,
      totalUnrealizedInIdr,
      totalUnrealizedPct,
      totalRealizedInIdr,
    };
  }, [wallet, livePrices, safeRate]);

  const riskMetrics = useMemo(
    () =>
      computePortfolioRiskMetrics(wallet, livePrices, safeRate, maxExposurePct),
    [wallet, livePrices, safeRate, maxExposurePct]
  );

  const initialEquityIdr = 100_000_000 + 10_000 * safeRate;

  function handleExportJson() {
    const json = exportBackupJson(watchlist, wallet);
    downloadBlob(
      json,
      `litrade-backup-${todayStamp()}.json`,
      "application/json;charset=utf-8"
    );
    setBackupToast({
      type: "success",
      message: "Backup watchlist, posisi, dan jurnal berhasil diekspor ke JSON.",
    });
  }

  function handleExportCsv() {
    const csv = exportJournalCsv(wallet.closedTrades);
    downloadBlob(
      `\uFEFF${csv}`,
      `litrade-jurnal-${todayStamp()}.csv`,
      "text/csv;charset=utf-8"
    );
    setBackupToast({
      type: "success",
      message:
        wallet.closedTrades.length > 0
          ? `${wallet.closedTrades.length} riwayat jurnal berhasil diekspor ke CSV.`
          : "Template CSV jurnal berhasil diekspor (belum ada riwayat trade selesai).",
    });
  }

  function handleImportFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      const parsed = importBackupJson(text);
      if (!parsed.ok) {
        setBackupToast({ type: "error", message: parsed.error });
        return;
      }
      onImportBackup({
        watchlist: parsed.watchlist,
        wallet: parsed.wallet,
      });
      setBackupToast({
        type: "success",
        message: `Backup berhasil diimpor (${parsed.watchlist.length} watchlist, ${parsed.wallet.positions.length} posisi terbuka, ${parsed.wallet.closedTrades.length} riwayat jurnal).`,
      });
    };
    reader.onerror = () => {
      setBackupToast({
        type: "error",
        message: "Gagal membaca file backup dari perangkat Anda.",
      });
    };
    reader.readAsText(file);
  }

  const breakerStyle =
    circuitBreaker.state === "BLOCKED"
      ? {
          card: "border-[#b91c1c]/45 bg-[#fcecec]",
          badge: "border-[#b91c1c] bg-[#fffdf8] text-[#991b1b]",
          label: "TERBLOKIR",
          icon: <ShieldAlert className="h-5 w-5 text-[#991b1b] shrink-0" />,
        }
      : circuitBreaker.state === "COOLDOWN"
      ? {
          card: "border-[#9a5b13]/45 bg-[#fdf5e6]",
          badge: "border-[#9a5b13] bg-[#fffdf8] text-[#854d0e]",
          label: "COOLDOWN",
          icon: <AlertTriangle className="h-5 w-5 text-[#b45309] shrink-0" />,
        }
      : {
          card: "border-[#157347]/45 bg-[#e7f5ee]",
          badge: "border-[#157347] bg-[#fffdf8] text-[#0f5b38]",
          label: "AMAN",
          icon: <ShieldCheck className="h-5 w-5 text-[#157347] shrink-0" />,
        };

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-[#14221c]">
            Paper Portfolio &amp; Jurnal Trading
          </h2>
          <p className="text-xs text-[#5c584e]">
            Latih disiplin manajemen risiko tanpa uang asli. Kurs acuan: Rp{" "}
            <span className="font-mono font-semibold text-[#14221c]">
              {formatNumber(Math.round(safeRate), 0)}
            </span>
            /USD
            {usdIdrFallback ? " (estimasi)" : " (live)"}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onRefreshPrices}
            disabled={refreshingPrices}
            className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-xs font-semibold text-[#14221c] hover:bg-[#ebe5d6] disabled:opacity-50 transition cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshingPrices ? "animate-spin" : ""}`}
            />
            <span>Perbarui Harga Live</span>
          </button>

          {!confirmReset ? (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-1.5 rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-3 py-2 text-xs font-semibold text-[#991b1b] hover:bg-[#f8d7d7] transition cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset Saldo Virtual</span>
            </button>
          ) : (
            <div className="inline-flex items-center gap-1.5 rounded-sm border border-[#b91c1c]/50 bg-[#fcecec] px-2.5 py-1.5 text-xs">
              <span className="font-medium text-[#991b1b]">
                Hapus semua posisi &amp; jurnal?
              </span>
              <button
                type="button"
                onClick={() => {
                  onResetWallet();
                  setConfirmReset(false);
                }}
                className="rounded bg-[#b91c1c] px-2 py-1 text-[11px] font-bold text-[#fffdf8] hover:bg-[#991b1b] transition cursor-pointer"
              >
                Ya, Reset
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-[11px] font-semibold text-[#14221c] hover:bg-[#ebe5d6] transition cursor-pointer"
              >
                Batal
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Backup & Ekspor Toolbar */}
      <div className="sheet-ledger rounded-sm px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-[#5c584e]">
          <span className="font-bold text-[#14221c]">
            Backup &amp; Ekspor Data:
          </span>{" "}
          Simpan data lokal ke file JSON atau unduh jurnal ke CSV.
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-1.5 text-xs font-semibold text-[#14221c] hover:bg-[#f3ebd9] transition cursor-pointer"
          >
            <Download className="h-3.5 w-3.5 text-[#12231e]" />
            <span>Ekspor JSON</span>
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".json"
            onChange={handleImportFileChange}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-1.5 text-xs font-semibold text-[#14221c] hover:bg-[#ebe5d6] transition cursor-pointer"
          >
            <Upload className="h-3.5 w-3.5 text-[#b45309]" />
            <span>Impor JSON</span>
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 rounded-sm border border-[#157347]/45 bg-[#e7f5ee] px-3 py-1.5 text-xs font-semibold text-[#0f5b38] hover:bg-[#d8efe3] transition cursor-pointer"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>Ekspor Jurnal CSV</span>
          </button>
        </div>
      </div>

      {/* Backup / Import Validation Toast */}
      {backupToast && (
        <div
          className={`rounded-sm border px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${
            backupToast.type === "success"
              ? "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]"
              : "border-[#b91c1c]/45 bg-[#fcecec] text-[#991b1b]"
          }`}
        >
          <div className="flex items-center gap-2">
            {backupToast.type === "success" ? (
              <CheckCircle2 className="h-4 w-4 text-[#157347] shrink-0" />
            ) : (
              <ShieldAlert className="h-4 w-4 text-[#b91c1c] shrink-0" />
            )}
            <span>{backupToast.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setBackupToast(null)}
            className="font-semibold text-[#4a463e] hover:text-[#14221c] text-[11px] cursor-pointer"
          >
            Tutup
          </button>
        </div>
      )}

      {/* Drawdown Circuit Breaker Status Card */}
      <section
        className={`rounded-sm border p-4 flex flex-wrap items-center justify-between gap-4 ${breakerStyle.card}`}
      >
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className="mt-0.5">{breakerStyle.icon}</div>
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#14221c]">
                Drawdown Circuit Breaker
              </h3>
              <span
                className={`intaglio-stamp inline-flex items-center rounded px-2 py-0.5 text-[11px] font-extrabold tracking-wide ${breakerStyle.badge}`}
              >
                {breakerStyle.label}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-[#4a463e]">
              {circuitBreaker.reason}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums">
          <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-center min-w-[96px]">
            <div className="font-sans text-[10px] font-medium text-[#5c584e]">
              Rugi Beruntun
            </div>
            <div
              className={`mt-0.5 text-sm font-bold ${
                circuitBreaker.consecutiveLosses >= 3
                  ? "text-[#854d0e]"
                  : "text-[#14221c]"
              }`}
            >
              {circuitBreaker.consecutiveLosses}x
            </div>
          </div>

          <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-center min-w-[104px]">
            <div className="font-sans text-[10px] font-medium text-[#5c584e]">
              P&amp;L 7 Hari
            </div>
            <div
              className={`mt-0.5 text-sm font-bold ${
                circuitBreaker.weeklyPnlPct <= -5
                  ? "text-[#b91c1c]"
                  : circuitBreaker.weeklyPnlPct > 0
                  ? "text-[#157347]"
                  : circuitBreaker.weeklyPnlPct < 0
                  ? "text-[#991b1b]"
                  : "text-[#14221c]"
              }`}
            >
              {formatPct(circuitBreaker.weeklyPnlPct)}
            </div>
          </div>

          <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-center min-w-[104px]">
            <div className="font-sans text-[10px] font-medium text-[#5c584e]">
              P&amp;L 30 Hari
            </div>
            <div
              className={`mt-0.5 text-sm font-bold ${
                circuitBreaker.monthlyPnlPct <= -10
                  ? "text-[#b91c1c]"
                  : circuitBreaker.monthlyPnlPct > 0
                  ? "text-[#157347]"
                  : circuitBreaker.monthlyPnlPct < 0
                  ? "text-[#991b1b]"
                  : "text-[#14221c]"
              }`}
            >
              {formatPct(circuitBreaker.monthlyPnlPct)}
            </div>
          </div>
        </div>
      </section>

      {/* Top 4 Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <div className="sheet-ledger rounded-sm p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-[#4a463e]">
            <span>Total Ekuitas Virtual</span>
            <Briefcase className="h-4 w-4 text-[#b45309]" />
          </div>
          <div className="mt-2 font-mono text-xl font-extrabold text-[#14221c] tabular-nums">
            {formatPrice(stats.totalEquityInIdr, "IDR")}
          </div>
          <div className="mt-1 font-mono text-xs text-[#5c584e] tabular-nums">
            ≈ {formatPrice(stats.totalEquityInUsd, "USD")}
          </div>
        </div>

        <div className="sheet-ledger rounded-sm p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-[#4a463e]">
            <span>Sisa Kas Virtual</span>
            <Wallet className="h-4 w-4 text-[#157347]" />
          </div>
          <div className="mt-2 font-mono text-base font-bold text-[#14221c] tabular-nums">
            {formatPrice(wallet.cashIDR, "IDR")}
          </div>
          <div className="mt-1 font-mono text-sm font-bold text-[#12231e] tabular-nums">
            {formatPrice(wallet.cashUSD, "USD")}
          </div>
        </div>

        <div className="sheet-ledger rounded-sm p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-[#4a463e]">
            <span>P&amp;L Belum Terealisasi</span>
            {stats.totalUnrealizedInIdr >= 0 ? (
              <TrendingUp className="h-4 w-4 text-[#157347]" />
            ) : (
              <TrendingDown className="h-4 w-4 text-[#b91c1c]" />
            )}
          </div>
          <div
            className={`mt-2 font-mono text-xl font-extrabold tabular-nums ${
              stats.totalUnrealizedInIdr > 0
                ? "text-[#157347]"
                : stats.totalUnrealizedInIdr < 0
                ? "text-[#b91c1c]"
                : "text-[#14221c]"
            }`}
          >
            {formatSignedPrice(stats.totalUnrealizedInIdr, "IDR")}
          </div>
          <div className="mt-1 font-mono text-xs text-[#5c584e] tabular-nums">
            {wallet.positions.length} posisi terbuka (
            {formatPct(stats.totalUnrealizedPct)})
          </div>
        </div>

        <div
          className={`rounded-sm border p-4 ${
            riskMetrics.exceedsRegimeExposure || riskMetrics.portfolioHeatPct >= 6
              ? "border-[#b91c1c]/50 bg-[#fcecec]"
              : "sheet-ledger"
          }`}
        >
          <div className="flex items-center justify-between text-xs font-semibold text-[#4a463e]">
            <span>Eksposur &amp; Portfolio Heat</span>
            <Flame
              className={`h-4 w-4 ${
                riskMetrics.exceedsRegimeExposure ||
                riskMetrics.portfolioHeatPct >= 6
                  ? "text-[#b91c1c]"
                  : "text-[#b45309]"
              }`}
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono tabular-nums">
            <span
              className={`text-xl font-extrabold ${
                riskMetrics.exceedsRegimeExposure
                  ? "text-[#b91c1c]"
                  : "text-[#14221c]"
              }`}
            >
              {formatNumber(riskMetrics.activeExposurePct, 1)}%
            </span>
            <span className="font-sans text-xs text-[#5c584e]">
              / maks {riskMetrics.maxExposurePct}% (Regime)
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-1 font-mono text-xs tabular-nums">
            <span
              className={
                riskMetrics.portfolioHeatPct >= 6
                  ? "text-[#991b1b] font-bold"
                  : "text-[#4a463e]"
              }
            >
              Heat (Risiko SL): {formatNumber(riskMetrics.portfolioHeatPct, 2)}%
            </span>
            <span
              className={
                stats.totalRealizedInIdr > 0
                  ? "text-[#157347] font-bold"
                  : stats.totalRealizedInIdr < 0
                  ? "text-[#b91c1c] font-bold"
                  : "text-[#5c584e]"
              }
            >
              Realized: {formatSignedPrice(stats.totalRealizedInIdr, "IDR")}
            </span>
          </div>
        </div>
      </div>

      {/* Equity Curve Chart (shown once there is at least 1 closed trade) */}
      {wallet.closedTrades.length > 0 && (
        <EquityCurveChart
          closedTrades={wallet.closedTrades}
          initialEquityIdr={initialEquityIdr}
          currentEquityIdr={stats.totalEquityInIdr}
          usdIdrRate={safeRate}
        />
      )}

      {/* Section 1: Open Positions */}
      <OpenPositionsSection
        positions={wallet.positions}
        livePrices={livePrices}
        liveSignals={liveSignals}
        onClosePosition={onClosePosition}
        onPartialClosePosition={onPartialClosePosition}
        onUpdatePositionLevels={onUpdatePositionLevels}
        onSelectAsset={onSelectAsset}
      />

      {/* Section 2: Trading Journal (Closed Trades) */}
      <TradeJournalSection closedTrades={wallet.closedTrades} />
    </div>
  );
}
