"use client";

import { useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Coins,
  Info,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import type {
  DistributionRiskLevel,
  RegimeApiResponse,
  RegimeMode,
  RegimeSummary,
  RegimeZone,
} from "@/lib/types";
import {
  formatDateTimeId,
  formatNumber,
  regimeZoneLabel,
} from "@/lib/format";
import { regimeBadgeClasses } from "@/lib/uiStyles";

interface RegimeBannerProps {
  regime: RegimeApiResponse | null;
  loading: boolean;
  error?: string | null;
  regimeMode: RegimeMode;
  onChangeRegimeMode: (mode: RegimeMode) => void;
  onRefresh?: () => void;
}

function zoneBarClasses(zone: RegimeZone): string {
  switch (zone) {
    case "RISK_ON":
      return "bg-[#157347]";
    case "NEUTRAL":
      return "bg-[#b45309]";
    case "RISK_OFF":
      return "bg-[#b91c1c]";
  }
}

function ZoneIcon({ zone }: { zone: RegimeZone }) {
  if (zone === "RISK_ON") {
    return <ShieldCheck className="h-3.5 w-3.5 text-[#0f5b38] shrink-0" />;
  }
  if (zone === "RISK_OFF") {
    return <ShieldAlert className="h-3.5 w-3.5 text-[#991b1b] shrink-0" />;
  }
  return <Activity className="h-3.5 w-3.5 text-[#854d0e] shrink-0" />;
}

function RegimePill({
  title,
  summary,
  icon,
}: {
  title: string;
  summary: RegimeSummary;
  icon: React.ReactNode;
}) {
  const clampedScore = Math.max(0, Math.min(100, Math.round(summary.score)));

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded border border-[#cfc5b0] bg-[#fffdf8] px-3 py-1.5">
      <div className="flex items-center gap-1.5 min-w-0">
        {icon}
        <span className="text-xs font-semibold text-[#14221c] whitespace-nowrap">
          {title}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <span
          className={`inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[10px] font-extrabold tracking-wide ${regimeBadgeClasses(
            summary.zone
          )}`}
        >
          <ZoneIcon zone={summary.zone} />
          {regimeZoneLabel(summary.zone)}
        </span>

        <div className="flex items-center gap-1.5">
          <span className="text-xs font-bold font-mono text-[#14221c] tabular-nums">
            {clampedScore}
            <span className="text-[#5c584e] font-normal">/100</span>
          </span>
          <div className="hidden sm:block h-1.5 w-12 overflow-hidden rounded-full bg-[#e6dfd0]">
            <div
              className={`h-full rounded-full transition-all duration-300 ${zoneBarClasses(
                summary.zone
              )}`}
              style={{ width: `${clampedScore}%` }}
            />
          </div>
        </div>
      </div>

      <div className="text-[11px] text-[#5c584e] whitespace-nowrap tabular-nums">
        Maks{" "}
        <span className="font-bold font-mono text-[#14221c]">
          {summary.maxExposurePct}%
        </span>
      </div>
    </div>
  );
}

function RegimeDetailColumn({
  title,
  summary,
}: {
  title: string;
  summary: RegimeSummary;
}) {
  return (
    <div className="p-3.5 space-y-3 bg-[#fffdf8]">
      <div className="flex items-start justify-between gap-2 pb-2 border-b border-[#e6dfd0]">
        <div>
          <h4 className="text-sm font-bold text-[#14221c]">{title}</h4>
          <p className="text-xs text-[#5c584e] mt-0.5">{summary.postureLabel}</p>
        </div>
        <span
          className={`inline-flex items-center rounded-sm border px-2 py-0.5 text-[11px] font-bold font-mono tabular-nums ${regimeBadgeClasses(
            summary.zone
          )}`}
        >
          Skor {Math.round(summary.score)} · {regimeZoneLabel(summary.zone)}
        </span>
      </div>

      <p className="text-xs leading-relaxed text-[#14221c]">{summary.summary}</p>

      <div className="space-y-1.5">
        <div className="text-[11px] font-bold text-[#4a463e]">
          Rincian Indikator Makro
        </div>
        <div className="divide-y divide-[#e6dfd0] rounded-sm border border-[#cfc5b0] bg-[#f6f3eb]/60">
          {summary.components.map((comp) => (
            <div
              key={comp.name}
              className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-[#14221c] truncate">
                    {comp.name}
                  </span>
                  <span className="text-[10px] font-mono text-[#5c584e] tabular-nums shrink-0">
                    bobot {Math.round(comp.weight * 100)}%
                  </span>
                </div>
                <p className="text-[11px] text-[#5c584e] mt-0.5 leading-snug">
                  {comp.signal}
                </p>
              </div>
              <div className="shrink-0 text-right font-mono tabular-nums">
                {comp.available && comp.score !== null ? (
                  <span className="font-bold text-[#14221c]">
                    {Math.round(comp.score)}/100
                  </span>
                ) : (
                  <span className="text-[11px] text-[#5c584e]">N/A</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ddRiskClasses(risk: DistributionRiskLevel): string {
  switch (risk) {
    case "SEVERE":
      return "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]";
    case "HIGH":
      return "border-[#9a5b13] bg-[#fdf5e6] text-[#854d0e]";
    case "CAUTION":
      return "border-[#12231e]/40 bg-[#ebe5d6] text-[#14221c]";
    default:
      return "border-[#157347] bg-[#e7f5ee] text-[#0f5b38]";
  }
}

export default function RegimeBanner({
  regime,
  loading,
  error,
  regimeMode,
  onChangeRegimeMode,
  onRefresh,
}: RegimeBannerProps) {
  const [expanded, setExpanded] = useState(false);

  if (loading && !regime) {
    return (
      <section className="rounded-md border border-[#cfc5b0] bg-[#ebe5d6] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3 animate-pulse">
          <div className="flex flex-wrap items-center gap-3">
            <div className="h-8 w-64 rounded bg-[#dfd6c1]" />
            <div className="h-8 w-64 rounded bg-[#dfd6c1]" />
            <div className="h-8 w-36 rounded bg-[#dfd6c1]" />
          </div>
          <div className="h-8 w-32 rounded bg-[#dfd6c1]" />
        </div>
      </section>
    );
  }

  if (error && !regime) {
    return (
      <section className="rounded-md border border-[#b91c1c]/45 bg-[#fcecec] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs text-[#7f1d1d]">
          <ShieldAlert className="h-4 w-4 text-[#b91c1c] shrink-0" />
          <span>
            Gagal memuat kondisi pasar makro ({error}). Anda tetap dapat
            menganalisis aset individual.
          </span>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded border border-[#b91c1c] bg-[#fffdf8] px-3 py-1.5 text-xs font-semibold text-[#991b1b] hover:bg-[#fcecec] transition cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Coba Lagi
          </button>
        )}
      </section>
    );
  }

  if (!regime) return null;

  return (
    <section className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] overflow-hidden shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <RegimePill
            title="Pasar Saham"
            summary={regime.equity}
            icon={<TrendingUp className="h-3.5 w-3.5 text-[#12231e] shrink-0" />}
          />
          <RegimePill
            title="Pasar Crypto"
            summary={regime.crypto}
            icon={<Coins className="h-3.5 w-3.5 text-[#b45309] shrink-0" />}
          />

          <div className="flex items-center gap-1.5 rounded border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-1.5 text-xs">
            <span className="text-[#5c584e]">USD/IDR:</span>
            <span className="font-bold font-mono text-[#14221c] tabular-nums">
              Rp {formatNumber(Math.round(regime.usdIdrRate), 0)}
            </span>
            {regime.usdIdrFallback && (
              <span
                title="Menggunakan estimasi kurs cadangan karena sumber kurs sedang tidak tersedia"
                className="rounded border border-[#9a5b13]/40 bg-[#fdf5e6] px-1.5 py-0.5 text-[10px] font-semibold text-[#854d0e]"
              >
                Estimasi
              </span>
            )}
          </div>

          {regime.equity.marketCycle?.spyDistribution && (
            <div
              title="IBD Distribution Day Monitor (SPY 25 sesi terakhir) & Follow-Through Day Detector"
              className="flex flex-wrap items-center gap-1.5 rounded border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-1.5 text-[11px]"
            >
              <span className="text-[#5c584e] font-medium">IBD DD (SPY):</span>
              <span
                className={`rounded-sm border px-1.5 py-0.5 text-[10px] font-extrabold font-mono tabular-nums ${ddRiskClasses(
                  regime.equity.marketCycle.spyDistribution.riskLevel
                )}`}
              >
                {regime.equity.marketCycle.spyDistribution.d25} ·{" "}
                {regime.equity.marketCycle.spyDistribution.riskLevel}
              </span>
              {regime.equity.marketCycle.spyFtd && (
                <span className="text-[11px] font-medium text-[#14221c]">
                  · {regime.equity.marketCycle.spyFtd.labelId}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 ml-auto">
          <div
            title="Mode Adaptif (Pro): mengizinkan Safe-Haven, DCA Jangka Panjang, & RS Leader (risiko kecil 0,5%) saat Risk-Off. Mode Ketat: semua sinyal BELI saham/crypto diturunkan ke TUNGGU."
            className="inline-flex items-center rounded border border-[#cfc5b0] bg-[#f6f3eb] p-0.5 text-[11px]"
          >
            <button
              type="button"
              onClick={() => onChangeRegimeMode("adaptive")}
              className={`rounded-sm px-2.5 py-1 font-semibold transition cursor-pointer ${
                regimeMode === "adaptive"
                  ? "bg-[#12231e] text-[#f6f3eb]"
                  : "text-[#5c584e] hover:text-[#14221c]"
              }`}
            >
              Adaptif (Pro)
            </button>
            <button
              type="button"
              onClick={() => onChangeRegimeMode("strict")}
              className={`rounded-sm px-2.5 py-1 font-semibold transition cursor-pointer ${
                regimeMode === "strict"
                  ? "bg-[#b45309] text-white"
                  : "text-[#5c584e] hover:text-[#14221c]"
              }`}
            >
              Ketat (Kas)
            </button>
          </div>

          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              title="Perbarui kondisi pasar makro"
              aria-label="Perbarui kondisi pasar makro"
              className="inline-flex items-center justify-center rounded border border-[#cfc5b0] bg-[#fffdf8] p-2 text-[#5c584e] hover:text-[#14221c] hover:bg-[#f6f3eb] disabled:opacity-50 transition cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded border border-[#cfc5b0] bg-[#fffdf8] px-3 py-1.5 text-xs font-semibold text-[#14221c] hover:bg-[#f6f3eb] transition cursor-pointer"
          >
            <Info className="h-3.5 w-3.5 text-[#b45309]" />
            <span>{expanded ? "Tutup Detail" : "Apa Artinya Ini?"}</span>
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5 text-[#5c584e]" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 text-[#5c584e]" />
            )}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="border-t-2 border-[#cfc5b0] bg-[#f6f3eb] px-4 py-4 space-y-4">
          <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] overflow-hidden text-xs text-[#14221c]">
            <div className="p-3.5 space-y-1.5 border-b border-[#cfc5b0]">
              <div className="flex items-center gap-2 font-bold text-[#12231e]">
                <Info className="h-4 w-4 text-[#b45309] shrink-0" />
                <span>Panduan Pemula: Apa Itu Regime Gate (Kondisi Pasar)?</span>
              </div>
              <p className="leading-relaxed text-[#5c584e]">
                Sebelum membeli saham atau crypto, trader disiplin selalu melihat
                &ldquo;cuaca pasar&rdquo; terlebih dahulu. Membeli aset bagus saat
                pasar sedang badai (<strong className="text-[#991b1b]">RISK-OFF</strong>)
                sering berujung nyangkut. LiTrade menggunakan <em>Regime Gate</em>{" "}
                untuk menjaga ukuran modal Anda:
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-[#cfc5b0]">
              <div className="bg-[#e7f5ee] p-3">
                <div className="font-bold text-[#0f5b38]">
                  RISK-ON (Skor 80–100)
                </div>
                <p className="text-[11px] text-[#14221c] mt-0.5">
                  Tren pasar sehat &amp; kondusif. Boleh aktif mencari peluang
                  hingga batas eksposur maks 85%.
                </p>
              </div>
              <div className="bg-[#fdf5e6] p-3">
                <div className="font-bold text-[#854d0e]">
                  NETRAL (Skor 40–79)
                </div>
                <p className="text-[11px] text-[#14221c] mt-0.5">
                  Pasar campuran / sideways. Tetap selektif, pilih setup paling
                  kuat, jaga eksposur maks 50%.
                </p>
              </div>
              <div className="bg-[#fcecec] p-3">
                <div className="font-bold text-[#991b1b]">
                  RISK-OFF (Skor 0–39)
                </div>
                <p className="text-[11px] text-[#14221c] mt-0.5">
                  Tekanan jual tinggi (eksposur maks 20%). Di{" "}
                  <strong>Mode Adaptif</strong>, hanya Safe-Haven (Emas),
                  cicilan jangka panjang (DCA), dan RS Leader unggul yang lolos{" "}
                  <em>BELI SELEKTIF</em> (risiko 0,5%). Di{" "}
                  <strong>Mode Ketat</strong>, semua BELI diturunkan ke TUNGGU.
                </p>
              </div>
            </div>
          </div>

          <div className="rounded-sm border border-[#cfc5b0] overflow-hidden grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-[#cfc5b0]">
            <RegimeDetailColumn
              title="Pasar Saham (Global & IHSG)"
              summary={regime.equity}
            />
            <RegimeDetailColumn
              title="Pasar Crypto (BTC & Altcoin)"
              summary={regime.crypto}
            />
          </div>

          {regime.equity.marketCycle && (
            <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] overflow-hidden text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-[#ebe5d6]/65 border-b border-[#cfc5b0]">
                <span className="font-bold text-[#14221c]">
                  Siklus Pasar Resmi: IBD Distribution Days &amp; Follow-Through Day (FTD)
                </span>
                <span className="text-[10px] text-[#5c584e] font-mono">
                  ibd-distribution-day-monitor · ftd-detector
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#e6dfd0]">
                {[
                  {
                    label: "S&P 500 (SPY)",
                    dd: regime.equity.marketCycle.spyDistribution,
                    ftd: regime.equity.marketCycle.spyFtd,
                  },
                  {
                    label: "IHSG (^JKSE)",
                    dd: regime.equity.marketCycle.jkseDistribution,
                    ftd: regime.equity.marketCycle.jkseFtd,
                  },
                ].map((row) => (
                  <div
                    key={row.label}
                    className="bg-[#fffdf8] p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-[#14221c]">
                        {row.label}
                      </span>
                      {row.dd && (
                        <span
                          className={`rounded-sm border px-1.5 py-0.5 text-[10px] font-bold font-mono ${ddRiskClasses(
                            row.dd.riskLevel
                          )}`}
                        >
                          DD: {row.dd.riskLevel} (5H:{row.dd.d5} · 15H:{row.dd.d15} · 25H:{row.dd.d25})
                        </span>
                      )}
                    </div>
                    {row.ftd && (
                      <div className="text-[11px] text-[#5c584e]">
                        <strong className="text-[#14221c]">
                          FTD: {row.ftd.labelId}
                        </strong>{" "}
                        — {row.ftd.detail}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="text-[11px] text-[#5c584e] text-right font-mono">
            Diperbarui: {formatDateTimeId(regime.updatedAt)}
          </div>
        </div>
      )}
    </section>
  );
}
