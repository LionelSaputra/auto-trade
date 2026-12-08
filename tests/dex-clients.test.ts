import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  clearDexClientCaches,
  fetchDexScreenerLatestSolanaMints,
  fetchDexScreenerPairsBatch,
  fetchHeliusMintAndHolders,
  fetchJupiterQuote,
  fetchJupiterSwapTx,
  fetchMobulaTokenSecurity,
  fetchSolUsdPrice,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  testDexProviderConnection,
  TOKEN_2022_PROGRAM_ID,
  USDC_MINT,
} from "../src/lib/dex/clients";
import { TokenBucketRateLimiter, TtlCache } from "../src/lib/dex/rateLimit";
import type { DexResolvedSettings } from "../src/lib/dex/types";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...(headers ?? {}) },
  });
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers;
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found ? found[1] : null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return String(v);
  }
  return null;
}

describe("DEX Rate Limiter & TTL Cache", () => {
  it("TokenBucketRateLimiter allows immediate burst up to maxPerWindow and delays subsequent acquires", async () => {
    const limiter = new TokenBucketRateLimiter(2, 80);
    const t0 = Date.now();
    await limiter.acquire();
    await limiter.acquire();
    const afterBurst = Date.now() - t0;
    assert.ok(afterBurst < 60, `Expected immediate burst, took ${afterBurst}ms`);

    await limiter.acquire();
    const afterThird = Date.now() - t0;
    assert.ok(afterThird >= 65, `Expected 3rd acquire to wait for window, took ${afterThird}ms`);
  });

  it("TokenBucketRateLimiter serializes concurrent callers and honors AbortSignal", async () => {
    const limiter = new TokenBucketRateLimiter(1, 100);
    await limiter.acquire();

    const preAborted = new AbortController();
    preAborted.abort(new Error("already_cancelled"));
    await assert.rejects(() => limiter.acquire(preAborted.signal), /already_cancelled/);

    const inFlight = new AbortController();
    const waiter = limiter.acquire(inFlight.signal);
    setTimeout(() => inFlight.abort(new Error("aborted_while_waiting")), 15);
    await assert.rejects(() => waiter, /aborted_while_waiting/);

    // Subsequent valid acquire still resolves once window passes
    const t0 = Date.now();
    await limiter.acquire();
    assert.ok(Date.now() - t0 >= 60);
  });

  it("TokenBucketRateLimiter rejects invalid constructor arguments", () => {
    assert.throws(() => new TokenBucketRateLimiter(0, 1000), RangeError);
    assert.throws(() => new TokenBucketRateLimiter(5, 0), RangeError);
    assert.throws(() => new TokenBucketRateLimiter(-1, 1000), RangeError);
  });

  it("TtlCache expires entries after TTL and evicts oldest past maxEntries", async () => {
    const cache = new TtlCache<number>(2);
    cache.set("a", 1, 500);
    cache.set("b", 2, 500);
    assert.equal(cache.has("a"), true);
    assert.equal(cache.get("a"), 1);
    assert.equal(cache.get("b"), 2);

    // Inserting 3rd entry past maxEntries=2 evicts oldest ("a")
    cache.set("c", 3, 500);
    assert.equal(cache.has("a"), false);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b"), 2);
    assert.equal(cache.get("c"), 3);

    // Explicit delete and clear
    cache.delete("b");
    assert.equal(cache.has("b"), false);
    cache.clear();
    assert.equal(cache.has("c"), false);

    // Short TTL expiry
    cache.set("short", 42, 35);
    assert.equal(cache.get("short"), 42);
    await new Promise((resolve) => setTimeout(resolve, 55));
    assert.equal(cache.has("short"), false);
    assert.equal(cache.get("short"), undefined);

    // Non-positive TTL does not persist
    cache.set("zero", 99, 0);
    assert.equal(cache.has("zero"), false);
  });
});

describe("DEX External API Clients", () => {
  beforeEach(() => {
    clearDexClientCaches();
  });

  it("re-exports canonical Solana constants from clients.ts", () => {
    assert.equal(SOL_MINT, "So11111111111111111111111111111111111111112");
    assert.equal(SPL_TOKEN_PROGRAM_ID, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    assert.equal(TOKEN_2022_PROGRAM_ID, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  });

  it("fetchDexScreenerLatestSolanaMints filters to solana and dedupes preserving hasSocials", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("/token-profiles/latest/v1")) {
        return jsonResponse([
          {
            chainId: "ethereum",
            tokenAddress: "0xEthToken",
            links: [{ type: "twitter", url: "https://x.com/eth" }],
          },
          {
            chainId: "solana",
            tokenAddress: "MintShared111",
            links: [{ type: "twitter", url: "https://x.com/shared" }],
          },
          {
            chainId: "solana",
            tokenAddress: "MintProfileOnly222",
            links: [],
          },
        ]);
      }
      if (url.includes("/token-boosts/latest/v1")) {
        return jsonResponse([
          {
            chainId: "solana",
            tokenAddress: "MintShared111",
            // No links here — dedupe must still preserve hasSocials: true
          },
          {
            chainId: "solana",
            tokenAddress: "MintBoostSocial333",
            links: [{ label: "Website", url: "https://example.org" }],
          },
          {
            chainId: "base",
            tokenAddress: "0xBaseToken",
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const discovered = await fetchDexScreenerLatestSolanaMints(mockFetch);
    assert.equal(calledUrls.length, 2);
    assert.equal(discovered.length, 3);

    const byMint = new Map(discovered.map((d) => [d.mint, d]));
    assert.equal(byMint.get("MintShared111")?.hasSocials, true);
    assert.equal(byMint.get("MintShared111")?.source, "dexscreener_profile");
    assert.equal(byMint.get("MintProfileOnly222")?.hasSocials, false);
    assert.equal(byMint.get("MintBoostSocial333")?.hasSocials, true);
    assert.equal(byMint.get("MintBoostSocial333")?.source, "dexscreener_boost");
  });

  it("fetchDexScreenerPairsBatch splits 35 mints into 2 batches (30 + 5) and selects highest-liquidity Solana pair", async () => {
    const mints = Array.from({ length: 35 }, (_, i) => `SolMint${String(i + 1).padStart(2, "0")}`);
    const batchSizes: number[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      assert.ok(url.startsWith("https://api.dexscreener.com/tokens/v1/solana/"));
      const rawTail = url.slice("https://api.dexscreener.com/tokens/v1/solana/".length);
      const batchMints = rawTail.split(",").map(decodeURIComponent);
      batchSizes.push(batchMints.length);

      const pairs: Array<Record<string, unknown>> = [];
      for (const mint of batchMints) {
        if (mint === "SolMint01") {
          // Two Solana pairs + one non-Solana pair; highest Solana liquidity ($120,000) must win
          pairs.push(
            {
              chainId: "solana",
              dexId: "raydium",
              pairAddress: "LowLiqPair",
              baseToken: { address: mint, symbol: "ONE", name: "Token One" },
              priceUsd: "0.01",
              liquidity: { usd: 18_000 },
              volume: { m5: 500, h1: 2_000, h24: 10_000 },
              txns: { m5: { buys: 5, sells: 4 }, h1: { buys: 20, sells: 18 } },
              priceChange: { m5: 3, h1: 12 },
              fdv: 200_000,
              marketCap: 200_000,
              pairCreatedAt: 1_700_000_000_000,
            },
            {
              chainId: "solana",
              dexId: "pumpswap",
              pairAddress: "HighLiqPair",
              baseToken: { address: mint, symbol: "ONE", name: "Token One" },
              quoteToken: { address: SOL_MINT, symbol: "SOL", name: "Wrapped SOL" },
              priceUsd: "0.0125",
              priceNative: "0.00008",
              liquidity: { usd: 120_000 },
              volume: { m5: 9_500, h1: 48_000, h24: 220_000 },
              txns: { m5: { buys: 42, sells: 18 }, h1: { buys: 210, sells: 90 } },
              priceChange: { m5: 14.5, h1: 42.2, h24: 110 },
              fdv: 850_000,
              marketCap: 820_000,
              pairCreatedAt: 1_700_000_000_000,
              info: { socials: [{ type: "twitter", url: "https://x.com/one" }] },
            },
            {
              chainId: "ethereum",
              dexId: "uniswap",
              pairAddress: "WrongChainHugeLiq",
              baseToken: { address: mint, symbol: "ONE", name: "Token One" },
              priceUsd: "9.99",
              liquidity: { usd: 9_999_999 },
            }
          );
        } else {
          pairs.push({
            chainId: "solana",
            dexId: "meteora",
            pairAddress: `Pair_${mint}`,
            baseToken: { address: mint, symbol: `S${mint.slice(-2)}`, name: `Name ${mint}` },
            priceUsd: "0.005",
            liquidity: { usd: 55_000 },
            volume: { m5: 6_000, h1: 30_000, h24: 90_000 },
            txns: { m5: { buys: 20, sells: 10 }, h1: { buys: 80, sells: 40 } },
            priceChange: { m5: 5, h1: 15 },
            fdv: 500_000,
            pairCreatedAt: 1_700_000_000_000,
          });
        }
      }
      return jsonResponse(pairs);
    };

    const result = await fetchDexScreenerPairsBatch(mints, mockFetch);
    assert.deepEqual(batchSizes, [30, 5]);
    assert.equal(result.size, 35);

    const best = result.get("SolMint01");
    assert.ok(best);
    assert.equal(best.pairAddress, "HighLiqPair");
    assert.equal(best.dexId, "pumpswap");
    assert.equal(best.liquidityUsd, 120_000);
    assert.equal(best.volume5mUsd, 9_500);
    assert.equal(best.buys5m, 42);
    assert.equal(best.sells5m, 18);
    assert.equal(best.marketCapUsd, 820_000);
    assert.equal(best.hasSocials, true);
    assert.equal(best.quoteTokenAddress, SOL_MINT);
    assert.equal(result.get("SolMint02")?.quoteTokenAddress, undefined);
  });

  it("fetchHeliusMintAndHolders parses standard SPL mint and excludes pairAddress & AMM LP vaults from top10ExLpPct", async () => {
    const pairAddress = "PoolPairAddress1111111111111111111111111111";
    const raydiumAuthority = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
    const wallet1 = Keypair.generate().publicKey.toBase58();
    const wallet2 = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      if (body.method === "getAccountInfo") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: {
              owner: SPL_TOKEN_PROGRAM_ID,
              data: {
                program: "spl-token",
                parsed: {
                  type: "mint",
                  info: {
                    decimals: 6,
                    mintAuthority: null,
                    freezeAuthority: null,
                    supply: "1000000000000",
                    isInitialized: true,
                  },
                },
              },
            },
          },
        });
      }
      if (body.method === "getTokenSupply") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: { amount: "1000000000000", decimals: 6 },
          },
        });
      }
      if (body.method === "getTokenLargestAccounts") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: [
              // 40% owned by pairAddress (LP vault)
              { address: "VaultAcc1", amount: "400000000000", decimals: 6 },
              // 10% owned by Raydium AMM authority (secondary LP vault)
              { address: "VaultAcc2", amount: "100000000000", decimals: 6 },
              // 8% normal wallet
              { address: "HolderAcc1", amount: "80000000000", decimals: 6 },
              // 5% normal wallet
              { address: "HolderAcc2", amount: "50000000000", decimals: 6 },
            ],
          },
        });
      }
      if (body.method === "getMultipleAccounts") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: [
              {
                owner: SPL_TOKEN_PROGRAM_ID,
                data: { parsed: { type: "account", info: { owner: pairAddress, mint } } },
              },
              {
                owner: SPL_TOKEN_PROGRAM_ID,
                data: { parsed: { type: "account", info: { owner: raydiumAuthority, mint } } },
              },
              {
                owner: SPL_TOKEN_PROGRAM_ID,
                data: { parsed: { type: "account", info: { owner: wallet1, mint } } },
              },
              {
                owner: SPL_TOKEN_PROGRAM_ID,
                data: { parsed: { type: "account", info: { owner: wallet2, mint } } },
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected RPC method: ${body.method}`);
    };

    const res = await fetchHeliusMintAndHolders(
      "https://mainnet.helius-rpc.com/?api-key=secret_key_xyz",
      mint,
      pairAddress,
      mockFetch
    );

    assert.equal(res.mint, mint);
    assert.equal(res.tokenProgramId, SPL_TOKEN_PROGRAM_ID);
    assert.equal(res.isToken2022, false);
    assert.equal(res.decimals, 6);
    assert.equal(res.supplyRaw, "1000000000000");
    assert.equal(res.mintAuthority, null);
    assert.equal(res.freezeAuthority, null);
    assert.deepEqual(res.extensions, []);
    assert.equal(res.hasPermanentDelegate, false);
    assert.equal(res.isNonTransferable, false);
    assert.equal(res.hasTransferHook, false);
    assert.equal(res.transferFeePct, 0);
    assert.equal(res.top10RawPct, 63);
    assert.equal(res.top10ExLpPct, 13);
    assert.equal(res.excludedLpVaultCount, 2);
    assert.equal(res.largestHolderPct, 8);
  });

  it("fetchHeliusMintAndHolders parses Token-2022 malicious extensions and transferFeeBasisPoints=500 -> 5%", async () => {
    const meteoraProgram = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
    const [meteoraPda] = PublicKey.findProgramAddressSync([Buffer.from("pool")], meteoraProgram);
    const customProgram = Keypair.generate().publicKey;
    const [unknownPda] = PublicKey.findProgramAddressSync([Buffer.from("dev-vest")], customProgram);
    const mint = Keypair.generate().publicKey.toBase58();

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      if (body.method === "getAccountInfo") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: {
              owner: TOKEN_2022_PROGRAM_ID,
              data: {
                program: "spl-token-2022",
                parsed: {
                  type: "mint",
                  info: {
                    decimals: 9,
                    mintAuthority: null,
                    freezeAuthority: null,
                    supply: "1000000000000000",
                    extensions: [
                      {
                        extension: "transferFeeConfig",
                        state: {
                          newerTransferFee: {
                            epoch: 650,
                            maximumFee: 50_000_000,
                            transferFeeBasisPoints: 500,
                          },
                          olderTransferFee: {
                            epoch: 649,
                            maximumFee: 50_000_000,
                            transferFeeBasisPoints: 100,
                          },
                        },
                      },
                      {
                        extension: "permanentDelegate",
                        state: { delegate: "BadDelegate1111111111111111111111111111111" },
                      },
                      {
                        extension: "nonTransferable",
                        state: {},
                      },
                      {
                        extension: "transferHook",
                        state: {
                          authority: "HookAuth1111111111111111111111111111111111",
                          programId: "HookProg1111111111111111111111111111111111",
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        });
      }
      if (body.method === "getTokenSupply") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { value: { amount: "1000000000000000", decimals: 9 } },
        });
      }
      if (body.method === "getTokenLargestAccounts") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: [
              // 30% held by Meteora off-curve PDA -> excluded
              { address: "MeteoraVaultAcc", amount: "300000000000000", decimals: 9 },
              // 20% held by unknown custom off-curve PDA -> MUST NOT be excluded (fail-closed)
              { address: "CustomPdaVaultAcc", amount: "200000000000000", decimals: 9 },
            ],
          },
        });
      }
      if (body.method === "getMultipleAccounts") {
        const addresses = body.params[0] as string[];
        if (addresses[0] === "MeteoraVaultAcc") {
          return jsonResponse({
            jsonrpc: "2.0",
            id: 1,
            result: {
              value: [
                {
                  owner: TOKEN_2022_PROGRAM_ID,
                  data: { parsed: { type: "account", info: { owner: meteoraPda.toBase58(), mint } } },
                },
                {
                  owner: TOKEN_2022_PROGRAM_ID,
                  data: { parsed: { type: "account", info: { owner: unknownPda.toBase58(), mint } } },
                },
              ],
            },
          });
        }
        // Second getMultipleAccounts inspecting off-curve owner accounts
        return jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            value: addresses.map((addr) =>
              addr === meteoraPda.toBase58()
                ? { owner: meteoraProgram.toBase58(), data: ["", "base64"] }
                : { owner: customProgram.toBase58(), data: ["", "base64"] }
            ),
          },
        });
      }
      throw new Error(`Unexpected RPC method: ${body.method}`);
    };

    const res = await fetchHeliusMintAndHolders(
      "https://mainnet.helius-rpc.com/?api-key=secret_token_2022",
      mint,
      undefined,
      mockFetch
    );

    assert.equal(res.isToken2022, true);
    assert.equal(res.tokenProgramId, TOKEN_2022_PROGRAM_ID);
    assert.equal(res.transferFeePct, 5);
    assert.equal(res.hasPermanentDelegate, true);
    assert.equal(res.isNonTransferable, true);
    assert.equal(res.hasTransferHook, true);
    assert.deepEqual(res.extensions, [
      "transferFeeConfig",
      "permanentDelegate",
      "nonTransferable",
      "transferHook",
    ]);
    assert.equal(res.top10RawPct, 50);
    assert.equal(res.top10ExLpPct, 20);
    assert.equal(res.excludedLpVaultCount, 1);
  });

  it("fetchHeliusMintAndHolders throws descriptive error on RPC failure without leaking API key", async () => {
    const secretKey = "SUPER_SECRET_HELIUS_KEY_999";
    const mockRpcErr: typeof fetch = async () =>
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "Invalid param: mint" },
      });

    await assert.rejects(
      () =>
        fetchHeliusMintAndHolders(
          `https://mainnet.helius-rpc.com/?api-key=${secretKey}`,
          "BadMint",
          undefined,
          mockRpcErr
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Invalid param/i);
        assert.equal(err.message.includes(secretKey), false);
        return true;
      }
    );

    const mockHttpErr: typeof fetch = async () => new Response("Rate limit", { status: 429 });
    await assert.rejects(
      () =>
        fetchHeliusMintAndHolders(
          `https://mainnet.helius-rpc.com/?api-key=${secretKey}`,
          "SomeMint",
          undefined,
          mockHttpErr
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /429/);
        assert.equal(err.message.includes(secretKey), false);
        return true;
      }
    );
  });

  it("fetchMobulaTokenSecurity parses both flat and nested security fields and degrades cleanly on missing key or HTTP 429", async () => {
    let fetchCalled = false;
    const noCallFetch: typeof fetch = async () => {
      fetchCalled = true;
      return jsonResponse({});
    };

    const missing = await fetchMobulaTokenSecurity("MintA", "", noCallFetch);
    assert.equal(missing.available, false);
    assert.ok(missing.reason);
    assert.equal(fetchCalled, false);

    // Nested security + flat holdings
    let capturedAuth: string | null = null;
    let capturedUrl = "";
    const okFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = getHeader(init, "Authorization");
      return jsonResponse({
        data: {
          devHoldingsPercentage: 3.2,
          bundlersHoldingsPercentage: 7.5,
          insidersHoldingsPercentage: 4.1,
          snipersHoldingsPercentage: 2.0,
          top10HoldingsPercentage: 21.8,
          lpLockedPercentage: 95.5,
          holdersCount: 1420,
          security: {
            isHoneypot: false,
            buyTax: 0,
            sellTax: 1.5,
          },
        },
      });
    };

    const parsed = await fetchMobulaTokenSecurity("MintABC", "mobula_secret_key", okFetch);
    assert.equal(
      capturedUrl,
      "https://api.mobula.io/api/2/token/details?blockchain=solana&address=MintABC"
    );
    assert.equal(capturedAuth, "mobula_secret_key");
    assert.equal(parsed.available, true);
    assert.equal(parsed.isHoneypot, false);
    assert.equal(parsed.devHoldingsPct, 3.2);
    assert.equal(parsed.bundlersHoldingsPct, 7.5);
    assert.equal(parsed.insidersHoldingsPct, 4.1);
    assert.equal(parsed.snipersHoldingsPct, 2.0);
    assert.equal(parsed.top10HoldingsPct, 21.8);
    assert.equal(parsed.buyTaxPct, 0);
    assert.equal(parsed.sellTaxPct, 1.5);
    assert.equal(parsed.lpLockedPct, 95.5);
    assert.equal(parsed.holdersCount, 1420);

    // Flat shape with isHoneypot=true
    const flatFetch: typeof fetch = async () =>
      jsonResponse({
        isHoneypot: true,
        devHoldingsPercentage: 18,
        bundlersHoldingsPercentage: 33,
      });
    const flatParsed = await fetchMobulaTokenSecurity("MintHoneypot", "mob_key", flatFetch);
    assert.equal(flatParsed.available, true);
    assert.equal(flatParsed.isHoneypot, true);
    assert.equal(flatParsed.devHoldingsPct, 18);
    assert.equal(flatParsed.bundlersHoldingsPct, 33);

    // HTTP 429 must return available: false cleanly without throwing
    const rateLimited = await fetchMobulaTokenSecurity(
      "Mint429",
      "mob_key",
      async () => new Response("Too Many Requests", { status: 429 })
    );
    assert.equal(rateLimited.available, false);
    assert.match(rateLimited.reason ?? "", /429/);
  });

  it("fetchJupiterQuote sends x-api-key header, validates outAmount & priceImpactPct, and fetchJupiterSwapTx sends priority config", async () => {
    let quoteUrl = "";
    let quoteKey: string | null = null;
    const mockQuoteFetch: typeof fetch = async (input, init) => {
      quoteUrl = String(input);
      quoteKey = getHeader(init, "x-api-key");
      return jsonResponse({
        inputMint: SOL_MINT,
        inAmount: "50000000",
        outputMint: "TargetMint111",
        outAmount: "9876543210",
        otherAmountThreshold: "9679012345",
        swapMode: "ExactIn",
        slippageBps: 200,
        priceImpactPct: "0.0085",
        routePlan: [{ swapInfo: { label: "Raydium" }, percent: 100 }],
      });
    };

    const quote = await fetchJupiterQuote(
      {
        inputMint: SOL_MINT,
        outputMint: "TargetMint111",
        amount: "50000000",
        slippageBps: 200,
        apiKey: "jup_api_key_123",
      },
      mockQuoteFetch
    );

    assert.ok(quoteUrl.startsWith("https://api.jup.ag/swap/v1/quote?"));
    assert.ok(quoteUrl.includes(`inputMint=${SOL_MINT}`));
    assert.ok(quoteUrl.includes("outputMint=TargetMint111"));
    assert.ok(quoteUrl.includes("amount=50000000"));
    assert.ok(quoteUrl.includes("slippageBps=200"));
    assert.equal(quoteKey, "jup_api_key_123");
    assert.equal(quote.outAmount, "9876543210");
    assert.equal(quote.priceImpactPct, "0.0085");

    // Rejects invalid / zero outAmount or NaN priceImpactPct
    await assert.rejects(
      () =>
        fetchJupiterQuote(
          {
            inputMint: SOL_MINT,
            outputMint: "TargetMint111",
            amount: "50000000",
            slippageBps: 200,
            apiKey: "jup_key",
          },
          async () =>
            jsonResponse({
              inputMint: SOL_MINT,
              inAmount: "50000000",
              outputMint: "TargetMint111",
              outAmount: "0",
              priceImpactPct: "0.01",
              routePlan: [],
            })
        ),
      /outAmount/i
    );

    // Zero is a no-route signal; a missing outAmount is a malformed response, so it must never read as "nol".
    const quoteError = (body: Record<string, unknown>) =>
      fetchJupiterQuote(
        { inputMint: SOL_MINT, outputMint: "TargetMint111", amount: "50000000", slippageBps: 200 },
        async () => jsonResponse({ inAmount: "50000000", priceImpactPct: "0.01", ...body })
      ).then(
        () => "",
        (err: unknown) => (err instanceof Error ? err.message : String(err))
      );
    assert.match(await quoteError({ outAmount: "0" }), /outAmount nol/);
    const missing = await quoteError({});
    assert.match(missing, /outAmount tidak valid/);
    assert.doesNotMatch(missing, /nol/);

    await assert.rejects(
      () =>
        fetchJupiterQuote(
          {
            inputMint: SOL_MINT,
            outputMint: "TargetMint111",
            amount: "50000000",
            slippageBps: 200,
            apiKey: "jup_key",
          },
          async () =>
            jsonResponse({
              inputMint: SOL_MINT,
              inAmount: "50000000",
              outputMint: "TargetMint111",
              outAmount: "1000",
              priceImpactPct: "NaN",
              routePlan: [],
            })
        ),
      /priceImpactPct/i
    );

    // fetchJupiterSwapTx
    let swapBody: Record<string, unknown> | null = null;
    let swapKey: string | null = null;
    const swapRes = await fetchJupiterSwapTx(
      {
        quoteResponse: quote,
        userPublicKey: "BurnerWalletPubkey111",
        maxPriorityFeeLamports: 500_000,
        apiKey: "jup_api_key_123",
      },
      async (input, init) => {
        assert.equal(String(input), "https://api.jup.ag/swap/v1/swap");
        assert.equal(init?.method, "POST");
        swapKey = getHeader(init, "x-api-key");
        swapBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          swapTransaction: "AQAAAA==",
          lastValidBlockHeight: 300_123_456,
        });
      }
    );

    assert.equal(swapKey, "jup_api_key_123");
    assert.equal(swapBody?.["dynamicComputeUnitLimit"], true);
    assert.equal(swapBody?.["userPublicKey"], "BurnerWalletPubkey111");
    const prio = swapBody?.["prioritizationFeeLamports"] as {
      priorityLevelWithMaxLamports?: { maxLamports?: number };
    };
    assert.equal(prio?.priorityLevelWithMaxLamports?.maxLamports, 500_000);
    assert.equal(swapRes.swapTransaction, "AQAAAA==");
    assert.equal(swapRes.lastValidBlockHeight, 300_123_456);
  });

  it("fetchSolUsdPrice caches SOL/USD price for 60s and degrades cleanly to null on error", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return jsonResponse([
        {
          chainId: "solana",
          dexId: "raydium",
          pairAddress: "SolUsdcPair",
          baseToken: { address: SOL_MINT, symbol: "SOL", name: "Wrapped SOL" },
          quoteToken: { address: USDC_MINT, symbol: "USDC", name: "USD Coin" },
          priceUsd: "185.42",
          liquidity: { usd: 50_000_000 },
        },
      ]);
    };

    const p1 = await fetchSolUsdPrice(mockFetch);
    const p2 = await fetchSolUsdPrice(mockFetch);
    assert.equal(p1, 185.42);
    assert.equal(p2, 185.42);
    assert.equal(calls, 1);

    clearDexClientCaches();
    const failed = await fetchSolUsdPrice(async () => {
      throw new Error("network_down");
    });
    assert.equal(failed, null);
  });

  it("testDexProviderConnection verifies all 4 providers cleanly", async () => {
    const settings: DexResolvedSettings = {
      heliusApiKey: "helius_test_secret",
      heliusRpcUrl: "https://mainnet.helius-rpc.com/?api-key=helius_test_secret",
      heliusWsUrl: "wss://mainnet.helius-rpc.com/?api-key=helius_test_secret",
      mobulaApiKey: "mobula_test_secret",
      jupiterApiKey: "jupiter_test_secret",
      telegramBotToken: "",
      telegramChatId: "",
      discordWebhookUrl: "",
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.dexscreener.com")) {
        return jsonResponse([
          {
            chainId: "solana",
            dexId: "raydium",
            pairAddress: "SolUsdc",
            baseToken: { address: SOL_MINT, symbol: "SOL", name: "SOL" },
            quoteToken: { address: USDC_MINT, symbol: "USDC", name: "USDC" },
            priceUsd: "190.50",
            liquidity: { usd: 40_000_000 },
          },
        ]);
      }
      if (url.includes("helius-rpc.com")) {
        const body = JSON.parse(String(init?.body)) as { method: string };
        assert.equal(body.method, "getSlot");
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: 312_456_789 });
      }
      if (url.includes("api.mobula.io")) {
        return jsonResponse({ data: { isHoneypot: false } });
      }
      if (url.includes("api.jup.ag/swap/v1/quote")) {
        assert.equal(getHeader(init, "x-api-key"), "jupiter_test_secret");
        return jsonResponse({
          inputMint: SOL_MINT,
          inAmount: "10000000",
          outputMint: USDC_MINT,
          outAmount: "1905000",
          otherAmountThreshold: "1895000",
          swapMode: "ExactIn",
          slippageBps: 50,
          priceImpactPct: "0.0001",
          routePlan: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const ds = await testDexProviderConnection("dexscreener", settings, mockFetch);
    assert.equal(ds.ok, true);
    assert.ok(ds.latencyMs >= 0);

    const hl = await testDexProviderConnection("helius", settings, mockFetch);
    assert.equal(hl.ok, true);
    assert.match(hl.detail ?? "", /312456789|312[.,]456[.,]789/);

    const mb = await testDexProviderConnection("mobula", settings, mockFetch);
    assert.equal(mb.ok, true);

    const jp = await testDexProviderConnection("jupiter", settings, mockFetch);
    assert.equal(jp.ok, true);
    assert.match(jp.detail ?? "", /1\.91|1\.90/);

    // Missing keys fail cleanly without calling network
    const emptySettings: DexResolvedSettings = {
      heliusApiKey: "",
      heliusRpcUrl: "",
      heliusWsUrl: "",
      mobulaApiKey: "",
      jupiterApiKey: "",
      telegramBotToken: "",
      telegramChatId: "",
      discordWebhookUrl: "",
    };
    const hlMissing = await testDexProviderConnection("helius", emptySettings, mockFetch);
    assert.equal(hlMissing.ok, false);
    const mbMissing = await testDexProviderConnection("mobula", emptySettings, mockFetch);
    assert.equal(mbMissing.ok, false);
    const jpMissing = await testDexProviderConnection("jupiter", emptySettings, mockFetch);
    assert.equal(jpMissing.ok, false);

    // Failed connection must redact secrets from returned error message
    const leakyErrFetch: typeof fetch = async () => {
      throw new Error(
        "connect ECONNREFUSED https://mainnet.helius-rpc.com/?api-key=helius_test_secret"
      );
    };
    const hlFailed = await testDexProviderConnection("helius", settings, leakyErrFetch);
    assert.equal(hlFailed.ok, false);
    assert.equal((hlFailed.error ?? "").includes("helius_test_secret"), false);
  });

  it("retries DexScreener transient 429 once, sanitizes NaN fields, wires AbortSignal, and handles Mobula null data / timeout", async () => {
    let dsAttempts = 0;
    let sawSignal = false;
    const retryFetch: typeof fetch = async (_input, init) => {
      sawSignal = init?.signal instanceof AbortSignal;
      dsAttempts += 1;
      if (dsAttempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return jsonResponse([
        {
          chainId: "solana",
          dexId: "raydium",
          pairAddress: "PairSanitize",
          baseToken: { address: "MintSanitize", symbol: "SAN", name: "Sanitize" },
          priceUsd: "NaN",
          liquidity: { usd: "Infinity" },
          volume: { m5: "not-a-num", h1: 1200, h24: 5000 },
          txns: { m5: { buys: 10, sells: 5 } },
          priceChange: { m5: "NaN", h1: 10 },
          fdv: 100_000,
          pairCreatedAt: 1_700_000_000, // 10-digit seconds timestamp -> normalized to ms
        },
      ]);
    };

    const batch = await fetchDexScreenerPairsBatch(["MintSanitize"], retryFetch);
    assert.equal(dsAttempts, 2);
    assert.equal(sawSignal, true);
    const snap = batch.get("MintSanitize");
    assert.ok(snap);
    assert.equal(snap.priceUsd, 0);
    assert.equal(snap.liquidityUsd, 0);
    assert.equal(snap.volume5mUsd, 0);
    assert.equal(snap.priceChange5mPct, 0);
    assert.equal(snap.pairCreatedAtMs, 1_700_000_000_000);

    // Mobula `{ data: null }` and AbortError degrade cleanly
    const mobulaNull = await fetchMobulaTokenSecurity(
      "UnknownMint",
      "mob_key",
      async () => jsonResponse({ data: null })
    );
    assert.equal(mobulaNull.available, false);

    const mobulaTimeout = await fetchMobulaTokenSecurity(
      "SlowMint",
      "mob_secret_token",
      async () => {
        const err = new Error("Request aborted with mob_secret_token");
        err.name = "AbortError";
        throw err;
      }
    );
    assert.equal(mobulaTimeout.available, false);
    assert.equal((mobulaTimeout.reason ?? "").includes("mob_secret_token"), false);

    // Helius rejects non-mint / wrong-owner accounts fail-closed
    await assert.rejects(
      () =>
        fetchHeliusMintAndHolders(
          "https://mainnet.helius-rpc.com/?api-key=secret",
          "NotAMint",
          undefined,
          async (_input, init) => {
            const body = JSON.parse(String(init?.body)) as { method: string };
            if (body.method === "getAccountInfo") {
              return jsonResponse({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  value: {
                    owner: "11111111111111111111111111111111",
                    data: ["", "base64"],
                  },
                },
              });
            }
            if (body.method === "getTokenSupply") {
              return jsonResponse({ jsonrpc: "2.0", id: 1, result: { value: { amount: "100", decimals: 6 } } });
            }
            return jsonResponse({ jsonrpc: "2.0", id: 1, result: { value: [] } });
          }
        ),
      /SPL Token/i
    );

    // DexScreener pair.url drops non-http(s) schemes (e.g. javascript:) while preserving https:
    const safePairs = await fetchDexScreenerPairsBatch(["MintSafeUrl", "MintBadUrl"], async () =>
      jsonResponse([
        {
          chainId: "solana",
          dexId: "raydium",
          url: "https://dexscreener.com/solana/pair-safe",
          pairAddress: "PairSafe",
          baseToken: { address: "MintSafeUrl", symbol: "SAFE", name: "Safe" },
          priceUsd: "0.01",
          liquidity: { usd: 50_000 },
        },
        {
          chainId: "solana",
          dexId: "raydium",
          url: "javascript:alert(1)",
          pairAddress: "PairBad",
          baseToken: { address: "MintBadUrl", symbol: "BAD", name: "Bad" },
          priceUsd: "0.01",
          liquidity: { usd: 50_000 },
        },
      ])
    );
    assert.equal(safePairs.get("MintSafeUrl")?.url, "https://dexscreener.com/solana/pair-safe");
    assert.equal(safePairs.get("MintBadUrl")?.url, undefined);
  });
});
