"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  BrainCircuit,
  Briefcase,
  ExternalLink,
  Loader2,
  type LucideIcon,
  Play,
  Radio,
  RefreshCw,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Wallet,
  X,
} from "lucide-react";
import { formatDateTimeId, formatNumber } from "@/lib/format";
import type { DexDashboardSnapshot, DexMode } from "@/lib/dex/types";
import DexConfigTab from "./DexConfigTab";
import DexLearningTab from "./DexLearningTab";
import DexLiveFeedTab from "./DexLiveFeedTab";
import DexPositionsTab from "./DexPositionsTab";
import {
  DEX_BTN,
  DEX_MODE_LABELS,
  DEX_WORKER_OFFLINE_HINT,
  type DexActionResponse,
  type DexControlAction,
  type DexLearningAction,
  type DexSubTabProps,
  fetchDexStatus,
  formatSignedSol,
  formatSol,
  parseDexSseMessage,
  pnlTextClass,
  postDexControl,
  postDexLearning,
  shortAddress,
  solscanUrl,
  WORKER_REQUIRED_TITLE,
} from "./dexClient";

type SubTab = "feed" | "positions" | "config" | "learning";
type NoticeTone = "ok" | "warn" | "error";

const SUB_TABS: { id: SubTab; label: string; icon: LucideIcon }[] = [
  { id: "feed", label: "Live Feed & Approve", icon: Radio },
  { id: "positions", label: "Posisi & Jurnal", icon: Briefcase },
  { id: "config", label: "Konfigurasi", icon: SlidersHorizontal },
  { id: "learning", label: "AI Self-Learning", icon: BrainCircuit },
];

const NOTICE_CLASSES: Record<NoticeTone, string> = {
  ok: "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]",
  warn: "border-[#9a5b13]/45 bg-[#fdf5e6] text-[#854d0e]",
  error: "border-[#b91c1c]/45 bg-[#fcecec] text-[#991b1b]",
};

const MAX_SCAN_EVENTS = 100;
const MAX_CLOSED_TRADES = 200;
const HANDLED_UNTRACKED_KEY = "litrade.dex.handledUntrackedBuys";

/** Approval ids the user marked as handled in the untracked-buy banner (empty when storage is unavailable). */
function readHandledUntrackedIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(HANDLED_UNTRACKED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export default function DexBotPanel({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [snapshot, setSnapshot] = useState<DexDashboardSnapshot | null>(null);
  const [workerOnline, setWorkerOnline] = useState(false);
  const [workerError, setWorkerError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<{ tone: NoticeTone; text: string } | null>(null);
  const [subTab, setSubTab] = useState<SubTab>("feed");
  const [confirmLive, setConfirmLive] = useState(false);
  const [liveAck, setLiveAck] = useState(false);
  // Safe without an effect: the banner renders only after the client-side status fetch, never during hydration.
  const [handledUntrackedIds, setHandledUntrackedIds] = useState<string[]>(readHandledUntrackedIds);

  function markUntrackedHandled(id: string) {
    const next = [...new Set([...handledUntrackedIds, id])].slice(-50);
    setHandledUntrackedIds(next);
    try {
      window.localStorage.setItem(HANDLED_UNTRACKED_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable: the entry stays hidden for this page session only.
    }
  }

  const loadStatus = useCallback(async () => {
    try {
      const data = await fetchDexStatus();
      setSnapshot({ ...data.snapshot, walletStatus: data.walletStatus ?? data.snapshot.walletStatus });
      setWorkerOnline(data.workerOnline);
      setWorkerError(data.workerError ?? null);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Gagal memuat status DEX Bot.");
    }
  }, []);

  // Live updates: the worker pushes full snapshots after every state change plus incremental events.
  useEffect(() => {
    void loadStatus();
    const es = new EventSource("/api/dex/stream");
    es.onmessage = (ev) => {
      const msg = parseDexSseMessage(ev.data);
      if (!msg) return;
      switch (msg.type) {
        case "snapshot":
          setSnapshot(msg.payload);
          setWorkerOnline(true);
          setWorkerError(null);
          return;
        case "heartbeat": {
          const beat = msg.payload;
          setWorkerOnline(true);
          setSnapshot((s) => s && { ...s, ...beat });
          return;
        }
        case "scan_event": {
          const ev2 = msg.payload;
          setSnapshot(
            (s) =>
              s && {
                ...s,
                recentScanEvents: [ev2, ...s.recentScanEvents.filter((e) => e.id !== ev2.id)].slice(
                  0,
                  MAX_SCAN_EVENTS
                ),
              }
          );
          return;
        }
        case "pending_approval": {
          const a = msg.payload;
          setSnapshot(
            (s) =>
              s && {
                ...s,
                pendingApprovals: [
                  ...(a.status === "PENDING" ? [a] : []),
                  ...s.pendingApprovals.filter((p) => p.id !== a.id),
                ],
              }
          );
          return;
        }
        case "positions_update": {
          const positions = msg.payload;
          setSnapshot((s) => s && { ...s, positions });
          return;
        }
        case "trade_closed": {
          const t = msg.payload;
          setSnapshot(
            (s) =>
              s && {
                ...s,
                closedTrades: [t, ...s.closedTrades.filter((x) => x.id !== t.id)].slice(0, MAX_CLOSED_TRADES),
              }
          );
          return;
        }
        case "alert": {
          const { level, title, message } = msg.payload;
          setNotice({ tone: level === "info" ? "ok" : level === "warning" ? "warn" : "error", text: `${title}: ${message}` });
          return;
        }
        case "worker_offline":
          setWorkerOnline(false);
          // Re-read the SQLite-backed offline snapshot (EventSource retries every 10s).
          void loadStatus();
          return;
      }
    };
    return () => es.close();
  }, [loadStatus]);

  const runAction = useCallback(
    async (
      call: () => Promise<DexActionResponse>,
      key: string
    ): Promise<DexActionResponse> => {
      setBusyKeys((s) => new Set(s).add(key));
      setNotice(null);
      try {
        const res = await call();
        if (res.snapshot) setSnapshot(res.snapshot);
        if (typeof res.workerOnline === "boolean") setWorkerOnline(res.workerOnline);
        if (!res.ok) setNotice({ tone: "error", text: res.error ?? "Aksi DEX Bot gagal." });
        return res;
      } finally {
        setBusyKeys((s) => {
          const next = new Set(s);
          next.delete(key);
          return next;
        });
      }
    },
    []
  );

  const runControl = useCallback(
    (action: DexControlAction, params?: Record<string, unknown>, key?: string) =>
      runAction(() => postDexControl(action, params), key ?? action),
    [runAction]
  );
  const runLearning = useCallback(
    (action: DexLearningAction, params?: Record<string, unknown>, key?: string) =>
      runAction(() => postDexLearning(action, params), key ?? action),
    [runAction]
  );
  const notify = useCallback((tone: NoticeTone, text: string) => setNotice({ tone, text }), []);

  if (!snapshot) {
    return (
      <section className="sheet-ledger rounded-sm p-8 text-center text-xs text-[#5c584e]">
        {loadError ? (
          <div className="space-y-3">
            <p className="font-semibold text-[#991b1b]">{loadError}</p>
            <button type="button" onClick={() => void loadStatus()} className={DEX_BTN.neutral}>
              <RefreshCw className="h-3.5 w-3.5" />
              Coba Lagi
            </button>
          </div>
        ) : (
          <span className="inline-flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-[#b45309]" />
            Memuat DEX Bot...
          </span>
        )}
      </section>
    );
  }

  const { config, modeStates, dailyPnl, walletStatus } = snapshot;
  // Global lock only for config-mutating controls; emergency/per-target buttons check their own key.
  const busy = busyKeys.size > 0;
  const tabProps: DexSubTabProps = { snapshot, workerOnline, busyKeys, runControl, runLearning, notify };
  const pendingCount = snapshot.pendingApprovals.length;
  // An older worker's snapshot has no untrackedLiveBuys field.
  const untrackedBuys = (snapshot.untrackedLiveBuys ?? []).filter((a) => !handledUntrackedIds.includes(a.id));

  const counts: Partial<Record<SubTab, number>> = {
    feed: pendingCount,
    positions: snapshot.positions.length,
  };

  async function confirmLiveMode() {
    const res = await runControl("set_mode", { mode: "live", acknowledgeRisk: true }, "set_mode");
    if (res.ok) setConfirmLive(false);
  }

  function selectMode(mode: DexMode) {
    if (mode === config.mode) return;
    if (mode === "live") {
      setLiveAck(false);
      setConfirmLive(true);
      return;
    }
    void runControl("set_mode", { mode: "paper" }, "set_mode");
  }

  return (
    <section className="space-y-4">
      {/* Status strip */}
      <div className="sheet-ledger rounded-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#b45309] bg-[#12231e] px-4 py-3 text-[#f6f3eb]">
          <div className="flex flex-wrap items-center gap-2.5">
            <Bot className="h-5 w-5 text-[#f5d08c]" />
            <h2 className="text-sm font-bold">DEX Bot Solana</h2>
            <span
              className={`intaglio-stamp rounded-sm px-2 py-0.5 text-[10px] ${
                workerOnline ? "text-[#6ee7b7]" : "text-[#fca5a5]"
              }`}
            >
              WORKER {workerOnline ? "ONLINE" : "OFFLINE"}
            </span>
            <span className="text-[11px] text-[#cfc5b0]">
              Scanner:{" "}
              <strong className={snapshot.scannerRunning ? "text-[#6ee7b7]" : "text-[#fde68a]"}>
                {snapshot.scannerRunning ? "BERJALAN" : "BERHENTI"}
              </strong>
              {" · "}Monitor TP/SL:{" "}
              <strong className={snapshot.positionMonitorActive ? "text-[#6ee7b7]" : "text-[#fca5a5]"}>
                {snapshot.positionMonitorActive ? "AKTIF" : "MATI"}
              </strong>
              {config.trigger.heliusWsEnabled && (
                <>
                  {" · "}Helius WS:{" "}
                  <strong className={snapshot.heliusWsConnected ? "text-[#6ee7b7]" : "text-[#fde68a]"}>
                    {snapshot.heliusWsConnected ? "TERHUBUNG" : "PUTUS"}
                  </strong>
                </>
              )}
              {snapshot.solUsdPrice !== null && <> · SOL ${formatNumber(snapshot.solUsdPrice, 2)}</>}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {snapshot.scannerRunning ? (
              <button
                type="button"
                onClick={() => void runControl("stop")}
                disabled={!workerOnline || busyKeys.has("stop")}
                title="Stop hanya menghentikan pencarian token baru. Monitor TP/SL posisi terbuka tetap aktif 24/7 selama DEX Worker berjalan."
                className={DEX_BTN.dangerSoft}
              >
                {busyKeys.has("stop") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                Stop Scanner
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void runControl("start")}
                disabled={!workerOnline || busyKeys.has("start")}
                title={
                  workerOnline
                    ? "Mulai mencari token baru. Monitor TP/SL posisi terbuka selalu aktif 24/7, terlepas dari tombol ini."
                    : WORKER_REQUIRED_TITLE
                }
                className={DEX_BTN.primary}
              >
                {busyKeys.has("start") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                Start Scanner
              </button>
            )}
            <button type="button" onClick={() => void loadStatus()} className={DEX_BTN.neutral}>
              <RefreshCw className="h-3.5 w-3.5" />
              Muat Ulang
            </button>
            <button type="button" onClick={onOpenSettings} className={DEX_BTN.neutral}>
              <Settings className="h-3.5 w-3.5" />
              API &amp; Wallet
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2 xl:grid-cols-4">
          {/* Mode switch */}
          <div className="sheet-tint rounded-sm p-3 space-y-2">
            <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">Mode Trading</div>
            <div className="grid grid-cols-2 gap-1.5">
              {(["paper", "live"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => selectMode(mode)}
                  disabled={busy || (!workerOnline && mode !== config.mode)}
                  title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
                  className={`rounded-sm border px-2 py-1.5 text-[11px] font-bold transition cursor-pointer disabled:cursor-not-allowed ${
                    config.mode === mode
                      ? mode === "live"
                        ? "border-[#b91c1c] bg-[#b91c1c] text-[#fffdf8]"
                        : "border-[#157347] bg-[#157347] text-[#fffdf8]"
                      : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309] disabled:opacity-50"
                  }`}
                >
                  {DEX_MODE_LABELS[mode]}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-[#4a463e]">
              {config.mode === "paper"
                ? "Simulasi dengan saldo virtual — tanpa transaksi on-chain."
                : config.liveAutoBuy
                  ? "LIVE Full-Auto AKTIF: bot membeli tanpa Approve manual."
                  : "LIVE Semi-Auto: setiap pembelian menunggu Approve Anda."}
            </p>
          </div>

          {/* Wallets */}
          <div className="sheet-tint rounded-sm p-3 space-y-1.5 text-[11px] text-[#4a463e]">
            <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              <Wallet className="h-3.5 w-3.5" /> Saldo
            </div>
            <div className="flex justify-between gap-2">
              <span>Paper (virtual)</span>
              <span className="font-mono tabular-nums font-bold text-[#14221c]">
                {formatSol(config.paperBalanceSol)}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span>Burner Live</span>
              {walletStatus.configured && walletStatus.publicKey ? (
                <a
                  href={solscanUrl("account", walletStatus.publicKey)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-[#9a5b13] hover:underline"
                >
                  {shortAddress(walletStatus.publicKey)}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <button type="button" onClick={onOpenSettings} className="font-semibold text-[#991b1b] hover:underline cursor-pointer">
                  Belum diatur
                </button>
              )}
            </div>
            <div className="flex justify-between gap-2">
              <span>Saldo Live</span>
              <span className="font-mono tabular-nums font-bold text-[#14221c]">
                {formatSol(walletStatus.balanceSol)}
              </span>
            </div>
          </div>

          {/* Daily PnL */}
          <div className="sheet-tint rounded-sm p-3 space-y-1.5 text-[11px] text-[#4a463e]">
            <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">PnL Hari Ini (realized + unrealized)</div>
            {(["paper", "live"] as const).map((mode) => (
              <div key={mode} className="flex justify-between gap-2">
                <span className={config.mode === mode ? "font-bold text-[#14221c]" : undefined}>
                  {mode === "paper" ? "Paper" : "Live"}
                </span>
                <span className={`font-mono tabular-nums font-bold ${pnlTextClass(dailyPnl[mode].totalDailyPnlSol)}`}>
                  {formatSignedSol(dailyPnl[mode].totalDailyPnlSol)}
                </span>
              </div>
            ))}
            <p className="text-[10px] text-[#5c584e]">Posisi terparkir (UNSELLABLE/EXIT_FAILED) dihitung -100%.</p>
          </div>

          {/* Kill-switch */}
          <div className="sheet-tint rounded-sm p-3 space-y-1.5 text-[11px] text-[#4a463e]">
            <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
              <ShieldAlert className="h-3.5 w-3.5" /> Kill-Switch Harian
            </div>
            {(["paper", "live"] as const).map((mode) => {
              const state = modeStates[mode];
              return (
                <div key={mode} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span>{mode === "paper" ? "Paper" : "Live"}</span>
                    {state.killSwitchActive ? (
                      <span className="intaglio-stamp rounded-sm px-1.5 py-0.5 text-[10px] text-[#b91c1c]">KILL-SWITCH AKTIF</span>
                    ) : (
                      <span className="font-semibold text-[#157347]">AMAN · {state.consecutiveLosses}x rugi beruntun</span>
                    )}
                  </div>
                  {state.killSwitchActive && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[10px] text-[#991b1b]">{state.killSwitchReason ?? "Batas risiko tercapai."}</span>
                      <button
                        type="button"
                        onClick={() => void runControl("reset_kill_switch", { mode }, `reset_kill_switch:${mode}`)}
                        disabled={!workerOnline || busy}
                        title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
                        className={`${DEX_BTN.neutral} shrink-0 px-2 py-1 text-[10px]`}
                      >
                        Reset
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {confirmLive && (
          <div role="alertdialog" aria-labelledby="dex-live-confirm-title" className="mx-4 mb-4 rounded-sm border-2 border-[#b91c1c] bg-[#fcecec] p-4 text-xs text-[#14221c] space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <h3 id="dex-live-confirm-title" className="flex items-center gap-1.5 text-sm font-bold text-[#991b1b]">
                <AlertTriangle className="h-4 w-4" /> Beralih ke LIVE — Uang Asli?
              </h3>
              <button type="button" onClick={() => setConfirmLive(false)} aria-label="Batal" className="text-[#991b1b] cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <ul className="list-disc space-y-1 pl-5 text-[11px] text-[#4a463e]">
              <li>Transaksi dieksekusi on-chain memakai burner wallet dari <code className="font-mono">SOLANA_BOT_PRIVATE_KEY</code>.</li>
              <li>Token meme sangat berisiko: rug pull, dev dump, dan likuiditas hilang bisa terjadi setelah entry — dana bisa hilang 100%.</li>
              <li>Default Semi-Auto: setiap pembelian menunggu tombol Approve (berlaku {config.risk.approvalTtlSec} detik).</li>
              <li>LIVE Full-Auto, jika sebelumnya aktif, otomatis dimatikan setiap kali mode berganti; aktifkan lagi di tab Konfigurasi setelah masuk LIVE.</li>
              <li>Ukuran per trade Live: {formatSol(config.risk.liveTradeSizeSol)} · batas rugi harian {formatSol(config.risk.liveMaxDailyLossSol)}.</li>
            </ul>
            {!walletStatus.configured && (
              <p className="font-semibold text-[#991b1b]">Burner wallet belum diatur — mode LIVE tidak bisa trading sampai diatur di .env.local.</p>
            )}
            <label className="flex items-start gap-2 text-[11px] font-semibold">
              <input type="checkbox" checked={liveAck} onChange={(e) => setLiveAck(e.target.checked)} className="mt-0.5 accent-[#b91c1c]" />
              Saya paham risikonya dan hanya memakai dana kecil yang siap hilang.
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmLive(false)} className={DEX_BTN.neutral}>
                Batal
              </button>
              <button type="button" onClick={() => void confirmLiveMode()} disabled={!liveAck || busy} className={DEX_BTN.danger}>
                {busyKeys.has("set_mode") && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Ya, Aktifkan LIVE
              </button>
            </div>
          </div>
        )}
      </div>

      {!workerOnline && (
        <div className="flex items-start gap-2 rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-3.5 py-2.5 text-xs text-[#991b1b]">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-bold">{DEX_WORKER_OFFLINE_HINT}</p>
            <p className="text-[11px]">
              Data di bawah dibaca langsung dari database lokal. Konfigurasi, preset, reset saldo Paper, dan AI Self-Learning
              tetap bisa diubah; trading & monitor TP/SL hanya berjalan saat worker aktif.
              {workerError && workerError !== DEX_WORKER_OFFLINE_HINT ? ` (${workerError})` : ""}
            </p>
          </div>
        </div>
      )}

      <div className="flex items-start gap-2 rounded-sm border border-[#9a5b13]/45 bg-[#fdf5e6] px-3.5 py-2.5 text-[11px] text-[#854d0e]">
        <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
        <span>
          <strong>Peringatan rug pull:</strong> safety gate hanya memeriksa kondisi token saat entry. Dev dump, penarikan
          likuiditas, atau honeypot baru tetap bisa terjadi setelah Anda membeli. Gunakan burner wallet berisi dana kecil.
          Bukan nasihat keuangan.
        </span>
      </div>

      {untrackedBuys.length > 0 && (
        <div role="alert" className="space-y-2 rounded-sm border-2 border-[#b91c1c] bg-[#fcecec] px-3.5 py-2.5 text-xs text-[#991b1b]">
          <p className="flex items-start gap-2 font-bold">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            {untrackedBuys.length} pembelian LIVE tidak dilacak bot: tokennya ada di burner wallet TANPA SL/TP. Bot tidak akan
            menjualnya — jual manual sendiri (mis. lewat Jupiter).
          </p>
          <ul className="space-y-1.5">
            {untrackedBuys.map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap items-start justify-between gap-2 rounded-sm border border-[#b91c1c]/30 bg-[#fffdf8] px-2.5 py-2"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-[#14221c]">{a.symbol}</strong>
                    <a
                      href={solscanUrl("token", a.mint)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-mono text-[10px] text-[#9a5b13] hover:underline"
                    >
                      {shortAddress(a.mint, 6, 6)}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    {a.resolvedAt && <span className="text-[10px] text-[#5c584e]">{formatDateTimeId(a.resolvedAt)}</span>}
                  </div>
                  <p className="break-words text-[11px]">{a.note}</p>
                </div>
                <button
                  type="button"
                  onClick={() => markUntrackedHandled(a.id)}
                  className={`${DEX_BTN.neutral} shrink-0 px-2 py-1 text-[10px]`}
                >
                  Sudah saya tangani
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {notice && (
        <div className={`flex items-start justify-between gap-2 rounded-sm border px-3.5 py-2.5 text-xs ${NOTICE_CLASSES[notice.tone]}`}>
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Tutup pesan" className="shrink-0 cursor-pointer">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Sub-tabs */}
      <div className="grid grid-cols-2 gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-1 md:grid-cols-4">
        {SUB_TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setSubTab(id)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-sm px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
              subTab === id ? "bg-[#12231e] text-[#f6f3eb]" : "text-[#4a463e] hover:text-[#14221c]"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            <span>{label}</span>
            {(counts[id] ?? 0) > 0 && (
              <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-[#b45309] px-1 text-[10px] font-bold text-[#fffdf8] font-mono tabular-nums">
                {counts[id]}
              </span>
            )}
          </button>
        ))}
      </div>

      {subTab === "feed" ? (
        <DexLiveFeedTab {...tabProps} />
      ) : subTab === "positions" ? (
        <DexPositionsTab {...tabProps} />
      ) : subTab === "config" ? (
        <DexConfigTab {...tabProps} />
      ) : (
        <DexLearningTab {...tabProps} />
      )}
    </section>
  );
}
