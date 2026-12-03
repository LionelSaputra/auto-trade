import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "./presets";
import type {
  DexFilterConfig,
  DexMode,
  DexSafetyReport,
  HeliusOnChainCheckResult,
  JupiterQuoteResponse,
  MobulaSecurityResult,
} from "./types";

const DEFAULT_MAX_TRANSFER_FEE_PCT = 3;
const ROUND_TRIP_SCALE = 1_000_000n; // 100% * 10_000 -> 4 decimal places

export interface EvaluateSafetyGateInput {
  mode: DexMode;
  filter: DexFilterConfig;
  strictMobulaInPaper: boolean;
  helius: HeliusOnChainCheckResult | null;
  heliusError?: string;
  buyQuote: JupiterQuoteResponse | null;
  sellQuote: JupiterQuoteResponse | null;
  buyInLamports: string;
  jupiterError?: string;
  mobula: MobulaSecurityResult | null;
  nowIso?: string;
}

function parsePositiveBigInt(raw: unknown): bigint | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const val = BigInt(trimmed);
    return val > 0n ? val : null;
  } catch {
    return null;
  }
}

/**
 * Parses Jupiter `priceImpactPct` (fractional decimal string, e.g. "0.0042" => 0.42%)
 * into percentage points cleanly rounded to 4 decimals.
 */
function parseJupiterPriceImpactPct(
  quote: JupiterQuoteResponse | null
): number | null {
  if (!quote || typeof quote.priceImpactPct !== "string") return null;
  const trimmed = quote.priceImpactPct.trim();
  if (!trimmed) return null;
  const fraction = Number(trimmed);
  if (!Number.isFinite(fraction)) return null;
  return Math.round(fraction * 100 * 10_000) / 10_000;
}

/**
 * Computes round-trip loss percentage strictly with BigInt arithmetic to prevent precision
 * loss or Number overflow on large lamport/raw amounts.
 * Uses conservative ceiling at 4 decimal places so losses slightly above the threshold
 * (e.g. 5.002%) never round down to 5.00% and bypass the gate.
 */
export function computeRoundTripLossPct(
  buyInLamports: bigint,
  sellOutLamports: bigint
): number {
  if (buyInLamports <= 0n || sellOutLamports <= 0n) {
    return 100;
  }
  if (sellOutLamports >= buyInLamports) {
    return 0;
  }
  const diff = buyInLamports - sellOutLamports;
  const scaledCeil =
    (diff * ROUND_TRIP_SCALE + buyInLamports - 1n) / buyInLamports;
  const pct = Number(scaledCeil) / 10_000;
  return Math.min(100, Math.max(0, pct));
}

/**
 * Stage 3 Anti-Honeypot Safety Gate.
 * - Core checks (Helius mint/freeze/Token-2022/Top-10 ex-LP + Jupiter buy->sell round-trip)
 *   are strictly fail-closed in BOTH Paper and Live modes.
 * - Mobula secondary enrichment rejects honeypots/high dev/bundler/taxes whenever available,
 *   and enforces fail-closed in Live (or strictMobulaInPaper) while tagging MOBULA_UNAVAILABLE
 *   as a warning in non-strict Paper mode when Core checks pass.
 */
export function evaluateSafetyGate(
  input: EvaluateSafetyGateInput
): DexSafetyReport {
  const {
    mode,
    filter,
    strictMobulaInPaper,
    helius,
    heliusError,
    buyQuote,
    sellQuote,
    buyInLamports,
    jupiterError,
    mobula,
    nowIso,
  } = input;

  const coreFailedReasons: string[] = [];
  const secondaryFailedReasons: string[] = [];
  const warnings: string[] = [];

  const maxTransferFeePct =
    Number.isFinite(filter.maxTransferFeePct) && filter.maxTransferFeePct >= 0
      ? filter.maxTransferFeePct
      : DEFAULT_MAX_TRANSFER_FEE_PCT;

  // =========================================================================
  // 1. CORE CHECK: Helius On-Chain Authority, Token-2022 Extensions & Holders
  // =========================================================================
  const cleanedHeliusError =
    typeof heliusError === "string" ? heliusError.trim() : "";
  if (cleanedHeliusError) {
    coreFailedReasons.push(
      `Helius on-chain check gagal (fail-closed): ${cleanedHeliusError}`
    );
  } else if (!helius) {
    coreFailedReasons.push(
      "Data Helius on-chain tidak tersedia (fail-closed)"
    );
  }

  if (helius) {
    const tokenProgramId =
      typeof helius.tokenProgramId === "string"
        ? helius.tokenProgramId.trim()
        : "";
    if (
      tokenProgramId !== SPL_TOKEN_PROGRAM_ID &&
      tokenProgramId !== TOKEN_2022_PROGRAM_ID
    ) {
      coreFailedReasons.push(
        `Program token tidak dikenal (${tokenProgramId || "kosong"}) — fail-closed`
      );
    }

    if (helius.mintAuthority !== null) {
      coreFailedReasons.push(
        `Mint authority masih aktif (${String(helius.mintAuthority)}) — risiko pencetakan suplai tak terbatas`
      );
    }

    if (helius.freezeAuthority !== null) {
      coreFailedReasons.push(
        `Freeze authority masih aktif (${String(helius.freezeAuthority)}) — risiko pembekuan akun (honeypot)`
      );
    }

    // Review Focus #2: Token-2022 malicious extensions & high transfer fees MUST be HARD REJECTED
    // even when mintAuthority === null && freezeAuthority === null.
    const isToken2022 =
      tokenProgramId === TOKEN_2022_PROGRAM_ID || helius.isToken2022 === true;
    const hasExtensionRiskFlag =
      helius.hasPermanentDelegate ||
      helius.isNonTransferable ||
      helius.hasTransferHook ||
      (typeof helius.transferFeePct === "number" &&
        Number.isFinite(helius.transferFeePct) &&
        helius.transferFeePct > 0);
    if (isToken2022 || hasExtensionRiskFlag) {
      if (helius.hasPermanentDelegate) {
        coreFailedReasons.push(
          "Token-2022 memiliki ekstensi permanentDelegate aktif — developer dapat menarik/membakar token holder"
        );
      }
      if (helius.isNonTransferable) {
        coreFailedReasons.push(
          "Token-2022 bersifat nonTransferable — token tidak dapat dijual/dipindahkan"
        );
      }
      if (helius.hasTransferHook) {
        coreFailedReasons.push(
          "Token-2022 memiliki ekstensi transferHook aktif — risiko blokir swap saat jual"
        );
      }
      if (
        typeof helius.transferFeePct !== "number" ||
        !Number.isFinite(helius.transferFeePct) ||
        helius.transferFeePct < 0
      ) {
        coreFailedReasons.push(
          "Biaya transfer Token-2022 tidak valid (fail-closed)"
        );
      } else if (helius.transferFeePct > maxTransferFeePct) {
        coreFailedReasons.push(
          `Biaya transfer Token-2022 (${helius.transferFeePct.toFixed(2)}%) melebihi batas maksimum (${maxTransferFeePct}%)`
        );
      }
    }

    // Top-10 ex-LP holder concentration (fail-closed on missing/non-finite)
    if (
      typeof helius.top10ExLpPct !== "number" ||
      !Number.isFinite(helius.top10ExLpPct) ||
      helius.top10ExLpPct < 0
    ) {
      coreFailedReasons.push(
        "Data konsentrasi Top-10 holder (ex-LP) tidak tersedia atau tidak valid (fail-closed)"
      );
    } else if (
      !Number.isFinite(filter.maxTop10HolderPct) ||
      helius.top10ExLpPct > filter.maxTop10HolderPct
    ) {
      coreFailedReasons.push(
        `Konsentrasi Top-10 holder ex-LP (${helius.top10ExLpPct.toFixed(2)}%) melebihi batas maksimum (${filter.maxTop10HolderPct}%)`
      );
    }
  }

  // =========================================================================
  // 2. CORE CHECK: Jupiter Buy -> Sell Round-Trip Simulation (BigInt)
  // =========================================================================
  const buyInBig = parsePositiveBigInt(buyInLamports);
  if (buyInBig === null) {
    coreFailedReasons.push(
      "Nominal simulasi buyInLamports tidak valid atau <= 0 (fail-closed)"
    );
  }

  const cleanedJupiterError =
    typeof jupiterError === "string" ? jupiterError.trim() : "";
  if (cleanedJupiterError) {
    coreFailedReasons.push(
      `Simulasi Jupiter gagal (fail-closed): ${cleanedJupiterError}`
    );
  }

  const buyOutBig = buyQuote ? parsePositiveBigInt(buyQuote.outAmount) : null;
  const buyOutAmountRaw =
    buyOutBig !== null && buyQuote ? buyQuote.outAmount.trim() : null;
  if (!buyQuote) {
    coreFailedReasons.push(
      "Jupiter buy quote tidak tersedia — tidak ada rute beli (fail-closed)"
    );
  } else if (buyOutBig === null) {
    coreFailedReasons.push(
      "Jupiter buy quote mengembalikan outAmount tidak valid atau nol (fail-closed)"
    );
  }

  const sellOutBig = sellQuote
    ? parsePositiveBigInt(sellQuote.outAmount)
    : null;
  const sellOutLamports =
    sellOutBig !== null && sellQuote ? sellQuote.outAmount.trim() : null;
  if (!sellQuote) {
    coreFailedReasons.push(
      "Jupiter sell quote tidak tersedia — risiko honeypot / tidak ada rute jual (fail-closed)"
    );
  } else if (sellOutBig === null) {
    coreFailedReasons.push(
      "Jupiter sell quote mengembalikan outAmount tidak valid atau nol — risiko honeypot (fail-closed)"
    );
  }

  const buyPriceImpactPct = parseJupiterPriceImpactPct(buyQuote);
  const sellPriceImpactPct = parseJupiterPriceImpactPct(sellQuote);

  let roundTripLossPct: number | null = null;
  if (buyInBig !== null && buyOutBig !== null && sellOutBig !== null) {
    roundTripLossPct = computeRoundTripLossPct(buyInBig, sellOutBig);
    if (
      !Number.isFinite(filter.maxRoundTripLossPct) ||
      roundTripLossPct > filter.maxRoundTripLossPct
    ) {
      coreFailedReasons.push(
        `Kerugian round-trip Jupiter (${roundTripLossPct.toFixed(2)}%) melebihi batas maksimum (${filter.maxRoundTripLossPct}%)`
      );
    }
  }

  if (
    Number.isFinite(filter.maxPriceImpactPct) &&
    filter.maxPriceImpactPct > 0
  ) {
    if (
      buyPriceImpactPct !== null &&
      buyPriceImpactPct > filter.maxPriceImpactPct
    ) {
      coreFailedReasons.push(
        `Price impact beli Jupiter (${buyPriceImpactPct.toFixed(2)}%) melebihi batas maksimum (${filter.maxPriceImpactPct}%)`
      );
    }
    if (
      sellPriceImpactPct !== null &&
      sellPriceImpactPct > filter.maxPriceImpactPct
    ) {
      coreFailedReasons.push(
        `Price impact jual Jupiter (${sellPriceImpactPct.toFixed(2)}%) melebihi batas maksimum (${filter.maxPriceImpactPct}%)`
      );
    }
  }

  const corePassed = coreFailedReasons.length === 0;

  // =========================================================================
  // 3. SECONDARY ENRICHMENT: Mobula Security & Availability Policy
  // =========================================================================
  if (mobula?.available === true) {
    if (mobula.isHoneypot === true) {
      secondaryFailedReasons.push(
        "Mobula menandai token sebagai HONEYPOT — dilarang masuk"
      );
    }

    if (mobula.devHoldingsPct !== null) {
      if (
        !Number.isFinite(mobula.devHoldingsPct) ||
        mobula.devHoldingsPct < 0
      ) {
        secondaryFailedReasons.push(
          "Data kepemilikan developer Mobula tidak valid"
        );
      } else if (
        !Number.isFinite(filter.maxDevHolderPct) ||
        mobula.devHoldingsPct > filter.maxDevHolderPct
      ) {
        secondaryFailedReasons.push(
          `Kepemilikan developer Mobula (${mobula.devHoldingsPct.toFixed(2)}%) melebihi batas maksimum (${filter.maxDevHolderPct}%)`
        );
      }
    }

    if (mobula.bundlersHoldingsPct !== null) {
      if (
        !Number.isFinite(mobula.bundlersHoldingsPct) ||
        mobula.bundlersHoldingsPct < 0
      ) {
        secondaryFailedReasons.push(
          "Data kepemilikan bundler Mobula tidak valid"
        );
      } else if (
        !Number.isFinite(filter.maxBundlerHolderPct) ||
        mobula.bundlersHoldingsPct > filter.maxBundlerHolderPct
      ) {
        secondaryFailedReasons.push(
          `Kepemilikan bundler Mobula (${mobula.bundlersHoldingsPct.toFixed(2)}%) melebihi batas maksimum (${filter.maxBundlerHolderPct}%)`
        );
      }
    }

    if (mobula.buyTaxPct !== null) {
      if (!Number.isFinite(mobula.buyTaxPct) || mobula.buyTaxPct < 0) {
        secondaryFailedReasons.push("Data pajak beli Mobula tidak valid");
      } else if (mobula.buyTaxPct > maxTransferFeePct) {
        secondaryFailedReasons.push(
          `Pajak beli Mobula (${mobula.buyTaxPct.toFixed(2)}%) melebihi batas maksimum (${maxTransferFeePct}%)`
        );
      }
    }

    if (mobula.sellTaxPct !== null) {
      if (!Number.isFinite(mobula.sellTaxPct) || mobula.sellTaxPct < 0) {
        secondaryFailedReasons.push("Data pajak jual Mobula tidak valid");
      } else if (mobula.sellTaxPct > maxTransferFeePct) {
        secondaryFailedReasons.push(
          `Pajak jual Mobula (${mobula.sellTaxPct.toFixed(2)}%) melebihi batas maksimum (${maxTransferFeePct}%)`
        );
      }
    }
  } else {
    const mobulaDetail =
      typeof mobula?.reason === "string" && mobula.reason.trim()
        ? ` (${mobula.reason.trim()})`
        : "";

    if (mode === "live") {
      secondaryFailedReasons.push(
        `SAFETY_REJECTED: Mobula unavailable — fail-closed in Live mode${mobulaDetail}`
      );
    } else if (strictMobulaInPaper) {
      secondaryFailedReasons.push(
        `SAFETY_REJECTED: Mobula unavailable — strictMobulaInPaper aktif pada mode Paper${mobulaDetail}`
      );
    } else {
      warnings.push("MOBULA_UNAVAILABLE");
    }
  }

  const failedReasons = [...coreFailedReasons, ...secondaryFailedReasons];

  return {
    passed: corePassed && secondaryFailedReasons.length === 0,
    corePassed,
    failedReasons,
    warnings,
    helius,
    mobula,
    buyInLamports: typeof buyInLamports === "string" ? buyInLamports.trim() : "",
    buyOutAmountRaw,
    sellOutLamports,
    roundTripLossPct,
    buyPriceImpactPct,
    sellPriceImpactPct,
    checkedAt: nowIso ?? new Date().toISOString(),
  };
}
