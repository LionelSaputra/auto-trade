"use client";

import { useState } from "react";
import { ExternalLink, Flame, Loader2, RefreshCw, RotateCcw, ShieldCheck, Skull } from "lucide-react";
import { formatDateTimeId, formatNumber, formatPct } from "@/lib/format";
import type { DexClosedTrade, DexMode, DexPosition, DexPositionStatus } from "@/lib/dex/types";
import {
  DEX_BTN,
  type DexSubTabProps,
  formatSignedSol,
  formatSol,
  formatTokenAmount,
  pnlTextClass,
  shortAddress,
  solscanUrl,
  WORKER_REQUIRED_TITLE,
} from "./dexClient";

const STATUS_CLASSES: Record<DexPositionStatus, string> = {
  OPEN: "border-[#157347] bg-[#e7f5ee] text-[#0f5b38]",
  EXITING: "border-[#b45309] bg-[#fdf5e6] text-[#854d0e]",
  EXIT_FAILED: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
  UNSELLABLE: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
};

const PAPER_RESET_SOL = 10;

function isParked(p: DexPosition): boolean {
  return p.status === "EXIT_FAILED" || p.status === "UNSELLABLE";
}

/** Unrealized SOL PnL derived from the worker's own sell-quote PnL % (null when not derivable). */
function unrealizedPnlSol(p: DexPosition): number | null {
  const factor = 1 + p.unrealizedPnlPct / 100;
  return Number.isFinite(factor) && factor > 0 ? p.currentValueSol - p.currentValueSol / factor : null;
}

function ModeBadge({ mode }: { mode: DexMode }) {
  return (
    <span
      className={`rounded-sm border px-1 py-0.5 text-[9px] font-bold ${
        mode === "live" ? "border-[#b91c1c] text-[#991b1b]" : "border-[#4a463e] text-[#4a463e]"
      }`}
    >
      {mode === "live" ? "LIVE" : "PAPER"}
    </span>
  );
}

function ExitProgress({ p, partialTp, tp1Pct, takeProfitPct, trailingEnabled }: {
  p: DexPosition;
  partialTp: boolean;
  tp1Pct: number;
  takeProfitPct: number;
  trailingEnabled: boolean;
}) {
  // With partial TP on, the engine never applies takeProfitPct after TP1: only breakeven SL and trailing remain.
  const target = partialTp ? (p.tp1Hit ? null : tp1Pct) : takeProfitPct;
  const targetText =
    target !== null
      ? `${partialTp ? "TP1" : "TP"} ${formatPct(target, 0)}`
      : trailingEnabled
        ? "Trailing"
        : "tanpa TP (SL breakeven)";
  const span = target === null ? 0 : target - p.stopLossPct;
  const ratio = span > 0 ? Math.min(1, Math.max(0, (p.unrealizedPnlPct - p.stopLossPct) / span)) : 0;
  return (
    <div className="min-w-[140px] space-y-0.5">
      {target !== null && (
        <div className="relative h-1.5 rounded-sm bg-[#ebe5d6]">
          <div
            className={`absolute inset-y-0 left-0 rounded-sm ${p.unrealizedPnlPct >= 0 ? "bg-[#157347]" : "bg-[#b91c1c]"}`}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      )}
      <div className="flex justify-between gap-2 font-mono text-[9px] text-[#5c584e]">
        <span>SL {formatPct(p.stopLossPct, 0)}</span>
        <span>{targetText}</span>
      </div>
      {p.trailingActive && (
        <div className="text-[9px] font-semibold text-[#9a5b13]">Trailing aktif · puncak {formatPct(p.peakPnlPct, 1)}</div>
      )}
    </div>
  );
}

/** Entry cost of the tokens still held, so it matches the value/PnL columns after a partial TP. */
function remainingEntrySol(p: DexPosition): number {
  const initial = Number(p.initialTokenAmount);
  const remaining = Number(p.remainingTokenAmount);
  return initial > 0 && Number.isFinite(remaining) ? p.entrySol * (remaining / initial) : p.entrySol;
}

function TxLink({ sig, mode }: { sig: string | null; mode: DexMode }) {
  if (!sig) return <span className="text-[#5c584e]">-</span>;
  if (mode !== "live") return <span className="font-mono text-[#5c584e]">{shortAddress(sig)}</span>;
  return (
    <a
      href={solscanUrl("tx", sig)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-0.5 font-mono text-[#9a5b13] hover:underline"
    >
      {shortAddress(sig)} <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function journalStats(trades: DexClosedTrade[]) {
  // Partial TP slices belong to one logical trade: group by position.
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

export default function DexPositionsTab({ snapshot, workerOnline, busyKeys, runControl, notify }: DexSubTabProps) {
  const [journalMode, setJournalMode] = useState<DexMode | "all">("all");
  const { config, positions, solUsdPrice } = snapshot;
  const busy = busyKeys.size > 0;
  const livePositions = positions.filter((p) => p.mode === "live");
  const paperPositions = positions.filter((p) => p.mode === "paper");
  const trades = journalMode === "all" ? snapshot.closedTrades : snapshot.closedTrades.filter((t) => t.mode === journalMode);
  const stats = journalStats(trades);

  async function panicSell(p: DexPosition) {
    const money = p.mode === "live" ? " dengan uang asli (slippage darurat)" : "";
    if (!window.confirm(`Jual seluruh ${p.symbol} sekarang${money}?`)) return;
    const res = await runControl("panic_sell", { positionId: p.id }, `panic_sell:${p.id}`);
    if (res.ok) notify("ok", `Panic Sell ${p.symbol} berhasil.`);
  }

  async function retrySell(p: DexPosition) {
    const res = await runControl("retry_sell", { positionId: p.id }, `retry_sell:${p.id}`);
    if (res.ok) notify("ok", `Penjualan ulang ${p.symbol} berhasil.`);
  }

  async function writeOff(p: DexPosition) {
    const msg = `Tandai ${p.symbol} sebagai rug (-100%)? Posisi ditutup dengan rugi penuh dan slot dibebaskan. Token tetap ada di wallet.`;
    if (!window.confirm(msg)) return;
    const res = await runControl("write_off_rug", { positionId: p.id }, `write_off_rug:${p.id}`);
    if (res.ok) notify("warn", `${p.symbol} ditandai rug (-100%).`);
  }

  async function reclaimRent() {
    const res = await runControl("reclaim_rent", {}, "reclaim_rent");
    if (res.ok) {
      const closed = typeof res.closedCount === "number" ? res.closedCount : 0;
      const sol = typeof res.reclaimedSol === "number" ? res.reclaimedSol : 0;
      notify("ok", closed > 0 ? `${closed} ATA kosong ditutup, ${formatSol(sol, 6)} rent kembali.` : "Tidak ada ATA kosong untuk ditutup.");
    }
  }

  async function resetPaper() {
    if (!window.confirm(`Reset saldo Paper ke ${PAPER_RESET_SOL} SOL? Riwayat jurnal tetap disimpan.`)) return;
    const res = await runControl("reset_paper_wallet", { initialBalanceSol: PAPER_RESET_SOL }, "reset_paper_wallet");
    if (res.ok) notify("ok", `Saldo Paper direset ke ${PAPER_RESET_SOL} SOL.`);
  }

  return (
    <div className="space-y-4">
      <section className="sheet-ledger rounded-sm">
        <header className="flex flex-wrap items-center justify-between gap-2 rule-double-bottom px-4 py-3">
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-[#14221c]">
              Posisi Terbuka &amp; Terparkir
              <span className="ml-2 text-[11px] font-normal text-[#5c584e]">
                Slot Paper {paperPositions.length}/{config.risk.maxConcurrentPositions} · Live {livePositions.length}/
                {config.risk.maxConcurrentPositions}
              </span>
            </h3>
            {config.mode === "paper" && livePositions.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-sm border border-[#157347] bg-[#e7f5ee] px-1.5 py-0.5 text-[10px] font-bold text-[#0f5b38]">
                <ShieldCheck className="h-3 w-3" /> Mode aktif PAPER — {livePositions.length} posisi LIVE tetap dilindungi TP/SL 24/7
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void reclaimRent()}
              disabled={!workerOnline || busy || !snapshot.walletStatus.configured}
              title={workerOnline ? "Tutup token account (ATA) kosong di burner wallet untuk mengambil kembali ~0,002 SOL rent per akun." : WORKER_REQUIRED_TITLE}
              className={DEX_BTN.neutral}
            >
              {busyKeys.has("reclaim_rent") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Reclaim Rent (Tutup ATA Kosong)
            </button>
            <button
              type="button"
              onClick={() => void resetPaper()}
              disabled={busy || paperPositions.length > 0}
              title={paperPositions.length > 0 ? "Tutup semua posisi Paper terlebih dahulu." : undefined}
              className={DEX_BTN.copper}
            >
              {busyKeys.has("reset_paper_wallet") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
              Reset Paper {PAPER_RESET_SOL} SOL
            </button>
          </div>
        </header>

        {positions.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-[#5c584e]">Belum ada posisi terbuka.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-[11px]">
              <thead className="bg-[#ebe5d6] text-[10px] uppercase tracking-wider text-[#5c584e]">
                <tr>
                  <th className="px-2 py-2">Token</th>
                  <th className="px-2 py-2">Entry</th>
                  <th className="px-2 py-2">Nilai (Jupiter quote)</th>
                  <th className="px-2 py-2">PnL</th>
                  <th className="px-2 py-2">SL / Target</th>
                  <th className="px-2 py-2">Dibuka</th>
                  <th className="px-2 py-2 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((p) => {
                  const parked = isParked(p);
                  const pnlSol = parked ? null : unrealizedPnlSol(p);
                  const keys = {
                    panic: `panic_sell:${p.id}`,
                    retry: `retry_sell:${p.id}`,
                    rug: `write_off_rug:${p.id}`,
                  };
                  // Locks only this position; the server's exit lock serializes sells on it.
                  const rowBusy = busyKeys.has(keys.panic) || busyKeys.has(keys.retry) || busyKeys.has(keys.rug);
                  const entryNow = remainingEntrySol(p);
                  return (
                    <tr key={p.id} className="border-t border-[#e5dcc8] align-top">
                      <td className="px-2 py-2 space-y-1">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="font-bold text-[#14221c]">{p.symbol}</span>
                          <ModeBadge mode={p.mode} />
                          <span className={`rounded-sm border px-1 py-0.5 text-[9px] font-bold ${STATUS_CLASSES[p.status]}`}>
                            {p.status}
                          </span>
                          {p.tp1Hit && <span className="text-[9px] font-bold text-[#157347]">TP1 ✓</span>}
                        </div>
                        <a
                          href={solscanUrl("token", p.mint)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-[10px] text-[#9a5b13] hover:underline"
                        >
                          {shortAddress(p.mint)}
                        </a>
                        <div className="font-mono text-[10px] text-[#5c584e]">
                          {formatTokenAmount(p.remainingTokenAmount, p.decimals)} token
                        </div>
                        {p.lastExitError && <p className="max-w-[220px] text-[10px] text-[#991b1b]">{p.lastExitError}</p>}
                        {p.pendingTxSig && (
                          <div className="text-[10px] text-[#854d0e]">
                            Tx tertunda: <TxLink sig={p.pendingTxSig} mode={p.mode} />
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2 font-mono tabular-nums text-[#14221c]">
                        {formatSol(entryNow)}
                        {entryNow !== p.entrySol && (
                          <div className="text-[10px] text-[#5c584e]">awal {formatSol(p.entrySol)}</div>
                        )}
                        <div className="text-[10px] text-[#5c584e]">fee {formatSol(p.entryFeesSol, 6)}</div>
                      </td>
                      <td className="px-2 py-2 font-mono tabular-nums text-[#14221c]">
                        {parked ? <span className="text-[#991b1b]">dihitung 0</span> : formatSol(p.currentValueSol)}
                        {!parked && solUsdPrice !== null && (
                          <div className="text-[10px] text-[#5c584e]">≈ ${formatNumber(p.currentValueSol * solUsdPrice, 2)}</div>
                        )}
                      </td>
                      <td className="px-2 py-2 font-mono tabular-nums">
                        {parked ? (
                          <span className="font-bold text-[#b91c1c]">-100% (terparkir)</span>
                        ) : (
                          <>
                            <div className={`font-bold ${pnlTextClass(p.unrealizedPnlPct)}`}>{formatPct(p.unrealizedPnlPct, 2)}</div>
                            <div className={`text-[10px] ${pnlTextClass(pnlSol)}`}>{formatSignedSol(pnlSol)}</div>
                          </>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {parked ? (
                          <span className="text-[10px] text-[#991b1b]">Auto-sell berhenti · coba {p.exitRetryCount}x</span>
                        ) : (
                          <ExitProgress
                            p={p}
                            partialTp={config.exit.partialTpEnabled}
                            tp1Pct={config.exit.tp1Pct}
                            takeProfitPct={config.exit.takeProfitPct}
                            trailingEnabled={config.exit.trailingStopEnabled}
                          />
                        )}
                      </td>
                      <td className="px-2 py-2 text-[10px] text-[#4a463e]">
                        {formatDateTimeId(p.openedAt)}
                        <div>
                          <TxLink sig={p.entryTxSig} mode={p.mode} />
                        </div>
                      </td>
                      <td className="px-2 py-2">
                        <div className="flex flex-col items-end gap-1">
                          {p.status === "OPEN" && (
                            <button
                              type="button"
                              onClick={() => void panicSell(p)}
                              disabled={!workerOnline || rowBusy}
                              title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
                              className={DEX_BTN.danger}
                            >
                              {busyKeys.has(keys.panic) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Flame className="h-3.5 w-3.5" />}
                              Panic Sell
                            </button>
                          )}
                          {p.status === "EXITING" && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#854d0e]">
                              <Loader2 className="h-3 w-3 animate-spin" /> Sedang dijual...
                            </span>
                          )}
                          {parked && (
                            <>
                              <button
                                type="button"
                                onClick={() => void retrySell(p)}
                                disabled={!workerOnline || rowBusy}
                                title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
                                className={DEX_BTN.copper}
                              >
                                {busyKeys.has(keys.retry) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                                Coba Jual Lagi
                              </button>
                              <button
                                type="button"
                                onClick={() => void writeOff(p)}
                                disabled={!workerOnline || rowBusy}
                                title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
                                className={DEX_BTN.dangerSoft}
                              >
                                {busyKeys.has(keys.rug) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Skull className="h-3.5 w-3.5" />}
                                Tandai Rug -100%
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="sheet-ledger rounded-sm">
        <header className="flex flex-wrap items-center justify-between gap-2 rule-double-bottom px-4 py-3">
          <h3 className="text-sm font-bold text-[#14221c]">
            Jurnal Trade Tertutup
            <span className="ml-2 text-[11px] font-normal text-[#5c584e]">dari 200 slice terakhir (Paper + Live)</span>
          </h3>
          <div className="inline-flex gap-1 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-0.5">
            {(["all", "paper", "live"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setJournalMode(m)}
                className={`rounded-sm px-2 py-0.5 text-[11px] font-bold transition cursor-pointer ${
                  journalMode === m ? "bg-[#12231e] text-[#f6f3eb]" : "text-[#4a463e] hover:text-[#14221c]"
                }`}
              >
                {m === "all" ? "Semua" : m === "paper" ? "Paper" : "Live"}
              </button>
            ))}
          </div>
        </header>
        <dl className="grid grid-cols-2 gap-3 px-4 py-3 text-[11px] sm:grid-cols-5">
          {[
            ["Trade (logis)", formatNumber(stats.logicalTrades, 0), ""],
            ["Win rate", stats.logicalTrades > 0 ? `${formatNumber(stats.winRatePct, 1)}%` : "-", ""],
            ["PnL bersih", formatSignedSol(stats.netPnlSol), pnlTextClass(stats.netPnlSol)],
            ["Total fee", formatSol(stats.fees, 6), ""],
            ["Rent kembali", formatSol(stats.rent, 6), ""],
          ].map(([label, value, cls]) => (
            <div key={label} className="sheet-tint rounded-sm px-2.5 py-2">
              <dt className="text-[10px] uppercase tracking-wider text-[#5c584e]">{label}</dt>
              <dd className={`font-mono tabular-nums text-sm font-bold ${cls || "text-[#14221c]"}`}>{value}</dd>
            </div>
          ))}
        </dl>
        {trades.length === 0 ? (
          <p className="px-4 pb-6 text-center text-xs text-[#5c584e]">Belum ada trade tertutup.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-[11px]">
              <thead className="bg-[#ebe5d6] text-[10px] uppercase tracking-wider text-[#5c584e]">
                <tr>
                  <th className="px-2 py-2">Ditutup</th>
                  <th className="px-2 py-2">Token</th>
                  <th className="px-2 py-2">Entry</th>
                  <th className="px-2 py-2">Exit bersih</th>
                  <th className="px-2 py-2">Fee</th>
                  <th className="px-2 py-2">Rent</th>
                  <th className="px-2 py-2">PnL bersih</th>
                  <th className="px-2 py-2">MAE / MFE</th>
                  <th className="px-2 py-2">Durasi</th>
                  <th className="px-2 py-2">Alasan exit</th>
                  <th className="px-2 py-2">Tx</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => (
                  <tr key={t.id} className="border-t border-[#e5dcc8] align-top">
                    <td className="px-2 py-1.5 text-[10px] text-[#4a463e]">{formatDateTimeId(t.closedAt)}</td>
                    <td className="px-2 py-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="font-bold text-[#14221c]">{t.symbol}</span>
                        <ModeBadge mode={t.mode} />
                        {t.isPartialSlice && <span className="text-[9px] font-bold text-[#9a5b13]">PARSIAL</span>}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 font-mono tabular-nums">{formatSol(t.entrySol)}</td>
                    <td className="px-2 py-1.5 font-mono tabular-nums">{formatSol(t.exitSol)}</td>
                    <td className="px-2 py-1.5 font-mono tabular-nums text-[#5c584e]">{formatSol(t.feesSol, 6)}</td>
                    <td className="px-2 py-1.5 font-mono tabular-nums text-[#5c584e]">
                      {t.rentRecoveredSol > 0 ? formatSol(t.rentRecoveredSol, 6) : "-"}
                    </td>
                    <td className={`px-2 py-1.5 font-mono tabular-nums font-bold ${pnlTextClass(t.realizedPnlSol)}`}>
                      {formatSignedSol(t.realizedPnlSol)}
                      <div className="text-[10px] font-normal">{formatPct(t.realizedPnlPct, 2)}</div>
                    </td>
                    <td className="px-2 py-1.5 font-mono tabular-nums text-[10px]">
                      <span className="text-[#b91c1c]">{formatPct(t.maePct, 1)}</span> /{" "}
                      <span className="text-[#157347]">{formatPct(t.mfePct, 1)}</span>
                    </td>
                    <td className="px-2 py-1.5 font-mono tabular-nums text-[#4a463e]">{formatNumber(t.holdMinutes, 0)} mnt</td>
                    <td className="max-w-[200px] px-2 py-1.5 text-[#4a463e]">{t.exitReason}</td>
                    <td className="px-2 py-1.5 text-[10px]">
                      <TxLink sig={t.exitTxSig} mode={t.mode} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
