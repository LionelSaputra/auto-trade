import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  Keypair,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../src/lib/dex/presets";
import {
  buildCloseAtaInstruction,
  buildSignedCloseAtaTransaction,
  canSafelyCloseAta,
  fetchWalletEmptyClosableAtas,
  fetchWalletSolBalance,
  loadBurnerKeypairFromEnv,
  parseConfirmedSwapBalances,
  reconcileLivePositionsOnChain,
  signJupiterVersionedTransaction,
} from "../src/lib/dex/solanaWallet";
import type { DexPosition } from "../src/lib/dex/types";

const MOCK_BLOCKHASH = bs58.encode(new Uint8Array(32).fill(9));
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function verifyEd25519Signature(
  message: Uint8Array,
  signature: Uint8Array,
  publicKeyBytes: Uint8Array
): boolean {
  const pubKeyObj = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyBytes)]),
    format: "der",
    type: "spki",
  });
  return crypto.verify(null, Buffer.from(message), pubKeyObj, Buffer.from(signature));
}

function makeLivePosition(overrides: Partial<DexPosition> = {}): DexPosition {
  const now = "2026-12-03T07:00:00.000Z";
  const mint = overrides.mint ?? Keypair.generate().publicKey.toBase58();
  const pairAddress =
    overrides.pairAddress ?? Keypair.generate().publicKey.toBase58();
  return {
    id: overrides.id ?? `pos-${Math.random().toString(36).slice(2, 8)}`,
    mode: "live",
    status: "OPEN",
    mint,
    symbol: "MEME",
    name: "Meme Token",
    pairAddress,
    decimals: 6,
    tokenProgramId: SPL_TOKEN_PROGRAM_ID,
    ataAddress: null,
    entryPriceUsd: 0.001,
    entrySol: 0.05,
    entryFeesSol: 0.0005,
    initialTokenAmount: "1000000000",
    remainingTokenAmount: "1000000000",
    currentValueSol: 0.05,
    unrealizedPnlPct: 0,
    peakPnlPct: 0,
    lowestPnlPct: 0,
    stopLossPct: -15,
    tp1Hit: false,
    trailingActive: false,
    entryTxSig: "5MockEntrySig11111111111111111111111111111111111111111111111111111111",
    pendingTxSig: null,
    exitRetryCount: 0,
    lastExitError: null,
    entrySnapshot: {
      metrics: {
        mint,
        symbol: "MEME",
        name: "Meme Token",
        pairAddress,
        dexId: "raydium",
        priceUsd: 0.001,
        liquidityUsd: 60_000,
        volume5mUsd: 8_000,
        volume1hUsd: 35_000,
        volume24hUsd: 120_000,
        fdvUsd: 500_000,
        marketCapUsd: 500_000,
        buys5m: 35,
        sells5m: 20,
        buys1h: 120,
        sells1h: 80,
        priceChange5mPct: 12,
        priceChange1hPct: 25,
        pairCreatedAtMs: Date.parse("2026-12-03T06:00:00.000Z"),
        hasSocials: true,
        fetchedAt: now,
      },
      safety: {
        passed: true,
        corePassed: true,
        failedReasons: [],
        warnings: [],
        helius: null,
        mobula: null,
        buyInLamports: "50000000",
        buyOutAmountRaw: "1000000000",
        sellOutLamports: "48500000",
        roundTripLossPct: 3,
        buyPriceImpactPct: 0.5,
        sellPriceImpactPct: 0.5,
        checkedAt: now,
      },
      llm: null,
    },
    openedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRpcTokenAccount(params: {
  ataAddress: string;
  mint: string;
  owner: string;
  amount: string;
  tokenProgramId: string;
  decimals?: number;
  extensions?: Array<{ extension: string; state?: Record<string, unknown> }>;
}) {
  return {
    pubkey: params.ataAddress,
    account: {
      owner: params.tokenProgramId,
      lamports: 2_039_280,
      data: {
        program:
          params.tokenProgramId === TOKEN_2022_PROGRAM_ID
            ? "spl-token-2022"
            : "spl-token",
        parsed: {
          type: "account",
          info: {
            mint: params.mint,
            owner: params.owner,
            state: "initialized",
            tokenAmount: {
              amount: params.amount,
              decimals: params.decimals ?? 6,
              uiAmount: Number(params.amount) / 10 ** (params.decimals ?? 6),
              uiAmountString: params.amount,
            },
            ...(params.extensions ? { extensions: params.extensions } : {}),
          },
        },
      },
    },
  };
}

describe("loadBurnerKeypairFromEnv", () => {
  it("returns unconfigured status when SOLANA_BOT_PRIVATE_KEY is unset or blank", () => {
    const resUnset = loadBurnerKeypairFromEnv({});
    assert.deepEqual(resUnset, {
      configured: false,
      keypair: null,
      publicKey: null,
    });

    const resBlank = loadBurnerKeypairFromEnv({
      SOLANA_BOT_PRIVATE_KEY: "   \r\n  ",
    });
    assert.deepEqual(resBlank, {
      configured: false,
      keypair: null,
      publicKey: null,
    });
  });

  it("loads a valid base58 64-byte secret key from SOLANA_BOT_PRIVATE_KEY", () => {
    const generated = Keypair.generate();
    const base58Secret = bs58.encode(generated.secretKey);

    const res = loadBurnerKeypairFromEnv({
      SOLANA_BOT_PRIVATE_KEY: `  ${base58Secret}\n`,
    });

    assert.equal(res.configured, true);
    assert.equal(res.error, undefined);
    assert.ok(res.keypair instanceof Keypair);
    assert.equal(res.publicKey, generated.publicKey.toBase58());
    assert.equal(res.keypair?.publicKey.toBase58(), generated.publicKey.toBase58());
  });

  it("loads a valid JSON 64-byte number array secret key from SOLANA_BOT_PRIVATE_KEY", () => {
    const generated = Keypair.generate();
    const jsonSecret = JSON.stringify(Array.from(generated.secretKey));

    const res = loadBurnerKeypairFromEnv({
      SOLANA_BOT_PRIVATE_KEY: jsonSecret,
    });

    assert.equal(res.configured, true);
    assert.equal(res.error, undefined);
    assert.ok(res.keypair instanceof Keypair);
    assert.equal(res.publicKey, generated.publicKey.toBase58());
  });

  it("returns clean error strings on malformed keys without throwing or leaking secret material", () => {
    const malformedInputs = [
      "SUPER_SECRET_INVALID_BASE58_0OIl_TOKEN_9999",
      "[SUPER_SECRET_BAD_JSON_PAYLOAD_12345",
      JSON.stringify([1, 2, 3, 4]), // wrong length
      JSON.stringify(new Array(64).fill(999)), // out-of-range byte
      JSON.stringify(new Array(64).fill(1.5)), // non-integer byte
      bs58.encode(new Uint8Array(32).fill(5)), // 32 bytes instead of 64
      JSON.stringify(new Array(64).fill(1)), // 64 bytes with mismatched pubkey
    ];

    for (const secret of malformedInputs) {
      const res = loadBurnerKeypairFromEnv({ SOLANA_BOT_PRIVATE_KEY: secret });
      assert.equal(res.configured, false);
      assert.equal(res.keypair, null);
      assert.equal(res.publicKey, null);
      assert.equal(typeof res.error, "string");
      assert.ok((res.error ?? "").length > 0);
      assert.equal((res.error ?? "").includes(secret), false);
      assert.equal((res.error ?? "").includes("SUPER_SECRET"), false);
      assert.equal(JSON.stringify(res).includes(secret), false);
    }
  });
});

describe("signJupiterVersionedTransaction", () => {
  it("deserializes, signs a v0 VersionedTransaction, and returns matching base58 signature and signed base64 tx", () => {
    const wallet = Keypair.generate();
    const recipient = Keypair.generate().publicKey;
    const transferIx = SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: recipient,
      lamports: 50_000_000,
    });

    const msgV0 = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: MOCK_BLOCKHASH,
      instructions: [transferIx],
    }).compileToV0Message();

    const unsigned = new VersionedTransaction(msgV0);
    const unsignedBase64 = Buffer.from(unsigned.serialize()).toString("base64");

    const { signedBase64, signature } = signJupiterVersionedTransaction(
      unsignedBase64,
      wallet
    );

    assert.ok(signedBase64.length > 0);
    assert.ok(signature.length >= 64);

    const decoded = VersionedTransaction.deserialize(
      Buffer.from(signedBase64, "base64")
    );
    assert.equal(decoded.signatures.length, 1);
    assert.equal(decoded.signatures[0].length, 64);
    assert.ok(decoded.signatures[0].some((b) => b !== 0));
    assert.equal(bs58.encode(decoded.signatures[0]), signature);
    assert.equal(
      verifyEd25519Signature(
        decoded.message.serialize(),
        decoded.signatures[0],
        wallet.publicKey.toBytes()
      ),
      true
    );
  });

  it("also signs legacy-message VersionedTransaction payloads cleanly", () => {
    const wallet = Keypair.generate();
    const msgLegacy = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: MOCK_BLOCKHASH,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: wallet.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 10_000,
        }),
      ],
    }).compileToLegacyMessage();

    const unsignedBase64 = Buffer.from(
      new VersionedTransaction(msgLegacy).serialize()
    ).toString("base64");

    const { signedBase64, signature } = signJupiterVersionedTransaction(
      unsignedBase64,
      wallet
    );
    const decoded = VersionedTransaction.deserialize(
      Buffer.from(signedBase64, "base64")
    );
    assert.equal(bs58.encode(decoded.signatures[0]), signature);
    assert.equal(
      verifyEd25519Signature(
        decoded.message.serialize(),
        decoded.signatures[0],
        wallet.publicKey.toBytes()
      ),
      true
    );
  });

  it("throws a clean error without leaking secret key when signed by a non-signer keypair", () => {
    const payer = Keypair.generate();
    const wrongWallet = Keypair.generate();
    const wrongSecretB58 = bs58.encode(wrongWallet.secretKey);

    const msgV0 = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: MOCK_BLOCKHASH,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 1_000,
        }),
      ],
    }).compileToV0Message();

    const unsignedBase64 = Buffer.from(
      new VersionedTransaction(msgV0).serialize()
    ).toString("base64");

    assert.throws(
      () => signJupiterVersionedTransaction(unsignedBase64, wrongWallet),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(wrongSecretB58), false);
        return true;
      }
    );
  });
});

describe("parseConfirmedSwapBalances", () => {
  it("computes exact fee- and rent-inclusive net SOL delta and BigInt token delta on a live BUY", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    const otherOwner = Keypair.generate().publicKey.toBase58();

    // Pre: 1.0 SOL. Spent 0.05 SOL swap + 0.00203928 SOL ATA rent + 0.000505 SOL fee = 0.05254428 SOL
    const txResult = {
      transaction: {
        message: {
          accountKeys: [
            { pubkey: wallet },
            { pubkey: Keypair.generate().publicKey.toBase58() },
          ],
        },
      },
      meta: {
        fee: 505_000,
        preBalances: [1_000_000_000, 10_000_000],
        postBalances: [947_455_720, 60_000_000],
        preTokenBalances: [
          {
            owner: otherOwner,
            mint,
            uiTokenAmount: { amount: "9999999999999999999" },
          },
        ],
        postTokenBalances: [
          {
            owner: otherOwner,
            mint,
            uiTokenAmount: { amount: "9999998765432109876" },
          },
          {
            owner: wallet,
            mint,
            uiTokenAmount: { amount: "1234567890123456789" }, // exceeds Number.MAX_SAFE_INTEGER!
          },
        ],
      },
    };

    const parsed = parseConfirmedSwapBalances(txResult, wallet, mint);
    assert.equal(parsed.netSolDeltaSol, -0.05254428);
    assert.equal(parsed.feeSol, 0.000505);
    assert.equal(parsed.tokenDeltaRaw, "1234567890123456789");
    assert.equal(parsed.postTokenAmountRaw, "1234567890123456789");
  });

  it("computes exact net SOL delta and negative BigInt token delta on a full SELL with closed ATA", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();

    const txResult = {
      transaction: {
        message: {
          accountKeys: [Keypair.generate().publicKey.toBase58(), wallet],
        },
      },
      meta: {
        fee: 205_000,
        preBalances: [500_000_000, 947_455_720],
        postBalances: [432_455_720, 1_012_250_720],
        preTokenBalances: [
          {
            owner: wallet,
            mint,
            uiTokenAmount: { amount: "500000000000000001" },
          },
        ],
        postTokenBalances: [], // ATA closed or zero omitted
      },
    };

    const parsed = parseConfirmedSwapBalances(txResult, wallet, mint);
    assert.equal(parsed.netSolDeltaSol, 0.064795);
    assert.equal(parsed.feeSol, 0.000205);
    assert.equal(parsed.tokenDeltaRaw, "-500000000000000001");
    assert.equal(parsed.postTokenAmountRaw, "0");
  });

  it("handles v0 loadedAddresses, aggregates multiple wallet token accounts for the same mint, and ignores WSOL entries", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();

    const txResult = {
      transaction: {
        message: {
          accountKeys: [Keypair.generate().publicKey.toBase58()],
        },
      },
      meta: {
        fee: 100_000,
        loadedAddresses: {
          writable: [wallet],
          readonly: [mint],
        },
        preBalances: [100_000_000, 2_000_000_000, 0],
        postBalances: [100_000_000, 1_949_900_000, 0],
        preTokenBalances: [
          { owner: wallet, mint: SOL_MINT, uiTokenAmount: { amount: "50000000" } },
          { owner: wallet, mint, uiTokenAmount: { amount: "100" } },
        ],
        postTokenBalances: [
          { owner: wallet, mint: SOL_MINT, uiTokenAmount: { amount: "0" } },
          { owner: wallet, mint, uiTokenAmount: { amount: "400" } },
          { owner: wallet, mint, uiTokenAmount: { amount: "250" } },
        ],
      },
    };

    const parsed = parseConfirmedSwapBalances(txResult, wallet, mint);
    assert.equal(parsed.netSolDeltaSol, -0.0501);
    assert.equal(parsed.feeSol, 0.0001);
    assert.equal(parsed.tokenDeltaRaw, "550");
    assert.equal(parsed.postTokenAmountRaw, "650");
  });

  it("rejects confirmed-but-reverted transactions when meta.err is non-null", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();

    const revertedTx = {
      transaction: {
        message: {
          accountKeys: [wallet],
        },
      },
      meta: {
        err: { InstructionError: [2, { Custom: 6001 }] },
        fee: 500_000,
        preBalances: [1_000_000_000],
        postBalances: [999_500_000],
        preTokenBalances: [],
        postTokenBalances: [],
      },
    };

    assert.throws(
      () => parseConfirmedSwapBalances(revertedTx, wallet, mint),
      /meta\.err/i
    );

    // Explicit meta.err: null must still succeed
    const okNullErr = parseConfirmedSwapBalances(
      {
        ...revertedTx,
        meta: { ...revertedTx.meta, err: null },
      },
      wallet,
      mint
    );
    assert.equal(okNullErr.netSolDeltaSol, -0.0005);
  });

  it("preserves accountKeys positional alignment when an earlier entry is malformed and rejects empty walletPubkey", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();

    const txWithMalformedEntry = {
      transaction: {
        message: {
          accountKeys: [
            {} as unknown as string, // malformed entry at index 0 must NOT shift wallet from index 1 -> 0
            wallet,
          ],
        },
      },
      meta: {
        err: null,
        fee: 50_000,
        preBalances: [9_000_000_000, 1_000_000_000],
        postBalances: [9_000_000_000, 949_950_000],
        preTokenBalances: [],
        postTokenBalances: [
          { owner: wallet, mint, uiTokenAmount: { amount: "12345" } },
        ],
      },
    };

    const parsed = parseConfirmedSwapBalances(
      txWithMalformedEntry,
      wallet,
      mint
    );
    assert.equal(parsed.netSolDeltaSol, -0.05005);
    assert.equal(parsed.tokenDeltaRaw, "12345");

    assert.throws(() =>
      parseConfirmedSwapBalances(txWithMalformedEntry, "", mint)
    );
  });

  it("throws when walletPubkey is missing from transaction accountKeys", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();

    assert.throws(() =>
      parseConfirmedSwapBalances(
        {
          transaction: {
            message: {
              accountKeys: [Keypair.generate().publicKey.toBase58()],
            },
          },
          meta: {
            fee: 5000,
            preBalances: [1_000_000_000],
            postBalances: [999_995_000],
          },
        },
        wallet,
        mint
      )
    );
  });
});

describe("canSafelyCloseAta & CloseAccount instruction/transaction builders", () => {
  const randomMint = Keypair.generate().publicKey.toBase58();

  it("approves zero-balance standard SPL and safe Token-2022 ATAs, and rejects WSOL, non-zero, and restricted extensions", () => {
    // Standard zero-balance SPL ATA -> true
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      }),
      true
    );

    // Zero-balance Token-2022 ATA with immutableOwner -> true
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
        extensions: ["immutableOwner"],
      }),
      true
    );

    // Zero-balance Token-2022 ATA with transferFeeAmount explicitly having 0 withheld -> true
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
        extensions: [
          { extension: "immutableOwner" },
          { extension: "transferFeeAmount", state: { withheldAmount: 0 } },
        ],
      }),
      true
    );

    // WSOL (SOL_MINT) -> false even when zero balance or whitespace-padded
    assert.equal(
      canSafelyCloseAta({
        mint: SOL_MINT,
        amountRaw: "0",
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      }),
      false
    );
    assert.equal(
      canSafelyCloseAta({
        mint: `  ${SOL_MINT}  `,
        amountRaw: "0",
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      }),
      false
    );

    // Non-zero balance -> false
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "1",
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      }),
      false
    );

    // Restricted / non-closable extensions -> false
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
        extensions: ["confidentialTransferAccount"],
      }),
      false
    );

    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
        extensions: ["nonTransferable"],
      }),
      false
    );

    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
        extensions: ["transferFeeAmount"], // unknown withheld fee -> fail-closed
      }),
      false
    );

    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
        extensions: [
          { extension: "transferFeeAmount", state: { withheldAmount: 25 } },
        ],
      }),
      false
    );

    // Malformed amount -> fail-closed false
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "invalid",
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      }),
      false
    );

    // Unsupported token program -> false
    assert.equal(
      canSafelyCloseAta({
        mint: randomMint,
        amountRaw: "0",
        tokenProgramId: SystemProgram.programId.toBase58(),
      }),
      false
    );
  });

  it("buildCloseAtaInstruction encodes opcode 9 with exact 3 keys targeting SPL or Token-2022 program", () => {
    const ata = Keypair.generate().publicKey.toBase58();
    const owner = Keypair.generate().publicKey.toBase58();

    for (const programId of [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const ix = buildCloseAtaInstruction({
        ataAddress: ata,
        ownerPubkey: owner,
        tokenProgramId: programId,
      });

      assert.equal(ix.programId.toBase58(), programId);
      assert.deepEqual(Array.from(ix.data), [9]);
      assert.equal(ix.keys.length, 3);

      assert.equal(ix.keys[0].pubkey.toBase58(), ata);
      assert.equal(ix.keys[0].isSigner, false);
      assert.equal(ix.keys[0].isWritable, true);

      assert.equal(ix.keys[1].pubkey.toBase58(), owner);
      assert.equal(ix.keys[1].isSigner, false);
      assert.equal(ix.keys[1].isWritable, true);

      assert.equal(ix.keys[2].pubkey.toBase58(), owner);
      assert.equal(ix.keys[2].isSigner, true);
      assert.equal(ix.keys[2].isWritable, false);
    }

    // Reject unsupported program IDs and ata === owner
    assert.throws(() =>
      buildCloseAtaInstruction({
        ataAddress: ata,
        ownerPubkey: owner,
        tokenProgramId: SystemProgram.programId.toBase58(),
      })
    );
    assert.throws(() =>
      buildCloseAtaInstruction({
        ataAddress: owner,
        ownerPubkey: owner,
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      })
    );
  });

  it("buildSignedCloseAtaTransaction builds and signs a verifiable single-instruction CloseAccount tx", () => {
    const owner = Keypair.generate();
    const ata = Keypair.generate().publicKey.toBase58();

    const { signedBase64, signature } = buildSignedCloseAtaTransaction({
      ataAddress: ata,
      ownerKeypair: owner,
      tokenProgramId: TOKEN_2022_PROGRAM_ID,
      recentBlockhash: MOCK_BLOCKHASH,
    });

    assert.ok(signedBase64.length > 0);
    assert.ok(signature.length >= 64);

    const parsedTx = Transaction.from(Buffer.from(signedBase64, "base64"));
    assert.equal(parsedTx.verifySignatures(), true);
    assert.equal(parsedTx.instructions.length, 1);
    assert.equal(
      parsedTx.instructions[0].programId.toBase58(),
      TOKEN_2022_PROGRAM_ID
    );
    assert.deepEqual(Array.from(parsedTx.instructions[0].data), [9]);
    assert.equal(
      parsedTx.feePayer?.toBase58(),
      owner.publicKey.toBase58()
    );
    assert.ok(parsedTx.signature);
    assert.equal(bs58.encode(parsedTx.signature), signature);
  });
});

describe("fetchWalletEmptyClosableAtas", () => {
  it("queries both SPL Token and Token-2022 programs and returns only safely closable zero-balance ATAs", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const emptySplAta = Keypair.generate().publicKey.toBase58();
    const emptySplMint = Keypair.generate().publicKey.toBase58();
    const nonZeroSplAta = Keypair.generate().publicKey.toBase58();
    const nonZeroSplMint = Keypair.generate().publicKey.toBase58();
    const wsolAta = Keypair.generate().publicKey.toBase58();

    const emptyT22Ata = Keypair.generate().publicKey.toBase58();
    const emptyT22Mint = Keypair.generate().publicKey.toBase58();
    const blockedT22Ata = Keypair.generate().publicKey.toBase58();
    const blockedT22Mint = Keypair.generate().publicKey.toBase58();
    const withheldT22Ata = Keypair.generate().publicKey.toBase58();
    const withheldT22Mint = Keypair.generate().publicKey.toBase58();

    const queriedPrograms: string[] = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params: [string, { programId: string }, { encoding: string }];
      };
      assert.equal(body.method, "getTokenAccountsByOwner");
      assert.equal(body.params[0], wallet);
      assert.equal(body.params[2].encoding, "jsonParsed");

      const progId = body.params[1].programId;
      queriedPrograms.push(progId);

      const value =
        progId === SPL_TOKEN_PROGRAM_ID
          ? [
              makeRpcTokenAccount({
                ataAddress: emptySplAta,
                mint: emptySplMint,
                owner: wallet,
                amount: "0",
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
              makeRpcTokenAccount({
                ataAddress: nonZeroSplAta,
                mint: nonZeroSplMint,
                owner: wallet,
                amount: "500000",
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
              makeRpcTokenAccount({
                ataAddress: wsolAta,
                mint: SOL_MINT,
                owner: wallet,
                amount: "0",
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
            ]
          : [
              makeRpcTokenAccount({
                ataAddress: emptyT22Ata,
                mint: emptyT22Mint,
                owner: wallet,
                amount: "0",
                tokenProgramId: TOKEN_2022_PROGRAM_ID,
                extensions: [{ extension: "immutableOwner" }],
              }),
              makeRpcTokenAccount({
                ataAddress: blockedT22Ata,
                mint: blockedT22Mint,
                owner: wallet,
                amount: "0",
                tokenProgramId: TOKEN_2022_PROGRAM_ID,
                extensions: [{ extension: "confidentialTransferAccount" }],
              }),
              makeRpcTokenAccount({
                ataAddress: withheldT22Ata,
                mint: withheldT22Mint,
                owner: wallet,
                amount: "0",
                tokenProgramId: TOKEN_2022_PROGRAM_ID,
                extensions: [
                  {
                    extension: "transferFeeAmount",
                    state: { withheldAmount: 42 },
                  },
                ],
              }),
            ];

      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const closable = await fetchWalletEmptyClosableAtas({
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=mock-key",
      walletPubkey: wallet,
      fetchImpl: mockFetch,
    });

    assert.ok(queriedPrograms.includes(SPL_TOKEN_PROGRAM_ID));
    assert.ok(queriedPrograms.includes(TOKEN_2022_PROGRAM_ID));
    assert.deepEqual(closable, [
      {
        ataAddress: emptySplAta,
        mint: emptySplMint,
        tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      },
      {
        ataAddress: emptyT22Ata,
        mint: emptyT22Mint,
        tokenProgramId: TOKEN_2022_PROGRAM_ID,
      },
    ]);
  });

  it("never leaks RPC API key query params or path tokens in thrown errors and classifies AbortError timeouts", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const secretApiKey = "HELIUS_SECRET_KEY_SHOULD_NOT_LEAK";
    const secretPathToken = "ALCHEMY_SECRET_PATH_999";

    const mockFetch401: typeof fetch = async () =>
      new Response("Unauthorized", { status: 401 });

    await assert.rejects(
      () =>
        fetchWalletEmptyClosableAtas({
          rpcUrl: `https://mainnet.helius-rpc.com/?api-key=${secretApiKey}`,
          walletPubkey: wallet,
          fetchImpl: mockFetch401,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secretApiKey), false);
        assert.ok(err.message.includes("https://mainnet.helius-rpc.com"));
        return true;
      }
    );

    const mockFetchAbort: typeof fetch = async () => {
      const abortErr = new Error("Request aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    };

    await assert.rejects(
      () =>
        fetchWalletEmptyClosableAtas({
          rpcUrl: `https://solana-mainnet.g.alchemy.com/v2/${secretPathToken}`,
          walletPubkey: wallet,
          fetchImpl: mockFetchAbort,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /timeout/i);
        assert.equal(err.message.includes(secretPathToken), false);
        assert.ok(
          err.message.includes("https://solana-mainnet.g.alchemy.com")
        );
        return true;
      }
    );
  });
});

describe("reconcileLivePositionsOnChain", () => {
  it("handles RESUME_PENDING_TX, MARK_EXTERNALLY_CLOSED, UPDATE_BALANCE, and UNCHANGED across SPL & Token-2022", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();

    const posPending = makeLivePosition({
      id: "pos-pending",
      symbol: "PEND",
      status: "EXITING",
      pendingTxSig:
        "4PendingExitTxSig111111111111111111111111111111111111111111111111111",
      remainingTokenAmount: "500000",
    });

    const posClosedZero = makeLivePosition({
      id: "pos-zero",
      symbol: "GONE",
      remainingTokenAmount: "1000000",
    });

    const posClosedMissingAta = makeLivePosition({
      id: "pos-missing-ata",
      symbol: "CLOSED",
      remainingTokenAmount: "750000",
    });

    const posReduced = makeLivePosition({
      id: "pos-reduced",
      symbol: "PART",
      tokenProgramId: TOKEN_2022_PROGRAM_ID,
      remainingTokenAmount: "1000000000",
    });

    const posUnchanged = makeLivePosition({
      id: "pos-same",
      symbol: "HOLD",
      remainingTokenAmount: "2000000000",
    });

    const posPaper = makeLivePosition({
      id: "pos-paper",
      mode: "paper",
      symbol: "PAPER",
      remainingTokenAmount: "999999",
    });

    const zeroAta = Keypair.generate().publicKey.toBase58();
    const reducedAta = Keypair.generate().publicKey.toBase58();
    const unchangedAta = Keypair.generate().publicKey.toBase58();

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params: [
          string,
          { programId: string },
          { encoding: string; commitment?: string },
        ];
      };
      // Default 'finalized' would hide an ATA created seconds ago and fake a -100% close.
      assert.equal(body.params[2].commitment, "confirmed");
      const progId = body.params[1].programId;

      const value =
        progId === SPL_TOKEN_PROGRAM_ID
          ? [
              makeRpcTokenAccount({
                ataAddress: zeroAta,
                mint: posClosedZero.mint,
                owner: wallet,
                amount: "0",
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
              makeRpcTokenAccount({
                ataAddress: unchangedAta,
                mint: posUnchanged.mint,
                owner: wallet,
                amount: "2000000000",
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
            ]
          : [
              makeRpcTokenAccount({
                ataAddress: reducedAta,
                mint: posReduced.mint,
                owner: wallet,
                amount: "450000000",
                tokenProgramId: TOKEN_2022_PROGRAM_ID,
              }),
            ];

      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const results = await reconcileLivePositionsOnChain({
      positions: [
        posPending,
        posClosedZero,
        posClosedMissingAta,
        posReduced,
        posUnchanged,
        posPaper,
      ],
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=mock-key",
      walletPubkey: wallet,
      fetchImpl: mockFetch,
    });

    // Paper position must not be reconciled on-chain
    assert.equal(results.length, 5);

    assert.equal(results[0].positionId, "pos-pending");
    assert.equal(results[0].action, "RESUME_PENDING_TX");

    assert.equal(results[1].positionId, "pos-zero");
    assert.equal(results[1].action, "MARK_EXTERNALLY_CLOSED");
    assert.equal(results[1].onChainAmountRaw, "0");
    assert.equal(results[1].ataAddress, zeroAta);
    assert.equal(results[1].tokenProgramId, SPL_TOKEN_PROGRAM_ID);

    assert.equal(results[2].positionId, "pos-missing-ata");
    assert.equal(results[2].action, "MARK_EXTERNALLY_CLOSED");
    assert.equal(results[2].onChainAmountRaw, "0");

    assert.equal(results[3].positionId, "pos-reduced");
    assert.equal(results[3].action, "UPDATE_BALANCE");
    assert.equal(results[3].onChainAmountRaw, "450000000");
    assert.equal(results[3].ataAddress, reducedAta);
    assert.equal(results[3].tokenProgramId, TOKEN_2022_PROGRAM_ID);

    assert.equal(results[4].positionId, "pos-same");
    assert.equal(results[4].action, "UNCHANGED");
    assert.equal(results[4].onChainAmountRaw, "2000000000");
    assert.equal(results[4].ataAddress, unchangedAta);
    assert.equal(results[4].tokenProgramId, SPL_TOKEN_PROGRAM_ID);
  });

  it("skips RPC calls when no live positions need on-chain ATA inspection", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("Should not call RPC");
    };

    const pendingOnly = makeLivePosition({
      id: "pos-exiting",
      status: "EXITING",
      pendingTxSig: "5PendingSig111111111111111111111111111111111111111111111111111111",
    });

    const results = await reconcileLivePositionsOnChain({
      positions: [pendingOnly],
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=mock-key",
      walletPubkey: wallet,
      fetchImpl: mockFetch,
    });

    assert.equal(fetchCalls, 0);
    assert.equal(results.length, 1);
    assert.equal(results[0].action, "RESUME_PENDING_TX");
  });

  it("keeps UNCHANGED on surplus on-chain balance and compares huge BigInt amounts without precision drift", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const posSurplus = makeLivePosition({
      id: "pos-surplus",
      symbol: "BIG",
      remainingTokenAmount: "9007199254740993000", // > Number.MAX_SAFE_INTEGER
    });
    const posHugeReduced = makeLivePosition({
      id: "pos-huge-reduced",
      symbol: "HUGE",
      remainingTokenAmount: "9007199254740993005",
    });

    const surplusAta = Keypair.generate().publicKey.toBase58();
    const hugeAta = Keypair.generate().publicKey.toBase58();

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params: [string, { programId: string }, { encoding: string }];
      };
      const progId = body.params[1].programId;
      const value =
        progId === SPL_TOKEN_PROGRAM_ID
          ? [
              makeRpcTokenAccount({
                ataAddress: surplusAta,
                mint: posSurplus.mint,
                owner: wallet,
                amount: "9007199254740993001", // +1 raw unit above tracked
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
              makeRpcTokenAccount({
                ataAddress: hugeAta,
                mint: posHugeReduced.mint,
                owner: wallet,
                amount: "9007199254740993004", // -1 raw unit below tracked
                tokenProgramId: SPL_TOKEN_PROGRAM_ID,
              }),
            ]
          : [];

      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const results = await reconcileLivePositionsOnChain({
      positions: [posSurplus, posHugeReduced],
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=mock-key",
      walletPubkey: wallet,
      fetchImpl: mockFetch,
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].positionId, "pos-surplus");
    assert.equal(results[0].action, "UNCHANGED");
    assert.equal(results[0].onChainAmountRaw, "9007199254740993001");

    assert.equal(results[1].positionId, "pos-huge-reduced");
    assert.equal(results[1].action, "UPDATE_BALANCE");
    assert.equal(results[1].onChainAmountRaw, "9007199254740993004");
  });

  it("fails closed (throws instead of emitting MARK_EXTERNALLY_CLOSED) on malformed result.value or unparsed token account entries", async () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const secretKey = "SUPER_SECRET_RPC_KEY_123";
    const openPos = makeLivePosition({
      id: "pos-open-live",
      symbol: "LIVE",
      remainingTokenAmount: "1000000",
    });

    // Case 1: HTTP 200 with { result: null } (missing result.value array)
    const mockNullResultFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    await assert.rejects(
      () =>
        reconcileLivePositionsOnChain({
          positions: [openPos],
          rpcUrl: `https://mainnet.helius-rpc.com/?api-key=${secretKey}`,
          walletPubkey: wallet,
          fetchImpl: mockNullResultFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /result\.value bukan array/i);
        assert.equal(err.message.includes(secretKey), false);
        return true;
      }
    );

    // Case 2: HTTP 200 with non-empty value lacking parsed.info (e.g., raw base64 data)
    const mockUnparsedItemsFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params: [string, { programId: string }, { encoding: string }];
      };
      const progId = body.params[1].programId;
      const value =
        progId === SPL_TOKEN_PROGRAM_ID
          ? [
              {
                pubkey: Keypair.generate().publicKey.toBase58(),
                account: {
                  owner: SPL_TOKEN_PROGRAM_ID,
                  data: ["AAAA", "base64"],
                },
              },
            ]
          : [];
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    await assert.rejects(
      () =>
        reconcileLivePositionsOnChain({
          positions: [openPos],
          rpcUrl: `https://mainnet.helius-rpc.com/?api-key=${secretKey}`,
          walletPubkey: wallet,
          fetchImpl: mockUnparsedItemsFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /parsed\.info/i);
        assert.equal(err.message.includes(secretKey), false);
        return true;
      }
    );

    // fetchWalletSolBalance rejects negative lamports and returns rounded SOL on valid response
    await assert.rejects(
      () =>
        fetchWalletSolBalance(
          `https://mainnet.helius-rpc.com/?api-key=${secretKey}`,
          wallet,
          async () =>
            new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: -5 } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
        ),
      /respons tidak valid/i
    );
    const sol = await fetchWalletSolBalance(
      `https://mainnet.helius-rpc.com/?api-key=${secretKey}`,
      wallet,
      async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 1_250_000_000 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    );
    assert.equal(sol, 1.25);
  });
});
