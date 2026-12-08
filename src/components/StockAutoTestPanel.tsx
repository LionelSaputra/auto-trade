"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Settings,
  ShieldAlert,
  Square,
  XCircle,
} from "lucide-react";
import EquityCurveChart from "@/components/EquityCurveChart";
import { formatDateTimeId, formatPct, formatPrice } from "@/lib/format";
import { exportJournalCsv } from "@/lib/storage";
import type {
  StockBotConfig,
  StockBotScanOutcome,
  StockBotSnapshot,
} from "@/lib/stockBot/types";

interface StockAutoTestPanelProps {
  onOpenSettings: () => void;
  onInspectSymbol?: (symbol: string) => void;
}

type LedgerSubTab = "positions" | "scan_log" | "journal";

const OUTCOME_STYLE: Record<
  StockBotScanOutcome,
  { label: string; className: string }
> = {
  BOUGHT: {
    label: "BELI",
    className: "border-[#157347] bg-[#e9f5ef] text-[#157347]",
  },
  CLOSED_AVOID: {
    label: "EXIT WASPADA",
    className: "border-[#b91c1c] bg-[#fcecec] text-[#b91c1c]",
  },
  SKIPPED_SIGNAL: {
    label: "BUKAN BUY",
    className: "border-[#cfc5b0] bg-[#f6f3eb] text-[#5c584e]",
  },
  SKIPPED_AI_DISAGREE: {
    label: "AI TOLAK",
    className: "border-[#b45309] bg-[#fdf3e7] text-[#9a5b13]",
  },
  SKIPPED_AI_ERROR: {
    label: "AI ERROR",
    className: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
  },
  SKIPPED_GATE: {
    label: "DITOLAK GATE",
    className: "border-[#b45309] bg-[#fdf3e7] text-[#9a5b13]",
  },
  SKIPPED_CIRCUIT_BREAKER: {
    label: "CIRCUIT BREAKER",
    className: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
  },
  SKIPPED_MAX_POSITIONS: {
    label: "SLOT PENUH",
    className: "border-[#cfc5b0] bg-[#ebe5d6] text-[#5c584e]",
  },
  SKIPPED_OWNED: {
    label: "SUDAH PUNYA",
    className: "border-[#cfc5b0] bg-[#f6f3eb] text-[#5c584e]",
  },
  SKIPPED_LOT_SIZE: {
    label: "LOT < 1",
    className: "border-[#b45309] bg-[#fdf3e7] text-[#9a5b13]",
  },
  ERROR: {
    label: "ERROR",
    className: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
  },
};

function formatRemainingTime(endsAt: string | null): string {
  if (!endsAt) return "-";
  const diffMs = Date.parse(endsAt) - Date.now();
  if (!Number.isFinite(diffMs)) return "-";
  if (diffMs <= 0) return "Menunggu likuidasi akhir";
  const totalHours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return days > 0 ? `${days}h ${hours}j tersisa` : `${hours}j tersisa`;
}

export default function StockAutoTestPanel({
  onOpenSettings,
  onInspectSymbol,
}: StockAutoTestPanelProps) {
  const [snapshot, setSnapshot] = useState<StockBotSnapshot | null>(null);
  const [workerError, setWorkerError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const [subTab, setSubTab] = useState<LedgerSubTab>("positions");

  const [draftConfig, setDraftConfig] = useState<StockBotConfig | null>(null);
  const [configDirty, setConfigDirty] = useState<boolean>(false);
  const configDirtyRef = useRef<boolean>(false);
  configDirtyRef.current = configDirty;

  const loadStatus = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch("/api/stock-bot/status", { cache: "no-store" });
      const data = (await res.json()) as {
        workerOnline?: boolean;
        snapshot?: StockBotSnapshot;
        workerError?: string;
      };
      if (data.snapshot) {
        setSnapshot(data.snapshot);
        setDraftConfig((prev) =>
          prev === null || !configDirtyRef.current
            ? data.snapshot!.config
            : prev
        );
      }
      setWorkerError(data.workerOnline ? null : (data.workerError ?? null));
    } catch (err) {
      setWorkerError(
        err instanceof Error ? err.message : "Gagal memuat status Auto-Test IDX."
      );
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  useEffect(() => {
    const isRunning = snapshot?.run.status === "RUNNING";
    const intervalMs = isRunning ? 15_000 : 30_000;
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loadStatus(true);
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [snapshot?.run.status, loadStatus]);

  const sendControl = useCallback(
    async (
      action: string,
      payload: Record<string, unknown>,
      successText: string
    ) => {
      setBusyAction(action);
      setNotice(null);
      try {
        const res = await fetch("/api/stock-bot/control", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...payload }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          error?: string;
          snapshot?: StockBotSnapshot;
        };
        if (!res.ok || data.ok === false) {
          setNotice({
            kind: "error",
            text: data.error ?? `Permintaan ${action} gagal (HTTP ${res.status}).`,
          });
          return false;
        }
        if (data.snapshot) {
          setSnapshot(data.snapshot);
          if (action === "update_config" || action === "start" || action === "reset") {
            setDraftConfig(data.snapshot.config);
            setConfigDirty(false);
          }
        } else {
          await loadStatus(true);
        }
        setNotice({ kind: "ok", text: successText });
        return true;
      } catch (err) {
        setNotice({
          kind: "error",
          text:
            err instanceof Error
              ? err.message
              : `Gagal menghubungi server untuk ${action}.`,
        });
        return false;
      } finally {
        setBusyAction(null);
      }
    },
    [loadStatus]
  );

  const handleSaveConfig = async () => {
    if (!draftConfig) return;
    await sendControl(
      "update_config",
      { config: draftConfig },
      "Konfigurasi Auto-Test IDX disimpan."
    );
  };

  const handleStart = async () => {
    if (
      snapshot &&
      (snapshot.positions.length > 0 || snapshot.closedTrades.length > 0)
    ) {
      if (
        !window.confirm(
          "Memulai uji baru akan menghapus riwayat sesi sebelumnya. Lanjutkan?"
        )
      ) {
        return;
      }
    }
    const cfgPayload = draftConfig ? { config: draftConfig } : {};
    await sendControl(
      "start",
      cfgPayload,
      "Auto-Test IDX dimulai. Worker akan memantau BEI otomatis sesuai jadwal."
    );
  };

  const handleStop = async () => {
    await sendControl(
      "stop",
      {},
      "Auto-Test IDX dihentikan. Posisi terbuka tetap tersimpan sampai Anda tutup."
    );
  };

  const handleScanNow = async () => {
    await sendControl(
      "scan_now",
      {},
      "Scan manual 18 saham IDX Blue-Chip selesai."
    );
  };

  const handleCloseAll = async () => {
    if (!window.confirm("Tutup semua posisi terbuka Auto-Test IDX sekarang?")) {
      return;
    }
    await sendControl(
      "close_all",
      {},
      "Semua posisi terbuka Auto-Test IDX telah ditutup."
    );
  };

  const handleClosePosition = async (positionId: string, symbol: string) => {
    await sendControl(
      "close_position",
      { positionId },
      `Posisi ${symbol} berhasil ditutup.`
    );
  };

  const handleReset = async () => {
    if (
      !window.confirm(
        "Reset seluruh riwayat uji, posisi, dan jurnal Auto-Test IDX ke awal?"
      )
    ) {
      return;
    }
    await sendControl("reset", {}, "Data Auto-Test IDX direset ke IDLE.");
  };

  const handleExportCsv = () => {
    if (!snapshot || snapshot.closedTrades.length === 0) return;
    const csv = exportJournalCsv(snapshot.closedTrades);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `litrade-idx-autotest-${snapshot.run.id ?? "journal"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const updateDraft = <K extends keyof StockBotConfig>(
    key: K,
    value: StockBotConfig[K]
  ) => {
    setDraftConfig((prev) => (prev ? { ...prev, [key]: value } : prev));
    setConfigDirty(true);
  };

  if (loading && !snapshot) {
    return (
      <div className="sheet-ledger rounded-sm p-6 text-xs text-[#5c584e]">
        Memuat buku besar Auto-Test IDX...
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="sheet-ledger rounded-sm border-[#b91c1c]/45 bg-[#fcecec] p-6 text-xs text-[#7f1d1d]">
        {workerError ?? "Snapshot Auto-Test IDX tidak tersedia."}
      </div>
    );
  }

  const { run, summary, marketClock, positions, closedTrades, scanEvents } =
    snapshot;
  const isRunning = run.status === "RUNNING";
  const cfg = draftConfig ?? snapshot.config;
  const cb = summary.circuitBreaker;

  return (
    <div className="space-y-4">
      {/* Masthead & Control Bar */}
      <section className="sheet-ledger rounded-sm overflow-hidden">
        <div className="bg-[#12231e] text-[#f6f3eb] px-4 py-3 flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#b45309]">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-extrabold tracking-tight uppercase">
                Auto-Test IDX — Paper Bot Blue-Chip
              </h2>
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-bold font-mono uppercase ${
                  snapshot.workerOnline
                    ? "border-[#157347] bg-[#157347]/25 text-[#a7f3d0]"
                    : "border-[#b91c1c] bg-[#b91c1c]/25 text-[#fecaca]"
                }`}
              >
                <Activity className="h-3 w-3" />
                {snapshot.workerOnline
                  ? `Worker Online (PID ${snapshot.workerPid ?? "-"})`
                  : "Worker Offline"}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-bold font-mono uppercase ${
                  marketClock.isMarketOpen
                    ? "border-[#157347] bg-[#157347]/25 text-[#a7f3d0]"
                    : "border-[#4b6f63] bg-[#1f3b32] text-[#d6d0c0]"
                }`}
              >
                <Clock className="h-3 w-3" />
                {marketClock.sessionLabel} · {marketClock.wibTimeStr}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-bold font-mono uppercase ${
                  run.status === "RUNNING"
                    ? "border-[#d97706] bg-[#b45309]/30 text-[#fde68a]"
                    : run.status === "COMPLETED"
                      ? "border-[#157347] bg-[#157347]/25 text-[#a7f3d0]"
                      : "border-[#4b6f63] bg-[#1f3b32] text-[#c7c0ae]"
                }`}
              >
                {run.status}
                {run.status === "RUNNING" && run.endsAt
                  ? ` · ${formatRemainingTime(run.endsAt)}`
                  : ""}
              </span>
            </div>
            <p className="text-[11px] text-[#c7c0ae]">
              Simulasi otomatis 18 saham IDX Blue-Chip (LQ45) terpisah dari
              Paper Portfolio manual · Scan harian 09:15 &amp; 15:30 WIB ·
              Monitor SL/TP tiap {snapshot.config.monitorIntervalMin} mnt · Fee
              BEI 0.15% beli / 0.25% jual.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!isRunning ? (
              <button
                type="button"
                disabled={!snapshot.workerOnline || busyAction !== null}
                onClick={() => void handleStart()}
                className="inline-flex items-center gap-1.5 rounded border border-[#157347] bg-[#157347] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#115e3a] disabled:opacity-45 cursor-pointer"
              >
                <Play className="h-3.5 w-3.5" />
                {busyAction === "start" ? "Memulai..." : "Mulai Uji"}
              </button>
            ) : (
              <button
                type="button"
                disabled={!snapshot.workerOnline || busyAction !== null}
                onClick={() => void handleStop()}
                className="inline-flex items-center gap-1.5 rounded border border-[#b91c1c] bg-[#991b1b] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#7f1d1d] disabled:opacity-45 cursor-pointer"
              >
                <Square className="h-3.5 w-3.5" />
                {busyAction === "stop" ? "Menghentikan..." : "Stop Uji"}
              </button>
            )}

            <button
              type="button"
              disabled={
                !snapshot.workerOnline || !isRunning || busyAction !== null
              }
              onClick={() => void handleScanNow()}
              className="inline-flex items-center gap-1.5 rounded border border-[#d97706] bg-[#1f3b32] px-3 py-1.5 text-xs font-bold text-[#fde68a] hover:bg-[#294d42] disabled:opacity-45 cursor-pointer"
              title="Jalankan scan 18 saham IDX sekarang juga tanpa menunggu slot 09:15 / 15:30 WIB"
            >
              <ScanSearch className="h-3.5 w-3.5" />
              {busyAction === "scan_now" ? "Memindai..." : "Scan Sekarang"}
            </button>

            {positions.length > 0 && (
              <button
                type="button"
                disabled={!snapshot.workerOnline || busyAction !== null}
                onClick={() => void handleCloseAll()}
                className="inline-flex items-center gap-1.5 rounded border border-[#b91c1c]/80 bg-[#2b1515] px-2.5 py-1.5 text-xs font-semibold text-[#fecaca] hover:bg-[#3f1c1c] disabled:opacity-45 cursor-pointer"
              >
                <XCircle className="h-3.5 w-3.5" />
                Tutup Semua
              </button>
            )}

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleReset()}
              className="inline-flex items-center gap-1 rounded border border-[#2b473e] bg-[#12231e] px-2.5 py-1.5 text-xs font-semibold text-[#c7c0ae] hover:text-white disabled:opacity-45 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void loadStatus(false)}
              className="inline-flex items-center gap-1 rounded border border-[#2b473e] bg-[#12231e] px-2.5 py-1.5 text-xs font-semibold text-[#c7c0ae] hover:text-white disabled:opacity-45 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              Refresh
            </button>

            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1 rounded border border-[#2b473e] bg-[#12231e] px-2.5 py-1.5 text-xs font-semibold text-[#c7c0ae] hover:text-white cursor-pointer"
              title="Atur AI Analis & Notifikasi Telegram/Discord"
            >
              <Settings className="h-3.5 w-3.5" />
              Pengaturan
            </button>
          </div>
        </div>

        {/* Banners (Offline / Circuit Breaker / Notice / Worker Error) */}
        {!snapshot.workerOnline && (
          <div className="border-b border-[#e6dfd0] bg-[#fdf3e7] px-4 py-2.5 text-xs text-[#7c2d12] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0" />
              <span>
                <strong>Stock Worker offline.</strong> Jalankan{" "}
                <code className="font-mono font-bold bg-[#ebe5d6] px-1.5 py-0.5 rounded">
                  npm run dev:dex
                </code>{" "}
                atau{" "}
                <code className="font-mono font-bold bg-[#ebe5d6] px-1.5 py-0.5 rounded">
                  npm run dev:stock
                </code>{" "}
                (atau{" "}
                <code className="font-mono font-bold bg-[#ebe5d6] px-1.5 py-0.5 rounded">
                  npm run stock:worker
                </code>
                ) agar bot berjalan di latar belakang.
              </span>
            </div>
          </div>
        )}

        {cb.state !== "CLEAR" && (
          <div className="border-b border-[#e6dfd0] bg-[#fcecec] px-4 py-2 text-xs text-[#991b1b] flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>
              <strong>Circuit Breaker {cb.state}:</strong> {cb.reason} (Posisi
              terbuka tetap dipantau SL/TP.)
            </span>
          </div>
        )}

        {(notice || run.lastError) && (
          <div
            className={`border-b border-[#e6dfd0] px-4 py-2 text-xs flex items-center justify-between gap-2 ${
              notice?.kind === "ok" && !run.lastError
                ? "bg-[#e9f5ef] text-[#157347]"
                : "bg-[#fcecec] text-[#991b1b]"
            }`}
          >
            <div className="flex items-center gap-2">
              {notice?.kind === "ok" && !run.lastError ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{notice?.text ?? run.lastError}</span>
            </div>
            {notice && (
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="text-[11px] font-bold underline cursor-pointer"
              >
                Tutup
              </button>
            )}
          </div>
        )}

        {/* Inline Config Strip */}
        <div className="bg-[#f6f3eb] px-4 py-3 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 items-end text-xs">
          <label className="space-y-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              Modal Awal (IDR)
            </span>
            <input
              type="number"
              min={5_000_000}
              step={5_000_000}
              disabled={isRunning}
              value={cfg.initialCashIdr}
              onChange={(e) =>
                updateDraft("initialCashIdr", Number(e.target.value) || 0)
              }
              className="w-full rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-xs font-mono tabular-nums text-[#14221c] disabled:bg-[#ebe5d6]"
            />
          </label>

          <label className="space-y-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              Risiko/Trade (%)
            </span>
            <input
              type="number"
              min={0.25}
              max={2}
              step={0.25}
              value={cfg.riskPct}
              onChange={(e) =>
                updateDraft("riskPct", Number(e.target.value) || 1)
              }
              className="w-full rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-xs font-mono tabular-nums text-[#14221c]"
            />
          </label>

          <label className="space-y-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              Maks Posisi
            </span>
            <input
              type="number"
              min={1}
              max={8}
              step={1}
              value={cfg.maxPositions}
              onChange={(e) =>
                updateDraft("maxPositions", Number(e.target.value) || 4)
              }
              className="w-full rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-xs font-mono tabular-nums text-[#14221c]"
            />
          </label>

          <label className="space-y-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              Durasi (Hari)
            </span>
            <input
              type="number"
              min={1}
              max={30}
              step={1}
              disabled={isRunning}
              value={cfg.durationDays}
              onChange={(e) =>
                updateDraft("durationDays", Number(e.target.value) || 7)
              }
              className="w-full rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-xs font-mono tabular-nums text-[#14221c] disabled:bg-[#ebe5d6]"
            />
          </label>

          <label className="space-y-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              Mode Regime
            </span>
            <select
              value={cfg.regimeMode}
              onChange={(e) =>
                updateDraft(
                  "regimeMode",
                  e.target.value === "strict" ? "strict" : "adaptive"
                )
              }
              className="w-full rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-xs font-semibold text-[#14221c]"
            >
              <option value="adaptive">Adaptif Pro</option>
              <option value="strict">Ketat (Strict)</option>
            </select>
          </label>

          <label className="space-y-1">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              Monitor (Mnt)
            </span>
            <input
              type="number"
              min={5}
              max={30}
              step={5}
              value={cfg.monitorIntervalMin}
              onChange={(e) =>
                updateDraft("monitorIntervalMin", Number(e.target.value) || 10)
              }
              className="w-full rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 text-xs font-mono tabular-nums text-[#14221c]"
            />
          </label>

          <label className="flex items-center gap-2 rounded border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-1.5 cursor-pointer h-[30px]">
            <input
              type="checkbox"
              checked={cfg.requireAiAgreement}
              onChange={(e) =>
                updateDraft("requireAiAgreement", e.target.checked)
              }
              className="accent-[#12231e]"
            />
            <span className="text-[11px] font-bold text-[#14221c]">
              Wajib AI Sepakat
            </span>
          </label>

          <button
            type="button"
            disabled={!configDirty || busyAction !== null}
            onClick={() => void handleSaveConfig()}
            className="h-[30px] rounded border border-[#12231e] bg-[#12231e] px-3 text-xs font-bold text-[#f6f3eb] hover:bg-[#1f3b32] disabled:opacity-40 cursor-pointer"
          >
            {busyAction === "update_config" ? "Menyimpan..." : "Simpan Config"}
          </button>
        </div>
      </section>

      {/* 6-Column KPI Ledger */}
      <section className="sheet-ledger rounded-sm grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 divide-y md:divide-y-0 md:divide-x divide-[#e6dfd0]">
        <div className="p-3.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
            Ekuitas Total
          </div>
          <div className="text-base font-extrabold font-mono tabular-nums text-[#14221c]">
            {formatPrice(summary.totalEquityIdr, "IDR")}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            Kas {formatPrice(summary.cashIdr, "IDR")}
          </div>
        </div>

        <div className="p-3.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
            Return Total
          </div>
          <div
            className={`text-base font-extrabold font-mono tabular-nums ${
              summary.totalReturnPct >= 0 ? "text-[#157347]" : "text-[#b91c1c]"
            }`}
          >
            {formatPct(summary.totalReturnPct)}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            {summary.totalReturnIdr >= 0 ? "+" : ""}
            {formatPrice(summary.totalReturnIdr, "IDR")}
          </div>
        </div>

        <div className="p-3.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
            vs IHSG (^JKSE)
          </div>
          <div
            className={`text-base font-extrabold font-mono tabular-nums ${
              summary.alphaPct === null
                ? "text-[#5c584e]"
                : summary.alphaPct >= 0
                  ? "text-[#157347]"
                  : "text-[#b91c1c]"
            }`}
          >
            {summary.alphaPct === null
              ? "—"
              : `Alpha ${formatPct(summary.alphaPct)}`}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            IHSG:{" "}
            {summary.benchmarkReturnPct === null
              ? "N/A"
              : formatPct(summary.benchmarkReturnPct)}
          </div>
        </div>

        <div className="p-3.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
            Win Rate &amp; PF
          </div>
          <div className="text-base font-extrabold font-mono tabular-nums text-[#14221c]">
            {summary.digest.totalTrades > 0
              ? `${summary.digest.winRatePct.toFixed(1)}%`
              : "—"}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            {summary.digest.wins}W/{summary.digest.losses}L · PF{" "}
            {summary.digest.profitFactor.toFixed(2)}
          </div>
        </div>

        <div className="p-3.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
            Max DD &amp; Heat
          </div>
          <div className="text-base font-extrabold font-mono tabular-nums text-[#14221c]">
            -{summary.maxDrawdownPct.toFixed(2)}%
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            Exp {summary.activeExposurePct.toFixed(1)}% · Heat{" "}
            {summary.portfolioHeatPct.toFixed(1)}%
          </div>
        </div>

        <div className="p-3.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
            Fee BEI &amp; Regime
          </div>
          <div className="text-base font-extrabold font-mono tabular-nums text-[#14221c]">
            {formatPrice(summary.totalFeesIdr, "IDR")}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            {run.lastRegimeZone
              ? `${run.lastRegimeZone} (${run.lastRegimeScore ?? "-"})`
              : "Belum scan"}
          </div>
        </div>
      </section>

      {/* Equity Curve */}
      <section className="sheet-ledger rounded-sm p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 rule-double-bottom">
          <div>
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#14221c]">
              Kurva Ekuitas Uji Otomatis IDX
            </h3>
            <p className="text-[11px] text-[#5c584e]">
              {run.startedAt
                ? `Mulai ${formatDateTimeId(run.startedAt)} · Target selesai ${run.endsAt ? formatDateTimeId(run.endsAt) : "-"}`
                : "Belum ada sesi uji berjalan."}
            </p>
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#5c584e]">
            Scan terakhir:{" "}
            {run.lastScanAt ? formatDateTimeId(run.lastScanAt) : "—"} · Monitor:{" "}
            {run.lastMonitorAt ? formatDateTimeId(run.lastMonitorAt) : "—"}
          </div>
        </div>
        <EquityCurveChart
          closedTrades={closedTrades}
          initialEquityIdr={run.initialCashIdr}
          currentEquityIdr={summary.totalEquityIdr}
          usdIdrRate={1}
        />
      </section>

      {/* Operational Ledger Tabs */}
      <section className="sheet-ledger rounded-sm overflow-hidden">
        <div className="bg-[#f3ebd9] border-b border-[#cfc5b0] px-4 py-2 flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1">
            {(
              [
                {
                  id: "positions",
                  label: "Posisi Terbuka",
                  count: positions.length,
                },
                {
                  id: "scan_log",
                  label: "Log Keputusan Scan",
                  count: scanEvents.length,
                },
                {
                  id: "journal",
                  label: "Jurnal Selesai",
                  count: closedTrades.length,
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-bold transition cursor-pointer ${
                  subTab === tab.id
                    ? "bg-[#12231e] text-[#fde68a] border border-[#b45309]"
                    : "text-[#14221c] hover:bg-[#ebe5d6] border border-transparent"
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono tabular-nums text-[10px] opacity-85">
                  ({tab.count})
                </span>
              </button>
            ))}
          </div>

          {subTab === "journal" && closedTrades.length > 0 && (
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-1 text-xs font-bold text-[#14221c] hover:bg-[#ebe5d6] cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" />
              Ekspor CSV
            </button>
          )}
        </div>

        {/* Sub-tab 1: Open Positions */}
        {subTab === "positions" && (
          <div className="overflow-x-auto">
            {positions.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#5c584e]">
                Tidak ada posisi terbuka saat ini. Saat sesi uji aktif, bot akan
                membeli emiten IDX Blue-Chip yang lulus Quant BUY + AI Sepakat +
                Pre-Trade Gate.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#f6f3eb] border-b border-[#cfc5b0] text-[10px] uppercase tracking-wider text-[#5c584e]">
                    <th className="py-2 px-3">Emiten</th>
                    <th className="py-2 px-3 text-right">Lot / Lbr</th>
                    <th className="py-2 px-3 text-right">Entry</th>
                    <th className="py-2 px-3 text-right">Harga Kini</th>
                    <th className="py-2 px-3 text-right">SL / Target</th>
                    <th className="py-2 px-3 text-right">Unrealized P&amp;L</th>
                    <th className="py-2 px-3">Quant &amp; AI</th>
                    <th className="py-2 px-3 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e6dfd0]">
                  {positions.map((pos) => (
                    <tr key={pos.id} className="hover:bg-[#f6f3eb]/70">
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-[#14221c] flex items-center gap-1.5">
                          {onInspectSymbol ? (
                            <button
                              type="button"
                              onClick={() => onInspectSymbol(pos.symbol)}
                              className="underline decoration-[#b45309] hover:text-[#b45309] cursor-pointer"
                            >
                              {pos.symbol}
                            </button>
                          ) : (
                            <span>{pos.symbol}</span>
                          )}
                          <span className="text-[10px] font-mono text-[#5c584e]">
                            {pos.regimeAtEntry}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#5c584e] max-w-[260px] truncate">
                          {pos.thesis}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        <div className="font-bold">{pos.lots ?? 0} lot</div>
                        <div className="text-[10px] text-[#5c584e]">
                          {pos.quantity.toLocaleString("id-ID")} lbr
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        {formatPrice(pos.entryPrice, "IDR")}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-bold">
                        {formatPrice(pos.currentPrice, "IDR")}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[11px]">
                        <div className="text-[#b91c1c]">
                          SL {formatPrice(pos.stopLoss, "IDR")}
                        </div>
                        <div className="text-[#157347]">
                          TP {formatPrice(pos.target, "IDR")}
                        </div>
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono tabular-nums font-bold ${
                          pos.unrealizedPnl >= 0
                            ? "text-[#157347]"
                            : "text-[#b91c1c]"
                        }`}
                      >
                        <div>
                          {pos.unrealizedPnl >= 0 ? "+" : ""}
                          {formatPrice(pos.unrealizedPnl, "IDR")}
                        </div>
                        <div className="text-[10px]">
                          {formatPct(pos.unrealizedPnlPct)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-[11px] font-mono">
                        <div>Q: {pos.quantScore ?? "-"}/100</div>
                        <div className="text-[#157347]">
                          AI: {pos.aiVerdict ?? "OFF"}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          disabled={
                            !snapshot.workerOnline || busyAction !== null
                          }
                          onClick={() =>
                            void handleClosePosition(pos.id, pos.symbol)
                          }
                          className="rounded border border-[#b91c1c] bg-[#fcecec] px-2 py-1 text-[11px] font-bold text-[#991b1b] hover:bg-[#f8d7d7] disabled:opacity-45 cursor-pointer"
                        >
                          Tutup
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* Sub-tab 2: Scan Decision Log */}
        {subTab === "scan_log" && (
          <div className="overflow-x-auto max-h-[460px] overflow-y-auto">
            {scanEvents.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#5c584e]">
                Belum ada log scan. Mulai uji lalu klik{" "}
                <strong>Scan Sekarang</strong> atau tunggu jadwal 09:15 / 15:30
                WIB.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-[#f6f3eb]">
                  <tr className="border-b border-[#cfc5b0] text-[10px] uppercase tracking-wider text-[#5c584e]">
                    <th className="py-2 px-3">Waktu</th>
                    <th className="py-2 px-3">Emiten</th>
                    <th className="py-2 px-3 text-right">Harga</th>
                    <th className="py-2 px-3">Quant</th>
                    <th className="py-2 px-3">AI</th>
                    <th className="py-2 px-3">Keputusan</th>
                    <th className="py-2 px-3">Alasan</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e6dfd0]">
                  {scanEvents.map((evt) => {
                    const style = OUTCOME_STYLE[evt.outcome] ?? {
                      label: evt.outcome,
                      className: "border-[#cfc5b0] bg-[#f6f3eb] text-[#5c584e]",
                    };
                    return (
                      <tr key={evt.id} className="hover:bg-[#f6f3eb]/70">
                        <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px] text-[#5c584e]">
                          <div>{formatDateTimeId(evt.ts)}</div>
                          <div className="text-[10px] opacity-80">
                            {evt.slotKey}
                          </div>
                        </td>
                        <td className="py-2 px-3 font-bold text-[#14221c] whitespace-nowrap">
                          {evt.symbol}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                          {evt.price > 0 ? formatPrice(evt.price, "IDR") : "—"}
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px] whitespace-nowrap">
                          {evt.quantSignal
                            ? `${evt.quantSignal} (${evt.quantScore ?? "-"})`
                            : "—"}
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px] whitespace-nowrap">
                          {evt.aiVerdict
                            ? `${evt.aiVerdict}${evt.aiAgrees ? " ✓" : " ✗"}`
                            : "—"}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold font-mono ${style.className}`}
                          >
                            {style.label}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-[11px] text-[#5c584e] max-w-[420px]">
                          {evt.reason}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* Sub-tab 3: Closed Trades Journal */}
        {subTab === "journal" && (
          <div className="overflow-x-auto">
            {closedTrades.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#5c584e]">
                Belum ada transaksi selesai pada sesi uji ini.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#f6f3eb] border-b border-[#cfc5b0] text-[10px] uppercase tracking-wider text-[#5c584e]">
                    <th className="py-2 px-3">Emiten</th>
                    <th className="py-2 px-3 text-right">Lot</th>
                    <th className="py-2 px-3 text-right">Entry → Exit</th>
                    <th className="py-2 px-3">Alasan Exit</th>
                    <th className="py-2 px-3 text-right">Net P&amp;L</th>
                    <th className="py-2 px-3 text-right">MAE / MFE</th>
                    <th className="py-2 px-3 text-right">Fee BEI</th>
                    <th className="py-2 px-3">Tutup</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e6dfd0]">
                  {closedTrades.map((tr) => (
                    <tr key={tr.id} className="hover:bg-[#f6f3eb]/70">
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-[#14221c]">
                          {tr.symbol}
                        </div>
                        <div className="text-[10px] text-[#5c584e]">
                          {tr.setupLabel ?? "Short-Term"}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        {tr.lots ?? 0}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {formatPrice(tr.entryPrice, "IDR")} →{" "}
                        {formatPrice(tr.exitPrice, "IDR")}
                      </td>
                      <td className="py-2.5 px-3 text-[11px] font-semibold text-[#14221c]">
                        {tr.exitReason}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono tabular-nums font-bold ${
                          tr.realizedPnl >= 0
                            ? "text-[#157347]"
                            : "text-[#b91c1c]"
                        }`}
                      >
                        <div>
                          {tr.realizedPnl >= 0 ? "+" : ""}
                          {formatPrice(tr.realizedPnl, "IDR")}
                        </div>
                        <div className="text-[10px]">
                          {formatPct(tr.realizedPnlPct)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[11px]">
                        <span className="text-[#b91c1c]">
                          {typeof tr.maePct === "number"
                            ? `${tr.maePct.toFixed(1)}%`
                            : "-"}
                        </span>{" "}
                        /{" "}
                        <span className="text-[#157347]">
                          {typeof tr.mfePct === "number"
                            ? `+${tr.mfePct.toFixed(1)}%`
                            : "-"}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[11px] text-[#5c584e]">
                        {formatPrice(tr.totalFees ?? 0, "IDR")}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap font-mono text-[11px] text-[#5c584e]">
                        {formatDateTimeId(tr.closedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
