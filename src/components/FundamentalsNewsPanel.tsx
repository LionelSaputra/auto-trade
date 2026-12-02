"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Building2,
  CalendarClock,
  Clock,
  ExternalLink,
  Newspaper,
  PieChart,
} from "lucide-react";
import type {
  AssetCategory,
  AssetFundamentals,
  Currency,
  NewsItem,
} from "@/lib/types";
import { formatDateTimeId, formatNumber, formatPct } from "@/lib/format";

interface FundamentalsNewsPanelProps {
  symbol: string;
  currency: Currency;
  category: AssetCategory;
  fundamentals?: AssetFundamentals | null;
  news?: NewsItem[];
}

function formatCompactMarketCap(
  value: number | null | undefined,
  currency: Currency
): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return "—";
  }

  if (currency === "IDR") {
    if (value >= 1e12) {
      const trillions = value / 1e12;
      const decimals = trillions >= 100 ? 0 : 1;
      return `Rp ${formatNumber(trillions, decimals, "id-ID")} T`;
    }
    if (value >= 1e9) {
      const billions = value / 1e9;
      const decimals = billions >= 100 ? 0 : 1;
      return `Rp ${formatNumber(billions, decimals, "id-ID")} M`;
    }
    if (value >= 1e6) {
      return `Rp ${formatNumber(value / 1e6, 1, "id-ID")} Jt`;
    }
    return `Rp ${formatNumber(Math.round(value), 0, "id-ID")}`;
  }

  if (value >= 1e12) {
    return `$${formatNumber(value / 1e12, 2, "en-US")} T`;
  }
  if (value >= 1e9) {
    return `$${formatNumber(value / 1e9, 2, "en-US")} B`;
  }
  if (value >= 1e6) {
    return `$${formatNumber(value / 1e6, 1, "en-US")} M`;
  }
  return `$${formatNumber(Math.round(value), 0, "en-US")}`;
}

function formatRelativeTimeId(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";

  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return "Baru saja";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} mnt lalu`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} jam lalu`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay} hari lalu`;
  return formatDateTimeId(iso);
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function formatCompactCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return "—";
  }
  if (value >= 1e9) return `${formatNumber(value / 1e9, 2, "en-US")} B`;
  if (value >= 1e6) return `${formatNumber(value / 1e6, 2, "en-US")} M`;
  if (value >= 1e3) return `${formatNumber(value / 1e3, 1, "en-US")} K`;
  return formatNumber(Math.round(value), 0, "en-US");
}

function sourceBadgeLabel(source: AssetFundamentals["source"]): string | null {
  if (source === "yahoo") return "Yahoo Finance";
  if (source === "fmp") return "FMP + Yahoo";
  if (source === "finnhub") return "Finnhub + Yahoo";
  return null;
}

export default function FundamentalsNewsPanel({
  symbol,
  currency,
  category,
  fundamentals,
  news = [],
}: FundamentalsNewsPanelProps) {
  const [expandBio, setExpandBio] = useState(false);

  const hasEquityFundamental =
    Boolean(fundamentals?.available) &&
    (fundamentals?.marketCap !== null ||
      fundamentals?.peRatio !== null ||
      fundamentals?.priceToBook !== null ||
      fundamentals?.dividendYieldPct !== null ||
      (fundamentals?.roePct !== null && fundamentals?.roePct !== undefined) ||
      (fundamentals?.revenueGrowthPct !== null &&
        fundamentals?.revenueGrowthPct !== undefined) ||
      Boolean(fundamentals?.sector) ||
      Boolean(fundamentals?.industry) ||
      Boolean(fundamentals?.businessSummary));

  const hasCryptoOrCommodityMetrics =
    Boolean(fundamentals?.available) &&
    (fundamentals?.marketCap !== null ||
      (fundamentals?.volume24h !== null &&
        fundamentals?.volume24h !== undefined) ||
      (fundamentals?.circulatingSupply !== null &&
        fundamentals?.circulatingSupply !== undefined) ||
      Boolean(fundamentals?.businessSummary));

  const visibleNews = news.slice(0, 5);
  const sectorLine = [fundamentals?.sector, fundamentals?.industry]
    .filter((s): s is string => Boolean(s && s.trim()))
    .join(" · ");
  const dataSourceText = sourceBadgeLabel(fundamentals?.source);

  return (
    <section className="sheet-ledger rounded-sm p-5">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left: Profil & Fundamental Ringkas (5 cols) */}
        <div className="xl:col-span-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2 rule-double-bottom pb-3">
            <div className="flex items-center gap-2">
              <div className="rounded-sm bg-[#ebe5d6] border border-[#cfc5b0] p-1.5 text-[#12231e]">
                <PieChart className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#14221c]">
                  Profil &amp; Fundamental Ringkas
                </h3>
                <p className="text-[11px] text-[#5c584e]">
                  {category === "crypto"
                    ? `Metrik pasar & profil ${symbol}`
                    : category === "commodity"
                      ? `Info kontrak & bursa ${symbol}`
                      : `Valuasi & kualitas bisnis ${symbol}`}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {dataSourceText && (
                <span className="rounded border border-[#157347]/40 bg-[#e7f5ee] px-1.5 py-0.5 text-[10px] font-semibold text-[#0f5b38]">
                  {dataSourceText}
                </span>
              )}
              {fundamentals?.exchange && (
                <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[10px] font-bold text-[#14221c]">
                  {fundamentals.exchange}
                </span>
              )}
            </div>
          </div>

          {category === "crypto" || category === "commodity" ? (
            !hasCryptoOrCommodityMetrics ? (
              <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-4 space-y-2">
                <div className="text-xs font-bold text-[#14221c]">
                  {category === "commodity"
                    ? "Instrumen Komoditas / Safe-Haven"
                    : "Metrik on-chain tidak tersedia penuh"}
                </div>
                <p className="text-[11px] leading-relaxed text-[#5c584e]">
                  Aset {category === "crypto" ? "crypto" : "komoditas"} tidak
                  memiliki PER/PBV perusahaan. Fokuskan evaluasi pada tren
                  harga, volatilitas, dan Regime Gate.
                </p>
                {fundamentals?.exchange && (
                  <div className="pt-1 text-[11px] text-[#5c584e]">
                    Bursa:{" "}
                    <span className="font-mono font-semibold text-[#14221c]">
                      {fundamentals.exchange}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2.5 font-mono tabular-nums">
                  {fundamentals?.marketCap !== null && (
                    <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                      <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                        Market Cap
                      </div>
                      <div className="mt-1 text-sm font-bold text-[#14221c]">
                        {formatCompactMarketCap(fundamentals?.marketCap, currency)}
                      </div>
                    </div>
                  )}
                  <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                    <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                      Volume 24 Jam
                    </div>
                    <div className="mt-1 text-sm font-bold text-[#14221c]">
                      {category === "crypto"
                        ? formatCompactMarketCap(fundamentals?.volume24h, currency)
                        : formatCompactCount(fundamentals?.volume24h)}
                    </div>
                  </div>
                  {category === "crypto" && (
                    <div className="col-span-2 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                      <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                        Suplai Beredar (Circulating Supply)
                      </div>
                      <div className="mt-1 text-sm font-bold text-[#14221c]">
                        {formatCompactCount(fundamentals?.circulatingSupply)}
                      </div>
                    </div>
                  )}
                </div>

                {fundamentals?.businessSummary && (
                  <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3.5 space-y-1.5">
                    <div className="text-[11px] font-bold text-[#4a463e]">
                      Deskripsi Aset
                    </div>
                    <p
                      className={`text-[11px] leading-relaxed text-[#4a463e] ${
                        expandBio ? "" : "line-clamp-4"
                      }`}
                    >
                      {fundamentals.businessSummary}
                    </p>
                    {fundamentals.businessSummary.length > 180 && (
                      <button
                        type="button"
                        onClick={() => setExpandBio((v) => !v)}
                        className="text-[11px] font-bold text-[#b45309] hover:text-[#9a5b13] cursor-pointer"
                      >
                        {expandBio ? "Ringkas" : "Lihat selengkapnya"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          ) : !hasEquityFundamental ? (
            <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-4 space-y-2">
              <div className="text-xs font-bold text-[#14221c]">
                Tidak tersedia untuk aset ini
              </div>
              <p className="text-[11px] leading-relaxed text-[#5c584e]">
                Data fundamental ringkas (Market Cap, PER, PBV, Dividen, ROE)
                belum tersedia dari sumber pasar untuk ticker ini.
              </p>
              {fundamentals?.exchange && (
                <div className="pt-1 text-[11px] text-[#5c584e]">
                  Bursa:{" "}
                  <span className="font-mono font-semibold text-[#14221c]">
                    {fundamentals.exchange}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 font-mono tabular-nums">
                <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                  <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                    Market Cap
                  </div>
                  <div className="mt-1 text-sm font-bold text-[#14221c]">
                    {formatCompactMarketCap(fundamentals?.marketCap, currency)}
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                  <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                    PER (P/E)
                  </div>
                  <div className="mt-1 text-sm font-bold text-[#14221c]">
                    {fundamentals?.peRatio !== null &&
                    fundamentals?.peRatio !== undefined &&
                    Number.isFinite(fundamentals.peRatio)
                      ? `${formatNumber(fundamentals.peRatio, 1, "id-ID")}x`
                      : "—"}
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                  <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                    PBV (P/B)
                  </div>
                  <div className="mt-1 text-sm font-bold text-[#14221c]">
                    {fundamentals?.priceToBook !== null &&
                    fundamentals?.priceToBook !== undefined &&
                    Number.isFinite(fundamentals.priceToBook)
                      ? `${formatNumber(fundamentals.priceToBook, 2, "id-ID")}x`
                      : "—"}
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                  <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                    Dividen Yield
                  </div>
                  <div className="mt-1 text-sm font-bold text-[#157347]">
                    {fundamentals?.dividendYieldPct !== null &&
                    fundamentals?.dividendYieldPct !== undefined &&
                    Number.isFinite(fundamentals.dividendYieldPct)
                      ? `${formatNumber(fundamentals.dividendYieldPct, 2, "id-ID")}%`
                      : "—"}
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                  <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                    ROE
                  </div>
                  <div
                    className={`mt-1 text-sm font-bold ${
                      fundamentals?.roePct !== null &&
                      fundamentals?.roePct !== undefined
                        ? fundamentals.roePct >= 15
                          ? "text-[#157347]"
                          : fundamentals.roePct < 0
                            ? "text-[#b91c1c]"
                            : "text-[#14221c]"
                        : "text-[#14221c]"
                    }`}
                  >
                    {fundamentals?.roePct !== null &&
                    fundamentals?.roePct !== undefined &&
                    Number.isFinite(fundamentals.roePct)
                      ? `${formatNumber(fundamentals.roePct, 1, "id-ID")}%`
                      : "—"}
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3">
                  <div className="font-sans text-[11px] font-medium text-[#4a463e]">
                    Growth Pendapatan
                  </div>
                  <div
                    className={`mt-1 text-sm font-bold ${
                      fundamentals?.revenueGrowthPct !== null &&
                      fundamentals?.revenueGrowthPct !== undefined
                        ? fundamentals.revenueGrowthPct >= 0
                          ? "text-[#157347]"
                          : "text-[#b91c1c]"
                        : "text-[#14221c]"
                    }`}
                  >
                    {fundamentals?.revenueGrowthPct !== null &&
                    fundamentals?.revenueGrowthPct !== undefined &&
                    Number.isFinite(fundamentals.revenueGrowthPct)
                      ? formatPct(fundamentals.revenueGrowthPct, 1)
                      : "—"}
                  </div>
                </div>
              </div>

              <div className="rounded-sm border border-[#cfc5b0] bg-[#f3ebd9] px-3.5 py-2.5 flex items-start gap-2.5 text-xs">
                <Building2 className="h-4 w-4 text-[#4a463e] shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#4a463e]">
                    <span className="font-semibold">Sektor &amp; Industri</span>
                    <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums text-[#14221c]">
                      {fundamentals?.epsGrowthPct !== null &&
                        fundamentals?.epsGrowthPct !== undefined && (
                          <span>
                            EPS Growth:{" "}
                            <strong
                              className={
                                fundamentals.epsGrowthPct >= 0
                                  ? "text-[#157347]"
                                  : "text-[#b91c1c]"
                              }
                            >
                              {formatPct(fundamentals.epsGrowthPct, 1)}
                            </strong>
                          </span>
                        )}
                      {fundamentals?.freeCashflow !== null &&
                        fundamentals?.freeCashflow !== undefined && (
                          <span>
                            FCF:{" "}
                            <strong
                              className={
                                fundamentals.freeCashflow >= 0
                                  ? "text-[#157347]"
                                  : "text-[#b91c1c]"
                              }
                            >
                              {fundamentals.freeCashflow < 0 ? "-" : ""}
                              {formatCompactMarketCap(
                                Math.abs(fundamentals.freeCashflow),
                                currency
                              )}
                            </strong>
                          </span>
                        )}
                      {fundamentals?.payoutRatioPct !== null &&
                        fundamentals?.payoutRatioPct !== undefined && (
                          <span>
                            Payout:{" "}
                            <strong>
                              {formatNumber(
                                fundamentals.payoutRatioPct,
                                0,
                                "id-ID"
                              )}
                              %
                            </strong>
                          </span>
                        )}
                      {fundamentals?.profitMarginPct !== null &&
                        fundamentals?.profitMarginPct !== undefined && (
                          <span>
                            Margin Laba:{" "}
                            <strong>
                              {formatNumber(
                                fundamentals.profitMarginPct,
                                1,
                                "id-ID"
                              )}
                              %
                            </strong>
                          </span>
                        )}
                      {fundamentals?.debtToEquity !== null &&
                        fundamentals?.debtToEquity !== undefined && (
                          <span>
                            DER:{" "}
                            <strong>
                              {formatNumber(
                                fundamentals.debtToEquity,
                                2,
                                "id-ID"
                              )}
                              x
                            </strong>
                          </span>
                        )}
                    </div>
                  </div>
                  <div className="text-xs font-bold text-[#14221c] leading-snug">
                    {sectorLine || "Tidak tersedia"}
                  </div>
                </div>
              </div>

              {fundamentals?.upcomingEarningsDate &&
                typeof fundamentals.daysToEarnings === "number" && (
                  <div
                    className={`rounded-sm border px-3.5 py-2.5 flex items-start gap-2 text-xs ${
                      fundamentals.daysToEarnings <= 14
                        ? "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]"
                        : "border-[#cfc5b0] bg-[#ebe5d6] text-[#14221c]"
                    }`}
                  >
                    {fundamentals.daysToEarnings <= 14 ? (
                      <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0 mt-0.5" />
                    ) : (
                      <CalendarClock className="h-4 w-4 text-[#12231e] shrink-0 mt-0.5" />
                    )}
                    <div className="leading-snug">
                      <strong>
                        Jadwal Laporan Keuangan (Earnings):{" "}
                        {fundamentals.upcomingEarningsDate} (H-
                        {fundamentals.daysToEarnings})
                      </strong>
                      {fundamentals.daysToEarnings <= 14 && (
                        <span className="block text-[11px] text-[#854d0e] mt-0.5">
                          Waspada risiko gap harga pasca-rilis earnings — metode
                          Minervini/IBD menyarankan tidak membuka posisi swing
                          besar tepat sebelum rilis laba.
                        </span>
                      )}
                    </div>
                  </div>
                )}

              {fundamentals?.businessSummary && (
                <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3.5 space-y-1.5">
                  <div className="text-[11px] font-bold text-[#4a463e]">
                    Profil Bisnis Ringkas
                  </div>
                  <p
                    className={`text-[11px] leading-relaxed text-[#4a463e] ${
                      expandBio ? "" : "line-clamp-3"
                    }`}
                  >
                    {fundamentals.businessSummary}
                  </p>
                  {fundamentals.businessSummary.length > 160 && (
                    <button
                      type="button"
                      onClick={() => setExpandBio((v) => !v)}
                      className="text-[11px] font-bold text-[#b45309] hover:text-[#9a5b13] cursor-pointer"
                    >
                      {expandBio ? "Ringkas" : "Lihat selengkapnya"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right: Berita & Katalis Terbaru (7 cols) */}
        <div className="xl:col-span-7 space-y-3.5 xl:border-l xl:border-[#cfc5b0] xl:pl-5">
          <div className="flex items-center justify-between gap-2 rule-double-bottom pb-3">
            <div className="flex items-center gap-2">
              <div className="rounded-sm bg-[#ebe5d6] border border-[#cfc5b0] p-1.5 text-[#12231e]">
                <Newspaper className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#14221c]">
                  Berita &amp; Katalis Terbaru
                </h3>
                <p className="text-[11px] text-[#5c584e]">
                  Pantau sentimen dan katalis terkini untuk {symbol}
                </p>
              </div>
            </div>
            <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[10px] font-bold text-[#14221c] tabular-nums">
              {visibleNews.length} berita
            </span>
          </div>

          {visibleNews.length === 0 ? (
            <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-5 text-center text-xs text-[#5c584e]">
              Belum ada berita terbaru yang tersedia untuk {symbol}.
            </div>
          ) : (
            <ul className="space-y-2">
              {visibleNews.map((item, idx) => {
                const safeLink = isSafeHttpUrl(item.link);
                const relTime = formatRelativeTimeId(item.publishedAt);
                const content = (
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <p className="text-xs font-semibold text-[#14221c] group-hover:text-[#9a5b13] transition leading-snug line-clamp-2">
                        {item.title}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#5c584e]">
                        <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-1.5 py-0.5 text-[10px] font-semibold text-[#14221c]">
                          {item.publisher || "Pasar"}
                        </span>
                        {relTime && (
                          <span className="inline-flex items-center gap-1 font-mono text-[10px] text-[#5c584e]">
                            <Clock className="h-3 w-3" />
                            {relTime}
                          </span>
                        )}
                      </div>
                    </div>
                    {safeLink && (
                      <ExternalLink className="h-3.5 w-3.5 text-[#5c584e] group-hover:text-[#9a5b13] shrink-0 mt-0.5 transition" />
                    )}
                  </div>
                );

                return (
                  <li key={`${item.link || item.title}-${idx}`}>
                    {safeLink ? (
                      <a
                        href={item.link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="group block rounded-sm border border-[#cfc5b0] bg-[#fffdf8] hover:border-[#b45309] hover:bg-[#f3ebd9] px-3.5 py-2.5 transition"
                      >
                        {content}
                      </a>
                    ) : (
                      <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3.5 py-2.5">
                        {content}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
