"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  CheckCircle2,
  ClipboardCheck,
  RotateCcw,
  ShieldAlert,
  Wallet,
  XCircle,
} from "lucide-react";
import { estimateTradeFee, evaluatePreTradeGate } from "@/lib/discipline";
import { calculatePositionSize } from "@/lib/positionSizer";
import type {
  CircuitBreakerStatus,
  RecommendationResult,
} from "@/lib/types";
import type { OpenPositionInput, PaperWallet } from "@/lib/storage";
import {
  formatNumber,
  formatPrice,
  formatQuantity,
  regimeZoneLabel,
  usdPriceDecimals,
} from "@/lib/format";

interface PositionSizerPanelProps {
  recommendation: RecommendationResult;
  wallet: PaperWallet;
  circuitBreaker: CircuitBreakerStatus;
  onOpenPaperTrade: (
    input: OpenPositionInput
  ) => { ok: boolean; error?: string };
  onGoToPortfolio?: () => void;
}

const RISK_PRESETS = [0.5, 1, 1.5, 2];

function roundInputPrice(value: number, currency: "IDR" | "USD"): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (currency === "IDR") return String(Math.round(value));
  return value.toFixed(usdPriceDecimals(value));
}

function formatCapitalInput(value: number, currency: "IDR" | "USD"): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return currency === "IDR"
    ? String(Math.floor(safe))
    : (Math.floor(safe * 100) / 100).toFixed(2);
}

export default function PositionSizerPanel({
  recommendation,
  wallet,
  circuitBreaker,
  onOpenPaperTrade,
  onGoToPortfolio,
}: PositionSizerPanelProps) {
  const { meta, indicators, levels, regimeUsed, horizon } = recommendation;
  const isIdxStock = meta.category === "idx_stock";
  const availableCash =
    meta.currency === "IDR" ? wallet.cashIDR : wallet.cashUSD;

  const [capitalInput, setCapitalInput] = useState<string>(() =>
    formatCapitalInput(availableCash, meta.currency)
  );
  const [riskPctInput, setRiskPctInput] = useState<string>("1.5");
  const [entryPriceInput, setEntryPriceInput] = useState<string>(() =>
    roundInputPrice(indicators.price, meta.currency)
  );
  const [stopLossInput, setStopLossInput] = useState<string>(() =>
    roundInputPrice(levels.stopLoss, meta.currency)
  );
  const [targetInput, setTargetInput] = useState<string>(() =>
    roundInputPrice(levels.target1, meta.currency)
  );
  const [thesis, setThesis] = useState<string>(recommendation.summary);
  const [cooldownAck, setCooldownAck] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const latestDefaultsRef = useRef({
    price: indicators.price,
    stopLoss: levels.stopLoss,
    target1: levels.target1,
    summary: recommendation.summary,
    currency: meta.currency,
    availableCash,
  });
  latestDefaultsRef.current = {
    price: indicators.price,
    stopLoss: levels.stopLoss,
    target1: levels.target1,
    summary: recommendation.summary,
    currency: meta.currency,
    availableCash,
  };

  const prevSetupKeyRef = useRef(
    `${recommendation.symbol}::${recommendation.horizon}`
  );
  const prevCapitalKeyRef = useRef(`${recommendation.symbol}::${meta.currency}`);
  const capitalCustomizedRef = useRef(false);

  // Sync trade setup defaults ONLY when asset or horizon changes
  useEffect(() => {
    const nextKey = `${recommendation.symbol}::${recommendation.horizon}`;
    if (prevSetupKeyRef.current === nextKey) return;
    prevSetupKeyRef.current = nextKey;

    const latest = latestDefaultsRef.current;
    setEntryPriceInput(roundInputPrice(latest.price, latest.currency));
    setStopLossInput(roundInputPrice(latest.stopLoss, latest.currency));
    setTargetInput(roundInputPrice(latest.target1, latest.currency));
    setThesis(latest.summary);
    setCooldownAck(false);
    setFeedback(null);
  }, [recommendation.symbol, recommendation.horizon]);

  // Reset cooldown acknowledgment whenever breaker state changes
  useEffect(() => {
    if (circuitBreaker.state !== "COOLDOWN") {
      setCooldownAck(false);
    }
  }, [circuitBreaker.state]);

  // Auto-sync capital ONLY when asset or currency changes (avoid wiping user input while typing)
  useEffect(() => {
    const nextKey = `${recommendation.symbol}::${meta.currency}`;
    if (prevCapitalKeyRef.current === nextKey) return;
    prevCapitalKeyRef.current = nextKey;

    const latest = latestDefaultsRef.current;
    capitalCustomizedRef.current = false;
    setCapitalInput(formatCapitalInput(latest.availableCash, latest.currency));
  }, [recommendation.symbol, meta.currency]);

  const parsedCapital = Number(capitalInput);
  const parsedRisk = Number(riskPctInput);
  const parsedEntry = Number(entryPriceInput);
  const parsedStopLoss = Number(stopLossInput);
  const parsedTarget = Number(targetInput);

  const existingOpenCurrencyExposure = useMemo(() => {
    let total = 0;
    for (const pos of wallet.positions) {
      if (pos.currency !== meta.currency) continue;
      if (
        Number.isFinite(pos.entryPrice) &&
        pos.entryPrice > 0 &&
        Number.isFinite(pos.quantity) &&
        pos.quantity > 0
      ) {
        total += pos.entryPrice * pos.quantity;
      }
    }
    return total;
  }, [wallet.positions, meta.currency]);

  const sizing = useMemo(() => {
    const safeCap = Number.isFinite(parsedCapital) ? parsedCapital : 0;
    const equityForCurrency = Math.max(
      safeCap,
      availableCash + existingOpenCurrencyExposure
    );
    return calculatePositionSize({
      capital: safeCap,
      riskPercent: Number.isFinite(parsedRisk) ? parsedRisk : 0,
      entryPrice: Number.isFinite(parsedEntry) ? parsedEntry : 0,
      stopLossPrice: Number.isFinite(parsedStopLoss) ? parsedStopLoss : 0,
      currency: meta.currency,
      isIdxStock,
      maxExposurePct: regimeUsed.maxExposurePct,
      existingExposureValue: existingOpenCurrencyExposure,
      totalEquity: equityForCurrency,
    });
  }, [
    parsedCapital,
    parsedRisk,
    parsedEntry,
    parsedStopLoss,
    meta.currency,
    isIdxStock,
    regimeUsed.maxExposurePct,
    availableCash,
    existingOpenCurrencyExposure,
  ]);

  const estimatedBuyFee = useMemo(() => {
    const posValue = sizing.valid ? sizing.positionValue : 0;
    return estimateTradeFee(posValue, meta.category, "buy");
  }, [sizing.valid, sizing.positionValue, meta.category]);

  const totalRequiredCash = sizing.valid
    ? sizing.positionValue + estimatedBuyFee.feeAmount
    : 0;

  const insufficientVirtualCash =
    sizing.valid && totalRequiredCash > availableCash + 1e-6;

  const hasValidStopLoss =
    Number.isFinite(parsedEntry) &&
    Number.isFinite(parsedStopLoss) &&
    parsedEntry > 0 &&
    parsedStopLoss > 0 &&
    parsedStopLoss < parsedEntry;

  const gate = useMemo(() => {
    return evaluatePreTradeGate({
      hasValidStopLoss,
      thesis,
      riskPercent: Number.isFinite(parsedRisk) ? parsedRisk : 0,
      exceedsRegimeCeiling: sizing.valid ? sizing.exceedsRegimeCeiling : false,
      regimeZone: regimeUsed.zone,
      circuitBreaker,
    });
  }, [
    hasValidStopLoss,
    thesis,
    parsedRisk,
    sizing.valid,
    sizing.exceedsRegimeCeiling,
    regimeUsed.zone,
    circuitBreaker,
  ]);

  const hasValidTarget =
    Number.isFinite(parsedEntry) &&
    Number.isFinite(parsedTarget) &&
    parsedEntry > 0 &&
    parsedTarget > parsedEntry;

  const isCooldown = circuitBreaker.state === "COOLDOWN";
  const needsCooldownAck = !gate.blocked && isCooldown && !cooldownAck;
  const ctaDisabled =
    !sizing.valid ||
    !hasValidTarget ||
    sizing.quantity <= 0 ||
    insufficientVirtualCash ||
    gate.blocked ||
    needsCooldownAck;

  const blockedReason = useMemo(() => {
    if (!gate.blocked) return null;
    if (circuitBreaker.state === "BLOCKED") {
      return circuitBreaker.reason;
    }
    const failingBlockers = gate.checks
      .filter((c) => c.blocking && !c.passed)
      .map((c) => c.detail);
    return failingBlockers.join(" ") || gate.summary;
  }, [gate, circuitBreaker]);

  function handleSimulateBuy() {
    setFeedback(null);

    if (gate.blocked) {
      setFeedback({
        type: "error",
        message:
          blockedReason ??
          "Entry diblokir oleh Pre-Trade Discipline Gate. Periksa Stop-Loss dan Circuit Breaker.",
      });
      return;
    }

    if (isCooldown && !cooldownAck) {
      setFeedback({
        type: "error",
        message:
          "Anda sedang dalam masa Cooldown. Centang konfirmasi terlebih dahulu jika tetap ingin simulasi.",
      });
      return;
    }

    if (!sizing.valid || sizing.quantity <= 0) {
      setFeedback({
        type: "error",
        message:
          sizing.error ??
          "Jumlah beli adalah 0. Periksa modal, risiko %, atau jarak stop-loss Anda.",
      });
      return;
    }

    if (insufficientVirtualCash) {
      setFeedback({
        type: "error",
        message: `Saldo virtual ${meta.currency} tidak mencukupi (tersedia ${formatPrice(
          availableCash,
          meta.currency
        )}, butuh ${formatPrice(totalRequiredCash, meta.currency)} termasuk fee).`,
      });
      return;
    }

    if (!hasValidTarget) {
      setFeedback({
        type: "error",
        message: "Harga Target harus lebih tinggi daripada Harga Entry.",
      });
      return;
    }

    const res = onOpenPaperTrade({
      symbol: recommendation.symbol,
      name: meta.name,
      currency: meta.currency,
      category: meta.category,
      horizon,
      entryPrice: parsedEntry,
      quantity: sizing.quantity,
      lots: sizing.lots,
      stopLoss: parsedStopLoss,
      target: parsedTarget,
      thesis,
      regimeAtEntry: regimeUsed.zone,
    });

    if (!res.ok) {
      setFeedback({
        type: "error",
        message: res.error ?? "Gagal membuka posisi simulasi.",
      });
      return;
    }

    if (!capitalCustomizedRef.current) {
      setCapitalInput(
        formatCapitalInput(
          Math.max(0, availableCash - totalRequiredCash),
          meta.currency
        )
      );
    }

    setFeedback({
      type: "success",
      message: `Simulasi beli ${recommendation.symbol} sebanyak ${formatQuantity(
        sizing.quantity,
        isIdxStock,
        sizing.lots
      )} berhasil dicatat di Paper Portfolio (termasuk fee ${formatPrice(
        estimatedBuyFee.feeAmount,
        meta.currency
      )})!`,
    });
  }

  return (
    <section className="sheet-ledger rounded-sm p-5 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 rule-double-bottom pb-3.5">
        <div className="flex items-center gap-2.5">
          <div className="rounded-sm bg-[#ebe5d6] border border-[#cfc5b0] p-2 text-[#12231e]">
            <Calculator className="h-4 w-4 text-[#b45309]" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#14221c]">
              Kalkulator Ukuran Posisi &amp; Simulasi Beli
            </h3>
            <p className="text-xs text-[#5c584e]">
              Hitung ukuran beli aman berdasarkan batas risiko dan Regime Gate (
              {regimeZoneLabel(regimeUsed.zone)} · maks{" "}
              {regimeUsed.maxExposurePct}%).
            </p>
          </div>
        </div>

        <div className="inline-flex items-center gap-2 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-1.5 text-xs">
          <Wallet className="h-3.5 w-3.5 text-[#157347]" />
          <span className="font-medium text-[#4a463e]">
            Saldo Virtual {meta.currency}:
          </span>
          <span className="font-mono font-bold text-[#14221c] tabular-nums">
            {formatPrice(availableCash, meta.currency)}
          </span>
        </div>
      </div>

      {/* Inputs + Live Results Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Inputs (7 cols) */}
        <div className="lg:col-span-7 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            {/* Capital */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="ps-capital"
                  className="text-xs font-semibold text-[#14221c]"
                >
                  Modal ({meta.currency})
                </label>
                <button
                  type="button"
                  onClick={() => {
                    capitalCustomizedRef.current = false;
                    setCapitalInput(
                      formatCapitalInput(availableCash, meta.currency)
                    );
                  }}
                  className="text-[11px] font-bold text-[#9a5b13] hover:text-[#b45309] transition cursor-pointer"
                >
                  Pakai Saldo Kas
                </button>
              </div>
              <input
                id="ps-capital"
                type="number"
                min="0"
                step={meta.currency === "IDR" ? "100000" : "100"}
                value={capitalInput}
                onChange={(e) => {
                  capitalCustomizedRef.current = true;
                  setCapitalInput(e.target.value);
                }}
                className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-sm text-[#14221c] tabular-nums focus:border-[#b45309] focus:outline-none focus:ring-1 focus:ring-[#b45309]/30"
              />
            </div>

            {/* Risk Percent */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="ps-risk"
                  className="text-xs font-semibold text-[#14221c]"
                >
                  Risiko per Trade (%)
                </label>
                <div className="flex items-center gap-1">
                  {RISK_PRESETS.map((preset) => {
                    const active = Number(riskPctInput) === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setRiskPctInput(String(preset))}
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums transition cursor-pointer border ${
                          active
                            ? "bg-[#12231e] text-[#f6f3eb] border-[#12231e]"
                            : "bg-[#ebe5d6] text-[#4a463e] border-[#cfc5b0] hover:text-[#14221c]"
                        }`}
                      >
                        {preset}%
                      </button>
                    );
                  })}
                </div>
              </div>
              <input
                id="ps-risk"
                type="number"
                min="0.1"
                max="10"
                step="0.1"
                value={riskPctInput}
                onChange={(e) => setRiskPctInput(e.target.value)}
                className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-sm text-[#14221c] tabular-nums focus:border-[#b45309] focus:outline-none focus:ring-1 focus:ring-[#b45309]/30"
              />
              {recommendation.suggestedRiskPct === 0.5 &&
                Number(riskPctInput) > 0.5 && (
                  <button
                    type="button"
                    onClick={() => setRiskPctInput("0.5")}
                    className="text-[11px] font-semibold text-[#854d0e] hover:text-[#b45309] underline underline-offset-2 transition cursor-pointer text-left"
                  >
                    Sinyal {recommendation.signalLabelId} (Risk-Off): klik untuk
                    pakai risiko kecil 0,5%
                  </button>
                )}
            </div>

            {/* Entry Price */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="ps-entry"
                  className="text-xs font-semibold text-[#14221c]"
                >
                  Harga Entry ({meta.currency})
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setEntryPriceInput(
                      roundInputPrice(indicators.price, meta.currency)
                    )
                  }
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4a463e] hover:text-[#14221c] transition cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  Harga Live
                </button>
              </div>
              <input
                id="ps-entry"
                type="number"
                min="0"
                step={meta.currency === "IDR" ? "5" : "any"}
                value={entryPriceInput}
                onChange={(e) => setEntryPriceInput(e.target.value)}
                className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-sm text-[#14221c] tabular-nums focus:border-[#b45309] focus:outline-none focus:ring-1 focus:ring-[#b45309]/30"
              />
            </div>

            {/* Stop-Loss */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="ps-sl"
                  className="text-xs font-semibold text-[#14221c]"
                >
                  Stop-Loss ({meta.currency})
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setStopLossInput(
                      roundInputPrice(levels.stopLoss, meta.currency)
                    )
                  }
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4a463e] hover:text-[#14221c] transition cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  SL ATR
                </button>
              </div>
              <input
                id="ps-sl"
                type="number"
                min="0"
                step={meta.currency === "IDR" ? "5" : "any"}
                value={stopLossInput}
                onChange={(e) => setStopLossInput(e.target.value)}
                className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-sm text-[#14221c] tabular-nums focus:border-[#b91c1c] focus:outline-none focus:ring-1 focus:ring-[#b91c1c]/30"
              />
            </div>

            {/* Target Profit */}
            <div className="space-y-1.5 sm:col-span-2">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="ps-target"
                  className="text-xs font-semibold text-[#14221c]"
                >
                  Target Profit ({meta.currency})
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setTargetInput(
                      roundInputPrice(levels.target1, meta.currency)
                    )
                  }
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4a463e] hover:text-[#14221c] transition cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  TP1 Default
                </button>
              </div>
              <input
                id="ps-target"
                type="number"
                min="0"
                step={meta.currency === "IDR" ? "5" : "any"}
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-sm text-[#14221c] tabular-nums focus:border-[#157347] focus:outline-none focus:ring-1 focus:ring-[#157347]/30"
              />
              {!hasValidTarget && (
                <p className="text-[11px] font-medium text-[#991b1b]">
                  Target harus lebih tinggi daripada Harga Entry.
                </p>
              )}
            </div>
          </div>

          {/* Thesis Note */}
          <div className="space-y-1.5">
            <label
              htmlFor="ps-thesis"
              className="text-xs font-semibold text-[#14221c]"
            >
              Catatan Thesis (Alasan Masuk untuk Jurnal Trading)
            </label>
            <textarea
              id="ps-thesis"
              rows={2}
              value={thesis}
              onChange={(e) => setThesis(e.target.value)}
              placeholder="Contoh: Pullback dekat SMA20, RSI sehat, disiplin stop-loss di bawah support..."
              className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-xs leading-relaxed text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none focus:ring-1 focus:ring-[#b45309]/30"
            />
          </div>

          {/* Compact Pre-Trade Discipline Gate Checklist */}
          <div className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#14221c]">
                <ClipboardCheck className="h-4 w-4 text-[#b45309]" />
                <span>Pre-Trade Discipline Gate</span>
              </div>
              <span
                className={`rounded border px-2 py-0.5 text-[10px] font-bold ${
                  gate.blocked
                    ? "border-[#b91c1c]/50 bg-[#fcecec] text-[#991b1b]"
                    : gate.passed
                    ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                    : "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]"
                }`}
              >
                {gate.blocked
                  ? "Terblokir"
                  : gate.passed
                  ? "Semua Lolos"
                  : "Ada Peringatan"}
              </span>
            </div>

            <ul className="space-y-1.5">
              {gate.checks.map((check) => (
                <li
                  key={check.id}
                  className="flex items-start gap-2 text-[11px] leading-snug"
                >
                  {check.passed ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-[#157347] shrink-0 mt-0.5" />
                  ) : check.blocking ? (
                    <XCircle className="h-3.5 w-3.5 text-[#b91c1c] shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 text-[#b45309] shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <span
                      className={`font-bold ${
                        check.passed
                          ? "text-[#14221c]"
                          : check.blocking
                          ? "text-[#991b1b]"
                          : "text-[#854d0e]"
                      }`}
                    >
                      {check.label}:
                    </span>{" "}
                    <span className="text-[#4a463e]">{check.detail}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Right Output Box (5 cols) */}
        <div className="lg:col-span-5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6]/55 p-4 flex flex-col justify-between space-y-4">
          {!sizing.valid ? (
            <div className="rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] p-3.5 flex items-start gap-2.5 text-xs text-[#991b1b]">
              <ShieldAlert className="h-4 w-4 text-[#b91c1c] shrink-0 mt-0.5" />
              <div>
                <div className="font-bold">Input Belum Valid</div>
                <p className="mt-0.5 text-[#7f1d1d]">
                  {sizing.error ??
                    "Pastikan modal > 0, risiko 0.1–10%, dan Stop-Loss lebih rendah dari Harga Entry."}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Primary Quantity Hero */}
              <div className="rounded-sm border border-[#157347]/45 bg-[#e7f5ee] p-3.5">
                <div className="text-[11px] font-semibold text-[#0f5b38]">
                  Jumlah Beli Disarankan
                </div>
                <div className="mt-1 font-mono text-lg font-extrabold text-[#0f5b38] tabular-nums">
                  {isIdxStock ? (
                    <>
                      {formatNumber(sizing.lots ?? 0, 0)} Lot{" "}
                      <span className="text-xs font-semibold text-[#157347]">
                        ({formatNumber(sizing.quantity, 0)} lembar)
                      </span>
                    </>
                  ) : (
                    formatQuantity(sizing.quantity, false)
                  )}
                </div>
                {isIdxStock && (
                  <p className="mt-0.5 text-[10px] text-[#0f5b38]/85">
                    Dibulatkan otomatis ke kelipatan 1 lot (100 lembar) sesuai
                    aturan BEI/IDX.
                  </p>
                )}
              </div>

              {/* Metrics Breakdown */}
              <div className="grid grid-cols-2 gap-2.5 text-xs font-mono tabular-nums">
                <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-2.5">
                  <div className="font-sans text-[11px] font-medium text-[#5c584e]">
                    Nilai Posisi
                  </div>
                  <div className="mt-0.5 font-bold text-[#14221c]">
                    {formatPrice(sizing.positionValue, meta.currency)}
                  </div>
                  <div className="mt-0.5 font-sans text-[10px] text-[#5c584e]">
                    Est. Fee Beli ({estimatedBuyFee.feeRatePct}%):{" "}
                    <span className="font-mono font-semibold text-[#14221c]">
                      {formatPrice(estimatedBuyFee.feeAmount, meta.currency)}
                    </span>
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-2.5">
                  <div className="font-sans text-[11px] font-medium text-[#5c584e]">
                    Alokasi Modal
                  </div>
                  <div
                    className={`mt-0.5 font-bold ${
                      sizing.exceedsRegimeCeiling
                        ? "text-[#991b1b]"
                        : "text-[#14221c]"
                    }`}
                  >
                    {formatNumber(sizing.portfolioAllocationPct, 1, "en-US")}%
                    <span className="text-[10px] font-normal text-[#5c584e]">
                      {" "}
                      / maks {regimeUsed.maxExposurePct}%
                    </span>
                  </div>
                  <div className="mt-0.5 font-sans text-[10px] text-[#5c584e]">
                    Total Kas:{" "}
                    <span className="font-mono font-semibold text-[#14221c]">
                      {formatPrice(totalRequiredCash, meta.currency)}
                    </span>
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-2.5">
                  <div className="font-sans text-[11px] font-medium text-[#5c584e]">
                    Batas Risiko Target
                  </div>
                  <div className="mt-0.5 font-bold text-[#854d0e]">
                    {formatPrice(sizing.maxRiskAmount, meta.currency)}
                  </div>
                </div>

                <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-2.5">
                  <div className="font-sans text-[11px] font-medium text-[#5c584e]">
                    Risiko Aktual SL
                  </div>
                  <div className="mt-0.5 font-bold text-[#991b1b]">
                    {formatPrice(sizing.actualRiskAmount, meta.currency)}
                  </div>
                </div>
              </div>

              {/* Regime Ceiling Warning */}
              {sizing.exceedsRegimeCeiling && (
                <div className="rounded-sm border border-[#9a5b13]/50 bg-[#fdf5e6] p-3 flex items-start gap-2 text-xs text-[#854d0e]">
                  <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0 mt-0.5" />
                  <span>
                    Alokasi posisi (
                    <strong>
                      {formatNumber(sizing.portfolioAllocationPct, 1, "en-US")}%
                    </strong>
                    ) melebihi batas eksposur Regime Gate (
                    <strong>maks {regimeUsed.maxExposurePct}%</strong>).
                    Pertimbangkan mengecilkan risiko % agar lebih aman.
                  </span>
                </div>
              )}

              {/* Engine Warnings (avoid duplicating Regime Gate notice shown above) */}
              {sizing.warnings
                .filter(
                  (w) =>
                    !(
                      sizing.exceedsRegimeCeiling &&
                      w.toLowerCase().includes("regime gate")
                    )
                )
                .map((warn, idx) => (
                  <div
                    key={idx}
                    className="flex items-start gap-2 rounded-sm border border-[#9a5b13]/40 bg-[#fdf5e6] px-2.5 py-1.5 text-[11px] text-[#854d0e]"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 text-[#b45309] shrink-0 mt-0.5" />
                    <span>{warn}</span>
                  </div>
                ))}

              {/* Cash insufficiency hint */}
              {insufficientVirtualCash && (
                <div className="rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-3 py-2 text-[11px] text-[#991b1b]">
                  Total nilai posisi + estimasi fee (
                  {formatPrice(totalRequiredCash, meta.currency)}) melebihi
                  saldo virtual {meta.currency} Anda (
                  {formatPrice(availableCash, meta.currency)}). Klik{" "}
                  <strong>Pakai Saldo Kas</strong> atau perkecil risiko %.
                </div>
              )}
            </div>
          )}

          {/* Discipline Gate Block / Cooldown Banner & CTA Button */}
          <div className="space-y-2.5 pt-1">
            {gate.blocked && blockedReason && (
              <div className="rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] p-3 flex items-start gap-2 text-xs text-[#991b1b]">
                <ShieldAlert className="h-4 w-4 text-[#b91c1c] shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-bold">Simulasi Beli Diblokir Disiplin</div>
                  <p className="text-[11px] leading-relaxed text-[#7f1d1d]">
                    {blockedReason}
                  </p>
                </div>
              </div>
            )}

            {!gate.blocked && isCooldown && (
              <div className="rounded-sm border border-[#9a5b13]/50 bg-[#fdf5e6] p-3 space-y-2.5 text-xs text-[#854d0e]">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-bold">
                      Peringatan Cooldown Aktif ({circuitBreaker.consecutiveLosses}x Rugi Beruntun)
                    </div>
                    <p className="text-[11px] leading-relaxed">
                      {circuitBreaker.reason}
                    </p>
                  </div>
                </div>
                <label className="flex items-start gap-2 rounded-sm border border-[#9a5b13]/40 bg-[#fffdf8] px-2.5 py-2 text-[11px] text-[#14221c] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={cooldownAck}
                    onChange={(e) => setCooldownAck(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-[#cfc5b0] accent-[#b45309]"
                  />
                  <span>
                    Saya paham sedang masa cooldown dan tetap ingin simulasi
                  </span>
                </label>
              </div>
            )}

            <button
              type="button"
              onClick={handleSimulateBuy}
              disabled={ctaDisabled}
              className="w-full inline-flex items-center justify-center gap-2 rounded-sm bg-[#157347] px-4 py-2.5 text-sm font-bold text-[#fffdf8] hover:bg-[#0f5b38] disabled:bg-[#cfc5b0] disabled:text-[#4a463e] disabled:cursor-not-allowed transition cursor-pointer"
            >
              <span>Simulasi Beli (Paper Trade)</span>
            </button>

            {feedback && (
              <div
                className={`rounded-sm border px-3 py-2.5 text-xs flex flex-col gap-2 ${
                  feedback.type === "success"
                    ? "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]"
                    : "border-[#b91c1c]/45 bg-[#fcecec] text-[#991b1b]"
                }`}
              >
                <div className="flex items-start gap-2">
                  {feedback.type === "success" ? (
                    <CheckCircle2 className="h-4 w-4 text-[#157347] shrink-0 mt-0.5" />
                  ) : (
                    <ShieldAlert className="h-4 w-4 text-[#b91c1c] shrink-0 mt-0.5" />
                  )}
                  <span>{feedback.message}</span>
                </div>
                {feedback.type === "success" && onGoToPortfolio && (
                  <button
                    type="button"
                    onClick={onGoToPortfolio}
                    className="self-start inline-flex items-center gap-1 rounded-sm bg-[#12231e] px-2.5 py-1 text-[11px] font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
                  >
                    <span>Lihat Paper Portfolio</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
