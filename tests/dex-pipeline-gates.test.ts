import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { saveAiSettings } from "../src/lib/aiSettings";
import { evaluatePreFilter } from "../src/lib/dex/filter";
import { parseDexLlmVerdictJson, runDexLlmGate } from "../src/lib/dex/llmGate";
import {
  DEX_FILTER_PRESETS,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../src/lib/dex/presets";
import { evaluateSafetyGate } from "../src/lib/dex/safety";
import type {
  DexFilterConfig,
  DexLessonMemory,
  DexLlmGateConfig,
  DexPairSnapshot,
  DexSafetyReport,
  HeliusOnChainCheckResult,
  JupiterQuoteResponse,
  MobulaSecurityResult,
} from "../src/lib/dex/types";

const BASE_NOW_MS = 1_765_000_000_000;

function makeHealthyPair(
  overrides: Partial<DexPairSnapshot> = {}
): DexPairSnapshot {
  return {
    mint: "MintHealthy11111111111111111111111111111111",
    symbol: "SOLA",
    name: "Solana Alpha",
    pairAddress: "PairHealthy11111111111111111111111111111111",
    dexId: "raydium",
    priceUsd: 0.015,
    priceNative: 0.00008,
    liquidityUsd: 120_000,
    volume5mUsd: 12_000,
    volume1hUsd: 65_000,
    volume24hUsd: 420_000,
    fdvUsd: 1_000_000,
    marketCapUsd: 1_000_000,
    buys5m: 36,
    sells5m: 24, // 60 txns, 0.60 buy ratio
    buys1h: 180,
    sells1h: 120,
    priceChange5mPct: 12.5,
    priceChange1hPct: 45,
    priceChange24hPct: 90,
    pairCreatedAtMs: BASE_NOW_MS - 120 * 60_000, // 120 minutes old
    hasSocials: true,
    source: "dexscreener_profile",
    fetchedAt: new Date(BASE_NOW_MS).toISOString(),
    ...overrides,
  };
}

function makeHealthyHelius(
  overrides: Partial<HeliusOnChainCheckResult> = {}
): HeliusOnChainCheckResult {
  return {
    mint: "MintHealthy11111111111111111111111111111111",
    tokenProgramId: SPL_TOKEN_PROGRAM_ID,
    isToken2022: false,
    decimals: 6,
    supplyRaw: "1000000000000",
    mintAuthority: null,
    freezeAuthority: null,
    extensions: [],
    hasPermanentDelegate: false,
    isNonTransferable: false,
    hasTransferHook: false,
    transferFeePct: 0,
    top10RawPct: 52,
    top10ExLpPct: 16.5,
    excludedLpVaultCount: 1,
    largestHolderPct: 4.2,
    ...overrides,
  };
}

function makeHealthyMobula(
  overrides: Partial<MobulaSecurityResult> = {}
): MobulaSecurityResult {
  return {
    available: true,
    isHoneypot: false,
    devHoldingsPct: 2.1,
    insidersHoldingsPct: 3.5,
    bundlersHoldingsPct: 4.0,
    snipersHoldingsPct: 1.5,
    top10HoldingsPct: 18.2,
    buyTaxPct: 0,
    sellTaxPct: 0,
    lpLockedPct: 98.5,
    holdersCount: 1_250,
    ...overrides,
  };
}

function makeQuote(
  overrides: Partial<JupiterQuoteResponse> = {}
): JupiterQuoteResponse {
  return {
    inputMint: SOL_MINT,
    inAmount: "50000000",
    outputMint: "MintHealthy11111111111111111111111111111111",
    outAmount: "5000000000",
    otherAmountThreshold: "4900000000",
    swapMode: "ExactIn",
    slippageBps: 200,
    priceImpactPct: "0.0045", // 0.45%
    routePlan: [{ swapInfo: { label: "Raydium" }, percent: 100 }],
    ...overrides,
  };
}

function makeTempSettingsFile(label: string): string {
  return path.join(
    os.tmpdir(),
    `litrade-dex-gates-${label}-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}.json`
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Stage 2: Pre-Filter (evaluatePreFilter)", () => {
  const conservative: DexFilterConfig = DEX_FILTER_PRESETS.conservative;

  it("passes a healthy Solana pair against Konservatif preset and handles exact thresholds", () => {
    const res = evaluatePreFilter(makeHealthyPair(), conservative, BASE_NOW_MS);
    assert.equal(res.passed, true);
    assert.deepEqual(res.failedRules, []);

    // Exact boundary values for conservative preset must pass
    const exactBoundary = makeHealthyPair({
      liquidityUsd: 50_000,
      volume5mUsd: 5_000,
      volume1hUsd: 25_000,
      volume24hUsd: 0,
      marketCapUsd: 150_000,
      fdvUsd: 150_000,
      pairCreatedAtMs: BASE_NOW_MS - 30 * 60_000,
      buys5m: 33,
      sells5m: 27, // 60 txns, 33/60 = 0.55 exact
      priceChange5mPct: 35,
      priceChange1hPct: 120,
    });
    const boundaryRes = evaluatePreFilter(
      exactBoundary,
      conservative,
      BASE_NOW_MS
    );
    assert.equal(boundaryRes.passed, true);
    assert.deepEqual(boundaryRes.failedRules, []);
  });

  it("rejects pairs violating liquidity, volume (5m/1h/24h), and market cap range with Indonesian messages", () => {
    const customFilter: DexFilterConfig = {
      ...conservative,
      minVolume24hUsd: 100_000,
    };

    const lowMetrics = makeHealthyPair({
      liquidityUsd: 20_000,
      volume5mUsd: 1_200,
      volume1hUsd: 8_000,
      volume24hUsd: 40_000,
      marketCapUsd: 100_000,
      fdvUsd: 100_000,
    });
    const res = evaluatePreFilter(lowMetrics, customFilter, BASE_NOW_MS);
    assert.equal(res.passed, false);
    assert.ok(res.failedRules.some((r) => /likuiditas/i.test(r)));
    assert.ok(res.failedRules.some((r) => /volume 5m/i.test(r)));
    assert.ok(res.failedRules.some((r) => /volume 1j/i.test(r)));
    assert.ok(res.failedRules.some((r) => /volume 24j/i.test(r)));
    assert.ok(res.failedRules.some((r) => /market cap/i.test(r)));

    const highMcap = makeHealthyPair({
      liquidityUsd: 2_500_000,
      marketCapUsd: 25_000_000,
      fdvUsd: 25_000_000,
    });
    const highMcapRes = evaluatePreFilter(highMcap, conservative, BASE_NOW_MS);
    assert.equal(highMcapRes.passed, false);
    assert.ok(
      highMcapRes.failedRules.some((r) => /market cap.*maks/i.test(r))
    );
  });

  it("rejects pairs violating token age range and fails closed when pairCreatedAtMs is missing/invalid/future", () => {
    const tooYoung = makeHealthyPair({
      pairCreatedAtMs: BASE_NOW_MS - 10 * 60_000, // 10m < 30m
    });
    const youngRes = evaluatePreFilter(tooYoung, conservative, BASE_NOW_MS);
    assert.equal(youngRes.passed, false);
    assert.ok(youngRes.failedRules.some((r) => /usia token/i.test(r)));

    const tooOld = makeHealthyPair({
      pairCreatedAtMs: BASE_NOW_MS - 100 * 60 * 60_000, // 100h > 72h
    });
    const oldRes = evaluatePreFilter(tooOld, conservative, BASE_NOW_MS);
    assert.equal(oldRes.passed, false);
    assert.ok(oldRes.failedRules.some((r) => /usia token/i.test(r)));

    for (const badCreatedAt of [null, 0, -100, Number.NaN, BASE_NOW_MS + 60_000]) {
      const res = evaluatePreFilter(
        makeHealthyPair({ pairCreatedAtMs: badCreatedAt }),
        conservative,
        BASE_NOW_MS
      );
      assert.equal(
        res.passed,
        false,
        `Expected fail-closed for pairCreatedAtMs=${String(badCreatedAt)}`
      );
      assert.ok(res.failedRules.some((r) => /usia token|pairCreatedAt/i.test(r)));
    }
  });

  it("rejects pairs violating minTxns5m, minBuyRatio5m (0..1 fraction), anti-FOMO price changes, and minLiquidityToMcapRatioPct", () => {
    const badFlow = makeHealthyPair({
      buys5m: 10,
      sells5m: 15, // 25 txns < 30, buy ratio 0.40 < 0.55
      priceChange5mPct: 48, // > 35
      priceChange1hPct: 165, // > 120
      liquidityUsd: 60_000,
      marketCapUsd: 1_000_000,
      fdvUsd: 1_000_000, // 6% < 8%
    });
    const res = evaluatePreFilter(badFlow, conservative, BASE_NOW_MS);
    assert.equal(res.passed, false);
    assert.ok(res.failedRules.some((r) => /transaksi 5m/i.test(r)));
    assert.ok(res.failedRules.some((r) => /rasio beli 5m/i.test(r)));
    assert.ok(res.failedRules.some((r) => /harga 5m/i.test(r)));
    assert.ok(res.failedRules.some((r) => /harga 1j/i.test(r)));
    assert.ok(res.failedRules.some((r) => /rasio likuiditas/i.test(r)));

    // Inflated FDV with normal circulating MC must still trigger minLiquidityToMcapRatioPct
    const inflatedFdv = makeHealthyPair({
      liquidityUsd: 100_000,
      marketCapUsd: 1_000_000, // 10% on MC alone
      fdvUsd: 5_000_000, // 2% on FDV -> thin pool with inflated FDV!
    });
    const fdvRes = evaluatePreFilter(inflatedFdv, conservative, BASE_NOW_MS);
    assert.equal(fdvRes.passed, false);
    assert.ok(fdvRes.failedRules.some((r) => /rasio likuiditas/i.test(r)));

    // Zero transactions (0/0) must fail closed without NaN leak
    const zeroTxns = makeHealthyPair({ buys5m: 0, sells5m: 0 });
    const zeroRes = evaluatePreFilter(zeroTxns, conservative, BASE_NOW_MS);
    assert.equal(zeroRes.passed, false);
    assert.ok(zeroRes.failedRules.some((r) => /transaksi 5m/i.test(r)));
    assert.ok(zeroRes.failedRules.some((r) => /rasio beli 5m/i.test(r)));
  });

  it("fails closed when numeric metrics are NaN or Infinity", () => {
    const corrupted = makeHealthyPair({
      liquidityUsd: Number.NaN,
      volume5mUsd: Number.POSITIVE_INFINITY,
      priceChange5mPct: Number.NaN,
    });
    const res = evaluatePreFilter(corrupted, conservative, BASE_NOW_MS);
    assert.equal(res.passed, false);
    assert.ok(res.failedRules.length >= 3);
  });
});

describe("Stage 3: Fail-Closed Anti-Honeypot Safety Gate (evaluateSafetyGate)", () => {
  const filter: DexFilterConfig = DEX_FILTER_PRESETS.conservative;
  const buyInLamports = "50000000"; // 0.05 SOL
  const healthyBuy = makeQuote({
    inputMint: SOL_MINT,
    inAmount: buyInLamports,
    outAmount: "5000000000",
    priceImpactPct: "0.005", // 0.5%
  });
  const healthySell = makeQuote({
    inputMint: "MintHealthy11111111111111111111111111111111",
    inAmount: "5000000000",
    outputMint: SOL_MINT,
    outAmount: "48500000", // 3.0% round-trip loss <= 5%
    priceImpactPct: "0.006", // 0.6%
  });

  it("passes a clean SPL token and a clean Token-2022 token (fee <= maxTransferFeePct) in both Paper and Live", () => {
    for (const mode of ["paper", "live"] as const) {
      const splReport = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(splReport.passed, true);
      assert.equal(splReport.corePassed, true);
      assert.deepEqual(splReport.failedReasons, []);
      assert.deepEqual(splReport.warnings, []);
      assert.equal(splReport.roundTripLossPct, 3);
      assert.equal(splReport.buyPriceImpactPct, 0.5);
      assert.equal(splReport.sellPriceImpactPct, 0.6);
      assert.equal(splReport.buyOutAmountRaw, "5000000000");
      assert.equal(splReport.sellOutLamports, "48500000");

      const cleanToken2022 = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius({
          tokenProgramId: TOKEN_2022_PROGRAM_ID,
          isToken2022: true,
          extensions: ["transferFeeConfig"],
          transferFeePct: 2.5,
        }),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(cleanToken2022.passed, true);
      assert.equal(cleanToken2022.corePassed, true);
    }
  });

  it("HARD REJECTS when mintAuthority !== null OR freezeAuthority !== null in both Paper and Live", () => {
    for (const mode of ["paper", "live"] as const) {
      const withMintAuth = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius({
          mintAuthority: "DevMintAuth11111111111111111111111111111111",
        }),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(withMintAuth.passed, false);
      assert.equal(withMintAuth.corePassed, false);
      assert.ok(
        withMintAuth.failedReasons.some((r) => /mint authority/i.test(r))
      );

      const withFreezeAuth = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius({
          freezeAuthority: "DevFreezeAuth111111111111111111111111111111",
        }),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(withFreezeAuth.passed, false);
      assert.equal(withFreezeAuth.corePassed, false);
      assert.ok(
        withFreezeAuth.failedReasons.some((r) => /freeze authority/i.test(r))
      );
    }
  });

  it("Review Focus #2: HARD REJECTS Token-2022 malicious extensions & high transferFeePct even when mintAuthority & freezeAuthority are null", () => {
    const maliciousCases: Array<{
      name: string;
      patch: Partial<HeliusOnChainCheckResult>;
      expectedPattern: RegExp;
    }> = [
      {
        name: "permanentDelegate",
        patch: {
          extensions: ["permanentDelegate"],
          hasPermanentDelegate: true,
        },
        expectedPattern: /permanentDelegate/i,
      },
      {
        name: "nonTransferable",
        patch: {
          extensions: ["nonTransferable"],
          isNonTransferable: true,
        },
        expectedPattern: /nonTransferable/i,
      },
      {
        name: "transferHook",
        patch: {
          extensions: ["transferHook"],
          hasTransferHook: true,
        },
        expectedPattern: /transferHook/i,
      },
      {
        name: "transferFeePct=10 > maxTransferFeePct(3)",
        patch: {
          extensions: ["transferFeeConfig"],
          transferFeePct: 10,
        },
        expectedPattern: /transfer|biaya/i,
      },
    ];

    for (const mode of ["paper", "live"] as const) {
      for (const tc of maliciousCases) {
        const report = evaluateSafetyGate({
          mode,
          filter,
          strictMobulaInPaper: false,
          helius: makeHealthyHelius({
            tokenProgramId: TOKEN_2022_PROGRAM_ID,
            isToken2022: true,
            mintAuthority: null,
            freezeAuthority: null,
            ...tc.patch,
          }),
          buyQuote: healthyBuy,
          sellQuote: healthySell,
          buyInLamports,
          mobula: makeHealthyMobula(),
        });
        assert.equal(
          report.passed,
          false,
          `Expected HARD REJECT in ${mode} for Token-2022 ${tc.name}`
        );
        assert.equal(report.corePassed, false);
        assert.ok(
          report.failedReasons.some((r) => tc.expectedPattern.test(r)),
          `Expected failure reason matching ${tc.expectedPattern} for ${tc.name}, got: ${report.failedReasons.join("; ")}`
        );
      }
    }
  });

  it("HARD REJECTS in BOTH Paper and Live when Helius fails, top10ExLpPct exceeds limit, or Jupiter round-trip fails/exceeds threshold", () => {
    for (const mode of ["paper", "live"] as const) {
      // Helius null / errored
      const noHelius = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: null,
        heliusError: "Helius RPC timeout 6000ms",
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(noHelius.passed, false);
      assert.equal(noHelius.corePassed, false);
      assert.ok(noHelius.failedReasons.some((r) => /helius/i.test(r)));

      // Top-10 ex-LP too concentrated or NaN
      const highTop10 = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius({ top10ExLpPct: 32.5 }),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(highTop10.passed, false);
      assert.equal(highTop10.corePassed, false);
      assert.ok(highTop10.failedReasons.some((r) => /top-10/i.test(r)));

      const nanTop10 = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius({ top10ExLpPct: Number.NaN }),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(nanTop10.passed, false);
      assert.equal(nanTop10.corePassed, false);

      // Missing sellQuote or outAmount === "0"
      const noSell = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: null,
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(noSell.passed, false);
      assert.equal(noSell.corePassed, false);
      assert.equal(noSell.roundTripLossPct, null);

      const zeroSell = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: makeQuote({ outAmount: "0" }),
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(zeroSell.passed, false);
      assert.equal(zeroSell.corePassed, false);

      // Invalid buyInLamports <= 0n fail-closed
      const zeroBuyIn = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports: "0",
        mobula: makeHealthyMobula(),
      });
      assert.equal(zeroBuyIn.passed, false);
      assert.equal(zeroBuyIn.corePassed, false);

      // Round-trip loss > maxRoundTripLossPct (5%): 50_000_000 -> 46_000_000 = 8%
      const highLoss = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: makeQuote({ outAmount: "46000000" }),
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(highLoss.passed, false);
      assert.equal(highLoss.corePassed, false);
      assert.equal(highLoss.roundTripLossPct, 8);
      assert.ok(highLoss.failedReasons.some((r) => /round-trip/i.test(r)));

      // Slightly over 5% (5.002%) must NOT round down to 5% and pass
      const slightlyOver = evaluateSafetyGate({
        mode,
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: makeQuote({ outAmount: "47499000" }),
        buyInLamports,
        mobula: makeHealthyMobula(),
      });
      assert.equal(slightlyOver.passed, false);
      assert.ok(
        slightlyOver.roundTripLossPct !== null &&
          slightlyOver.roundTripLossPct > 5
      );
    }

    // Large BigInt (> Number.MAX_SAFE_INTEGER) round-trip calculation stays exact and clamps gain to 0%
    const bigGain = evaluateSafetyGate({
      mode: "paper",
      filter,
      strictMobulaInPaper: false,
      helius: makeHealthyHelius(),
      buyQuote: healthyBuy,
      sellQuote: makeQuote({ outAmount: "10000000000000000001" }),
      buyInLamports: "10000000000000000000",
      mobula: makeHealthyMobula(),
    });
    assert.equal(bigGain.passed, true);
    assert.equal(bigGain.roundTripLossPct, 0);

    // Excess priceImpactPct (> 3% conservative) rejects
    const highImpact = evaluateSafetyGate({
      mode: "paper",
      filter,
      strictMobulaInPaper: false,
      helius: makeHealthyHelius(),
      buyQuote: makeQuote({ priceImpactPct: "0.045" }), // 4.5% > 3%
      sellQuote: healthySell,
      buyInLamports,
      mobula: makeHealthyMobula(),
    });
    assert.equal(highImpact.passed, false);
    assert.equal(highImpact.buyPriceImpactPct, 4.5);
  });

  it("HARD REJECTS Mobula honeypot, dev/bundler concentration, and excess buy/sell tax", () => {
    const mobulaCases: Array<{
      name: string;
      patch: Partial<MobulaSecurityResult>;
      expectedPattern: RegExp;
    }> = [
      {
        name: "isHoneypot=true",
        patch: { isHoneypot: true },
        expectedPattern: /honeypot/i,
      },
      {
        name: "devHoldingsPct > 5%",
        patch: { devHoldingsPct: 9.5 },
        expectedPattern: /developer|dev/i,
      },
      {
        name: "bundlersHoldingsPct > 10%",
        patch: { bundlersHoldingsPct: 18 },
        expectedPattern: /bundler/i,
      },
      {
        name: "buyTaxPct > 3%",
        patch: { buyTaxPct: 5 },
        expectedPattern: /pajak beli|buy tax/i,
      },
      {
        name: "sellTaxPct > 3%",
        patch: { sellTaxPct: 6 },
        expectedPattern: /pajak jual|sell tax/i,
      },
    ];

    for (const tc of mobulaCases) {
      const report = evaluateSafetyGate({
        mode: "paper",
        filter,
        strictMobulaInPaper: false,
        helius: makeHealthyHelius(),
        buyQuote: healthyBuy,
        sellQuote: healthySell,
        buyInLamports,
        mobula: makeHealthyMobula(tc.patch),
      });
      assert.equal(report.passed, false, `Expected reject for ${tc.name}`);
      assert.equal(report.corePassed, true);
      assert.ok(report.failedReasons.some((r) => tc.expectedPattern.test(r)));
    }
  });

  it("enforces Mobula availability policy: fail-closed in Live & strict Paper, warning-only in non-strict Paper when Core passes", () => {
    const unavailableMobula: MobulaSecurityResult = {
      available: false,
      reason: "Mobula API rate-limited (HTTP 429)",
      isHoneypot: null,
      devHoldingsPct: null,
      insidersHoldingsPct: null,
      bundlersHoldingsPct: null,
      snipersHoldingsPct: null,
      top10HoldingsPct: null,
      buyTaxPct: null,
      sellTaxPct: null,
      lpLockedPct: null,
      holdersCount: null,
    };

    // Live mode -> HARD REJECT
    const liveReport = evaluateSafetyGate({
      mode: "live",
      filter,
      strictMobulaInPaper: false,
      helius: makeHealthyHelius(),
      buyQuote: healthyBuy,
      sellQuote: healthySell,
      buyInLamports,
      mobula: unavailableMobula,
    });
    assert.equal(liveReport.passed, false);
    assert.equal(liveReport.corePassed, true);
    assert.ok(
      liveReport.failedReasons.some((r) =>
        r.includes(
          "SAFETY_REJECTED: Mobula unavailable — fail-closed in Live mode"
        )
      )
    );

    // Paper mode (strictMobulaInPaper: false) + Core passed -> PASS with MOBULA_UNAVAILABLE warning
    const paperNonStrict = evaluateSafetyGate({
      mode: "paper",
      filter,
      strictMobulaInPaper: false,
      helius: makeHealthyHelius(),
      buyQuote: healthyBuy,
      sellQuote: healthySell,
      buyInLamports,
      mobula: unavailableMobula,
    });
    assert.equal(paperNonStrict.passed, true);
    assert.equal(paperNonStrict.corePassed, true);
    assert.ok(paperNonStrict.warnings.includes("MOBULA_UNAVAILABLE"));

    // Paper mode (strictMobulaInPaper: true) -> HARD REJECT
    const paperStrict = evaluateSafetyGate({
      mode: "paper",
      filter,
      strictMobulaInPaper: true,
      helius: makeHealthyHelius(),
      buyQuote: healthyBuy,
      sellQuote: healthySell,
      buyInLamports,
      mobula: unavailableMobula,
    });
    assert.equal(paperStrict.passed, false);
    assert.equal(paperStrict.corePassed, true);

    // Paper mode (strictMobulaInPaper: false) + Core FAILED -> STILL REJECT
    const paperCoreFail = evaluateSafetyGate({
      mode: "paper",
      filter,
      strictMobulaInPaper: false,
      helius: null,
      buyQuote: healthyBuy,
      sellQuote: healthySell,
      buyInLamports,
      mobula: null,
    });
    assert.equal(paperCoreFail.passed, false);
    assert.equal(paperCoreFail.corePassed, false);
    assert.ok(paperCoreFail.warnings.includes("MOBULA_UNAVAILABLE"));
  });
});

describe("Stage 4: Optional LLM Second-Opinion Gate (runDexLlmGate)", () => {
  const samplePair = makeHealthyPair();
  const sampleSafety: DexSafetyReport = evaluateSafetyGate({
    mode: "paper",
    filter: DEX_FILTER_PRESETS.conservative,
    strictMobulaInPaper: false,
    helius: makeHealthyHelius(),
    buyQuote: makeQuote(),
    sellQuote: makeQuote({
      inputMint: samplePair.mint,
      inAmount: "5000000000",
      outputMint: SOL_MINT,
      outAmount: "48500000",
    }),
    buyInLamports: "50000000",
    mobula: makeHealthyMobula(),
  });

  function makeLessons(): DexLessonMemory[] {
    const items: DexLessonMemory[] = [];
    for (let i = 1; i <= 12; i += 1) {
      items.push({
        id: `lesson-${i}`,
        ruleText: `Pelajaran aktif #${i}: hindari likuiditas tipis`,
        sourceProposalId: null,
        enabled: true,
        createdAt: new Date(BASE_NOW_MS).toISOString(),
      });
    }
    items.push({
      id: "lesson-disabled",
      ruleText: "PELAJARAN NONAKTIF JANGAN MASUK PROMPT",
      sourceProposalId: null,
      enabled: false,
      createdAt: new Date(BASE_NOW_MS).toISOString(),
    });
    return items;
  }

  it('returns allowed: true without calling fetchImpl when config.mode === "off"', async () => {
    let called = false;
    const res = await runDexLlmGate({
      mode: "live",
      config: {
        mode: "off",
        timeoutMs: 8_000,
        blockOnCaution: true,
        failClosedPaper: true,
      },
      pair: samplePair,
      safety: sampleSafety,
      lessons: makeLessons(),
      fetchImpl: async () => {
        called = true;
        return jsonResponse({});
      },
    });
    assert.equal(called, false);
    assert.equal(res.allowed, true);
    assert.equal(res.verdict, null);
  });

  it("handles unconfigured LLM according to mode and failClosedPaper policy", async () => {
    const tmpFile = makeTempSettingsFile("unconfigured");
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          model: "claude-3-5-sonnet-latest",
          clearApiKey: true,
        },
        tmpFile
      );

      let fetchCalled = false;
      const neverFetch: typeof fetch = async () => {
        fetchCalled = true;
        return jsonResponse({});
      };

      const adv = await runDexLlmGate({
        mode: "live",
        config: {
          mode: "advisory",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: neverFetch,
      });
      assert.equal(adv.allowed, true);
      assert.equal(adv.verdict, null);
      assert.ok(adv.warning);

      const vetoLive = await runDexLlmGate({
        mode: "live",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: neverFetch,
      });
      assert.equal(vetoLive.allowed, false);
      assert.ok(vetoLive.blockedReason);

      const vetoPaperOpen = await runDexLlmGate({
        mode: "paper",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: neverFetch,
      });
      assert.equal(vetoPaperOpen.allowed, true);
      assert.ok(vetoPaperOpen.warning);

      const vetoPaperClosed = await runDexLlmGate({
        mode: "paper",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: true,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: neverFetch,
      });
      assert.equal(vetoPaperClosed.allowed, false);
      assert.ok(vetoPaperClosed.blockedReason);
      assert.equal(fetchCalled, false);
    } finally {
      if (prevEnvKey !== undefined) process.env.ANTHROPIC_API_KEY = prevEnvKey;
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it("injects up to 10 enabled lessons (omitting disabled), strips <think> blocks, and parses strict JSON on Anthropic", async () => {
    const tmpFile = makeTempSettingsFile("anthropic-ok");
    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          model: "claude-3-5-sonnet-latest",
          apiKey: "sk-ant-test-secret-1234567890",
        },
        tmpFile
      );

      let capturedUrl = "";
      let capturedBody = "";
      let capturedHeaders: Record<string, string> = {};

      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedBody = String(init?.body ?? "");
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return jsonResponse({
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text:
                "<think>Internal reasoning about token liquidity and holder concentration.</think>\n```json\n" +
                JSON.stringify({
                  verdict: "PASS",
                  confidence: 82,
                  riskFlags: ["Token relatif baru (2 jam)"],
                  summaryId:
                    "Likuiditas kuat dan distribusi holder sehat. Cocok dipantau dengan ukuran posisi disiplin.",
                }) +
                "\n```",
            },
          ],
        });
      };

      const res = await runDexLlmGate({
        mode: "live",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: makeLessons(),
        settingsFilePath: tmpFile,
        fetchImpl: mockFetch,
      });

      assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
      assert.equal(
        capturedHeaders["x-api-key"],
        "sk-ant-test-secret-1234567890"
      );
      assert.equal(capturedHeaders["anthropic-version"], "2023-06-01");

      // Lessons injection check: 1..10 present, 11..12 capped out, disabled excluded
      assert.ok(capturedBody.includes("Pelajaran aktif #1"));
      assert.ok(capturedBody.includes("Pelajaran aktif #10"));
      assert.equal(capturedBody.includes("Pelajaran aktif #11"), false);
      assert.equal(
        capturedBody.includes("PELAJARAN NONAKTIF JANGAN MASUK PROMPT"),
        false
      );

      assert.equal(res.allowed, true);
      assert.ok(res.verdict);
      assert.equal(res.verdict.verdict, "PASS");
      assert.equal(res.verdict.confidence, 82);
      assert.deepEqual(res.verdict.riskFlags, ["Token relatif baru (2 jam)"]);
      assert.match(res.verdict.summaryId, /Likuiditas kuat/);
      assert.equal(res.verdict.model, "claude-3-5-sonnet-latest");
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it("supports OpenAI-compatible localhost endpoint (optional API key), advisory never blocks, and veto enforces REJECT & blockOnCaution", async () => {
    const tmpFile = makeTempSettingsFile("openai-local");
    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "http://localhost:11434/v1",
          model: "qwen2.5:7b",
          clearApiKey: true,
        },
        tmpFile
      );

      let capturedUrl = "";
      let capturedHeaders: Record<string, string> = {};

      const rejectFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return jsonResponse({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  verdict: "REJECT",
                  confidence: 91,
                  riskFlags: ["Lonjakan volume tidak wajar"],
                  summaryId:
                    "Pola transaksi mengindikasikan wash trading. Sebaiknya dihindari pemula.",
                }),
              },
            },
          ],
        });
      };

      // Advisory mode allows even on REJECT
      const advRes = await runDexLlmGate({
        mode: "live",
        config: {
          mode: "advisory",
          timeoutMs: 8_000,
          blockOnCaution: true,
          failClosedPaper: true,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: rejectFetch,
      });
      assert.equal(capturedUrl, "http://localhost:11434/v1/chat/completions");
      assert.equal(capturedHeaders["Authorization"], undefined);
      assert.equal(advRes.allowed, true);
      assert.equal(advRes.verdict?.verdict, "REJECT");

      // Veto mode blocks on REJECT
      const vetoReject = await runDexLlmGate({
        mode: "paper",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: rejectFetch,
      });
      assert.equal(vetoReject.allowed, false);
      assert.equal(vetoReject.verdict?.verdict, "REJECT");
      assert.ok(vetoReject.blockedReason);

      // CAUTION with blockOnCaution false vs true
      const cautionFetch: typeof fetch = async () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  verdict: "CAUTION",
                  confidence: 65,
                  riskFlags: ["Volatilitas tinggi"],
                  summaryId: "Perlu hati-hati karena volatilitas jangka pendek tinggi.",
                }),
              },
            },
          ],
        });

      const cautionAllow = await runDexLlmGate({
        mode: "live",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: false,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: cautionFetch,
      });
      assert.equal(cautionAllow.allowed, true);
      assert.equal(cautionAllow.verdict?.verdict, "CAUTION");
      assert.ok(cautionAllow.warning);

      const cautionBlock = await runDexLlmGate({
        mode: "live",
        config: {
          mode: "veto",
          timeoutMs: 8_000,
          blockOnCaution: true,
          failClosedPaper: false,
        },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: cautionFetch,
      });
      assert.equal(cautionBlock.allowed, false);
      assert.equal(cautionBlock.verdict?.verdict, "CAUTION");
      assert.ok(cautionBlock.blockedReason);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it("enforces timeout/error fallback policy (Live fail-closed, Paper respects failClosedPaper, Advisory allows) and never leaks API keys", async () => {
    const tmpFile = makeTempSettingsFile("timeout-and-secret");
    const secretKey = "sk-SUPER-SECRET-LLM-KEY-DO-NOT-LEAK-9999";
    try {
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          apiKey: secretKey,
        },
        tmpFile
      );

      const slowTimeoutFetch: typeof fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error(`Aborted request with key ${secretKey}`);
            err.name = "AbortError";
            reject(err);
          });
        });

      const baseVetoConfig: DexLlmGateConfig = {
        mode: "veto",
        timeoutMs: 60,
        blockOnCaution: false,
        failClosedPaper: false,
      };

      // Advisory on timeout -> allowed: true + warning (no key leak)
      const advTimeout = await runDexLlmGate({
        mode: "live",
        config: { ...baseVetoConfig, mode: "advisory" },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: slowTimeoutFetch,
      });
      assert.equal(advTimeout.allowed, true);
      assert.equal(advTimeout.verdict, null);
      assert.ok(advTimeout.warning);
      assert.equal(advTimeout.warning.includes(secretKey), false);

      // Veto Live on timeout -> fail-closed (allowed: false, no key leak)
      const vetoLiveTimeout = await runDexLlmGate({
        mode: "live",
        config: baseVetoConfig,
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: slowTimeoutFetch,
      });
      assert.equal(vetoLiveTimeout.allowed, false);
      assert.equal(vetoLiveTimeout.verdict, null);
      assert.ok(vetoLiveTimeout.blockedReason);
      assert.equal(vetoLiveTimeout.blockedReason.includes(secretKey), false);

      // Veto Paper with failClosedPaper: false on timeout -> allowed: true + warning
      const vetoPaperOpenTimeout = await runDexLlmGate({
        mode: "paper",
        config: { ...baseVetoConfig, failClosedPaper: false },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: slowTimeoutFetch,
      });
      assert.equal(vetoPaperOpenTimeout.allowed, true);
      assert.ok(vetoPaperOpenTimeout.warning);
      assert.equal(vetoPaperOpenTimeout.warning.includes(secretKey), false);

      // Veto Paper with failClosedPaper: true on timeout -> fail-closed
      const vetoPaperClosedTimeout = await runDexLlmGate({
        mode: "paper",
        config: { ...baseVetoConfig, failClosedPaper: true },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: slowTimeoutFetch,
      });
      assert.equal(vetoPaperClosedTimeout.allowed, false);
      assert.ok(vetoPaperClosedTimeout.blockedReason);

      // HTTP 401 echoing secret key in body must NEVER leak key
      let capturedAuthHeader = "";
      const leaky401Fetch: typeof fetch = async (_input, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        capturedAuthHeader = hdrs["Authorization"] ?? "";
        return new Response(`Unauthorized key: ${secretKey}`, { status: 401 });
      };
      const errRes = await runDexLlmGate({
        mode: "live",
        config: { ...baseVetoConfig, timeoutMs: 2_000 },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: leaky401Fetch,
      });
      assert.equal(capturedAuthHeader, `Bearer ${secretKey}`);
      assert.equal(errRes.allowed, false);
      assert.ok(errRes.blockedReason);
      assert.equal(errRes.blockedReason.includes(secretKey), false);

      // Malformed / non-JSON response in Veto Live -> fail-closed
      const badJsonFetch: typeof fetch = async () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "stop",
              message: { content: "Maaf, saya tidak bisa mengembalikan JSON." },
            },
          ],
        });
      const parseErrRes = await runDexLlmGate({
        mode: "live",
        config: { ...baseVetoConfig, timeoutMs: 2_000 },
        pair: samplePair,
        safety: sampleSafety,
        lessons: [],
        settingsFilePath: tmpFile,
        fetchImpl: badJsonFetch,
      });
      assert.equal(parseErrRes.allowed, false);
      assert.equal(parseErrRes.verdict, null);
      assert.ok(parseErrRes.blockedReason);

      // <think> block containing decoy JSON must be stripped before parsing real verdict JSON
      const parsedWithDecoy = parseDexLlmVerdictJson(
        '<think>Pertimbangan awal: {"verdict":"REJECT","confidence":99,"summaryId":"decoy"}</think>\n{"verdict":"PASS","confidence":77,"riskFlags":["Pantau volume"],"summaryId":"Metrik stabil untuk pemula."}'
      );
      assert.ok(parsedWithDecoy);
      assert.equal(parsedWithDecoy.verdict, "PASS");
      assert.equal(parsedWithDecoy.confidence, 77);
      assert.equal(parsedWithDecoy.summaryId, "Metrik stabil untuk pemula.");

      // Invalid verdict enum or missing summaryId must return null
      assert.equal(
        parseDexLlmVerdictJson('{"verdict":"BUY","confidence":80,"riskFlags":[],"summaryId":"ok"}'),
        null
      );
      assert.equal(
        parseDexLlmVerdictJson('{"verdict":"PASS","confidence":80,"riskFlags":[],"summaryId":"  "}'),
        null
      );
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});
