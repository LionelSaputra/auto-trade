"use client";

import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  History,
  Info,
  ShieldAlert,
  Target,
  TrendingUp,
} from "lucide-react";
import type {
  RecommendationResult,
  Signal,
} from "@/lib/types";
import {
  formatDateTimeId,
  formatNumber,
  formatPct,
  formatPrice,
  horizonLabel,
  regimeZoneLabel,
  riskLabel,
} from "@/lib/format";
import {
  riskBadgeClasses,
  signalBadgeClasses,
  signalBarClasses,
} from "@/lib/uiStyles";

interface RecommendationCardProps {
  recommendation: RecommendationResult;
}

function SignalIcon({ signal }: { signal: Signal }) {
  if (signal === "BUY") return <TrendingUp className="h-5 w-5" />;
  if (signal === "HOLD") return <Clock className="h-5 w-5" />;
  return <ShieldAlert className="h-5 w-5" />;
}

function explainRsi(rsi: number | null): string {
  if (rsi === null) return "Data historis belum cukup untuk menghitung RSI 14.";
  if (rsi > 72)
    return "Jenuh beli (overbought) — rawan koreksi, hindari kejar harga.";
  if (rsi >= 55)
    return "Momentum beli kuat dan cenderung positif.";
  if (rsi >= 35)
    return "Area netral / pullback sehat untuk mulai memantau entry.";
  return "Jenuh jual (oversold) — tekanan jual ekstrem, tunggu konfirmasi pantulan.";
}

function explainSma(
  label: string,
  smaValue: number | null,
  price: number
): string {
  if (smaValue === null || smaValue <= 0) {
    return `Data belum cukup untuk menghitung rata-rata ${label}.`;
  }
  const diffPct = ((price - smaValue) / smaValue) * 100;
  if (diffPct >= 0) {
    return `Harga berada ${formatPct(diffPct, 1)} di atas ${label} (tren cenderung positif).`;
  }
  return `Harga berada ${formatPct(diffPct, 1)} di bawah ${label} (tren masih tertekan).`;
}

function explainVol(vol: number | null): string {
  if (vol === null) return "Data volatilitas belum tersedia.";
  if (vol >= 60)
    return "Volatilitas sangat tinggi — ukuran posisi wajib kecil dan disiplin stop-loss.";
  if (vol >= 30)
    return "Volatilitas menengah — pergerakan cukup aktif, cocok untuk swing terukur.";
  return "Volatilitas relatif tenang — fluktuasi harian lebih stabil.";
}

function explainRs(
  rs: number | null | undefined,
  bench: string | null | undefined
): string {
  const benchName = bench || "indeks acuan";
  if (rs === null || rs === undefined || !Number.isFinite(rs)) {
    return `Data perbandingan 20 sesi terhadap ${benchName} belum tersedia.`;
  }
  if (rs >= 5) {
    return `Sangat unggul (+${rs.toFixed(1)}% vs ${benchName}) — berstatus RS Leader.`;
  }
  if (rs >= 2) {
    return `Mengungguli ${benchName} (+${rs.toFixed(1)}%) dalam 20 sesi terakhir.`;
  }
  if (rs <= -5) {
    return `Tertinggal cukup jauh (${rs.toFixed(1)}% vs ${benchName}) — kekuatan relatif lemah.`;
  }
  return `Bergerak relatif sejalan dengan ${benchName} dalam 20 sesi terakhir.`;
}

export default function RecommendationCard({
  recommendation,
}: RecommendationCardProps) {
  const {
    meta,
    horizon,
    signal,
    signalLabelId,
    confidence,
    riskLevel,
    indicators,
    levels,
    regimeUsed,
    regimeDowngraded,
    score,
    setupLabel,
    buyStyle,
    suggestedRiskPct,
    backtest,
    skillSignals,
    summary,
    reasons,
    warnings,
    disclaimer,
    updatedAt,
  } = recommendation;

  const clampedConfidence = Math.max(0, Math.min(100, Math.round(confidence)));

  const slDiffPct =
    indicators.price > 0
      ? ((levels.stopLoss - indicators.price) / indicators.price) * 100
      : 0;
  const tp1DiffPct =
    indicators.price > 0
      ? ((levels.target1 - indicators.price) / indicators.price) * 100
      : 0;
  const tp2DiffPct =
    indicators.price > 0
      ? ((levels.target2 - indicators.price) / indicators.price) * 100
      : 0;

  return (
    <section className="sheet-ledger rounded-sm p-5 space-y-5">
      {/* Top Signal & Metadata Row */}
      <div className="flex flex-wrap items-start justify-between gap-4 rule-double-bottom pb-4">
        <div className="flex flex-wrap items-center gap-3.5">
          <div
            className={`intaglio-stamp inline-flex items-center gap-2.5 rounded-sm px-4 py-2.5 ${signalBadgeClasses(
              signal
            )}`}
          >
            <SignalIcon signal={signal} />
            <div className="text-lg font-extrabold tracking-wide leading-none">
              {signalLabelId}
            </div>
          </div>

          {/* Confidence Meter */}
          <div className="min-w-[180px] rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3.5 py-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[#4a463e]">Keyakinan Sinyal</span>
              <span className="font-mono font-bold text-[#14221c] tabular-nums">
                {clampedConfidence}%
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-xs bg-[#fffdf8] border border-[#cfc5b0]">
              <div
                className={`h-full transition-all duration-300 ${signalBarClasses(
                  signal
                )}`}
                style={{ width: `${clampedConfidence}%` }}
              />
            </div>
          </div>
        </div>

        {/* Badges: Risk, Quant Engine, Setup, RS, Horizon */}
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center rounded-sm border px-2.5 py-1 text-xs font-bold ${riskBadgeClasses(
              riskLevel
            )}`}
          >
            {riskLabel(riskLevel)}
          </span>

          <span className="inline-flex items-center gap-1.5 rounded-sm border border-[#12231e]/35 bg-[#ebe5d6] px-2.5 py-1 text-xs font-bold text-[#14221c]">
            <Cpu className="h-3.5 w-3.5 text-[#b45309]" />
            <span>
              Mesin Kuantitatif · Instan
              {typeof score === "number" ? ` · Skor ${score}/100` : ""}
            </span>
          </span>

          {setupLabel && (
            <span className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-1 text-xs font-semibold text-[#14221c]">
              <Activity className="h-3.5 w-3.5 text-[#157347]" />
              <span>Setup: {setupLabel}</span>
            </span>
          )}

          {indicators.relativeStrength20dPct !== null &&
            indicators.relativeStrength20dPct !== undefined && (
              <span
                className={`inline-flex items-center rounded-sm border px-2.5 py-1 font-mono text-xs font-bold tabular-nums ${
                  indicators.relativeStrength20dPct >= 2
                    ? "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]"
                    : indicators.relativeStrength20dPct <= -3
                      ? "border-[#b91c1c]/45 bg-[#fcecec] text-[#991b1b]"
                      : "border-[#cfc5b0] bg-[#fffdf8] text-[#14221c]"
                }`}
              >
                RS 20H vs {indicators.benchmarkSymbol ?? "Indeks"}:{" "}
                {formatPct(indicators.relativeStrength20dPct, 1)}
              </span>
            )}

          <span className="inline-flex items-center rounded-sm border border-[#cfc5b0] bg-[#f6f3eb] px-2.5 py-1 text-xs font-medium text-[#4a463e]">
            {horizonLabel(horizon)}
          </span>
        </div>
      </div>

      {/* Adaptive Pro Buy Style Callout */}
      {signal === "BUY" &&
        (buyStyle === "selective" ||
          buyStyle === "dca" ||
          buyStyle === "safe_haven") && (
          <div className="rounded-sm border border-[#157347]/45 bg-[#e7f5ee] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[#14221c]">
            <div>
              <strong className="text-[#0f5b38]">{signalLabelId}:</strong>{" "}
              {buyStyle === "selective"
                ? `Lolos saringan RS Leader saat pasar Risk-Off. Wajib batasi risiko ${suggestedRiskPct ?? 0.5}% per trade dan total eksposur maks ${regimeUsed.maxExposurePct}%.`
                : buyStyle === "dca"
                  ? `Cocok untuk akumulasi bertahap (cicil 3–4 tahap) dengan eksposur maks ${regimeUsed.maxExposurePct}% selama pasar masih Risk-Off.`
                  : "Aset safe-haven/lindung nilai tetap dipantau positif saat pasar berisiko. Tetap disiplin stop-loss terukur."}
            </div>
          </div>
        )}

      {/* Regime Gate Downgrade Notice */}
      {regimeDowngraded && (
        <div className="rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-4 py-3 flex items-start gap-3">
          <ShieldAlert className="h-5 w-5 text-[#991b1b] shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed text-[#7f1d1d]">
            <div className="font-bold text-[#991b1b]">
              Regime Gate Aktif: Sinyal Diturunkan ke TUNGGU
            </div>
            <p className="mt-0.5">
              Secara teknikal aset ini terlihat menarik, namun kondisi pasar{" "}
              {regimeUsed.market === "crypto" ? "crypto" : "saham"} saat ini
              berada di zona{" "}
              <strong>{regimeZoneLabel(regimeUsed.zone)}</strong> (skor{" "}
              {Math.round(regimeUsed.score)}/100, batas eksposur maks{" "}
              {regimeUsed.maxExposurePct}%). Demi melindungi modal pemula,
              sinyal <strong>BELI</strong> diturunkan otomatis menjadi{" "}
              <strong>TUNGGU</strong>.
            </p>
          </div>
        </div>
      )}

      {/* Plain Indonesian Summary */}
      <div className="rounded-sm border border-[#cfc5b0] bg-[#f3ebd9] p-4">
        <div className="text-xs font-bold text-[#12231e] mb-1">
          Ringkasan untuk Pemula
        </div>
        <p className="text-sm leading-relaxed text-[#14221c]">{summary}</p>
      </div>

      {/* Educational Trade Levels (Flush Broadsheet Ledger) */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex items-center gap-1.5 text-xs font-bold text-[#14221c]">
            <Target className="h-4 w-4 text-[#b45309] shrink-0" />
            <span>Rencana Level Edukatif (Entry, Stop-Loss &amp; Target)</span>
          </div>
          <span className="font-mono text-[11px] text-[#5c584e] whitespace-nowrap">
            Diperbarui {formatDateTimeId(updatedAt)}
          </span>
        </div>

        <div className="rounded-sm border border-[#cfc5b0] overflow-hidden grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 divide-y xl:divide-y-0 sm:divide-x divide-[#cfc5b0]">
          <div className="bg-[#ebe5d6] p-3">
            <div className="text-[11px] font-semibold text-[#4a463e]">
              Zona Entry
            </div>
            <div className="mt-1 font-mono text-xs font-extrabold text-[#12231e] tabular-nums leading-snug">
              {formatPrice(levels.entryLow, meta.currency)}
              <span className="text-[#5c584e] font-normal"> – </span>
              {formatPrice(levels.entryHigh, meta.currency)}
            </div>
            <div className="mt-1 text-[10px] text-[#5c584e]">
              Area cicil pantau
            </div>
          </div>

          <div className="bg-[#fcecec] p-3 border-l xl:border-l-0 border-[#cfc5b0]">
            <div className="text-[11px] font-semibold text-[#991b1b]">
              Stop-Loss (Batas Rugi)
            </div>
            <div className="mt-1 font-mono text-sm font-extrabold text-[#991b1b] tabular-nums">
              {formatPrice(levels.stopLoss, meta.currency)}
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-[#7f1d1d] tabular-nums">
              {formatPct(slDiffPct, 1)} dari harga kini
            </div>
          </div>

          <div className="bg-[#e7f5ee] p-3">
            <div className="text-[11px] font-semibold text-[#0f5b38]">
              {horizon === "long_term"
                ? "Milestone 1 (Evaluasi)"
                : "Target 1 (TP1)"}
            </div>
            <div className="mt-1 font-mono text-sm font-extrabold text-[#0f5b38] tabular-nums">
              {formatPrice(levels.target1, meta.currency)}
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-[#157347] tabular-nums">
              {formatPct(tp1DiffPct, 1)} potensi
            </div>
          </div>

          <div className="bg-[#e7f5ee] p-3 border-l xl:border-l-0 border-[#cfc5b0]">
            <div className="text-[11px] font-semibold text-[#0f5b38]">
              {horizon === "long_term"
                ? "Milestone 2 (Evaluasi)"
                : "Target 2 (TP2)"}
            </div>
            <div className="mt-1 font-mono text-sm font-extrabold text-[#0f5b38] tabular-nums">
              {formatPrice(levels.target2, meta.currency)}
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-[#157347] tabular-nums">
              {formatPct(tp2DiffPct, 1)} potensi
            </div>
          </div>

          <div className="col-span-2 sm:col-span-1 bg-[#fffdf8] p-3">
            <div className="text-[11px] font-semibold text-[#4a463e]">
              Risk : Reward
            </div>
            <div className="mt-1 font-mono text-sm font-extrabold text-[#14221c] tabular-nums">
              1 : {formatNumber(levels.riskRewardRatio, 2, "en-US")}
            </div>
            <div className="mt-0.5 text-[10px] text-[#5c584e]">
              {levels.riskRewardRatio >= 1.5
                ? "Rasio imbal hasil menarik"
                : "Rasio cenderung ketat"}
            </div>
          </div>
        </div>
      </div>

      {/* Kenapa? & Risiko / Peringatan (Flush Split Ledger) */}
      <div className="rounded-sm border border-[#cfc5b0] overflow-hidden grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#cfc5b0]">
        <div className="bg-[#e7f5ee]/55 p-4 space-y-2.5">
          <h4 className="flex items-center gap-2 text-xs font-bold text-[#0f5b38]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>Kenapa Sinyal Ini Muncul?</span>
          </h4>
          {reasons.length === 0 ? (
            <p className="text-xs text-[#4a463e]">
              Belum ada faktor pendukung dominan.
            </p>
          ) : (
            <ul className="space-y-2">
              {reasons.map((item, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2 text-xs leading-relaxed text-[#14221c]"
                >
                  <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#157347] shrink-0" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="bg-[#fdf5e6]/75 p-4 space-y-2.5">
          <h4 className="flex items-center gap-2 text-xs font-bold text-[#854d0e]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>Risiko &amp; Peringatan</span>
          </h4>
          {warnings.length === 0 ? (
            <p className="text-xs text-[#4a463e]">
              Tetap gunakan stop-loss dan jangan mempertaruhkan lebih dari 1–2%
              modal per transaksi.
            </p>
          ) : (
            <ul className="space-y-2">
              {warnings.map((item, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2 text-xs leading-relaxed text-[#14221c]"
                >
                  <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#b45309] shrink-0" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Key Indicator Ledger with Beginner Explanations */}
      <div className="space-y-2.5">
        <div className="text-xs font-bold text-[#14221c]">
          Indikator Utama &amp; Arti Sederhananya
        </div>
        <div className="rounded-sm border border-[#cfc5b0] overflow-hidden bg-[#fffdf8]">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 divide-y sm:divide-x divide-[#e6dfd0]">
            {/* RSI 14 */}
            <div className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[#4a463e]">
                  RSI (14)
                </span>
                <span className="font-mono text-xs font-bold text-[#14221c] tabular-nums">
                  {indicators.rsi14 !== null
                    ? formatNumber(indicators.rsi14, 1, "en-US")
                    : "N/A"}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
                {explainRsi(indicators.rsi14)}
              </p>
            </div>

            {/* SMA 20 */}
            <div className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-[#b45309]">
                  SMA 20
                </span>
                <span className="font-mono text-xs font-bold text-[#14221c] tabular-nums">
                  {indicators.sma20 !== null
                    ? formatPrice(indicators.sma20, meta.currency)
                    : "N/A"}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
                {explainSma("SMA 20", indicators.sma20, indicators.price)}
              </p>
            </div>

            {/* SMA 50 */}
            <div className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-[#1e3a5f]">
                  SMA 50
                </span>
                <span className="font-mono text-xs font-bold text-[#14221c] tabular-nums">
                  {indicators.sma50 !== null
                    ? formatPrice(indicators.sma50, meta.currency)
                    : "N/A"}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
                {explainSma("SMA 50", indicators.sma50, indicators.price)}
              </p>
            </div>

            {/* SMA 200 */}
            <div className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-[#12231e]">
                  SMA 200
                </span>
                <span className="font-mono text-xs font-bold text-[#14221c] tabular-nums">
                  {indicators.sma200 !== null
                    ? formatPrice(indicators.sma200, meta.currency)
                    : "N/A"}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
                {explainSma("SMA 200", indicators.sma200, indicators.price)}
              </p>
            </div>

            {/* Annualized Volatility */}
            <div className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[#4a463e]">
                  Volatilitas Tahunan
                </span>
                <span className="font-mono text-xs font-bold text-[#14221c] tabular-nums">
                  {indicators.annualizedVolPct !== null
                    ? `${formatNumber(indicators.annualizedVolPct, 1, "en-US")}%`
                    : "N/A"}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
                {explainVol(indicators.annualizedVolPct)}
              </p>
            </div>

            {/* 52W Range Position */}
            <div className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[#4a463e]">
                  Posisi 52 Minggu
                </span>
                <span className="font-mono text-xs font-bold text-[#14221c] tabular-nums">
                  {formatNumber(indicators.positionIn52wPct, 0, "en-US")}%
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
                Rentang {formatPrice(indicators.low52w, meta.currency)} –{" "}
                {formatPrice(indicators.high52w, meta.currency)} (1 tahun).
              </p>
            </div>
          </div>

          {/* Relative Strength 20H full-width footer row */}
          <div className="border-t border-[#cfc5b0] bg-[#f6f3eb]/65 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-[#12231e]">
                Relative Strength 20 Sesi (vs{" "}
                {indicators.benchmarkSymbol ?? "Indeks Acuan"})
              </span>
              <span
                className={`font-mono text-xs font-bold tabular-nums ${
                  indicators.relativeStrength20dPct !== null &&
                  indicators.relativeStrength20dPct !== undefined
                    ? indicators.relativeStrength20dPct >= 2
                      ? "text-[#157347]"
                      : indicators.relativeStrength20dPct <= -3
                        ? "text-[#b91c1c]"
                        : "text-[#14221c]"
                    : "text-[#5c584e]"
                }`}
              >
                {indicators.relativeStrength20dPct !== null &&
                indicators.relativeStrength20dPct !== undefined
                  ? formatPct(indicators.relativeStrength20dPct, 1)
                  : "N/A"}
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-snug text-[#5c584e]">
              {explainRs(
                indicators.relativeStrength20dPct,
                indicators.benchmarkSymbol
              )}
            </p>
          </div>
        </div>
      </div>

      {/* Official trading-skills Deterministic Checklist (Flush Ledger) */}
      {skillSignals && skillSignals.length > 0 && (
        <div className="rounded-sm border border-[#cfc5b0] overflow-hidden bg-[#fffdf8]">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[#ebe5d6]/65 px-3.5 py-2.5 border-b border-[#cfc5b0]">
            <div className="text-xs font-bold text-[#14221c]">
              Checklist Skill Resmi (trading-skills)
            </div>
            <span className="text-[10px] text-[#5c584e] font-mono">
              vcp-screener · stockbee · kanchi-dividend-sop
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-[#e6dfd0]">
            {skillSignals.map((sig) => (
              <div key={sig.skillId} className="p-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-[#14221c]">
                    {sig.title}
                  </span>
                  <span
                    className={`rounded-sm border px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                      sig.status === "PASS"
                        ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                        : sig.status === "WATCH"
                          ? "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]"
                          : sig.status === "FAIL"
                            ? "border-[#b91c1c]/50 bg-[#fcecec] text-[#991b1b]"
                            : "border-[#cfc5b0] bg-[#ebe5d6] text-[#4a463e]"
                    }`}
                  >
                    {sig.status}
                  </span>
                </div>
                <p className="text-[11px] leading-snug text-[#5c584e]">
                  {sig.detail}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Mini Backtest Historis (Flush Broadsheet Audit Ledger + Stress-Test Stamp Strip) */}
      {backtest && (
        <div className="rounded-sm border border-[#cfc5b0] overflow-hidden bg-[#fffdf8]">
          <div className="bg-[#ebe5d6]/65 px-4 py-3 border-b border-[#cfc5b0] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-[#b45309] shrink-0" />
              <div>
                <div className="text-xs font-bold text-[#14221c]">
                  Validasi Backtest Historis (
                  {backtest.periodYears && backtest.periodYears >= 1.5
                    ? `~${formatNumber(backtest.periodYears, 1, "en-US")} Thn · `
                    : ""}
                  {backtest.periodDays} Sesi)
                </div>
                <p className="text-[11px] text-[#5c584e]">
                  {backtest.strategyLabel
                    ? `Replay aturan teknikal ${backtest.strategyLabel} · `
                    : "Simulasi aturan beli kuantitatif "}
                  {backtest.includesRegimeGate
                    ? `${horizon === "short_term" ? "Regime Gate, RS 20H" : "Regime Gate"}, fee & MTM MaxDD, tanpa lookahead.`
                    : "fee transaksi & MTM MaxDD, tanpa lookahead."}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-sm border px-2 py-0.5 text-[11px] font-bold ${
                  backtest.totalTrades < 10 ||
                  backtest.verdictLabel.startsWith("Sampel Terbatas")
                    ? "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e]"
                    : backtest.verdictLabel === "Edge Historis Positif"
                      ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                      : backtest.verdictLabel === "Positif (Sensitif Biaya)" ||
                          backtest.verdictLabel === "Cukup / Netral"
                        ? "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]"
                        : "border-[#b91c1c]/50 bg-[#fcecec] text-[#991b1b]"
                }`}
              >
                {backtest.verdictLabel}
              </span>
              {backtest.includesRegimeGate && (
                <span className="rounded-sm border border-[#12231e]/35 bg-[#fffdf8] px-2 py-0.5 text-[10px] font-semibold text-[#12231e]">
                  {horizon === "short_term"
                    ? "Full-System (Regime + RS)"
                    : "Full-System (Regime Gate)"}
                </span>
              )}
              <span className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-2 py-0.5 font-mono text-[10px] text-[#4a463e]">
                Sampel: {backtest.reliability} ({backtest.totalTrades} trade)
              </span>
              {backtest.oosTrades !== undefined && backtest.oosTrades > 0 && (
                <span
                  title="Walk-Forward Out-of-Sample: performa pada 40% transaksi kronologis paling baru"
                  className={`rounded-sm border px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                    (backtest.oosExpectancyPct ?? 0) > 0
                      ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                      : "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]"
                  }`}
                >
                  OOS ({backtest.oosTrades}t): WR{" "}
                  {formatNumber(backtest.oosWinRatePct ?? 0, 0, "en-US")}% ·{" "}
                  {formatPct(backtest.oosExpectancyPct ?? 0, 2)}
                </span>
              )}
            </div>
          </div>

          {backtest.totalTrades === 0 ? (
            <p className="p-4 text-xs text-[#5c584e]">
              Belum ada pemicu sinyal beli penuh dalam {backtest.periodDays}{" "}
              sesi terakhir (Buy &amp; Hold periode sama:{" "}
              {formatPct(backtest.buyAndHoldReturnPct, 1)}).
            </p>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 divide-y lg:divide-y-0 sm:divide-x divide-[#e6dfd0] text-xs font-mono tabular-nums">
                <div className="p-3">
                  <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                    Total Trade
                  </div>
                  <div className="mt-0.5 font-bold text-[#14221c]">
                    {backtest.totalTrades}{" "}
                    <span className="text-[10px] font-normal text-[#5c584e]">
                      ({backtest.wins}W/{backtest.losses}L)
                    </span>
                  </div>
                </div>
                <div className="p-3 border-l lg:border-l-0 border-[#e6dfd0]">
                  <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                    Win Rate
                  </div>
                  <div className="mt-0.5 font-bold text-[#14221c]">
                    {formatNumber(backtest.winRatePct, 1, "en-US")}%
                  </div>
                </div>
                <div className="p-3">
                  <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                    Profit Factor
                  </div>
                  <div
                    className={`mt-0.5 font-bold ${
                      backtest.profitFactor >= 1.2
                        ? "text-[#157347]"
                        : backtest.profitFactor >= 1
                          ? "text-[#854d0e]"
                          : "text-[#b91c1c]"
                    }`}
                  >
                    {formatNumber(backtest.profitFactor, 2, "en-US")}x
                  </div>
                </div>
                <div className="p-3 border-l lg:border-l-0 border-[#e6dfd0]">
                  <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                    Expectancy / Trade
                  </div>
                  <div
                    className={`mt-0.5 font-bold ${
                      backtest.expectancyPct > 0
                        ? "text-[#157347]"
                        : backtest.expectancyPct < 0
                          ? "text-[#b91c1c]"
                          : "text-[#14221c]"
                    }`}
                  >
                    {formatPct(backtest.expectancyPct, 2)}
                  </div>
                </div>
                <div className="p-3">
                  <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                    Max Drawdown
                  </div>
                  <div className="mt-0.5 font-bold text-[#b91c1c]">
                    -{formatNumber(backtest.maxDrawdownPct, 1, "en-US")}%
                  </div>
                  {typeof backtest.buyAndHoldMaxDrawdownPct === "number" &&
                    backtest.buyAndHoldMaxDrawdownPct > 0 && (
                      <div className="text-[10px] text-[#5c584e]">
                        Hold -
                        {formatNumber(
                          backtest.buyAndHoldMaxDrawdownPct,
                          1,
                          "en-US"
                        )}
                        %
                      </div>
                    )}
                </div>
                <div className="p-3 border-l lg:border-l-0 border-[#e6dfd0]">
                  <div className="font-sans text-[10px] font-medium text-[#5c584e]">
                    Strategi vs Hold
                  </div>
                  <div className="mt-0.5 font-bold text-[#14221c]">
                    {formatPct(backtest.totalReturnPct, 1)}{" "}
                    <span className="text-[10px] font-normal text-[#5c584e]">
                      / {formatPct(backtest.buyAndHoldReturnPct, 1)}
                    </span>
                  </div>
                  {typeof backtest.timeInMarketPct === "number" && (
                    <div className="font-sans text-[10px] text-[#5c584e]">
                      Aktif{" "}
                      {formatNumber(backtest.timeInMarketPct, 0, "en-US")}% sesi
                    </div>
                  )}
                </div>
              </div>

              {(backtest.survivesStressTest !== undefined ||
                backtest.reliability === "Terbatas" ||
                backtest.expectancyPct < 0 ||
                (backtest.winRatePct < 50 &&
                  backtest.expectancyPct > 0 &&
                  backtest.payoffRatio >= 1.8)) && (
                <div className="border-t border-[#cfc5b0] bg-[#f3ebd9] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="text-[11px] font-medium text-[#4a463e] flex-1 min-w-[220px]">
                    {backtest.reliability === "Terbatas"
                      ? "Jumlah trade historis masih sedikit (< 10), jadikan referensi awal. "
                      : ""}
                    {backtest.winRatePct < 50 &&
                    backtest.expectancyPct > 0 &&
                    backtest.payoffRatio >= 1.8
                      ? `Gaya trend-following: Win Rate < 50% tetap positif karena payoff rata-rata ${formatNumber(backtest.payoffRatio, 2, "en-US")}x. `
                      : ""}
                    {backtest.expectancyPct < 0
                      ? "Expectancy historis negatif pada kombinasi parameter terkini — pertimbangkan selektif atau minta Opini AI Analis."
                      : backtest.survivesStressTest
                        ? "Teruji tahan terhadap simulasi kenaikan 2x fee & 0,30% slippage per transaksi."
                        : "Sensitif terhadap biaya transaksi & slippage pada simulasi 2x stres."}
                  </div>

                  {backtest.survivesStressTest !== undefined && (
                    <span
                      title="Uji Stres backtest-expert: 2x biaya transaksi + 0,30% slippage per transaksi"
                      className={`intaglio-stamp shrink-0 rounded-sm px-2.5 py-1 font-mono text-[11px] font-extrabold uppercase tracking-wider ${
                        backtest.survivesStressTest
                          ? "bg-[#e7f5ee] text-[#0f5b38]"
                          : "bg-[#fdf5e6] text-[#854d0e]"
                      }`}
                    >
                      {backtest.survivesStressTest
                        ? `STRESS-TEST 2X: LOLOS (${formatPct(
                            backtest.stressExpectancyPct ?? 0,
                            2
                          )})`
                        : `STRESS-TEST 2X: RENTAN (${formatPct(
                            backtest.stressExpectancyPct ?? 0,
                            2
                          )})`}
                    </span>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Mandatory Educational Disclaimer Banner */}
      <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3.5 py-2.5 flex items-start gap-2.5 text-[11px] text-[#4a463e]">
        <Info className="h-4 w-4 text-[#5c584e] shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          <strong className="text-[#14221c]">Disclaimer Edukasi:</strong>{" "}
          {disclaimer}
        </p>
      </div>
    </section>
  );
}
