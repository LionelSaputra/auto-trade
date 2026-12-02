import { estimateTradeFee } from "./discipline";
import type { PositionSizeInput, PositionSizeResult } from "./types";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function invalidResult(error: string): PositionSizeResult {
  return {
    valid: false,
    error,
    quantity: 0,
    lots: null,
    positionValue: 0,
    maxRiskAmount: 0,
    actualRiskAmount: 0,
    portfolioAllocationPct: 0,
    exceedsRegimeCeiling: false,
    warnings: [],
  };
}

export function calculatePositionSize(
  input: PositionSizeInput
): PositionSizeResult {
  const {
    capital,
    riskPercent,
    entryPrice,
    stopLossPrice,
    isIdxStock,
    maxExposurePct,
    existingExposureValue,
    totalEquity,
  } = input;

  if (
    !Number.isFinite(capital) ||
    !Number.isFinite(riskPercent) ||
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(stopLossPrice)
  ) {
    return invalidResult("Semua input angka harus valid.");
  }

  if (capital <= 0) {
    return invalidResult("Modal harus lebih besar dari 0.");
  }

  if (riskPercent <= 0 || riskPercent > 10) {
    return invalidResult(
      "Risiko per trade harus lebih dari 0% dan maksimal 10%."
    );
  }

  if (entryPrice <= 0) {
    return invalidResult("Harga entry harus lebih besar dari 0.");
  }

  if (stopLossPrice <= 0) {
    return invalidResult("Harga stop-loss harus lebih besar dari 0.");
  }

  if (stopLossPrice >= entryPrice) {
    return invalidResult(
      "Harga stop-loss harus lebih rendah daripada harga entry."
    );
  }

  const maxRiskAmount = round2(capital * (riskPercent / 100));
  const riskPerUnit = entryPrice - stopLossPrice;
  const rawQty = maxRiskAmount / riskPerUnit;

  // Reuse estimateTradeFee in discipline.ts so 100%-cash positions never exceed
  // availableCash after adding rounded entryFee.
  const feeCategory = isIdxStock ? "idx_stock" : "us_stock";
  const buyFeeRate = estimateTradeFee(100, feeCategory, "buy").feeRatePct / 100;
  const effectiveCapital = capital / (1 + buyFeeRate);

  const warnings: string[] = [];
  let quantity = 0;
  let lots: number | null = null;
  let precision = 1;

  if (isIdxStock) {
    const riskBasedLots = Math.floor(rawQty / 100);
    const affordableLots = Math.floor(effectiveCapital / (entryPrice * 100));
    lots = Math.max(0, Math.min(riskBasedLots, affordableLots));
    quantity = lots * 100;

    if (lots === 0) {
      if (affordableLots === 0) {
        warnings.push(
          "Modal belum mencukupi untuk membeli minimal 1 lot (100 lembar) saham IDX ini."
        );
      } else {
        warnings.push(
          "Batas risiko terlalu kecil untuk 1 lot (100 lembar) dengan jarak stop-loss saat ini. Tambahkan modal atau evaluasi jarak stop-loss."
        );
      }
    } else if (affordableLots < riskBasedLots) {
      warnings.push(
        "Jumlah lot dibatasi oleh total modal tersedia agar tidak melebihi 100% kas."
      );
    }
  } else {
    const affordableQty = effectiveCapital / entryPrice;
    const cappedQty = Math.max(0, Math.min(rawQty, affordableQty));
    if (affordableQty < rawQty) {
      warnings.push(
        "Ukuran posisi dibatasi oleh total modal tersedia agar tidak melebihi 100% kas."
      );
    }

    precision = cappedQty < 1 ? 1_000_000 : 10_000;
    quantity = Math.floor(cappedQty * precision) / precision;
    lots = null;
  }

  for (let iter = 0; iter < 10 && quantity > 0; iter++) {
    const gross = quantity * entryPrice;
    const totalCost =
      gross + estimateTradeFee(gross, feeCategory, "buy").feeAmount;
    const excess = totalCost - capital;
    if (excess <= 1e-6) break;

    if (isIdxStock) {
      const dropLots = Math.max(1, Math.ceil(excess / (entryPrice * 100)));
      lots = Math.max(0, (lots ?? 0) - dropLots);
      quantity = lots * 100;
    } else {
      const dropSteps = Math.max(1, Math.ceil((excess / entryPrice) * precision));
      quantity = Math.max(
        0,
        Math.floor(quantity * precision - dropSteps + 1e-9) / precision
      );
    }
  }

  if (isIdxStock && lots === 0 && warnings.length === 0) {
    warnings.push(
      "Modal belum mencukupi untuk membeli minimal 1 lot (100 lembar) saham IDX ini."
    );
  }

  const positionValue = round2(quantity * entryPrice);
  const actualRiskAmount = round2(quantity * riskPerUnit);
  const portfolioAllocationPct =
    capital > 0 ? round2((positionValue / capital) * 100) : 0;

  const exposureCeiling =
    typeof maxExposurePct === "number" &&
    Number.isFinite(maxExposurePct) &&
    maxExposurePct > 0
      ? maxExposurePct
      : 100;

  const existingVal =
    typeof existingExposureValue === "number" &&
    Number.isFinite(existingExposureValue) &&
    existingExposureValue > 0
      ? existingExposureValue
      : 0;
  const equityBase =
    typeof totalEquity === "number" &&
    Number.isFinite(totalEquity) &&
    totalEquity > 0
      ? totalEquity
      : capital;
  const combinedExposurePct =
    equityBase > 0
      ? round2(((existingVal + positionValue) / equityBase) * 100)
      : portfolioAllocationPct;

  const exceedsRegimeCeiling = combinedExposurePct > exposureCeiling;
  if (exceedsRegimeCeiling) {
    warnings.push(
      existingVal > 0
        ? `Total eksposur termasuk posisi terbuka (${combinedExposurePct.toFixed(1)}%) melebihi batas Regime Gate saat ini (${exposureCeiling}%). Pertimbangkan memperkecil ukuran posisi.`
        : `Alokasi posisi (${portfolioAllocationPct.toFixed(1)}%) melebihi batas eksposur Regime Gate saat ini (${exposureCeiling}%). Pertimbangkan memperkecil ukuran posisi.`
    );
  }

  if (riskPercent > 2) {
    warnings.push(
      `Risiko ${riskPercent}% per trade cukup agresif untuk pemula; panduan disiplin umum adalah 1%–2% per trade.`
    );
  }

  return {
    valid: true,
    quantity,
    lots,
    positionValue,
    maxRiskAmount,
    actualRiskAmount,
    portfolioAllocationPct,
    exceedsRegimeCeiling,
    warnings,
  };
}
