import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import {
  createDefaultRpcClients,
  DexBotEngine,
  type DexEngineClients,
  type SignatureStatusResult,
} from "../src/dex-worker/engine";
import { createDexWorkerServer } from "../src/dex-worker/ipcServer";
import { saveDexSettings } from "../src/lib/aiSettings";
import { fetchJupiterQuote, USDC_MINT } from "../src/lib/dex/clients";
import {
  mergeDexConfigPatch,
  parseDexConfigPatch,
} from "../src/lib/dex/configOps";
import { DexDatabase } from "../src/lib/dex/db";
import {
  createDefaultDexConfig,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
} from "../src/lib/dex/presets";
import { buildDexSnapshotFromDb } from "../src/lib/dex/snapshot";
import type { ConfirmedSwapTxResult } from "../src/lib/dex/solanaWallet";
import type {
  DexPairSnapshot,
  HeliusOnChainCheckResult,
  JupiterQuoteResponse,
  MobulaSecurityResult,
} from "../src/lib/dex/types";
import {
  acquireWorkerLock,
  readWorkerLock,
  WORKER_TOKEN_HEADER,
} from "../src/lib/dex/workerClient";

const BASE_NOW_MS = Date.parse("2026-12-04T03:00:00.000Z");
const IPC_TOKEN = "a".repeat(64);
const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-dex-worker-"));
  tempDirs.push(dir);
  return dir;
}

function newMint(): string {
  return Keypair.generate().publicKey.toBase58();
}

function makePair(mint: string, nowMs: number): DexPairSnapshot {
  return {
    mint,
    symbol: `T${mint.slice(0, 4)}`,
    name: `Token ${mint.slice(0, 4)}`,
    pairAddress: newMint(),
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
    sells5m: 24,
    buys1h: 180,
    sells1h: 120,
    priceChange5mPct: 12.5,
    priceChange1hPct: 45,
    priceChange24hPct: 90,
    pairCreatedAtMs: nowMs - 120 * 60_000,
    hasSocials: true,
    source: "dexscreener_profile",
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

function makeHelius(mint: string): HeliusOnChainCheckResult {
  return {
    mint,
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
  };
}

const HEALTHY_MOBULA: MobulaSecurityResult = {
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
};

interface QuoteParams {
  inputMint: string;
  outputMint: string;
  amount: string;
}

function makeQuote(params: QuoteParams, outAmount: string): JupiterQuoteResponse {
  return {
    inputMint: params.inputMint,
    inAmount: params.amount,
    outputMint: params.outputMint,
    outAmount,
    otherAmountThreshold: outAmount,
    swapMode: "ExactIn",
    slippageBps: 200,
    priceImpactPct: "0.005",
    routePlan: [{ swapInfo: { label: "Raydium" }, percent: 100 }],
  };
}

/** Confirmed swap the real parser accepts: the wallet sold `soldRaw` of `preRaw` tokens for `lamportsIn` (5000 fee). */
function makeSellTx(
  wallet: string,
  mint: string,
  preRaw: bigint,
  soldRaw: bigint,
  lamportsIn: number
): ConfirmedSwapTxResult {
  const amount = (raw: bigint) => ({
    owner: wallet,
    mint,
    uiTokenAmount: { amount: raw.toString() },
  });
  return {
    meta: {
      err: null,
      fee: 5_000,
      preBalances: [1_000_000_000],
      postBalances: [1_000_000_000 + lamportsIn - 5_000],
      preTokenBalances: [amount(preRaw)],
      postTokenBalances: [amount(preRaw - soldRaw)],
    },
    transaction: { message: { accountKeys: [wallet] } },
  };
}

/** Simulates a worker that died after persisting EXITING + pendingTxSig (the sell may or may not have landed). */
function strandExit(h: Harness, posId: string, sig: string): void {
  const pos = h.engine.db.getPosition(posId);
  assert.ok(pos);
  h.engine.db.upsertPosition({
    ...pos,
    status: "EXITING",
    pendingTxSig: sig,
    updatedAt: new Date(h.clock.now).toISOString(),
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Live exits started by the monitor run detached from its tick: poll (bounded) until `done` holds. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(done(), "background work did not settle in time");
}

/** Mocked clients: 1 lamport buys 10 raw units; selling 1 raw returns `sellLamportsPerRaw` (2% round-trip at entry). */
function createHarness() {
  const dir = makeTempDir();
  const settingsPath = path.join(dir, "settings.json");
  saveDexSettings({ heliusApiKey: "test-helius-key" }, settingsPath);
  const secret = bs58.encode(Keypair.generate().secretKey);

  const clock = { now: BASE_NOW_MS };
  const market = {
    buyRawPerLamport: 10n,
    sellLamportsPerRaw: 0.098,
    sellError: null as Error | null,
    swapError: null as Error | null,
    sellGate: null as Promise<void> | null,
    // DexScreener pair served for the display fallback (null = token not listed).
    dexPair: null as DexPairSnapshot | null,
    solUsd: 150,
  };
  const rpc = {
    signatureStatus: async (_sig: string): Promise<SignatureStatusResult> => ({
      status: "confirmed",
    }),
    blockHeight: 0,
    // getTransaction (null = not indexed yet); tests throw here to simulate a 429/timeout.
    transaction: async (_sig: string): Promise<ConfirmedSwapTxResult | null> => null,
    // Wallet token balance seen by reconcile; null = matches the row (UNCHANGED).
    onChainRaw: null as string | null,
    // Wallet SOL balance (getBalance); null = the RPC read fails.
    balanceSol: 2 as number | null,
    // Runs while a getBalance read is in flight (lets a test act during that await).
    onBalanceRead: null as (() => void) | null,
  };
  const calls = { sign: 0, send: 0, sellQuotes: [] as QuoteParams[] };

  const clients = {
    fetchDexScreenerLatestSolanaMints: async () => [],
    fetchDexScreenerPairsBatch: async () =>
      new Map(market.dexPair ? [[market.dexPair.mint, market.dexPair]] : []),
    fetchHeliusMintAndHolders: async (_rpcUrl: string, mint: string) =>
      makeHelius(mint),
    fetchMobulaTokenSecurity: async () => HEALTHY_MOBULA,
    fetchJupiterQuote: async (params: QuoteParams) => {
      if (params.inputMint === SOL_MINT) {
        return makeQuote(
          params,
          (BigInt(params.amount) * market.buyRawPerLamport).toString()
        );
      }
      calls.sellQuotes.push(params);
      if (market.sellGate) await market.sellGate;
      if (market.sellError) throw market.sellError;
      return makeQuote(
        params,
        Math.floor(Number(params.amount) * market.sellLamportsPerRaw).toString()
      );
    },
    fetchJupiterSwapTx: async () => {
      if (market.swapError) throw market.swapError;
      return { swapTransaction: "dGVzdA==", lastValidBlockHeight: 1_000 };
    },
    fetchSolUsdPrice: async () => market.solUsd,
    runDexLlmGate: async () => ({ allowed: true, verdict: null }),
    sendDexNotification: async () => ({}),
    reconcileLivePositionsOnChain: async (params: {
      positions: Array<{
        id: string;
        status: string;
        pendingTxSig: string | null;
        remainingTokenAmount: string;
      }>;
    }) =>
      params.positions.map((p) => {
        if (p.status === "EXITING" && p.pendingTxSig) {
          return { positionId: p.id, action: "RESUME_PENDING_TX" };
        }
        if (rpc.onChainRaw === null) {
          return { positionId: p.id, action: "UNCHANGED" };
        }
        const onChain = BigInt(rpc.onChainRaw);
        const action =
          onChain === 0n
            ? "MARK_EXTERNALLY_CLOSED"
            : onChain < BigInt(p.remainingTokenAmount)
              ? "UPDATE_BALANCE"
              : "UNCHANGED";
        return { positionId: p.id, action, onChainAmountRaw: rpc.onChainRaw };
      }),
    fetchWalletEmptyClosableAtas: async () => [],
    signJupiterVersionedTransaction: () => {
      calls.sign += 1;
      return { signedBase64: `signed-${calls.sign}`, signature: `sig-${calls.sign}` };
    },
    buildSignedCloseAtaTransaction: () => ({
      signedBase64: "close",
      signature: "close-sig",
    }),
    getWalletSolBalance: async () => {
      rpc.onBalanceRead?.();
      if (rpc.balanceSol === null) throw new Error("RPC getBalance timeout.");
      return rpc.balanceSol;
    },
    simulateTransaction: async () => ({ ok: true }),
    sendTransaction: async (_rpcUrl: string, signedBase64: string) => {
      calls.send += 1;
      return signedBase64.replace("signed-", "sig-");
    },
    getSignatureStatus: async (_rpcUrl: string, sig: string) =>
      rpc.signatureStatus(sig),
    getTransaction: async (_rpcUrl: string, sig: string) => rpc.transaction(sig),
    getLatestBlockhash: async () => ({
      blockhash: "hash",
      lastValidBlockHeight: 1_000,
    }),
    getBlockHeight: async () => rpc.blockHeight,
    getTokenAccountInfo: async () => null,
  } as unknown as Partial<DexEngineClients>;

  const dbPath = path.join(dir, "dex.db");
  const engine = new DexBotEngine({
    dbPath,
    settingsFilePath: settingsPath,
    env: { SOLANA_BOT_PRIVATE_KEY: secret },
    now: () => clock.now,
    clients,
    disableBackgroundTimers: true,
    confirmPollIntervalMs: 0,
    confirmMaxAttempts: 3,
  });

  const wallet = Keypair.fromSecretKey(bs58.decode(secret)).publicKey.toBase58();
  return { engine, dbPath, settingsPath, clock, market, rpc, calls, secret, wallet };
}

type Harness = ReturnType<typeof createHarness>;

async function openLivePosition(h: Harness, mint = newMint()): Promise<string> {
  const ev = await h.engine.processCandidatePair(
    makePair(mint, h.clock.now),
    "dexscreener_profile"
  );
  assert.equal(ev?.stage, "PENDING_APPROVAL", ev?.reasons.join("; "));
  const approval = h.engine.db
    .listPendingApprovals("PENDING")
    .find((a) => a.mint === mint);
  assert.ok(approval);
  const res = await h.engine.approvePendingBuy(approval.id);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.positionId);
  return res.positionId;
}

describe("DEX worker lockfile (single instance)", () => {
  it("replaces a lock held by a dead PID and releases only its own lock", () => {
    const lockPath = path.join(makeTempDir(), ".litrade.dex-worker.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999, port: 3099, token: "b".repeat(64) })
    );
    assert.equal(readWorkerLock(lockPath), null);

    const handle = acquireWorkerLock(lockPath, 3123);
    const written = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    assert.equal(written.pid, process.pid);
    assert.equal(written.port, 3123);
    assert.equal(written.token, handle.token);
    assert.match(handle.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(readWorkerLock(lockPath)?.port, 3123);

    handle.release();
    assert.equal(fs.existsSync(lockPath), false);

    // A lock written by another instance after ours is never deleted by our release().
    const second = acquireWorkerLock(lockPath, 3124);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999, port: 3125, token: "c".repeat(64) })
    );
    second.release();
    assert.equal(fs.existsSync(lockPath), true);
  });

  it("refuses to start while a live worker holds the lock or a fresh lock is being written", () => {
    const lockPath = path.join(makeTempDir(), ".litrade.dex-worker.lock");
    const first = acquireWorkerLock(lockPath, 3099, { token: IPC_TOKEN });
    assert.equal(first.token, IPC_TOKEN);
    assert.throws(() => acquireWorkerLock(lockPath, 3099), /Worker DEX sudah berjalan/);
    first.release();

    fs.writeFileSync(lockPath, "{");
    assert.throws(() => acquireWorkerLock(lockPath, 3099), /sedang dimulai/);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    const replaced = acquireWorkerLock(lockPath, 3099);
    replaced.release();
    assert.equal(fs.existsSync(lockPath), false);
  });
});

describe("DEX config patch validation (shared by worker + offline routes)", () => {
  it("rejects unknown, prototype, and risk-gated keys and wrong types", () => {
    assert.equal(parseDexConfigPatch({ mode: "live" }).ok, false);
    assert.equal(parseDexConfigPatch({ liveAutoBuy: true }).ok, false);
    assert.equal(parseDexConfigPatch(JSON.parse('{"__proto__":{"x":1}}')).ok, false);
    assert.equal(parseDexConfigPatch({ exit: { stopLossPct: "-10" } }).ok, false);
    assert.equal(parseDexConfigPatch({ risk: { bogus: 1 } }).ok, false);
    assert.equal(
      parseDexConfigPatch({ trigger: { heliusPrograms: ["raydium", "evil"] } }).ok,
      false
    );
    assert.equal(parseDexConfigPatch([]).ok, false);
  });

  it("clamps out-of-range numbers and keeps emergency slippage >= sell slippage", () => {
    const parsed = parseDexConfigPatch({
      exit: { sellSlippageBps: 900, emergencySlippageBps: 100, stopLossPct: -150 },
      risk: { maxConcurrentPositions: 2.6, liveTradeSizeSol: 50 },
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const { config, clampedFields } = mergeDexConfigPatch(
      createDefaultDexConfig(),
      parsed.patch
    );
    assert.equal(config.exit.emergencySlippageBps, 900);
    assert.equal(config.exit.stopLossPct, -90);
    assert.equal(config.risk.maxConcurrentPositions, 3);
    assert.equal(config.risk.liveTradeSizeSol, 5);
    for (const field of [
      "exit.emergencySlippageBps",
      "exit.stopLossPct",
      "risk.maxConcurrentPositions",
      "risk.liveTradeSizeSol",
    ]) {
      assert.ok(clampedFields.includes(field), field);
    }
  });
});

describe("DexBotEngine lifecycle & trading flows (mocked clients)", () => {
  it("boots with scanner STOPPED, monitor ACTIVE, live auto-buy reset, and no secret in the snapshot", async () => {
    const h = createHarness();
    h.engine.db.saveConfig({ ...h.engine.db.getConfig(), liveAutoBuy: true });
    await h.engine.boot();
    const snap = h.engine.getSnapshot();
    assert.equal(snap.scannerRunning, false);
    assert.equal(snap.positionMonitorActive, true);
    assert.equal(snap.config.liveAutoBuy, false);
    assert.equal(snap.walletStatus.configured, true);
    assert.equal(snap.walletStatus.balanceSol, 2);
    assert.equal(JSON.stringify(snap).includes(h.secret), false);
    await h.engine.shutdown();
  });

  it("paper: opens 0.5 SOL at the Jupiter quote and takes partial TP1 at +32%", async () => {
    const h = createHarness();
    await h.engine.boot();
    const mint = newMint();
    const ev = await h.engine.processCandidatePair(
      makePair(mint, h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(ev?.stage, "EXECUTED", ev?.reasons.join("; "));
    let [pos] = h.engine.db.listPositions({ mode: "paper" });
    assert.equal(pos.entrySol, 0.5);
    assert.equal(pos.remainingTokenAmount, "5000000000");
    assert.equal(h.engine.db.getConfig().paperBalanceSol, 9.5);

    h.market.sellLamportsPerRaw = 0.132; // 5e9 raw -> 0.66 SOL = +32%
    h.clock.now += 60_000;
    await h.engine.monitorTick();

    [pos] = h.engine.db.listPositions({ mode: "paper" });
    assert.equal(pos.tp1Hit, true);
    assert.equal(pos.remainingTokenAmount, "2500000000");
    assert.equal(pos.stopLossPct, 2);
    assert.equal(pos.trailingActive, true);
    const [slice] = h.engine.db.listClosedTrades({ limit: 10 });
    assert.equal(slice.isPartialSlice, true);
    assert.equal(slice.exitSol, 0.33);
    assert.equal(slice.realizedPnlSol, 0.08);
    assert.equal(h.engine.db.getConfig().paperBalanceSol, 9.83);
    await h.engine.shutdown();
  });

  it("live semi-auto: one approval per mint, concurrent approves execute once, expiry and drift abort before signing", async () => {
    const h = createHarness();
    await h.engine.boot();
    assert.equal(h.engine.setMode("live").ok, true);

    const mint = newMint();
    const pair = makePair(mint, h.clock.now);
    assert.equal(
      (await h.engine.processCandidatePair(pair, "dexscreener_profile"))?.stage,
      "PENDING_APPROVAL"
    );
    assert.equal(
      await h.engine.processCandidatePair(pair, "dexscreener_profile"),
      null
    );
    const pending = h.engine.getSnapshot().pendingApprovals;
    assert.equal(pending.length, 1);

    const results = await Promise.all([
      h.engine.approvePendingBuy(pending[0].id),
      h.engine.approvePendingBuy(pending[0].id),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(h.calls.send, 1);
    const [livePos] = h.engine.db.listPositions({ mode: "live" });
    assert.equal(livePos.entrySol, 0.05);
    assert.equal(livePos.remainingTokenAmount, "500000000");

    // Expired approval (TTL 90s) is refused without touching the chain.
    const mint2 = newMint();
    await h.engine.processCandidatePair(makePair(mint2, h.clock.now), "dexscreener_profile");
    const expiring = h.engine.db.listPendingApprovals("PENDING").find((a) => a.mint === mint2);
    assert.ok(expiring);
    h.clock.now += 91_000;
    const expiredRes = await h.engine.approvePendingBuy(expiring.id);
    assert.equal(expiredRes.ok, false);
    assert.match(expiredRes.error ?? "", /kedaluwarsa/);

    // +10% price move (> 8% max drift) aborts before sign/send.
    const mint3 = newMint();
    await h.engine.processCandidatePair(makePair(mint3, h.clock.now), "dexscreener_profile");
    const drifting = h.engine.db.listPendingApprovals("PENDING").find((a) => a.mint === mint3);
    assert.ok(drifting);
    h.market.buyRawPerLamport = 9n;
    const signsBefore = h.calls.sign;
    const driftRes = await h.engine.approvePendingBuy(drifting.id);
    assert.equal(driftRes.ok, false);
    assert.match(driftRes.error ?? "", /drift/);
    assert.equal(h.calls.sign, signsBefore);
    assert.equal(h.calls.send, 1);
    assert.equal(
      h.engine.db.listPendingApprovals().find((a) => a.id === drifting.id)?.status,
      "FAILED"
    );
    await h.engine.shutdown();
  });

  it("live: failed exits park as UNSELLABLE/EXIT_FAILED, keep their slot, and write-off frees it", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const rugId = await openLivePosition(h);
    const stuckId = await openLivePosition(h);
    h.engine.updateConfig({ risk: { maxConcurrentPositions: 2 } });

    h.market.sellError = new Error("Could not find any route");
    const rugRes = await h.engine.panicSellPosition(rugId);
    assert.equal(rugRes.ok, false);
    assert.equal(h.engine.db.getPosition(rugId)?.status, "UNSELLABLE");

    h.market.sellError = null;
    h.market.swapError = new Error("Jupiter swap HTTP 500");
    await h.engine.panicSellPosition(stuckId);
    const stuck = h.engine.db.getPosition(stuckId);
    assert.equal(stuck?.status, "EXIT_FAILED");
    assert.equal(stuck?.exitRetryCount, 3);

    // Parked rows are skipped by the monitor and refused by the OPEN-only actions.
    const quotesBefore = h.calls.sellQuotes.length;
    await h.engine.monitorTick();
    assert.equal(h.calls.sellQuotes.length, quotesBefore);

    const blocked = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(blocked?.stage, "SKIPPED_RISK");
    assert.match(blocked?.reasons.join(" ") ?? "", /Slot posisi LIVE penuh/);

    const writeOff = h.engine.writeOffRugPosition(rugId);
    assert.equal(writeOff.ok, true);
    assert.equal(h.engine.db.getPosition(rugId), null);
    const [closed] = h.engine.db.listClosedTrades({ limit: 5 });
    assert.equal(closed.realizedPnlPct, -100);

    const freed = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(freed?.stage, "PENDING_APPROVAL");
    await h.engine.shutdown();
  });

  it("guards manual actions: write-off/retry only for parked positions, never while an exit is in flight", async () => {
    const h = createHarness();
    await h.engine.boot();
    const ev = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(ev?.stage, "EXECUTED");
    const [pos] = h.engine.db.listPositions({ mode: "paper" });

    assert.match(h.engine.writeOffRugPosition(pos.id).error ?? "", /hanya untuk posisi EXIT_FAILED/);
    assert.match((await h.engine.retryFailedSell(pos.id)).error ?? "", /hanya untuk posisi EXIT_FAILED/);

    const gate = deferred();
    h.market.sellGate = gate.promise;
    const selling = h.engine.panicSellPosition(pos.id);
    assert.match((await h.engine.panicSellPosition(pos.id)).error ?? "", /sedang diproses/);
    gate.resolve();
    assert.equal((await selling).ok, true);
    assert.equal(h.engine.db.getPosition(pos.id), null);

    assert.equal(h.engine.resetPaperWallet(5).ok, true);
    assert.equal(h.engine.db.getConfig().paperBalanceSol, 5);
    assert.equal(h.engine.dismissLearningProposal("missing").ok, false);
    assert.equal(h.engine.toggleLesson("missing", true).ok, false);
    assert.equal(h.engine.deleteLesson("missing").ok, false);
    await h.engine.shutdown();
  });

  it("refuses to reset the paper wallet while paper positions are open", async () => {
    const h = createHarness();
    await h.engine.boot();
    await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    const res = h.engine.resetPaperWallet(10);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /posisi Paper/);
    await h.engine.shutdown();
  });

  it("live exit never re-sends while the previous sell may still land", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const posId = await openLivePosition(h);
    const sendsBefore = h.calls.send;

    // Never confirmed and blockhash never provably expired -> outcome unknown.
    h.rpc.signatureStatus = async () => ({ status: "not_found" });
    const res = await h.engine.panicSellPosition(posId);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /belum pasti/);
    assert.equal(h.calls.send, sendsBefore + 1);
    const parked = h.engine.db.getPosition(posId);
    assert.equal(parked?.status, "EXIT_FAILED");
    assert.equal(parked?.pendingTxSig, `sig-${h.calls.sign}`);
    // Tandai Rug would book -100% for a sale that may still land: refused until the bot settles that tx.
    assert.match(h.engine.writeOffRugPosition(posId).error ?? "", /belum terselesaikan/);
    assert.equal(h.engine.db.getPosition(posId)?.status, "EXIT_FAILED");
    assert.equal(h.engine.db.listClosedTrades({ mode: "live" }).length, 0);
    await h.engine.shutdown();
  });

  it("a transient signature-status RPC error is not treated as a failed exit", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const posId = await openLivePosition(h);
    const sendsBefore = h.calls.send;

    let reads = 0;
    h.rpc.signatureStatus = async () => {
      reads += 1;
      if (reads === 1) throw new Error("RPC getSignatureStatuses timeout.");
      return { status: "confirmed" };
    };
    const res = await h.engine.panicSellPosition(posId);
    assert.equal(res.ok, true, res.error);
    assert.equal(h.calls.send, sendsBefore + 1);
    assert.equal(h.engine.db.getPosition(posId), null);
    await h.engine.shutdown();
  });

  it("never writes off a fresh live position whose ATA still reads empty (RPC finality lag)", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const freshId = await openLivePosition(h);
    h.rpc.onChainRaw = "0"; // lagging node: the just-bought ATA is not visible yet

    await h.engine.boot(); // restart inside the grace window keeps the row
    assert.equal(h.engine.db.getPosition(freshId)?.status, "OPEN");

    const sendsBefore = h.calls.send;
    const res = await h.engine.panicSellPosition(freshId);
    assert.equal(res.ok, true, res.error);
    assert.equal(h.calls.send, sendsBefore + 1);
    const [sold] = h.engine.db.listClosedTrades({ limit: 5 });
    assert.equal(sold.exitTxSig, res.txSig);
    assert.equal(sold.exitSol, 0.049);

    // Past the grace window an empty wallet is a genuine external close.
    const goneId = await openLivePosition(h);
    h.clock.now += 61_000;
    await h.engine.boot();
    assert.equal(h.engine.db.getPosition(goneId), null);
    assert.equal(h.engine.db.listClosedTrades({ limit: 5 })[0].realizedPnlPct, -100);
    await h.engine.shutdown();
  });

  it("books a confirmed live sell exactly once even if reading its tx afterwards fails", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const fullId = await openLivePosition(h);
    const partialId = await openLivePosition(h);
    h.rpc.transaction = async () => {
      throw new Error("RPC getTransaction (https://rpc.test) gagal (HTTP 429).");
    };

    let sendsBefore = h.calls.send;
    const res = await h.engine.panicSellPosition(fullId);
    assert.equal(res.ok, true, res.error);
    assert.equal(h.calls.send, sendsBefore + 1);
    assert.equal(h.engine.db.getPosition(fullId), null);
    const [full] = h.engine.db.listClosedTrades({ limit: 5 });
    assert.equal(full.exitTxSig, res.txSig);
    assert.equal(full.exitSol, 0.049); // quote-based fallback

    // Partial TP1 (+32%): exactly one 50% slice is sold; the runner keeps TP1 state.
    h.market.sellLamportsPerRaw = 0.132;
    h.clock.now += 60_000;
    sendsBefore = h.calls.send;
    await h.engine.monitorTick();
    await waitFor(() => h.engine.db.getPosition(partialId)?.tp1Hit === true);
    assert.equal(h.calls.send, sendsBefore + 1);
    const runner = h.engine.db.getPosition(partialId);
    assert.equal(runner?.status, "OPEN");
    assert.equal(runner?.remainingTokenAmount, "250000000");
    assert.equal(runner?.tp1Hit, true);
    assert.equal(runner?.pendingTxSig, null);
    const [slice] = h.engine.db.listClosedTrades({ limit: 5 });
    assert.equal(slice.isPartialSlice, true);
    assert.equal(slice.soldTokenAmount, "250000000");
    await h.engine.shutdown();
  });

  it("resume never reopens a stranded sell while its outcome is unknown and books what landed", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const tp1Id = await openLivePosition(h);
    const deadId = await openLivePosition(h);
    const blindId = await openLivePosition(h);
    const tp1Mint = h.engine.db.getPosition(tp1Id)?.mint ?? "";
    strandExit(h, tp1Id, "sig-tp1");
    strandExit(h, deadId, "sig-dead");
    strandExit(h, blindId, "sig-blind");
    const sendsBefore = h.calls.send;

    // Each restart (boot) with an unknown outcome leaves EXITING + pendingTxSig untouched.
    const unknownStatuses: Array<() => Promise<SignatureStatusResult>> = [
      async () => {
        throw new Error("RPC getSignatureStatuses timeout.");
      },
      async () => ({ status: "not_found" }), // still inside its blockhash window
      async () => ({ status: "confirmed" }), // landed, but getTransaction has no data yet
    ];
    const stranded = [
      [tp1Id, "sig-tp1"],
      [deadId, "sig-dead"],
      [blindId, "sig-blind"],
    ];
    for (const status of unknownStatuses) {
      h.rpc.signatureStatus = status;
      await h.engine.boot();
      for (const [id, sig] of stranded) {
        const row = h.engine.db.getPosition(id);
        assert.equal(row?.status, "EXITING");
        assert.equal(row?.pendingTxSig, sig);
      }
    }
    const panic = await h.engine.panicSellPosition(tp1Id);
    assert.match(panic.error ?? "", /masih menunggu konfirmasi/);
    assert.equal(h.calls.send, sendsBefore);

    // Past the blockhash window: settle each one from chain evidence.
    h.clock.now += 151_000;
    h.rpc.signatureStatus = async (sig) => ({
      status: sig === "sig-dead" ? "not_found" : "confirmed",
    });
    h.rpc.transaction = async (sig) =>
      sig === "sig-tp1"
        ? makeSellTx(h.wallet, tp1Mint, 500_000_000n, 250_000_000n, 33_000_000)
        : null;
    h.rpc.onChainRaw = "0"; // sig-blind's tx is unreadable: the wallet shows it fully sold
    await h.engine.boot();

    // TP1 slice landed: journal it and arm TP1 state (breakeven SL + trailing), not a fresh -15% SL.
    const runner = h.engine.db.getPosition(tp1Id);
    assert.equal(runner?.status, "OPEN");
    assert.equal(runner?.pendingTxSig, null);
    assert.equal(runner?.remainingTokenAmount, "250000000");
    assert.equal(runner?.tp1Hit, true);
    assert.equal(runner?.stopLossPct, 2);
    assert.equal(runner?.trailingActive, true);
    const trades = h.engine.db.listClosedTrades({ limit: 10 });
    const slice = trades.find((t) => t.exitTxSig === "sig-tp1");
    assert.equal(slice?.isPartialSlice, true);
    assert.equal(slice?.soldTokenAmount, "250000000");
    assert.equal(slice?.entrySol, 0.025);
    assert.equal(slice?.exitSol, 0.032995);

    // Provably dead: reopened without the stale signature, so the monitor may sell it again.
    const reopened = h.engine.db.getPosition(deadId);
    assert.equal(reopened?.status, "OPEN");
    assert.equal(reopened?.pendingTxSig, null);

    // Confirmed but unreadable: booked as landed from the balance at the last quote, never resold.
    assert.equal(h.engine.db.getPosition(blindId), null);
    const blind = trades.find((t) => t.exitTxSig === "sig-blind");
    assert.equal(blind?.isPartialSlice, false);
    assert.equal(blind?.exitSol, 0.05);
    assert.equal(h.calls.send, sendsBefore);
    await h.engine.shutdown();
  });

  it("retry and panic settle a parked uncertain sell before ever sending another", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const landedId = await openLivePosition(h);
    const deadId = await openLivePosition(h);
    const landedMint = h.engine.db.getPosition(landedId)?.mint ?? "";
    h.rpc.signatureStatus = async () => ({ status: "not_found" });
    await h.engine.panicSellPosition(landedId);
    await h.engine.panicSellPosition(deadId);
    const landedSig = h.engine.db.getPosition(landedId)?.pendingTxSig;
    const deadSig = h.engine.db.getPosition(deadId)?.pendingTxSig;
    assert.ok(landedSig && deadSig);
    assert.equal(h.engine.db.getPosition(deadId)?.status, "EXIT_FAILED");
    const sendsBefore = h.calls.send;

    // Inside the blockhash window: refuse, keep the evidence, send nothing.
    h.clock.now += 100_000;
    for (const res of [
      await h.engine.retryFailedSell(deadId),
      await h.engine.panicSellPosition(deadId),
    ]) {
      assert.match(res.error ?? "", /masih menunggu konfirmasi/);
    }
    assert.equal(h.engine.db.getPosition(deadId)?.pendingTxSig, deadSig);
    assert.equal(h.calls.send, sendsBefore);

    // The first sell did land: journal it from its tx instead of a -100% write-off, no resend.
    h.clock.now += 60_000;
    h.rpc.signatureStatus = async (sig) => ({
      status: sig === deadSig ? "not_found" : "confirmed",
    });
    h.rpc.transaction = async (sig) =>
      sig === landedSig
        ? makeSellTx(h.wallet, landedMint, 500_000_000n, 500_000_000n, 48_000_000)
        : null;
    const landedRes = await h.engine.retryFailedSell(landedId);
    assert.equal(landedRes.ok, true, landedRes.error);
    assert.equal(landedRes.txSig, landedSig);
    assert.equal(h.engine.db.getPosition(landedId), null);
    const [booked] = h.engine.db.listClosedTrades({ limit: 5 });
    assert.equal(booked.exitTxSig, landedSig);
    assert.equal(booked.exitSol, 0.047995);
    assert.equal(h.calls.send, sendsBefore);

    // 160 s after parking (the earlier retry must not restart that clock) the other one is dead: sell anew.
    const deadRes = await h.engine.retryFailedSell(deadId);
    assert.equal(deadRes.ok, true, deadRes.error);
    assert.equal(h.calls.send, sendsBefore + 1);
    assert.equal(h.engine.db.getPosition(deadId), null);
    await h.engine.shutdown();
  });

  it("a live exit blocked by missing config alerts (rate-limited) and keeps the position OPEN", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const posId = await openLivePosition(h);
    saveDexSettings({ clearHeliusApiKey: true }, h.settingsPath);
    const blockedAlerts: string[] = [];
    h.engine.subscribeSse((msg) => {
      if (msg.type === "alert" && /tertahan/.test(msg.payload.title)) {
        blockedAlerts.push(msg.payload.message);
      }
    });

    h.market.sellLamportsPerRaw = 0.07; // -30% -> hard stop-loss fires every tick
    await h.engine.monitorTick();
    h.clock.now += 5_000;
    await h.engine.monitorTick();
    const blocked = h.engine.db.getPosition(posId);
    assert.equal(blocked?.status, "OPEN");
    assert.match(blocked?.lastExitError ?? "", /Helius RPC URL/);
    assert.equal(blockedAlerts.length, 1);
    h.clock.now += 5 * 60_000;
    await h.engine.monitorTick();
    assert.equal(blockedAlerts.length, 2);

    saveDexSettings({ heliusApiKey: "test-helius-key" }, h.settingsPath);
    const sendsBefore = h.calls.send;
    await h.engine.monitorTick();
    await waitFor(() => h.engine.db.getPosition(posId) === null);
    assert.equal(h.calls.send, sendsBefore + 1);
    await h.engine.shutdown();
  });

  it("a slow live exit never stalls the monitor: other positions still get their stop-loss sell", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const firstId = await openLivePosition(h);
    const secondId = await openLivePosition(h);
    const confirmGate = deferred();
    h.rpc.signatureStatus = async () => {
      await confirmGate.promise; // no sell confirms until released
      return { status: "confirmed" };
    };
    h.market.sellLamportsPerRaw = 0.07; // -30%: hard stop-loss on both
    const sendsBefore = h.calls.send;

    const tick = h.engine.monitorTick();
    const outcome = await Promise.race([
      tick.then(() => "done"),
      new Promise((r) => setTimeout(() => r("stalled"), 500)),
    ]);
    assert.equal(outcome, "done");
    // The second sell went out while the first was still unconfirmed.
    await waitFor(() => h.calls.send === sendsBefore + 2);
    assert.equal(h.engine.db.getPosition(firstId)?.status, "EXITING");
    assert.equal(h.engine.db.getPosition(secondId)?.status, "EXITING");

    // A later tick neither waits for nor re-sells the in-flight rows.
    await h.engine.monitorTick();
    assert.equal(h.calls.send, sendsBefore + 2);

    confirmGate.resolve();
    await waitFor(() => h.engine.db.listPositions({ mode: "live" }).length === 0);
    assert.equal(h.calls.send, sendsBefore + 2);
    assert.equal(h.engine.db.listClosedTrades({ mode: "live" }).length, 2);
    await h.engine.shutdown();
  });

  it("a monitor tick never resurrects or overwrites a position that a manual exit took meanwhile", async () => {
    const h = createHarness();
    await h.engine.boot();
    await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    const [paper] = h.engine.db.listPositions({ mode: "paper" });
    h.engine.setMode("live");
    h.clock.now += 1_000; // newest first: the tick quotes the live row first
    const liveId = await openLivePosition(h);

    // The tick's first sell quote hangs (Jupiter latency) while the user panic-sells both positions.
    const quoteGate = deferred();
    h.market.sellGate = quoteGate.promise;
    const tick = h.engine.monitorTick();
    h.market.sellGate = null;

    const confirmGate = deferred();
    h.rpc.signatureStatus = async () => {
      await confirmGate.promise;
      return { status: "confirmed" };
    };
    const sendsBefore = h.calls.send;
    const liveExit = h.engine.panicSellPosition(liveId);
    await waitFor(() => h.engine.db.getPosition(liveId)?.status === "EXITING");
    const pendingSig = h.engine.db.getPosition(liveId)?.pendingTxSig;
    assert.ok(pendingSig);
    assert.equal((await h.engine.panicSellPosition(paper.id)).ok, true);
    const paperBalance = h.engine.db.getConfig().paperBalanceSol;

    h.market.sellLamportsPerRaw = 0.07; // the tick's stale listing would now hit the stop-loss
    quoteGate.resolve();
    await tick;

    // Paper: not re-inserted and sold again (no double credit, no duplicate trade).
    assert.equal(h.engine.db.getPosition(paper.id), null);
    assert.equal(h.engine.db.listClosedTrades({ mode: "paper" }).length, 1);
    assert.equal(h.engine.db.getConfig().paperBalanceSol, paperBalance);
    // Live: the in-flight sell keeps its EXITING status and signature (crash-recovery evidence).
    const live = h.engine.db.getPosition(liveId);
    assert.equal(live?.status, "EXITING");
    assert.equal(live?.pendingTxSig, pendingSig);

    confirmGate.resolve();
    assert.equal((await liveExit).ok, true);
    assert.equal(h.engine.db.getPosition(liveId), null);
    assert.equal(h.calls.send, sendsBefore + 1);
    await h.engine.shutdown();
  });

  it("the monitor settles stranded and parked sells from chain evidence without a restart or a resend", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const landedId = await openLivePosition(h);
    const crashedId = await openLivePosition(h);
    const parkedId = await openLivePosition(h);
    const landedMint = h.engine.db.getPosition(landedId)?.mint ?? "";
    const parkedMint = h.engine.db.getPosition(parkedId)?.mint ?? "";

    h.rpc.signatureStatus = async () => ({ status: "not_found" });
    await h.engine.panicSellPosition(parkedId); // uncertain: parked EXIT_FAILED holding its signature
    const parkedSig = h.engine.db.getPosition(parkedId)?.pendingTxSig;
    assert.ok(parkedSig);
    strandExit(h, landedId, "sig-landed"); // worker died after persisting the sell
    const crashed = h.engine.db.getPosition(crashedId);
    assert.ok(crashed);
    // Died between retries: the provably failed attempt had already cleared its signature.
    h.engine.db.upsertPosition({ ...crashed, status: "EXITING", pendingTxSig: null });

    // Both signatures landed after all.
    h.rpc.signatureStatus = async () => ({ status: "confirmed" });
    h.rpc.transaction = async (sig) =>
      sig === "sig-landed"
        ? makeSellTx(h.wallet, landedMint, 500_000_000n, 500_000_000n, 48_000_000)
        : sig === parkedSig
          ? makeSellTx(h.wallet, parkedMint, 500_000_000n, 500_000_000n, 47_000_000)
          : null;
    const sendsBefore = h.calls.send;
    await h.engine.monitorTick();
    await waitFor(
      () => !h.engine.db.getPosition(landedId) && !h.engine.db.getPosition(parkedId)
    );

    const trades = h.engine.db.listClosedTrades({ mode: "live" });
    assert.equal(trades.filter((t) => t.exitTxSig === "sig-landed").length, 1);
    assert.equal(trades.filter((t) => t.exitTxSig === parkedSig).length, 1);
    const reopened = h.engine.db.getPosition(crashedId);
    assert.equal(reopened?.status, "OPEN");
    assert.equal(reopened?.pendingTxSig, null);
    assert.equal(h.calls.send, sendsBefore);
    await h.engine.shutdown();
  });

  it("a token without a sell route is parked UNSELLABLE (live + paper) so Tandai Rug and a wallet reset work", async () => {
    const h = createHarness();
    await h.engine.boot();
    for (let i = 0; i < 2; i += 1) {
      await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    }
    const [paperA, paperB] = h.engine.db.listPositions({ mode: "paper" });
    h.engine.setMode("live");
    const liveId = await openLivePosition(h);
    const parkAlerts: string[] = [];
    h.engine.subscribeSse((msg) => {
      if (msg.type === "alert" && /UNSELLABLE/.test(msg.payload.title)) {
        parkAlerts.push(msg.payload.title);
      }
    });
    const noRoute = new Error(
      'Jupiter quote gagal (HTTP 400): {"error":"Could not find any route","errorCode":"COULD_NOT_FIND_ANY_ROUTE"}'
    );
    h.market.sellError = noRoute;

    // A manual Paper panic on a rug parks it at once instead of leaving it OPEN and unsellable.
    assert.equal((await h.engine.panicSellPosition(paperB.id)).ok, false);
    assert.equal(h.engine.db.getPosition(paperB.id)?.status, "UNSELLABLE");
    assert.equal(h.engine.writeOffRugPosition(paperB.id).ok, true);

    const statuses = () => [paperA.id, liveId].map((id) => h.engine.db.getPosition(id)?.status);
    const tickAfter = async (ms: number) => {
      h.clock.now += ms;
      await h.engine.monitorTick();
    };

    // A malformed HTTP 200 (no outAmount) is not a rug, however long it lasts.
    h.market.sellError = await fetchJupiterQuote(
      { inputMint: newMint(), outputMint: SOL_MINT, amount: "1", slippageBps: 100 },
      async () => new Response(JSON.stringify({ priceImpactPct: "0" }), { status: 200 })
    ).then(
      () => null,
      (err: unknown) => err as Error
    );
    assert.ok(h.market.sellError);
    for (const ms of [5_000, 5_000, 200_000]) await tickAfter(ms);
    assert.deepEqual(statuses(), ["OPEN", "OPEN"]);

    // A Jupiter routing incident: no-route ticks inside 180 s never park, one real quote restarts the clock.
    h.market.sellError = noRoute;
    for (let tick = 0; tick < 5; tick += 1) await tickAfter(5_000);
    assert.deepEqual(statuses(), ["OPEN", "OPEN"]);
    h.market.sellError = null;
    await tickAfter(5_000);
    h.market.sellError = noRoute;
    for (const ms of [200_000, 5_000, 5_000]) await tickAfter(ms);
    assert.deepEqual(statuses(), ["OPEN", "OPEN"]); // 3 ticks, but only 10 s since the streak began
    assert.equal(parkAlerts.length, 1);

    // Sustained: >= 3 ticks and >= 180 s of no route parks both modes.
    await tickAfter(180_000);
    assert.deepEqual(statuses(), ["UNSELLABLE", "UNSELLABLE"]);
    assert.match(h.engine.db.getPosition(liveId)?.lastExitError ?? "", /Could not find any route/);
    assert.equal(parkAlerts.length, 3);

    // Parked rows are re-quoted at most once a minute; a failed probe leaves them parked.
    let quotesBefore = h.calls.sellQuotes.length;
    await tickAfter(5_000);
    await tickAfter(30_000);
    assert.equal(h.calls.sellQuotes.length, quotesBefore);
    await tickAfter(30_000);
    assert.equal(h.calls.sellQuotes.length, quotesBefore + 2);
    quotesBefore = h.calls.sellQuotes.length;
    await tickAfter(5_000);
    assert.equal(h.calls.sellQuotes.length, quotesBefore);
    assert.deepEqual(statuses(), ["UNSELLABLE", "UNSELLABLE"]);

    assert.equal(h.engine.writeOffRugPosition(paperA.id).ok, true);
    assert.equal(h.engine.resetPaperWallet().ok, true);
    await h.engine.shutdown();
  });

  it("a parked UNSELLABLE row whose route returns is reopened and its stop-loss fires that tick; EXIT_FAILED never is", async () => {
    const h = createHarness();
    await h.engine.boot();
    await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    const [paper] = h.engine.db.listPositions({ mode: "paper" });
    h.engine.setMode("live");
    const rugId = await openLivePosition(h);
    const failedId = await openLivePosition(h);
    const rugMint = h.engine.db.getPosition(rugId)?.mint ?? "";
    const failedMint = h.engine.db.getPosition(failedId)?.mint ?? "";
    const reopenAlerts: string[] = [];
    h.engine.subscribeSse((msg) => {
      if (msg.type === "alert" && /TP\/SL aktif kembali/.test(msg.payload.message)) {
        reopenAlerts.push(msg.payload.message);
      }
    });

    h.market.sellError = new Error("Could not find any route");
    await h.engine.panicSellPosition(paper.id);
    await h.engine.panicSellPosition(rugId);
    h.market.sellError = null;
    h.market.swapError = new Error("Jupiter swap HTTP 500");
    await h.engine.panicSellPosition(failedId);
    h.market.swapError = null;
    const statusOf = (id: string) => h.engine.db.getPosition(id)?.status;
    assert.deepEqual([paper.id, rugId, failedId].map(statusOf), ["UNSELLABLE", "UNSELLABLE", "EXIT_FAILED"]);
    // The rug's park still holds a sell whose outcome is unknown: it must never be re-quoted meanwhile.
    const rugRow = h.engine.db.getPosition(rugId);
    assert.ok(rugRow);
    h.engine.db.upsertPosition({
      ...rugRow,
      pendingTxSig: "sig-uncertain",
      updatedAt: new Date(h.clock.now).toISOString(),
    });
    h.rpc.signatureStatus = async () => ({ status: "not_found" });

    // The route is back, far below the -15% stop-loss.
    h.market.sellLamportsPerRaw = 0.07;
    const quotesFor = (mint: string) => h.calls.sellQuotes.filter((q) => q.inputMint === mint).length;
    const failedQuotes = quotesFor(failedMint);
    const rugQuotes = quotesFor(rugMint);
    const sendsBefore = h.calls.send;
    await h.engine.monitorTick(); // first sighting starts each row's re-probe clock
    h.clock.now += 60_000;
    await h.engine.monitorTick();
    assert.equal(h.engine.db.getPosition(paper.id), null); // reopened and sold at its stop-loss
    assert.equal(h.engine.db.listClosedTrades({ mode: "paper" }).length, 1);
    assert.equal(statusOf(rugId), "UNSELLABLE");
    assert.equal(quotesFor(rugMint), rugQuotes);
    assert.equal(h.calls.send, sendsBefore);

    // Past its blockhash window the uncertain sell is settled as dead; the next probe reopens and sells.
    h.clock.now += 100_000;
    await h.engine.monitorTick();
    await waitFor(() => h.engine.db.getPosition(rugId)?.pendingTxSig === null);
    assert.equal(statusOf(rugId), "UNSELLABLE");
    h.rpc.signatureStatus = async () => ({ status: "confirmed" });
    h.clock.now += 5_000;
    await h.engine.monitorTick();
    await waitFor(() => h.engine.db.getPosition(rugId) === null);
    assert.equal(h.calls.send, sendsBefore + 1);
    const [liveTrade] = h.engine.db.listClosedTrades({ mode: "live" });
    assert.equal(liveTrade.positionId, rugId);
    assert.ok(liveTrade.exitTxSig);
    assert.equal(reopenAlerts.length, 2);

    // EXIT_FAILED is never re-quoted or reopened automatically.
    assert.equal(statusOf(failedId), "EXIT_FAILED");
    assert.equal(quotesFor(failedMint), failedQuotes);
    await h.engine.shutdown();
  });

  it("a monitor tick that outlives shutdown's start never acts on its late sell quote", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    await openLivePosition(h);
    const gate = deferred();
    h.market.sellGate = gate.promise;
    const quotes = h.calls.sellQuotes.length;
    const signsBefore = h.calls.sign;
    const tick = h.engine.monitorTick();
    await waitFor(() => h.calls.sellQuotes.length > quotes);
    const closing = h.engine.shutdown(5_000);
    h.market.sellGate = null;
    h.market.sellLamportsPerRaw = 0.07; // the late quote sits at the stop-loss
    gate.resolve();
    await tick;
    await closing;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.calls.sign, signsBefore);
  });

  it("the DexScreener display fallback only uses a SOL-quoted price, never a USDC/USD-derived value", async () => {
    const h = createHarness();
    await h.engine.boot();
    const mint = newMint();
    await h.engine.processCandidatePair(makePair(mint, h.clock.now), "dexscreener_profile");
    const [pos] = h.engine.db.listPositions({ mode: "paper" });
    h.market.sellError = new Error("Jupiter quote gagal (HTTP 429)");

    // USDC-quoted pair: its priceNative is USDC per token (~150x the SOL value) and must not reach the kill switch.
    h.market.dexPair = { ...makePair(mint, h.clock.now), priceNative: 0.012, quoteTokenAddress: USDC_MINT };
    await h.engine.monitorTick();
    assert.equal(h.engine.db.getPosition(pos.id)?.currentValueSol, 0.5);

    h.market.dexPair = { ...makePair(mint, h.clock.now), priceNative: 0.00008, quoteTokenAddress: SOL_MINT };
    await h.engine.monitorTick();
    const shown = h.engine.db.getPosition(pos.id);
    assert.equal(shown?.currentValueSol, 0.4); // 5,000 tokens x 0.00008 SOL
    assert.equal(shown?.unrealizedPnlPct, -20);
    await h.engine.shutdown();
  });

  it("a TP1 winner whose runner exits slightly red does not count toward the loss streak", async () => {
    const h = createHarness();
    await h.engine.boot();
    await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    h.market.sellLamportsPerRaw = 0.132; // +32%: TP1 sells half for +0.08 SOL
    h.clock.now += 60_000;
    await h.engine.monitorTick();
    h.market.sellLamportsPerRaw = 0.099; // runner -1%: breakeven stop sells it for -0.0025 SOL
    h.clock.now += 5_000;
    await h.engine.monitorTick();
    assert.equal(h.engine.db.listPositions({ mode: "paper" }).length, 0);
    assert.equal(h.engine.getSnapshot().modeStates.paper.consecutiveLosses, 0);

    // A plain loser still counts.
    await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    h.market.sellLamportsPerRaw = 0.07;
    h.clock.now += 5_000;
    await h.engine.monitorTick();
    assert.equal(h.engine.getSnapshot().modeStates.paper.consecutiveLosses, 1);
    await h.engine.shutdown();
  });

  it("dashboard daily PnL counts every trade closed today, not only the newest 200", () => {
    const db = new DexDatabase(":memory:");
    try {
      const midnight = new Date(BASE_NOW_MS);
      midnight.setHours(0, 0, 0, 0);
      const trade = (id: string, mode: "paper" | "live", closedAtMs: number, pnl: number) => ({
        id,
        positionId: id,
        mode,
        mint: `mint-${id}`,
        symbol: "T",
        entrySol: 0.05,
        grossExitSol: 0,
        feesSol: 0,
        rentRecoveredSol: 0,
        exitSol: 0,
        realizedPnlSol: pnl,
        realizedPnlPct: 0,
        maePct: 0,
        mfePct: 0,
        holdMinutes: 1,
        exitReason: "test",
        entryTxSig: null,
        exitTxSig: null,
        ataClosed: false,
        entrySnapshot: null,
        openedAt: new Date(closedAtMs - 60_000).toISOString(),
        closedAt: new Date(closedAtMs).toISOString(),
      });
      db.insertClosedTrade(trade("yesterday", "live", midnight.getTime() - 1_000, -5));
      db.insertClosedTrade(trade("early", "live", midnight.getTime() + 1_000, -0.2));
      for (let i = 0; i < 200; i += 1) {
        db.insertClosedTrade(trade(`p${i}`, "paper", BASE_NOW_MS, 0.001));
      }
      const snap = buildDexSnapshotFromDb(db, {
        workerOnline: false,
        scannerRunning: false,
        positionMonitorActive: false,
        heliusWsConnected: false,
        solUsdPrice: null,
        walletStatus: { configured: false, publicKey: null, balanceSol: null },
        nowMs: BASE_NOW_MS,
      });
      assert.equal(snap.closedTrades.length, 200); // the journal list stays capped
      assert.equal(snap.dailyPnl.live.realizedSol, -0.2); // early-today loss kept, yesterday's left out
      assert.equal(snap.dailyPnl.paper.realizedSol, 0.2);
    } finally {
      db.close();
    }
  });

  it("keeps housekeeping going on a 24/7 worker: hourly scan_events prune, SOL/USD refresh every 5 min", async () => {
    const h = createHarness();
    let prunes = 0;
    const prune = h.engine.db.pruneScanEvents.bind(h.engine.db);
    h.engine.db.pruneScanEvents = (maxRows, maxAgeDays) => {
      prunes += 1;
      return prune(maxRows, maxAgeDays);
    };
    await h.engine.boot();
    assert.equal(prunes, 1);
    assert.equal(h.engine.getSnapshot().solUsdPrice, 150);

    h.market.solUsd = 160;
    h.clock.now += 4 * 60_000;
    await h.engine.monitorTick();
    assert.equal(prunes, 1);
    assert.equal(h.engine.getSnapshot().solUsdPrice, 150);

    h.clock.now += 60 * 60_000;
    await h.engine.monitorTick();
    assert.equal(prunes, 2);
    await waitFor(() => h.engine.getSnapshot().solUsdPrice === 160);
    await h.engine.shutdown();
  });

  it("books every confirmed live buy as a position, even when its tx cannot be read afterwards", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    // getTransaction 429s right after the confirmation: book at the quote, the approval succeeds.
    h.rpc.transaction = async () => {
      throw new Error("RPC getTransaction (https://rpc.test) gagal (HTTP 429).");
    };
    const approved = h.engine.db.getPosition(await openLivePosition(h));
    assert.equal(approved?.status, "OPEN");
    assert.equal(approved?.entrySol, 0.05);
    assert.equal(approved?.entryFeesSol, 0);
    assert.equal(approved?.remainingTokenAmount, "500000000");
    assert.equal(approved?.entryTxSig, `sig-${h.calls.sign}`);

    // Full-Auto, with a tx that is readable but unparsable (no meta): same fallback.
    h.rpc.transaction = async () => ({ meta: null }) as unknown as ConfirmedSwapTxResult;
    h.engine.setLiveAutoBuy(true);
    const ev = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(ev?.stage, "EXECUTED", ev?.reasons.join("; "));
    assert.equal(h.engine.db.listPositions({ mode: "live" }).length, 2);
    assert.equal(h.calls.send, 2);

    // Filled below the quote (slippage) and the tx is unreadable: book the wallet's real balance, not the quote.
    h.engine.setLiveAutoBuy(false);
    h.rpc.onChainRaw = "490000000";
    const slipped = h.engine.db.getPosition(await openLivePosition(h));
    assert.equal(slipped?.initialTokenAmount, "490000000");
    assert.equal(slipped?.remainingTokenAmount, "490000000");
    await h.engine.shutdown();
  });

  it("a confirm timeout on a live buy (outcome unknown) is flagged TANPA SL/TP on both entry paths", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    h.rpc.signatureStatus = async () => ({ status: "not_found" }); // never confirms, blockhash never provably expires
    const mint = newMint();
    await h.engine.processCandidatePair(makePair(mint, h.clock.now), "dexscreener_profile");
    const approval = h.engine.db.listPendingApprovals("PENDING").find((a) => a.mint === mint);
    assert.ok(approval);
    const semi = await h.engine.approvePendingBuy(approval.id);
    assert.match(semi.error ?? "", /TANPA SL\/TP/);

    h.engine.setLiveAutoBuy(true);
    const auto = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.match(auto?.reasons.join(" ") ?? "", /TANPA SL\/TP/);
    const failed = h.engine.db.listPendingApprovals("FAILED");
    assert.equal(failed.length, 2);
    for (const row of failed) assert.match(row.note ?? "", /TANPA SL\/TP/);
    assert.equal(h.engine.db.listPositions().length, 0);
    await h.engine.shutdown();
  });

  it("journals a live buy's signature before sending it; boot alerts on one a dead worker never recorded", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const inFlightNotes: Array<string | null | undefined> = [];
    h.rpc.signatureStatus = async () => {
      inFlightNotes.push(h.engine.db.listPendingApprovals("APPROVING")[0]?.note);
      return { status: "confirmed" };
    };
    const recordedSig = h.engine.db.getPosition(await openLivePosition(h))?.entryTxSig;
    assert.equal(inFlightNotes[0], `Tx beli terkirim: ${recordedSig}`);

    // Rows a dead worker left APPROVING: a buy that landed unrecorded, one never sent,
    // and the recorded buy's own row (died right after inserting its position).
    const strand = async (note: string | null): Promise<string> => {
      const mint = newMint();
      await h.engine.processCandidatePair(makePair(mint, h.clock.now), "dexscreener_profile");
      const approval = h.engine.db.listPendingApprovals("PENDING").find((a) => a.mint === mint);
      assert.ok(approval);
      const nowIso = new Date(h.clock.now).toISOString();
      assert.equal(h.engine.db.claimApprovalForExecution(approval.id, nowIso).ok, true);
      if (note) h.engine.db.resolvePendingApproval(approval.id, "APPROVING", note);
      return approval.id;
    };
    const orphanId = await strand("Tx beli terkirim: sig-orphan");
    const unsentId = await strand(null);
    const [recorded] = h.engine.db.listPendingApprovals("APPROVED");
    h.engine.db.resolvePendingApproval(recorded.id, "APPROVING", `Tx beli terkirim: ${recordedSig}`);

    h.rpc.signatureStatus = async () => ({ status: "confirmed" });
    const before = { sign: h.calls.sign, send: h.calls.send };
    const logged: string[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.join(" "));
    };
    try {
      await h.engine.boot(); // restart: no SSE subscriber exists yet, as in production
    } finally {
      console.error = consoleError;
    }

    const statusOf = (id: string) =>
      h.engine.db.listPendingApprovals().find((a) => a.id === id)?.status;
    assert.equal(statusOf(orphanId), "FAILED");
    assert.equal(statusOf(unsentId), "FAILED");
    assert.equal(statusOf(recorded.id), "APPROVED");
    // The notice outlives the missing subscriber: Live Feed scan event + worker log.
    const notices = h.engine
      .getSnapshot()
      .recentScanEvents.filter((ev) => /TANPA SL\/TP/.test(ev.reasons.join(" ")));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].stage, "EXECUTED");
    assert.equal(notices[0].mode, "live");
    assert.match(notices[0].reasons[0], /sig-orphan[\s\S]*TANPA SL\/TP/);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /sig-orphan[\s\S]*TANPA SL\/TP/);
    // Alert only: nothing bought, sold or invented.
    assert.deepEqual({ sign: h.calls.sign, send: h.calls.send }, before);
    assert.equal(h.engine.db.listPositions({ mode: "live" }).length, 1);
    await h.engine.shutdown();
  });

  it("serializes live buys: concurrent approvals re-check slots and the gas reserve under one lock", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    h.engine.updateConfig({ risk: { maxConcurrentPositions: 2 } });
    await openLivePosition(h);
    // Queues two approvals, clicks both at once: exactly one may buy. Returns the refusal.
    const approveTwoAtOnce = async (): Promise<string> => {
      for (let i = 0; i < 2; i += 1) {
        await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
      }
      const queued = h.engine.db.listPendingApprovals("PENDING");
      assert.equal(queued.length, 2);
      const results = await Promise.all(queued.map((a) => h.engine.approvePendingBuy(a.id)));
      assert.equal(results.filter((r) => r.ok).length, 1);
      return results.find((r) => !r.ok)?.error ?? "";
    };

    // One slot left: both pass the pre-check, the second buy then sees the first one's position.
    assert.match(await approveTwoAtOnce(), /Slot posisi LIVE penuh \(2\/2\)/);
    assert.equal(h.engine.db.listPositions({ mode: "live" }).length, 2);

    // SOL for one buy plus the 0.03 reserve: the second re-reads the wallet after the first landed.
    h.engine.updateConfig({ risk: { maxConcurrentPositions: 4 } });
    h.rpc.balanceSol = 0.12;
    h.rpc.signatureStatus = async () => {
      h.rpc.balanceSol = 0.07; // the first buy's 0.05 SOL left the wallet
      return { status: "confirmed" };
    };
    assert.match(await approveTwoAtOnce(), /Saldo SOL Live tidak cukup/);
    assert.equal(h.engine.db.listPositions({ mode: "live" }).length, 3);
    assert.equal(h.calls.send, 3);
    await h.engine.shutdown();
  });

  it("never queues a second approval for a mint whose live buy is still executing", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const mint = newMint();
    await h.engine.processCandidatePair(makePair(mint, h.clock.now), "dexscreener_profile");
    const [approval] = h.engine.db.listPendingApprovals("PENDING");
    const confirmGate = deferred();
    h.rpc.signatureStatus = async () => {
      await confirmGate.promise;
      return { status: "confirmed" };
    };
    const buying = h.engine.approvePendingBuy(approval.id);
    await waitFor(() => h.calls.send === 1); // APPROVING, not confirmed yet

    const again = await h.engine.processCandidatePair(
      makePair(mint, h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(again, null);
    assert.equal(h.engine.db.listPendingApprovals("PENDING").length, 0);
    confirmGate.resolve();
    assert.equal((await buying).ok, true);
    await h.engine.shutdown();
  });

  it("drops a candidate whose entry window closed during Stage 3/4: Stop, mode switch, Full-Auto off, shutdown", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    h.engine.setLiveAutoBuy(true);
    h.engine.startScanner();
    // Parks one candidate in Stage 3 (its round-trip sell quote) while the user acts.
    const evaluateWhile = async (act: () => void) => {
      const gate = deferred();
      h.market.sellGate = gate.promise;
      const quotes = h.calls.sellQuotes.length;
      const ev = h.engine.processCandidatePair(
        makePair(newMint(), h.clock.now),
        "dexscreener_profile"
      );
      await waitFor(() => h.calls.sellQuotes.length > quotes);
      act();
      h.market.sellGate = null;
      gate.resolve();
      return ev;
    };

    let ev = await evaluateWhile(() => h.engine.stopScanner());
    assert.equal(ev?.stage, "SKIPPED_RISK");
    assert.match(ev?.reasons.join(" ") ?? "", /Scanner dihentikan/);
    ev = await evaluateWhile(() => h.engine.setMode("paper"));
    assert.equal(ev?.stage, "SKIPPED_RISK");
    h.engine.setMode("live");
    h.engine.setLiveAutoBuy(true); // a mode switch turned it off
    ev = await evaluateWhile(() => h.engine.setLiveAutoBuy(false));
    assert.equal(ev?.stage, "PENDING_APPROVAL"); // Semi-Auto now: the user decides
    assert.equal(h.calls.send, 0);
    assert.equal(h.engine.db.listPositions().length, 0);

    // A Full-Auto buy queued behind another one is dropped once Full-Auto is switched off.
    h.engine.setLiveAutoBuy(true);
    const confirmGate = deferred();
    h.rpc.signatureStatus = async () => {
      await confirmGate.promise;
      return { status: "confirmed" };
    };
    const first = h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    await waitFor(() => h.calls.send === 1);
    const queued = h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    await waitFor(() => h.engine.db.listPendingApprovals("APPROVING").length === 2);
    h.engine.setLiveAutoBuy(false);
    confirmGate.resolve();
    assert.equal((await first)?.stage, "EXECUTED");
    const dropped = await queued;
    assert.equal(dropped?.stage, "SKIPPED_RISK");
    assert.match(dropped?.reasons.join(" ") ?? "", /Full-Auto/);
    assert.equal(h.calls.send, 1);

    // Shutdown mid-pipeline: no entry, and the drain lets the pipeline finish before the DB closes.
    h.engine.setLiveAutoBuy(true);
    let closing: Promise<void> | undefined;
    ev = await evaluateWhile(() => {
      closing = h.engine.shutdown(5_000);
    });
    assert.equal(ev?.stage, "SKIPPED_RISK");
    await closing;
    assert.equal(h.calls.send, 1);
  });

  it("a Stop, mode switch or shutdown during the Stage 5 balance read never queues a Semi-Auto approval", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    h.engine.startScanner();
    const evaluateWhile = (act: () => void) => {
      h.rpc.onBalanceRead = () => {
        h.rpc.onBalanceRead = null;
        act();
      };
      return h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    };

    let ev = await evaluateWhile(() => h.engine.stopScanner());
    assert.equal(ev?.stage, "SKIPPED_RISK");
    assert.match(ev?.reasons.join(" ") ?? "", /Scanner dihentikan/);
    ev = await evaluateWhile(() => h.engine.setMode("paper"));
    assert.equal(ev?.stage, "SKIPPED_RISK");
    h.engine.setMode("live");
    assert.equal(h.engine.db.listPendingApprovals().length, 0);

    let closing: Promise<void> | undefined;
    ev = await evaluateWhile(() => {
      closing = h.engine.shutdown(5_000);
    });
    assert.equal(ev?.stage, "SKIPPED_RISK");
    await closing;
  });

  it("a mode switch always turns LIVE Full-Auto off, so it can only be armed inside LIVE", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setLiveAutoBuy(true); // armed while still in Paper
    h.engine.setMode("live");
    assert.equal(h.engine.db.getConfig().liveAutoBuy, false);
    h.engine.setLiveAutoBuy(true);
    h.engine.setMode("live"); // not a change: stays armed
    assert.equal(h.engine.db.getConfig().liveAutoBuy, true);
    h.engine.setMode("paper");
    assert.equal(h.engine.db.getConfig().liveAutoBuy, false);
    await h.engine.shutdown();
  });

  it("an approval re-checks the size it will really buy and fails closed on an unreadable balance", async () => {
    const h = createHarness();
    await h.engine.boot();
    h.engine.setMode("live");
    const queue = async () => {
      const mint = newMint();
      await h.engine.processCandidatePair(makePair(mint, h.clock.now), "dexscreener_profile");
      const approval = h.engine.db.listPendingApprovals("PENDING").find((a) => a.mint === mint);
      assert.ok(approval);
      return approval.id;
    };
    const statusOf = (id: string) =>
      h.engine.db.listPendingApprovals().find((a) => a.id === id)?.status;

    // Queued at 0.05 SOL, then the user lowers the Live size to 0.02: refuse rather than spend 0.05.
    const oversizedId = await queue();
    h.engine.updateConfig({ risk: { liveTradeSizeSol: 0.02 } });
    const sizeRes = await h.engine.approvePendingBuy(oversizedId);
    assert.match(sizeRes.error ?? "", /melebihi ukuran trade Live saat ini/);
    assert.equal(statusOf(oversizedId), "FAILED");

    // getBalance fails: never fall back to the cached balance (2 SOL read at boot).
    const blindId = await queue();
    h.rpc.balanceSol = null;
    const balanceRes = await h.engine.approvePendingBuy(blindId);
    assert.match(balanceRes.error ?? "", /tidak dapat diverifikasi/);
    assert.equal(statusOf(blindId), "FAILED");
    h.engine.setLiveAutoBuy(true);
    const auto = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(auto?.stage, "SKIPPED_RISK");
    assert.match(auto?.reasons.join(" ") ?? "", /tidak dapat diverifikasi/);
    assert.equal(h.calls.sign, 0);
    await h.engine.shutdown();
  });

  it("paper: overlapping pipelines never spend more virtual SOL than the wallet holds", async () => {
    const h = createHarness();
    await h.engine.boot();
    assert.equal(h.engine.resetPaperWallet(0.6).ok, true);
    const gate = deferred();
    h.market.sellGate = gate.promise;
    const evs = [newMint(), newMint()].map((mint) =>
      h.engine.processCandidatePair(makePair(mint, h.clock.now), "dexscreener_profile")
    );
    await waitFor(() => h.calls.sellQuotes.length === 2); // both saw 0.6 SOL, both wait in Stage 3
    h.market.sellGate = null;
    gate.resolve();
    const stages = (await Promise.all(evs)).map((ev) => ev?.stage).sort();
    assert.deepEqual(stages, ["EXECUTED", "SKIPPED_RISK"]);
    assert.equal(h.engine.db.listPositions({ mode: "paper" }).length, 1);
    assert.equal(h.engine.db.getConfig().paperBalanceSol, 0.1);
    await h.engine.shutdown();
  });

  it("skips the paid Stage 3/4 lookups when local guardrails already refuse the entry", async () => {
    const h = createHarness();
    await h.engine.boot();
    const state = h.engine.getSnapshot().modeStates.paper;
    h.engine.db.saveModeState({ ...state, killSwitchActive: true, killSwitchReason: "test" });
    const ev = await h.engine.processCandidatePair(
      makePair(newMint(), h.clock.now),
      "dexscreener_profile"
    );
    assert.equal(ev?.stage, "SKIPPED_RISK");
    assert.match(ev?.reasons.join(" ") ?? "", /Kill-Switch aktif/);
    assert.equal(ev?.safety, null);
    assert.equal(h.calls.sellQuotes.length, 0); // no Jupiter round-trip (nor Helius, Mobula, LLM)
    await h.engine.shutdown();
  });

  it("shutdown waits for in-flight exits before closing the database", async () => {
    const h = createHarness();
    await h.engine.boot();
    await h.engine.processCandidatePair(makePair(newMint(), h.clock.now), "dexscreener_profile");
    const [pos] = h.engine.db.listPositions({ mode: "paper" });

    const gate = deferred();
    h.market.sellGate = gate.promise;
    const selling = h.engine.panicSellPosition(pos.id);
    const shutdown = h.engine.shutdown(5_000);

    const early = await Promise.race([
      shutdown.then(() => "closed"),
      new Promise((r) => setTimeout(() => r("waiting"), 50)),
    ]);
    assert.equal(early, "waiting");
    assert.match((await h.engine.approvePendingBuy("x")).error ?? "", /sedang dimatikan/);

    gate.resolve();
    assert.equal((await selling).ok, true);
    await shutdown;

    const reopened = new DexDatabase(h.dbPath);
    try {
      assert.equal(reopened.listPositions().length, 0);
      assert.equal(reopened.listClosedTrades({ limit: 5 }).length, 1);
    } finally {
      reopened.close();
    }
  });
});

describe("DEX worker IPC server (loopback HTTP + SSE)", () => {
  async function startServer() {
    const h = createHarness();
    await h.engine.boot();
    const server = createDexWorkerServer({
      engine: h.engine,
      token: IPC_TOKEN,
      heartbeatMs: 60_000,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const stop = async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await h.engine.shutdown();
    };
    return { h, base, port, stop };
  }

  const auth = { [WORKER_TOKEN_HEADER]: IPC_TOKEN };

  function postJson(base: string, route: string, body: unknown) {
    return fetch(`${base}${route}`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("requires the token, serves health/snapshot without secrets, and validates control actions", async () => {
    const { h, base, port, stop } = await startServer();
    try {
      assert.equal((await fetch(`${base}/health`)).status, 401);
      assert.equal(
        (await fetch(`${base}/health`, { headers: { [WORKER_TOKEN_HEADER]: "b".repeat(64) } })).status,
        401
      );
      const health = await fetch(`${base}/health`, { headers: auth });
      assert.equal(health.status, 200);
      assert.equal((await health.json()).positionMonitorActive, true);

      const snapText = await (await fetch(`${base}/snapshot`, { headers: auth })).text();
      assert.equal(JSON.parse(snapText).scannerRunning, false);
      assert.equal(snapText.includes(h.secret), false);
      assert.equal(snapText.includes(IPC_TOKEN), false);

      const noAck = await postJson(base, "/control", { action: "set_live_auto_buy", enabled: true });
      assert.equal(noAck.status, 400);
      assert.equal(h.engine.db.getConfig().liveAutoBuy, false);
      assert.equal((await postJson(base, "/control", { action: "set_mode", mode: "live" })).status, 400);

      const unknownKey = await postJson(base, "/control", {
        action: "update_config",
        patch: { risk: { bogus: 1 } },
      });
      assert.equal(unknownKey.status, 400);

      const clamped = await postJson(base, "/control", {
        action: "update_config",
        patch: { risk: { maxConcurrentPositions: 99 } },
      });
      assert.equal(clamped.status, 200);
      const clampedBody = await clamped.json();
      assert.ok(clampedBody.clampedFields.includes("risk.maxConcurrentPositions"));
      assert.equal(clampedBody.snapshot.config.risk.maxConcurrentPositions, 10);

      assert.equal((await postJson(base, "/control", { action: "self_destruct" })).status, 400);
      const conflict = await postJson(base, "/control", { action: "write_off_rug", positionId: "nope" });
      assert.equal(conflict.status, 409);
      const plainText = await fetch(`${base}/control`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "text/plain" },
        body: "{}",
      });
      assert.equal(plainText.status, 415);
      assert.equal((await fetch(`${base}/control`, { headers: auth })).status, 405);

      const foreignHost = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, path: "/health", headers: { ...auth, Host: "evil.example" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(foreignHost, 403);
    } finally {
      await stop();
    }
  });

  it("streams a snapshot as the first SSE frame", async () => {
    const { base, stop } = await startServer();
    try {
      const frame = await new Promise<string>((resolve, reject) => {
        let done = false;
        const req = http.get(`${base}/stream`, { headers: auth }, (res) => {
          assert.match(String(res.headers["content-type"]), /text\/event-stream/);
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buf += chunk;
            const end = buf.indexOf("\n\n");
            if (end >= 0 && !done) {
              done = true;
              resolve(buf.slice(0, end));
              req.destroy();
            }
          });
          res.on("error", () => undefined);
        });
        req.on("error", (err) => {
          if (!done) reject(err);
        });
      });
      assert.ok(frame.startsWith("data: "));
      const msg = JSON.parse(frame.slice("data: ".length));
      assert.equal(msg.type, "snapshot");
      assert.equal(msg.payload.positionMonitorActive, true);
    } finally {
      await stop();
    }
  });

  it("resetKillSwitch persists across monitorTick and still trips on a new loss after reset", async () => {
    const h = createHarness();
    await h.engine.boot();
    try {
      const alerts: string[] = [];
      h.engine.subscribeSse((msg) => {
        if (msg.type === "alert" && /Kill-Switch/i.test(msg.payload.title)) {
          alerts.push(msg.payload.title);
        }
      });

      // Lower daily max loss % so a single -0.40 SOL (-4% of 10 SOL) closed trade trips Paper Kill-Switch.
      const cfg = h.engine.db.getConfig();
      h.engine.db.saveConfig({
        ...cfg,
        risk: { ...cfg.risk, paperMaxDailyLossPct: 3 },
      });

      const firstMint = newMint();
      await h.engine.processCandidatePair(makePair(firstMint, h.clock.now), "dexscreener_profile");
      const [pos1] = h.engine.db.listPositions({ mode: "paper" });
      assert.ok(pos1);
      h.market.sellLamportsPerRaw = 0.02; // -80% loss (~ -0.40 SOL on 0.5 SOL entry)
      h.clock.now += 1_000;
      await h.engine.monitorTick();

      const dayKey = h.engine.getSnapshot().modeStates.paper.dayKey;
      assert.equal(h.engine.db.getModeState("paper", dayKey).killSwitchActive, true);
      assert.equal(alerts.length, 1);

      // Resetting Kill-Switch must NOT re-trip on subsequent monitorTick calls (even at the same timestamp or later).
      const resetRes = h.engine.resetKillSwitch("paper");
      assert.equal(resetRes.ok, true);
      assert.equal(h.engine.db.getModeState("paper", dayKey).killSwitchActive, false);
      assert.ok(h.engine.db.getModeState("paper", dayKey).killSwitchResetAt);

      await h.engine.monitorTick();
      h.clock.now += 5_000;
      await h.engine.monitorTick();
      assert.equal(h.engine.db.getModeState("paper", dayKey).killSwitchActive, false);
      assert.equal(alerts.length, 1);
      // Dashboard still displays true realized loss for the calendar day (not hidden by reset).
      assert.ok(h.engine.getSnapshot().dailyPnl.paper.realizedSol < -0.3);

      // A NEW losing trade closed strictly after the reset timestamp must trip Kill-Switch again.
      h.market.sellLamportsPerRaw = 0.1;
      const secondMint = newMint();
      await h.engine.processCandidatePair(makePair(secondMint, h.clock.now), "dexscreener_profile");
      assert.equal(h.engine.db.listPositions({ mode: "paper" }).length, 1);
      h.market.sellLamportsPerRaw = 0.02;
      h.clock.now += 1_000;
      await h.engine.monitorTick();

      assert.equal(h.engine.db.getModeState("paper", dayKey).killSwitchActive, true);
      assert.equal(alerts.length, 2);
    } finally {
      await h.engine.shutdown();
    }
  });

  it("RPC client scrubs URL secrets from errors and fails closed on malformed getBalance", async () => {
    const secretUrl = "https://mainnet.helius-rpc.com/?api-key=SUPER_SECRET_HELIUS_999";

    const jsonErrClients = createDefaultRpcClients(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32000,
            message: `Upstream rejected ${secretUrl}`,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await assert.rejects(
      () => jsonErrClients.getWalletSolBalance(secretUrl, "WalletPubkey"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes("SUPER_SECRET_HELIUS_999"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );

    const netErrClients = createDefaultRpcClients(async () => {
      throw new Error(`connect ECONNREFUSED ${secretUrl}`);
    });
    await assert.rejects(
      () => netErrClients.getWalletSolBalance(secretUrl, "WalletPubkey"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes("SUPER_SECRET_HELIUS_999"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );

    const malformedClients = createDefaultRpcClients(async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    await assert.rejects(
      () => malformedClients.getWalletSolBalance(secretUrl, "WalletPubkey"),
      /getBalance tidak valid/i
    );
  });
});
