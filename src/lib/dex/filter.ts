import type { DexFilterConfig, DexPairSnapshot } from "./types";

const FLOAT_EPSILON = 1e-9;

export interface DexPreFilterResult {
  passed: boolean;
  failedRules: string[];
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return "$0";
  if (amount >= 1_000_000) {
    return `$${(amount / 1_000_000).toFixed(2)}M`;
  }
  if (amount >= 1_000) {
    return `$${Math.round(amount).toLocaleString("en-US")}`;
  }
  return `$${amount.toFixed(0)}`;
}

function formatAgeMinutes(minutes: number): string {
  if (!Number.isFinite(minutes)) return "N/A";
  if (minutes >= 120) {
    return `${(minutes / 60).toFixed(1)} jam (${Math.round(minutes)} menit)`;
  }
  return `${minutes.toFixed(1)} menit`;
}

/**
 * Stage 2 Fast DexScreener Pre-Filter (purely in-memory, zero external API calls).
 * Fails closed on missing/non-finite numeric values or invalid pairCreatedAtMs.
 */
export function evaluatePreFilter(
  pair: DexPairSnapshot,
  filter: DexFilterConfig,
  nowMs?: number
): DexPreFilterResult {
  const failedRules: string[] = [];

  // 1. Liquidity USD
  if (
    !Number.isFinite(pair.liquidityUsd) ||
    pair.liquidityUsd < 0 ||
    !Number.isFinite(filter.minLiquidityUsd)
  ) {
    failedRules.push(
      `Likuiditas tidak valid (min ${formatUsd(filter.minLiquidityUsd)})`
    );
  } else if (pair.liquidityUsd + FLOAT_EPSILON < filter.minLiquidityUsd) {
    failedRules.push(
      `Likuiditas ${formatUsd(pair.liquidityUsd)} di bawah minimum (${formatUsd(filter.minLiquidityUsd)})`
    );
  }

  // 2. Volume 5m USD
  if (
    !Number.isFinite(pair.volume5mUsd) ||
    pair.volume5mUsd < 0 ||
    !Number.isFinite(filter.minVolume5mUsd)
  ) {
    failedRules.push(
      `Volume 5m tidak valid (min ${formatUsd(filter.minVolume5mUsd)})`
    );
  } else if (pair.volume5mUsd + FLOAT_EPSILON < filter.minVolume5mUsd) {
    failedRules.push(
      `Volume 5m ${formatUsd(pair.volume5mUsd)} di bawah minimum (${formatUsd(filter.minVolume5mUsd)})`
    );
  }

  // 3. Volume 1h USD
  if (
    !Number.isFinite(pair.volume1hUsd) ||
    pair.volume1hUsd < 0 ||
    !Number.isFinite(filter.minVolume1hUsd)
  ) {
    failedRules.push(
      `Volume 1j tidak valid (min ${formatUsd(filter.minVolume1hUsd)})`
    );
  } else if (pair.volume1hUsd + FLOAT_EPSILON < filter.minVolume1hUsd) {
    failedRules.push(
      `Volume 1j ${formatUsd(pair.volume1hUsd)} di bawah minimum (${formatUsd(filter.minVolume1hUsd)})`
    );
  }

  // 4. Volume 24h USD
  if (
    !Number.isFinite(pair.volume24hUsd) ||
    pair.volume24hUsd < 0 ||
    !Number.isFinite(filter.minVolume24hUsd)
  ) {
    failedRules.push(
      `Volume 24j tidak valid (min ${formatUsd(filter.minVolume24hUsd)})`
    );
  } else if (
    filter.minVolume24hUsd > 0 &&
    pair.volume24hUsd + FLOAT_EPSILON < filter.minVolume24hUsd
  ) {
    failedRules.push(
      `Volume 24j ${formatUsd(pair.volume24hUsd)} di bawah minimum (${formatUsd(filter.minVolume24hUsd)})`
    );
  }

  // 5 & 6. Market Cap / FDV range
  const validMarketCap =
    Number.isFinite(pair.marketCapUsd) && pair.marketCapUsd > 0
      ? pair.marketCapUsd
      : null;
  const validFdv =
    Number.isFinite(pair.fdvUsd) && pair.fdvUsd > 0 ? pair.fdvUsd : null;
  const effectiveMcap = validMarketCap ?? validFdv;

  if (
    effectiveMcap === null ||
    !Number.isFinite(filter.minMarketCapUsd) ||
    !Number.isFinite(filter.maxMarketCapUsd)
  ) {
    failedRules.push(
      `Market Cap / FDV tidak tersedia atau tidak valid (rentang ${formatUsd(filter.minMarketCapUsd)}–${formatUsd(filter.maxMarketCapUsd)})`
    );
  } else {
    if (effectiveMcap + FLOAT_EPSILON < filter.minMarketCapUsd) {
      failedRules.push(
        `Market Cap ${formatUsd(effectiveMcap)} di bawah batas minimum (${formatUsd(filter.minMarketCapUsd)})`
      );
    }
    if (
      filter.maxMarketCapUsd > 0 &&
      effectiveMcap - FLOAT_EPSILON > filter.maxMarketCapUsd
    ) {
      failedRules.push(
        `Market Cap ${formatUsd(effectiveMcap)} melebihi batas maksimum (${formatUsd(filter.maxMarketCapUsd)})`
      );
    }
  }

  // 7 & 8. Token age range (fail-closed if pairCreatedAtMs missing/invalid/in future)
  const resolvedNowMs =
    typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  if (
    typeof pair.pairCreatedAtMs !== "number" ||
    !Number.isFinite(pair.pairCreatedAtMs) ||
    pair.pairCreatedAtMs <= 0
  ) {
    failedRules.push(
      "Usia token tidak diketahui (pairCreatedAt tidak tersedia/tidak valid)"
    );
  } else if (pair.pairCreatedAtMs > resolvedNowMs) {
    failedRules.push(
      "Usia token tidak valid (pairCreatedAt berada di masa depan)"
    );
  } else {
    const ageMinutes = (resolvedNowMs - pair.pairCreatedAtMs) / 60_000;
    if (
      !Number.isFinite(filter.minTokenAgeMinutes) ||
      ageMinutes + FLOAT_EPSILON < filter.minTokenAgeMinutes
    ) {
      failedRules.push(
        `Usia token ${formatAgeMinutes(ageMinutes)} terlalu baru (min ${filter.minTokenAgeMinutes} menit)`
      );
    }
    if (
      !Number.isFinite(filter.maxTokenAgeMinutes) ||
      (filter.maxTokenAgeMinutes > 0 &&
        ageMinutes - FLOAT_EPSILON > filter.maxTokenAgeMinutes)
    ) {
      failedRules.push(
        `Usia token ${formatAgeMinutes(ageMinutes)} melebihi batas maksimum (${filter.maxTokenAgeMinutes} menit)`
      );
    }
  }

  // 9 & 10. Transactions 5m & Buy Ratio 5m (0..1 fraction)
  const buysValid = Number.isFinite(pair.buys5m) && pair.buys5m >= 0;
  const sellsValid = Number.isFinite(pair.sells5m) && pair.sells5m >= 0;
  if (!buysValid || !sellsValid) {
    failedRules.push("Data transaksi 5m (buys/sells) tidak valid");
    failedRules.push("Rasio beli 5m tidak dapat dihitung (data transaksi tidak valid)");
  } else {
    const txns5m = pair.buys5m + pair.sells5m;
    if (!Number.isFinite(filter.minTxns5m) || txns5m < filter.minTxns5m) {
      failedRules.push(
        `Transaksi 5m (${txns5m}) di bawah minimum (${filter.minTxns5m})`
      );
    }

    const buyRatio5m = txns5m > 0 ? pair.buys5m / txns5m : 0;
    if (
      !Number.isFinite(filter.minBuyRatio5m) ||
      txns5m === 0 ||
      buyRatio5m + FLOAT_EPSILON < filter.minBuyRatio5m
    ) {
      const targetPct = Number.isFinite(filter.minBuyRatio5m)
        ? (filter.minBuyRatio5m * 100).toFixed(1)
        : "N/A";
      const actualLabel =
        txns5m === 0
          ? "0.0%, tanpa transaksi"
          : `${(buyRatio5m * 100).toFixed(1)}%`;
      failedRules.push(
        `Rasio beli 5m (${actualLabel}) di bawah minimum (${targetPct}%)`
      );
    }
  }

  // 11. Anti-FOMO 5m price change
  if (
    !Number.isFinite(pair.priceChange5mPct) ||
    !Number.isFinite(filter.maxPriceChange5mPct)
  ) {
    failedRules.push("Perubahan harga 5m tidak valid");
  } else if (
    pair.priceChange5mPct - FLOAT_EPSILON >
    filter.maxPriceChange5mPct
  ) {
    failedRules.push(
      `Kenaikan harga 5m (+${pair.priceChange5mPct.toFixed(1)}%) melebihi batas anti-FOMO (+${filter.maxPriceChange5mPct}%)`
    );
  }

  // 12. Anti-FOMO 1h price change
  if (
    !Number.isFinite(pair.priceChange1hPct) ||
    !Number.isFinite(filter.maxPriceChange1hPct)
  ) {
    failedRules.push("Perubahan harga 1j tidak valid");
  } else if (
    pair.priceChange1hPct - FLOAT_EPSILON >
    filter.maxPriceChange1hPct
  ) {
    failedRules.push(
      `Kenaikan harga 1j (+${pair.priceChange1hPct.toFixed(1)}%) melebihi batas anti-FOMO (+${filter.maxPriceChange1hPct}%)`
    );
  }

  // 13. Liquidity / Market Cap (or inflated FDV) ratio %
  const ratioDenominator = Math.max(validMarketCap ?? 0, validFdv ?? 0);
  if (
    !Number.isFinite(pair.liquidityUsd) ||
    pair.liquidityUsd < 0 ||
    ratioDenominator <= 0 ||
    !Number.isFinite(filter.minLiquidityToMcapRatioPct)
  ) {
    failedRules.push(
      `Rasio likuiditas/MC tidak dapat dihitung (min ${filter.minLiquidityToMcapRatioPct}%)`
    );
  } else {
    const liqToMcapPct = (pair.liquidityUsd / ratioDenominator) * 100;
    if (liqToMcapPct + FLOAT_EPSILON < filter.minLiquidityToMcapRatioPct) {
      failedRules.push(
        `Rasio likuiditas/MC (${liqToMcapPct.toFixed(2)}%) terlalu tipis (min ${filter.minLiquidityToMcapRatioPct}%)`
      );
    }
  }

  return {
    passed: failedRules.length === 0,
    failedRules,
  };
}
