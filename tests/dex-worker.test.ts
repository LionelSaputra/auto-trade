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
  DexBotEngine,
  type DexEngineClients,
  type SignatureStatusResult,
} from "../src/dex-worker/engine";
import { createDexWorkerServer } from "../src/dex-worker/ipcServer";
import { saveDexSettings } from "../src/lib/aiSettings";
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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
  };
  const rpc = {
    signatureStatus: async (): Promise<SignatureStatusResult> => ({
      status: "confirmed",
    }),
    blockHeight: 0,
  };
  const calls = { sign: 0, send: 0, sellQuotes: [] as QuoteParams[] };

  const clients = {
    fetchDexScreenerLatestSolanaMints: async () => [],
    fetchDexScreenerPairsBatch: async () => new Map(),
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
    fetchSolUsdPrice: async () => 150,
    runDexLlmGate: async () => ({ allowed: true, verdict: null }),
    sendDexNotification: async () => ({}),
    reconcileLivePositionsOnChain: async (params: {
      positions: Array<{ id: string }>;
    }) =>
      params.positions.map((p) => ({ positionId: p.id, action: "UNCHANGED" })),
    fetchWalletEmptyClosableAtas: async () => [],
    signJupiterVersionedTransaction: () => {
      calls.sign += 1;
      return { signedBase64: `signed-${calls.sign}`, signature: `sig-${calls.sign}` };
    },
    buildSignedCloseAtaTransaction: () => ({
      signedBase64: "close",
      signature: "close-sig",
    }),
    getWalletSolBalance: async () => 2,
    simulateTransaction: async () => ({ ok: true }),
    sendTransaction: async (_rpcUrl: string, signedBase64: string) => {
      calls.send += 1;
      return signedBase64.replace("signed-", "sig-");
    },
    getSignatureStatus: async () => rpc.signatureStatus(),
    getTransaction: async () => null,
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

  return { engine, dbPath, clock, market, rpc, calls, secret };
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
});
