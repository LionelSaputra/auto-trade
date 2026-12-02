"use client";

import { useMemo } from "react";
import { BarChart2, BookOpen } from "lucide-react";
import { computePerformanceDigest } from "@/lib/discipline";
import type { ClosedTrade } from "@/lib/types";
import {
  formatDateTimeId,
  formatNumber,
  formatPct,
  formatPrice,
  formatQuantity,
  formatSignedPrice,
  horizonLabel,
  regimeZoneLabel,
} from "@/lib/format";
import { regimeBadgeClasses } from "@/lib/uiStyles";

interface TradeJournalSectionProps {
  closedTrades: ClosedTrade[];
}

function exitReasonStyle(reason: string): string {
  const lower = reason.toLowerCase();
  if (lower.includes("target")) {
    return "bg-[#e7f5ee] text-[#0f5b38] border-[#157347]/45";
  }
  if (lower.includes("stop")) {
    return "bg-[#fcecec] text-[#991b1b] border-[#b91c1c]/45";
  }
  return "bg-[#ebe5d6] text-[#4a463e] border-[#cfc5b0]";
}

export default function TradeJournalSection({
  closedTrades,
}: TradeJournalSectionProps) {
  const digest = useMemo(
    () => computePerformanceDigest(closedTrades),
    [closedTrades]
  );

  return (
    <section className="sheet-ledger rounded-sm overflow-hidden">
      <div className="px-5 py-4 rule-double-bottom bg-[#fffdf8] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-[#b45309]" />
          <h3 className="text-sm font-bold text-[#14221c]">
            Jurnal Trading (Riwayat Selesai)
          </h3>
          <span className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[11px] font-bold text-[#14221c] tabular-nums">
            {closedTrades.length}
          </span>
        </div>
        <span className="text-[11px] text-[#5c584e]">
          Catatan evaluasi untuk melatih konsistensi
        </span>
      </div>

      {digest.totalTrades > 0 && (
        <div className="rule-double-bottom bg-[#ebe5d6]/70">
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 border-b border-[#cfc5b0] text-xs">
            <div className="flex items-center gap-1.5 font-bold text-[#14221c]">
              <BarChart2 className="h-3.5 w-3.5 text-[#b45309]" />
              <span>Ringkasan Performa Jurnal (Weekly Performance Digest)</span>
            </div>
            <span className="text-[10px] font-mono text-[#5c584e]">
              weekly-performance-digest
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y lg:divide-y-0 sm:divide-x divide-[#cfc5b0] bg-[#fffdf8] text-xs font-mono tabular-nums">
            <div className="p-3">
              <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                Win Rate
              </div>
              <div className="mt-0.5 font-bold text-[#14221c]">
                {formatNumber(digest.winRatePct, 1, "en-US")}%{" "}
                <span className="text-[10px] font-normal text-[#5c584e]">
                  ({digest.wins}W/{digest.losses}L)
                </span>
              </div>
            </div>
            <div className="p-3 border-l lg:border-l-0 border-[#cfc5b0]">
              <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                Profit Factor
              </div>
              <div
                className={`mt-0.5 font-bold ${
                  digest.profitFactor >= 1.2
                    ? "text-[#157347]"
                    : digest.profitFactor >= 1
                      ? "text-[#854d0e]"
                      : "text-[#b91c1c]"
                }`}
              >
                {formatNumber(digest.profitFactor, 2, "en-US")}x
              </div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                Expectancy
              </div>
              <div
                className={`mt-0.5 font-bold ${
                  digest.expectancyPct > 0
                    ? "text-[#157347]"
                    : digest.expectancyPct < 0
                      ? "text-[#b91c1c]"
                      : "text-[#14221c]"
                }`}
              >
                {formatPct(digest.expectancyPct, 2)}
              </div>
            </div>
            <div className="p-3 border-l lg:border-l-0 border-[#cfc5b0]">
              <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                Rata-rata R
              </div>
              <div className="mt-0.5 font-bold text-[#12231e]">
                {digest.avgRMultiple !== null
                  ? `${digest.avgRMultiple >= 0 ? "+" : ""}${formatNumber(
                      digest.avgRMultiple,
                      2,
                      "en-US"
                    )}R`
                  : "—"}
              </div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                WR Swing / Invest
              </div>
              <div className="mt-0.5 font-bold text-[#14221c]">
                {digest.shortTermWinRatePct !== null
                  ? `${formatNumber(digest.shortTermWinRatePct, 0, "en-US")}%`
                  : "—"}{" "}
                /{" "}
                {digest.longTermWinRatePct !== null
                  ? `${formatNumber(digest.longTermWinRatePct, 0, "en-US")}%`
                  : "—"}
              </div>
            </div>
            <div className="p-3 border-l lg:border-l-0 border-[#cfc5b0]">
              <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                Exit Terbaik
              </div>
              <div className="mt-0.5 font-sans font-bold text-[#0f5b38] truncate">
                {digest.bestExitReason ?? "—"}
              </div>
            </div>
          </div>
        </div>
      )}

      {closedTrades.length === 0 ? (
        <div className="p-8 text-center text-xs text-[#5c584e]">
          Belum ada riwayat trade yang ditutup. Saat Anda menutup posisi
          simulasi, catatan thesis dan pelajaran akan tersimpan otomatis di
          sini.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="rule-double-bottom bg-[#ebe5d6] text-[11px] font-bold text-[#14221c]">
                <th className="py-3 px-4 font-bold">Aset &amp; Waktu</th>
                <th className="py-3 px-4 font-bold">Regime Entry</th>
                <th className="py-3 px-4 font-bold text-right">
                  Entry → Exit
                </th>
                <th className="py-3 px-4 font-bold text-right">
                  Biaya (Fee)
                </th>
                <th className="py-3 px-4 font-bold text-right">
                  P&amp;L Bersih
                </th>
                <th className="py-3 px-4 font-bold">Alasan Keluar</th>
                <th className="py-3 px-4 font-bold">
                  Thesis &amp; Pelajaran (Postmortem)
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e6dfd0] text-xs">
              {closedTrades.map((trade) => {
                const isIdx = trade.category === "idx_stock";
                const win = trade.realizedPnl > 0;
                const loss = trade.realizedPnl < 0;
                const entryFee =
                  typeof trade.entryFee === "number" &&
                  Number.isFinite(trade.entryFee)
                    ? trade.entryFee
                    : 0;
                const exitFee =
                  typeof trade.exitFee === "number" &&
                  Number.isFinite(trade.exitFee)
                    ? trade.exitFee
                    : 0;
                const totalFees =
                  typeof trade.totalFees === "number" &&
                  Number.isFinite(trade.totalFees)
                    ? trade.totalFees
                    : entryFee + exitFee;

                return (
                  <tr
                    key={trade.id}
                    className="hover:bg-[#f3ebd9] transition align-top"
                  >
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <div className="font-mono font-extrabold text-[#14221c]">
                        {trade.symbol}
                      </div>
                      <div className="font-mono text-[11px] text-[#4a463e]">
                        {formatQuantity(trade.quantity, isIdx, trade.lots)}
                      </div>
                      <div className="font-mono text-[10px] text-[#5c584e] mt-0.5">
                        Tutup: {formatDateTimeId(trade.closedAt)}
                      </div>
                    </td>

                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <span
                        className={`inline-flex rounded border px-2 py-0.5 text-[10px] font-bold ${regimeBadgeClasses(
                          trade.regimeAtEntry
                        )}`}
                      >
                        {regimeZoneLabel(trade.regimeAtEntry)}
                      </span>
                      <div className="text-[10px] text-[#5c584e] mt-1">
                        {horizonLabel(trade.horizon)}
                      </div>
                    </td>

                    <td className="py-3.5 px-4 text-right whitespace-nowrap font-mono tabular-nums">
                      <div className="text-[#4a463e]">
                        {formatPrice(trade.entryPrice, trade.currency)}
                      </div>
                      <div className="text-[#14221c] font-bold mt-0.5">
                        → {formatPrice(trade.exitPrice, trade.currency)}
                      </div>
                      {(typeof trade.maePct === "number" ||
                        typeof trade.mfePct === "number") && (
                        <div className="text-[10px] text-[#5c584e] mt-0.5">
                          <span className="text-[#991b1b]">
                            MAE {formatPct(trade.maePct ?? 0, 1)}
                          </span>{" "}
                          ·{" "}
                          <span className="text-[#0f5b38]">
                            MFE {formatPct(trade.mfePct ?? 0, 1)}
                          </span>
                        </div>
                      )}
                    </td>

                    <td className="py-3.5 px-4 text-right whitespace-nowrap font-mono tabular-nums">
                      <div className="font-semibold text-[#14221c]">
                        {formatPrice(totalFees, trade.currency)}
                      </div>
                      {(entryFee > 0 || exitFee > 0) && (
                        <div className="text-[10px] text-[#5c584e] mt-0.5">
                          B {formatPrice(entryFee, trade.currency)} · J{" "}
                          {formatPrice(exitFee, trade.currency)}
                        </div>
                      )}
                    </td>

                    <td className="py-3.5 px-4 text-right whitespace-nowrap font-mono tabular-nums">
                      <div
                        className={`font-extrabold ${
                          win
                            ? "text-[#157347]"
                            : loss
                            ? "text-[#b91c1c]"
                            : "text-[#4a463e]"
                        }`}
                      >
                        {formatSignedPrice(trade.realizedPnl, trade.currency)}
                      </div>
                      <div
                        className={`text-[11px] font-semibold ${
                          win
                            ? "text-[#157347]"
                            : loss
                            ? "text-[#b91c1c]"
                            : "text-[#5c584e]"
                        }`}
                      >
                        {formatPct(trade.realizedPnlPct)}
                      </div>
                    </td>

                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <span
                        className={`inline-flex rounded border px-2 py-0.5 text-[11px] font-semibold ${exitReasonStyle(
                          trade.exitReason
                        )}`}
                      >
                        {trade.exitReason}
                      </span>
                    </td>

                    <td className="py-3.5 px-4 min-w-[260px] max-w-md space-y-1.5">
                      <div className="text-[11px] text-[#4a463e] leading-snug">
                        <span className="font-bold text-[#14221c]">
                          Thesis:{" "}
                        </span>
                        {trade.thesis}
                      </div>
                      <div className="rounded-sm border border-[#cfc5b0] bg-[#f3ebd9] px-2.5 py-1.5 text-[11px] text-[#14221c] leading-snug">
                        <span className="font-bold text-[#9a5b13]">
                          Pelajaran:{" "}
                        </span>
                        {trade.postmortem}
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
  );
}
