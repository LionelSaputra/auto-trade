"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Briefcase,
  CheckCircle2,
  ExternalLink,
  ShieldAlert,
  SlidersHorizontal,
  XCircle,
} from "lucide-react";
import { estimateTradeFee } from "@/lib/discipline";
import type { PaperPosition, Signal } from "@/lib/types";
import type {
  ClosePositionInput,
  PartialClosePositionInput,
  UpdatePositionLevelsInput,
} from "@/lib/storage";
import {
  categoryLabel,
  formatDateTimeId,
  formatPct,
  formatPrice,
  formatQuantity,
  formatSignedPrice,
  horizonLabel,
  regimeZoneLabel,
  usdPriceDecimals,
} from "@/lib/format";
import { regimeBadgeClasses } from "@/lib/uiStyles";

interface OpenPositionsSectionProps {
  positions: PaperPosition[];
  livePrices: Record<string, number>;
  liveSignals?: Record<string, { signal: Signal; signalLabelId: string }>;
  onClosePosition: (
    input: ClosePositionInput
  ) => { ok: boolean; error?: string };
  onPartialClosePosition?: (
    input: PartialClosePositionInput
  ) => { ok: boolean; error?: string };
  onUpdatePositionLevels?: (
    input: UpdatePositionLevelsInput
  ) => { ok: boolean; error?: string };
  onSelectAsset?: (symbol: string) => void;
}

const EXIT_REASONS = [
  "Target Tercapai",
  "Stop Loss",
  "Sinyal Exit (WASPADA)",
  "Manual",
] as const;

export default function OpenPositionsSection({
  positions,
  livePrices,
  liveSignals = {},
  onClosePosition,
  onPartialClosePosition,
  onUpdatePositionLevels,
  onSelectAsset,
}: OpenPositionsSectionProps) {
  const [closingId, setClosingId] = useState<string | null>(null);
  const [exitPriceInput, setExitPriceInput] = useState<string>("");
  const [exitReason, setExitReason] = useState<string>("Manual");
  const [postmortem, setPostmortem] = useState<string>("");
  const [closeError, setCloseError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editSlInput, setEditSlInput] = useState<string>("");
  const [editTpInput, setEditTpInput] = useState<string>("");
  const [editError, setEditError] = useState<string | null>(null);
  const [partialErrorById, setPartialErrorById] = useState<
    Record<string, string>
  >({});

  function formatEditablePrice(val: number, currency: PaperPosition["currency"]) {
    if (currency === "IDR") return String(Math.round(val));
    return val.toFixed(usdPriceDecimals(val));
  }

  function startEditLevels(pos: PaperPosition) {
    setClosingId(null);
    setEditingId(pos.id);
    setEditSlInput(formatEditablePrice(pos.stopLoss, pos.currency));
    setEditTpInput(formatEditablePrice(pos.target, pos.currency));
    setEditError(null);
  }

  function handleSaveLevels(pos: PaperPosition) {
    if (!onUpdatePositionLevels) return;
    const sl = Number(editSlInput);
    const tp = Number(editTpInput);
    const res = onUpdatePositionLevels({
      positionId: pos.id,
      stopLoss: sl,
      target: tp,
    });
    if (!res.ok) {
      setEditError(res.error ?? "Gagal memperbarui SL/TP.");
      return;
    }
    setEditingId(null);
    setEditError(null);
  }

  function handleMoveToBreakeven(pos: PaperPosition) {
    if (!onUpdatePositionLevels) return;
    const bePrice =
      pos.currency === "IDR"
        ? Math.round(pos.entryPrice)
        : Number(pos.entryPrice.toFixed(usdPriceDecimals(pos.entryPrice)));
    const res = onUpdatePositionLevels({
      positionId: pos.id,
      stopLoss: bePrice,
      target: pos.target,
    });
    if (!res.ok) {
      setEditError(res.error ?? "Gagal menggeser SL ke Breakeven.");
      return;
    }
    setEditingId(null);
    setEditError(null);
  }

  function startClose(pos: PaperPosition, forcedReason?: string) {
    setEditingId(null);
    const rawLive = livePrices[pos.symbol.toUpperCase()];
    const latest =
      typeof rawLive === "number" && Number.isFinite(rawLive) && rawLive > 0
        ? rawLive
        : pos.entryPrice;
    setClosingId(pos.id);
    setExitPriceInput(formatEditablePrice(latest, pos.currency));
    if (forcedReason) {
      setExitReason(forcedReason);
    } else if (latest >= pos.target) {
      setExitReason("Target Tercapai");
    } else if (latest <= pos.stopLoss) {
      setExitReason("Stop Loss");
    } else {
      setExitReason("Manual");
    }
    setPostmortem("");
    setCloseError(null);
  }

  function handleConfirmClose(pos: PaperPosition) {
    const exitNum = Number(exitPriceInput);
    if (!Number.isFinite(exitNum) || exitNum <= 0) {
      setCloseError("Masukkan harga keluar yang valid (> 0).");
      return;
    }

    const res = onClosePosition({
      positionId: pos.id,
      exitPrice: exitNum,
      exitReason,
      postmortem,
    });

    if (!res.ok) {
      setCloseError(res.error ?? "Gagal menutup posisi.");
      return;
    }

    setClosingId(null);
    setCloseError(null);
  }

  return (
    <section className="sheet-ledger rounded-sm overflow-hidden">
      <div className="px-5 py-4 rule-double-bottom bg-[#fffdf8] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Briefcase className="h-4 w-4 text-[#b45309]" />
          <h3 className="text-sm font-bold text-[#14221c]">
            Posisi Terbuka (Paper Trading)
          </h3>
          <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[11px] font-bold text-[#14221c] tabular-nums">
            {positions.length}
          </span>
        </div>
      </div>

      {positions.length === 0 ? (
        <div className="p-8 text-center space-y-2">
          <p className="text-sm font-semibold text-[#14221c]">
            Belum ada posisi paper trading yang terbuka.
          </p>
          <p className="text-xs text-[#5c584e] max-w-md mx-auto">
            Pilih saham, crypto, atau emas di tab{" "}
            <strong className="text-[#14221c]">Analisis &amp; Sinyal</strong>,
            hitung ukuran posisi aman, lalu klik{" "}
            <strong className="text-[#0f5b38]">
              Simulasi Beli (Paper Trade)
            </strong>
            .
          </p>
        </div>
      ) : (
        <div className="divide-y divide-[#e6dfd0]">
          {positions.map((pos) => {
            const isIdx = pos.category === "idx_stock";
            const sym = pos.symbol.toUpperCase();
            const rawLive = livePrices[sym];
            const hasLive =
              typeof rawLive === "number" &&
              Number.isFinite(rawLive) &&
              rawLive > 0;
            const currentPrice = hasLive ? rawLive : pos.entryPrice;
            const entryVal = pos.entryPrice * pos.quantity;
            const marketVal = currentPrice * pos.quantity;

            const hasRecordedEntryFee =
              typeof pos.entryFee === "number" &&
              Number.isFinite(pos.entryFee) &&
              pos.entryFee >= 0;
            const recordedEntryFee = hasRecordedEntryFee ? pos.entryFee! : 0;
            const costBasis = entryVal + recordedEntryFee;
            const estExitFeeNow = estimateTradeFee(
              marketVal,
              pos.category,
              "sell"
            );
            const unrealizedPnl = marketVal - costBasis;
            const unrealizedPct =
              costBasis > 0 ? (unrealizedPnl / costBasis) * 100 : 0;

            const hitStopLoss =
              hasLive && pos.stopLoss > 0 && currentPrice <= pos.stopLoss;
            const hitTarget =
              hasLive && pos.target > 0 && currentPrice >= pos.target;
            const liveSig = liveSignals[`${sym}::${pos.horizon}`];
            const hasExitSignal =
              !hitStopLoss && !hitTarget && liveSig?.signal === "AVOID";
            const isClosing = closingId === pos.id;
            const isEditing = editingId === pos.id;
            const canBreakeven =
              currentPrice > pos.entryPrice && pos.stopLoss < pos.entryPrice;
            const canPartialTp =
              Boolean(onPartialClosePosition) &&
              currentPrice > pos.entryPrice &&
              (!isIdx || (pos.lots ?? Math.floor(pos.quantity / 100)) >= 2);

            const previewExit = Number(exitPriceInput);
            const previewExitVal =
              Number.isFinite(previewExit) && previewExit > 0
                ? previewExit * pos.quantity
                : 0;
            const previewExitFee = estimateTradeFee(
              previewExitVal,
              pos.category,
              "sell"
            ).feeAmount;
            const previewTotalFees = recordedEntryFee + previewExitFee;
            const previewPnl =
              Number.isFinite(previewExit) && previewExit > 0
                ? (previewExit - pos.entryPrice) * pos.quantity -
                  previewTotalFees
                : 0;
            const previewPnlPct =
              costBasis > 0 ? (previewPnl / costBasis) * 100 : 0;

            return (
              <div
                key={pos.id}
                className={`p-4 sm:p-5 space-y-3.5 transition ${
                  hitStopLoss
                    ? "bg-[#fcecec]/60"
                    : hitTarget
                    ? "bg-[#e7f5ee]/60"
                    : "bg-[#fffdf8]"
                }`}
              >
                {/* Auto SL/TP Trigger Banner */}
                {(hitStopLoss || hitTarget) && (
                  <div
                    className={`rounded-sm border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 ${
                      hitStopLoss
                        ? "border-[#b91c1c]/50 bg-[#fcecec] text-[#991b1b]"
                        : "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                    }`}
                  >
                    <div className="flex items-center gap-2 text-xs">
                      {hitStopLoss ? (
                        <ShieldAlert className="h-4 w-4 text-[#b91c1c] shrink-0" />
                      ) : (
                        <CheckCircle2 className="h-4 w-4 text-[#157347] shrink-0" />
                      )}
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-extrabold ${
                          hitStopLoss
                            ? "bg-[#b91c1c] text-[#fffdf8]"
                            : "bg-[#157347] text-[#fffdf8]"
                        }`}
                      >
                        {hitStopLoss
                          ? "Stop-Loss Tersentuh!"
                          : "Target Tercapai!"}
                      </span>
                      <span className="text-[11px] font-medium">
                        {hitStopLoss
                          ? `Harga live (${formatPrice(
                              currentPrice,
                              pos.currency
                            )}) <= Stop-Loss (${formatPrice(
                              pos.stopLoss,
                              pos.currency
                            )}).`
                          : `Harga live (${formatPrice(
                              currentPrice,
                              pos.currency
                            )}) >= Target (${formatPrice(
                              pos.target,
                              pos.currency
                            )}).`}
                      </span>
                    </div>

                    {!isClosing && (
                      <button
                        type="button"
                        onClick={() =>
                          startClose(
                            pos,
                            hitStopLoss ? "Stop Loss" : "Target Tercapai"
                          )
                        }
                        className={`rounded-sm px-3 py-1.5 text-xs font-bold transition cursor-pointer shrink-0 ${
                          hitStopLoss
                            ? "bg-[#b91c1c] text-[#fffdf8] hover:bg-[#991b1b]"
                            : "bg-[#157347] text-[#fffdf8] hover:bg-[#0f5b38]"
                        }`}
                      >
                        {hitStopLoss ? "Tutup di SL" : "Ambil Profit"}
                      </button>
                    )}
                  </div>
                )}

                {/* Active Structural Exit Alert when trend flips to AVOID */}
                {hasExitSignal && (
                  <div className="rounded-sm border border-[#9a5b13]/50 bg-[#fdf5e6] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[#854d0e]">
                    <div className="flex items-center gap-2 text-xs">
                      <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0" />
                      <span className="rounded bg-[#fffdf8] border border-[#9a5b13]/50 px-2 py-0.5 text-[11px] font-bold text-[#854d0e]">
                        Sinyal Exit: Tren Melemah ({liveSig?.signalLabelId ?? "WASPADA"})
                      </span>
                      <span className="text-[11px]">
                        Struktur harga memburuk — pertimbangkan ketatkan Stop-Loss atau amankan modal lebih awal.
                      </span>
                    </div>
                    {!isClosing && (
                      <button
                        type="button"
                        onClick={() => startClose(pos, "Sinyal Exit (WASPADA)")}
                        className="rounded-sm border border-[#9a5b13] bg-[#9a5b13] px-3 py-1.5 text-xs font-semibold text-[#fffdf8] hover:bg-[#854d0e] transition cursor-pointer shrink-0"
                      >
                        Evaluasi Tutup
                      </button>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-start justify-between gap-4">
                  {/* Asset Info */}
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {onSelectAsset ? (
                        <button
                          type="button"
                          onClick={() => onSelectAsset(pos.symbol)}
                          className="inline-flex items-center gap-1 font-mono text-base font-extrabold text-[#12231e] hover:text-[#9a5b13] transition cursor-pointer"
                        >
                          <span>{pos.symbol}</span>
                          <ExternalLink className="h-3.5 w-3.5 opacity-70" />
                        </button>
                      ) : (
                        <span className="font-mono text-base font-extrabold text-[#14221c]">
                          {pos.symbol}
                        </span>
                      )}
                      <span className="text-xs font-medium text-[#5c584e]">
                        {pos.name}
                      </span>
                      <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-1.5 py-0.5 text-[10px] font-semibold text-[#14221c]">
                        {categoryLabel(pos.category)}
                      </span>
                      <span className="rounded border border-[#e6dfd0] bg-[#f6f3eb] px-1.5 py-0.5 text-[10px] font-medium text-[#4a463e]">
                        {horizonLabel(pos.horizon)}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${regimeBadgeClasses(
                          pos.regimeAtEntry
                        )}`}
                      >
                        Regime: {regimeZoneLabel(pos.regimeAtEntry)}
                      </span>
                    </div>

                    <p className="text-xs text-[#4a463e] leading-relaxed">
                      <span className="font-bold text-[#14221c]">Thesis: </span>
                      {pos.thesis}
                    </p>
                    <div className="text-[11px] text-[#5c584e] flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span>Dibuka {formatDateTimeId(pos.openedAt)}</span>
                      <span>·</span>
                      <span>
                        Jumlah:{" "}
                        <span className="font-mono font-semibold text-[#14221c] tabular-nums">
                          {formatQuantity(pos.quantity, isIdx, pos.lots)}
                        </span>
                      </span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        Fee Beli:{" "}
                        <span className="font-semibold text-[#14221c]">
                          {hasRecordedEntryFee
                            ? formatPrice(recordedEntryFee, pos.currency)
                            : `${formatPrice(0, pos.currency)} (legacy)`}
                        </span>{" "}
                        · Est. Fee Jual ({estExitFeeNow.feeRatePct}%):{" "}
                        <span className="font-semibold text-[#14221c]">
                          {formatPrice(estExitFeeNow.feeAmount, pos.currency)}
                        </span>
                      </span>
                    </div>
                  </div>

                  {/* Unrealized PnL + Action */}
                  <div className="flex items-center gap-4 ml-auto">
                    <div className="text-right font-mono tabular-nums">
                      <div className="font-sans text-[11px] font-medium text-[#5c584e]">
                        P&amp;L Belum Terealisasi
                      </div>
                      <div
                        className={`text-base font-extrabold ${
                          unrealizedPnl > 0
                            ? "text-[#157347]"
                            : unrealizedPnl < 0
                            ? "text-[#b91c1c]"
                            : "text-[#14221c]"
                        }`}
                      >
                        {formatSignedPrice(unrealizedPnl, pos.currency)}
                      </div>
                      <div
                        className={`text-xs font-bold ${
                          unrealizedPct > 0
                            ? "text-[#157347]"
                            : unrealizedPct < 0
                            ? "text-[#b91c1c]"
                            : "text-[#5c584e]"
                        }`}
                      >
                        {formatPct(unrealizedPct)}
                      </div>
                    </div>

                    {!isClosing && (
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {canPartialTp && onPartialClosePosition && !isEditing && (
                          <button
                            type="button"
                            onClick={() => {
                              setPartialErrorById((prev) => {
                                if (!(pos.id in prev)) return prev;
                                const next = { ...prev };
                                delete next[pos.id];
                                return next;
                              });
                              const res = onPartialClosePosition({
                                positionId: pos.id,
                                exitPrice: currentPrice,
                                closeRatio: 0.5,
                                moveSlToBreakeven: true,
                              });
                              if (!res.ok && res.error) {
                                setPartialErrorById((prev) => ({
                                  ...prev,
                                  [pos.id]: res.error!,
                                }));
                              }
                            }}
                            title="Jual 50% posisi di harga terkini & geser SL sisa posisi ke Breakeven"
                            className="inline-flex items-center gap-1 rounded-sm border border-[#157347]/50 bg-[#e7f5ee] px-3 py-2 text-xs font-bold text-[#0f5b38] hover:bg-[#d8efe3] transition cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>Ambil 50% &amp; BE</span>
                          </button>
                        )}
                        {onUpdatePositionLevels && !isEditing && (
                          <button
                            type="button"
                            onClick={() => startEditLevels(pos)}
                            className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-2 text-xs font-semibold text-[#14221c] hover:bg-[#f3ebd9] transition cursor-pointer"
                          >
                            <SlidersHorizontal className="h-3.5 w-3.5" />
                            <span>Ubah SL/TP</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => startClose(pos)}
                          className="rounded-sm border border-[#9a5b13] bg-[#fdf5e6] px-3.5 py-2 text-xs font-bold text-[#854d0e] hover:bg-[#f5e7c9] transition cursor-pointer"
                        >
                          Tutup Posisi
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {partialErrorById[pos.id] && (
                  <div className="rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-3.5 py-2 flex items-center justify-between gap-2 text-xs text-[#991b1b]">
                    <span>{partialErrorById[pos.id]}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setPartialErrorById((prev) => {
                          const next = { ...prev };
                          delete next[pos.id];
                          return next;
                        })
                      }
                      className="text-[#991b1b] hover:text-[#7f1d1d] cursor-pointer shrink-0"
                      aria-label="Tutup pesan error Partial TP"
                    >
                      <XCircle className="h-4 w-4" />
                    </button>
                  </div>
                )}

                {/* Price Metrics Strip */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono tabular-nums">
                  <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 px-3 py-2">
                    <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                      Harga Entry
                    </div>
                    <div className="font-bold text-[#14221c] mt-0.5">
                      {formatPrice(pos.entryPrice, pos.currency)}
                    </div>
                  </div>
                  <div className="rounded-sm border border-[#cfc5b0] bg-[#f3ebd9] px-3 py-2">
                    <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                      Harga Terkini {hasLive ? "(Live)" : "(Entry)"}
                    </div>
                    <div className="font-bold text-[#12231e] mt-0.5">
                      {formatPrice(currentPrice, pos.currency)}
                    </div>
                  </div>
                  <div className="rounded-sm border border-[#b91c1c]/40 bg-[#fcecec] px-3 py-2">
                    <div className="font-sans text-[10px] font-semibold text-[#991b1b]">
                      Stop-Loss
                    </div>
                    <div className="font-bold text-[#991b1b] mt-0.5">
                      {formatPrice(pos.stopLoss, pos.currency)}
                    </div>
                  </div>
                  <div className="rounded-sm border border-[#157347]/40 bg-[#e7f5ee] px-3 py-2">
                    <div className="font-sans text-[10px] font-semibold text-[#0f5b38]">
                      Target
                    </div>
                    <div className="font-bold text-[#0f5b38] mt-0.5">
                      {formatPrice(pos.target, pos.currency)}
                    </div>
                  </div>
                </div>

                {/* Inline Edit SL/TP (Trailing Stop / Breakeven) Form */}
                {isEditing && onUpdatePositionLevels && (
                  <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/70 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-bold text-[#14221c]">
                        Sesuaikan Stop-Loss &amp; Target ({pos.symbol}) — Trailing Stop
                      </h4>
                      {canBreakeven && (
                        <button
                          type="button"
                          onClick={() => handleMoveToBreakeven(pos)}
                          className="rounded-sm border border-[#157347]/50 bg-[#e7f5ee] px-2.5 py-1 text-[11px] font-bold text-[#0f5b38] hover:bg-[#d8efe3] transition cursor-pointer"
                        >
                          Geser SL ke Breakeven ({formatPrice(pos.entryPrice, pos.currency)})
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label
                          htmlFor={`edit-sl-${pos.id}`}
                          className="text-[11px] font-bold text-[#991b1b]"
                        >
                          Stop-Loss Baru ({pos.currency})
                        </label>
                        <input
                          id={`edit-sl-${pos.id}`}
                          type="number"
                          min="0"
                          step={pos.currency === "IDR" ? "5" : "0.01"}
                          value={editSlInput}
                          onChange={(e) => setEditSlInput(e.target.value)}
                          className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-xs text-[#14221c] tabular-nums focus:border-[#b45309] focus:outline-none"
                        />
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor={`edit-tp-${pos.id}`}
                          className="text-[11px] font-bold text-[#0f5b38]"
                        >
                          Target Profit Baru ({pos.currency})
                        </label>
                        <input
                          id={`edit-tp-${pos.id}`}
                          type="number"
                          min="0"
                          step={pos.currency === "IDR" ? "5" : "0.01"}
                          value={editTpInput}
                          onChange={(e) => setEditTpInput(e.target.value)}
                          className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-xs text-[#14221c] tabular-nums focus:border-[#157347] focus:outline-none"
                        />
                      </div>
                    </div>

                    {editError && (
                      <p className="text-xs font-medium text-[#991b1b]">
                        {editError}
                      </p>
                    )}

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(null);
                          setEditError(null);
                        }}
                        className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-1.5 text-xs font-semibold text-[#4a463e] hover:bg-[#ebe5d6] transition cursor-pointer"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        <span>Batal</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSaveLevels(pos)}
                        className="inline-flex items-center gap-1 rounded-sm bg-[#12231e] px-3.5 py-1.5 text-xs font-bold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Simpan SL/TP</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Close Position Form */}
                {isClosing && (
                  <div className="rounded-sm border border-[#9a5b13]/45 bg-[#fdf5e6]/80 p-4 space-y-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-bold text-[#854d0e]">
                        Tutup Posisi {pos.symbol} &amp; Catat Evaluasi Jurnal
                      </h4>
                      <div className="font-mono text-xs tabular-nums text-right">
                        <div>
                          <span className="font-sans text-[#5c584e]">
                            Estimasi P&amp;L Bersih:{" "}
                          </span>
                          <span
                            className={`font-extrabold ${
                              previewPnl >= 0
                                ? "text-[#157347]"
                                : "text-[#b91c1c]"
                            }`}
                          >
                            {formatSignedPrice(previewPnl, pos.currency)} (
                            {formatPct(previewPnlPct)})
                          </span>
                        </div>
                        <div className="text-[10px] text-[#5c584e]">
                          Sudah dipotong total fee:{" "}
                          {formatPrice(previewTotalFees, pos.currency)}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label
                          htmlFor={`exit-price-${pos.id}`}
                          className="text-[11px] font-semibold text-[#14221c]"
                        >
                          Harga Keluar ({pos.currency})
                        </label>
                        <input
                          id={`exit-price-${pos.id}`}
                          type="number"
                          min="0"
                          step={pos.currency === "IDR" ? "5" : "0.01"}
                          value={exitPriceInput}
                          onChange={(e) => setExitPriceInput(e.target.value)}
                          className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-xs text-[#14221c] tabular-nums focus:border-[#b45309] focus:outline-none"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold text-[#14221c]">
                          Alasan Keluar
                        </div>
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {EXIT_REASONS.map((reason) => {
                            const active = exitReason === reason;
                            return (
                              <button
                                key={reason}
                                type="button"
                                onClick={() => setExitReason(reason)}
                                className={`rounded-sm border px-2.5 py-1.5 text-[11px] font-semibold transition cursor-pointer ${
                                  active
                                    ? "border-[#12231e] bg-[#12231e] text-[#f6f3eb]"
                                    : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:bg-[#ebe5d6]"
                                }`}
                              >
                                {reason}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor={`postmortem-${pos.id}`}
                        className="text-[11px] font-semibold text-[#14221c]"
                      >
                        Pelajaran dari trade ini (Postmortem)
                      </label>
                      <textarea
                        id={`postmortem-${pos.id}`}
                        rows={2}
                        value={postmortem}
                        onChange={(e) => setPostmortem(e.target.value)}
                        placeholder="Contoh: Disiplin mengikuti stop-loss menyelamatkan modal, atau entry terlalu terburu-buru sebelum konfirmasi..."
                        className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none"
                      />
                    </div>

                    {closeError && (
                      <p className="text-xs font-medium text-[#991b1b]">
                        {closeError}
                      </p>
                    )}

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setClosingId(null);
                          setCloseError(null);
                        }}
                        className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-1.5 text-xs font-semibold text-[#4a463e] hover:bg-[#ebe5d6] transition cursor-pointer"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        <span>Batal</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConfirmClose(pos)}
                        className="inline-flex items-center gap-1 rounded-sm bg-[#157347] px-3.5 py-1.5 text-xs font-bold text-[#fffdf8] hover:bg-[#0f5b38] transition cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Simpan &amp; Tutup Posisi</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
