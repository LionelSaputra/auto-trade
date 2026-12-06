import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import {
  extractPoolInitMintsFromTransaction,
  hasPoolInitSignal,
  TriggerManager,
  type TriggerCandidate,
} from "../src/dex-worker/triggerManager";
import {
  SOL_MINT,
  USDC_MINT,
  type DexScreenerDiscoveredMint,
} from "../src/lib/dex/clients";
import { createDefaultDexConfig } from "../src/lib/dex/presets";
import type { DexPairSnapshot, DexTriggerConfig } from "../src/lib/dex/types";

const BASE_NOW_MS = Date.parse("2026-12-04T03:00:00.000Z");
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const WS_URL = "wss://mainnet.helius-rpc.com/?api-key=test-key";
const RPC_URL = "https://mainnet.helius-rpc.com/?api-key=test-key";
const POOL_INIT_LOGS = [
  "Program LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo invoke [1]",
  "Program log: Instruction: InitializeLbPair",
  "Program LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo success",
];

type RpcBody = { jsonrpc: string; id: number; method: string; params: unknown[] };

function newMint(): string {
  return Keypair.generate().publicKey.toBase58();
}

function newSignature(): string {
  return bs58.encode(crypto.getRandomValues(new Uint8Array(64)));
}

function triggerConfig(heliusWsEnabled: boolean): DexTriggerConfig {
  return { ...createDefaultDexConfig().trigger, heliusWsEnabled };
}

function profileItems(mints: string[]): DexScreenerDiscoveredMint[] {
  return mints.map((mint) => ({
    mint,
    source: "dexscreener_profile" as const,
    hasSocials: false,
  }));
}

function makePair(mint: string): DexPairSnapshot {
  return {
    mint,
    symbol: "NEW",
    name: "New Pool Token",
    pairAddress: newMint(),
    dexId: "meteora",
    priceUsd: 0.01,
    liquidityUsd: 50_000,
    volume5mUsd: 1_000,
    volume1hUsd: 5_000,
    volume24hUsd: 10_000,
    fdvUsd: 100_000,
    marketCapUsd: 100_000,
    buys5m: 10,
    sells5m: 5,
    buys1h: 50,
    sells1h: 20,
    priceChange5mPct: 1,
    priceChange1hPct: 2,
    pairCreatedAtMs: null,
    hasSocials: false,
    fetchedAt: new Date(BASE_NOW_MS).toISOString(),
  };
}

function jsonResponse(payload: unknown, ok = true): Response {
  return { ok, json: async () => payload } as unknown as Response;
}

/** Drains pending microtasks (setImmediate stays real under the mocked timers). */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function notify(
  socket: EventTarget,
  logs: string[],
  signature: string,
  err: unknown = null
): void {
  socket.dispatchEvent(
    new MessageEvent("message", {
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "logsNotification",
        params: {
          result: { context: { slot: 1 }, value: { signature, err, logs } },
          subscription: 1,
        },
      }),
    })
  );
}

/** Starts a manager with the Helius WS enabled on a fake socket that is already open. */
function startWsHarness(
  t: TestContext,
  opts: {
    rpc?: (body: RpcBody) => Promise<Response>;
    pairs?: (mints: string[]) => Map<string, DexPairSnapshot>;
    maxHeliusLookupsPerMinute?: number;
    getStabilizationDelayMs?: () => number;
  } = {}
) {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: BASE_NOW_MS,
  });
  const sockets: FakeSocket[] = [];
  const rpcCalls: Array<{ url: string; body: RpcBody }> = [];
  const pairLookups: string[][] = [];
  const candidates: TriggerCandidate[] = [];
  const errors: string[] = [];

  class FakeSocket extends EventTarget {
    readonly url: string;
    readonly sent: string[] = [];
    closed = false;
    constructor(url: string) {
      super();
      this.url = url;
      sockets.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.closed = true;
    }
  }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as RpcBody;
    rpcCalls.push({ url: String(input), body });
    return opts.rpc
      ? opts.rpc(body)
      : jsonResponse({ jsonrpc: "2.0", id: 1, result: null });
  }) as typeof fetch;

  const manager = new TriggerManager({
    config: triggerConfig(true),
    getHeliusWsUrl: () => WS_URL,
    onCandidates: (batch) => {
      candidates.push(...batch);
    },
    onError: (err, context) => {
      errors.push(`${context}: ${err.message}`);
    },
    fetchImpl,
    fetchLatestMints: async () => [],
    fetchPairsBatch: async (mints) => {
      pairLookups.push([...mints]);
      return opts.pairs?.(mints) ?? new Map<string, DexPairSnapshot>();
    },
    webSocketCtor: FakeSocket as unknown as typeof WebSocket,
    maxHeliusLookupsPerMinute: opts.maxHeliusLookupsPerMinute,
    heliusStabilizationDelayMs: 0,
    getStabilizationDelayMs: opts.getStabilizationDelayMs,
  });
  manager.start();
  assert.equal(sockets.length, 1);
  sockets[0].dispatchEvent(new Event("open"));
  return { manager, sockets, rpcCalls, pairLookups, candidates, errors };
}

describe("TriggerManager Helius pool-init discovery", () => {
  it("detects pool-creation logs of the subscribed programs, including Anchor PascalCase names", () => {
    for (const line of [
      "Program log: Instruction: InitializeLbPair",
      "Program log: Instruction: InitializeLbPair2",
      "Program log: Instruction: InitializeCustomizablePermissionlessLbPair",
      "Program log: Instruction: CreatePool",
      "Program log: initialize2: InitializeInstruction2 { nonce: 254, open_time: 0 }",
      "Program log: initialize_lb_pair",
    ]) {
      assert.equal(
        hasPoolInitSignal(["Program 11111111111111111111111111111111 invoke [1]", line]),
        true,
        line
      );
    }
    for (const line of [
      "Program log: Instruction: Swap",
      "Program log: Instruction: InitializeAccount3",
      "Program log: Instruction: InitializeMint2",
      "Program log: Instruction: InitializePosition",
      "Program data: Pi83CqUD3Cp5MUJIBn0HbAQ",
    ]) {
      assert.equal(hasPoolInitSignal([line]), false, line);
    }
    assert.equal(hasPoolInitSignal(undefined), false);
  });

  it("takes candidate mints from postTokenBalances, excluding SOL, USDC, USDT and malformed entries", () => {
    const base = newMint();
    const lp = newMint();
    const meta = {
      err: null,
      postTokenBalances: [
        { accountIndex: 3, mint: SOL_MINT, owner: newMint() },
        { accountIndex: 4, mint: base, owner: newMint() },
        { accountIndex: 5, mint: USDC_MINT },
        { accountIndex: 6, mint: USDT_MINT },
        { accountIndex: 7, mint: base },
        { accountIndex: 8, mint: lp },
        { accountIndex: 9, mint: 42 },
        { accountIndex: 10, mint: "not a mint" },
        null,
      ],
    };
    assert.deepEqual(extractPoolInitMintsFromTransaction({ meta }), [base, lp]);
    assert.deepEqual(
      extractPoolInitMintsFromTransaction({
        meta: { ...meta, err: { InstructionError: [0, { Custom: 1 }] } },
      }),
      []
    );
    assert.deepEqual(extractPoolInitMintsFromTransaction(null), []);
    assert.deepEqual(extractPoolInitMintsFromTransaction({ meta: {} }), []);
  });

  it("resolves a pool-init notification via getTransaction and emits the DexScreener pair", async (t) => {
    const base = newMint();
    const lp = newMint();
    const signature = newSignature();
    const h = startWsHarness(t, {
      rpc: async () =>
        jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: {
            meta: {
              err: null,
              postTokenBalances: [{ mint: SOL_MINT }, { mint: base }, { mint: lp }],
            },
          },
        }),
      pairs: () => new Map([[base, makePair(base)]]),
    });

    // Swap traffic and failed transactions never cost a getTransaction credit.
    notify(h.sockets[0], ["Program log: Instruction: Swap"], newSignature());
    notify(h.sockets[0], POOL_INIT_LOGS, newSignature(), { InstructionError: [0, "x"] });
    notify(h.sockets[0], POOL_INIT_LOGS, "not-a-signature");
    await settle();
    assert.equal(h.rpcCalls.length, 0);

    notify(h.sockets[0], POOL_INIT_LOGS, signature);
    await settle();
    assert.equal(h.rpcCalls.length, 1);
    assert.equal(h.rpcCalls[0].url, RPC_URL);
    assert.deepEqual(h.rpcCalls[0].body, {
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [
        signature,
        {
          encoding: "jsonParsed",
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        },
      ],
    });

    t.mock.timers.tick(50); // stabilization window (0ms configured, 50ms floor)
    await settle();
    assert.deepEqual(h.pairLookups, [[base, lp]]);
    assert.equal(h.candidates.length, 1);
    assert.equal(h.candidates[0].source, "helius_ws");
    assert.equal(h.candidates[0].pair.mint, base);
    assert.equal(h.candidates[0].pair.source, "helius_ws");
    h.manager.stop();
  });

  it("caps getTransaction lookups in flight and per minute", async (t) => {
    const pending: Array<(res: Response) => void> = [];
    const h = startWsHarness(t, {
      maxHeliusLookupsPerMinute: 3,
      rpc: () => new Promise<Response>((resolve) => pending.push(resolve)),
    });
    const socket = h.sockets[0];
    const resolvePending = async () => {
      for (const resolve of pending.splice(0)) {
        resolve(jsonResponse({ jsonrpc: "2.0", id: 1, result: null }));
      }
      await settle();
    };

    for (let i = 0; i < 3; i += 1) notify(socket, POOL_INIT_LOGS, newSignature());
    await settle();
    assert.equal(h.rpcCalls.length, 2, "at most two lookups in flight");

    await resolvePending();
    notify(socket, POOL_INIT_LOGS, newSignature());
    notify(socket, POOL_INIT_LOGS, newSignature());
    await settle();
    assert.equal(h.rpcCalls.length, 3, "per-minute budget of 3 is spent");

    await resolvePending();
    t.mock.timers.tick(60_000);
    notify(socket, POOL_INIT_LOGS, newSignature());
    await settle();
    assert.equal(h.rpcCalls.length, 4, "budget refills after a minute");
    await resolvePending();
    h.manager.stop();
  });

  it("skips the pool on any getTransaction failure without breaking later lookups or leaking the key", async (t) => {
    const base = newMint();
    const replies: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError(`fetch failed for ${RPC_URL}`);
      },
      async () =>
        ({
          ok: false,
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        }) as unknown as Response,
      async () =>
        jsonResponse(
          { jsonrpc: "2.0", id: 1, error: { code: -32429, message: "rate limited" } },
          false
        ),
      async () => jsonResponse({ jsonrpc: "2.0", id: 1, result: null }),
      async () =>
        jsonResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { meta: { err: null, postTokenBalances: [{ mint: base }] } },
        }),
    ];
    const h = startWsHarness(t, {
      maxHeliusLookupsPerMinute: 10,
      rpc: () => replies.shift()!(),
    });

    for (let i = 0; i < 5; i += 1) {
      notify(h.sockets[0], POOL_INIT_LOGS, newSignature());
      await settle();
    }
    assert.equal(h.rpcCalls.length, 5);

    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(h.pairLookups, [[base]], "only the readable lookup queues a mint");
    assert.ok(h.errors.every((msg) => !msg.includes("test-key")));
    h.manager.stop();
  });
});

describe("TriggerManager mint dedupe rollback", () => {
  it("releases polled mints whose pair lookup failed, keeping the chunk that succeeded", async () => {
    const mints = Array.from({ length: 31 }, () => newMint());
    const lookups: string[][] = [];
    const manager = new TriggerManager({
      config: triggerConfig(false),
      getHeliusWsUrl: () => "",
      onCandidates: () => undefined,
      fetchLatestMints: async () => profileItems(mints),
      fetchPairsBatch: async (chunk) => {
        lookups.push([...chunk]);
        if (lookups.length === 2) throw new Error("DexScreener HTTP 503");
        return new Map<string, DexPairSnapshot>();
      },
      disableRateLimiting: true,
    });

    await assert.rejects(manager.pollDexScreenerOnce(), /503/);
    assert.deepEqual(lookups.map((chunk) => chunk.length), [30, 1]);

    await manager.pollDexScreenerOnce();
    assert.deepEqual(lookups[2], [mints[30]], "only the failed chunk is looked up again");

    await manager.pollDexScreenerOnce();
    assert.equal(lookups.length, 3, "successful lookups stay deduped");
  });

  it("releases Helius-queued mints when the flush lookup fails, the queue is cleared, or it overflows", async (t) => {
    t.mock.timers.enable({
      apis: ["setTimeout", "setInterval", "Date"],
      now: BASE_NOW_MS,
    });
    let latest: string[] = [];
    const lookups: string[][] = [];
    const manager = new TriggerManager({
      config: triggerConfig(false),
      getHeliusWsUrl: () => "",
      onCandidates: () => undefined,
      fetchLatestMints: async () => profileItems(latest),
      fetchPairsBatch: async (mints) => {
        lookups.push([...mints]);
        if (lookups.length === 1) throw new Error("DexScreener HTTP 503");
        return new Map<string, DexPairSnapshot>();
      },
      heliusStabilizationDelayMs: 0,
      disableRateLimiting: true,
    });
    const pollFinds = async (mint: string) => {
      latest = [mint];
      const before = lookups.length;
      await manager.pollDexScreenerOnce();
      return lookups.length === before + 1 && lookups[before][0] === mint;
    };

    manager.start();
    await settle();

    const failed = newMint();
    manager.enqueueHeliusCandidateMints([failed]);
    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(lookups, [[failed]]);
    assert.equal(await pollFinds(failed), true, "failed flush lookup releases the mint");

    const cleared = newMint();
    manager.enqueueHeliusCandidateMints([cleared]);
    manager.stop();
    assert.equal(await pollFinds(cleared), true, "clearing the queue releases the mint");

    const overflow = Array.from({ length: 3_001 }, () => newMint());
    manager.enqueueHeliusCandidateMints(overflow);
    assert.equal(await pollFinds(overflow[3_000]), true, "a full queue refuses and releases the newest mint");
    assert.equal(await pollFinds(overflow[0]), false, "the oldest (next due) mint stays queued");
  });
});

describe("TriggerManager Helius stabilization queue", () => {
  it("holds WS mints for the live stabilization delay and keeps them deduped past it", async (t) => {
    t.mock.timers.enable({
      apis: ["setTimeout", "setInterval", "Date"],
      now: BASE_NOW_MS,
    });
    let delayMs = 20 * 60_000; // longer than the 15-minute default dedupe window
    let latest: string[] = [];
    const lookups: string[][] = [];
    const manager = new TriggerManager({
      config: triggerConfig(false),
      getHeliusWsUrl: () => "",
      onCandidates: () => undefined,
      fetchLatestMints: async () => profileItems(latest),
      fetchPairsBatch: async (mints) => {
        lookups.push([...mints]);
        return new Map<string, DexPairSnapshot>();
      },
      heliusStabilizationDelayMs: 0,
      getStabilizationDelayMs: () => delayMs,
      disableRateLimiting: true,
    });
    const pollFinds = async (mint: string) => {
      latest = [mint];
      const before = lookups.length;
      await manager.pollDexScreenerOnce();
      latest = [];
      return lookups.length === before + 1 && lookups[before][0] === mint;
    };

    manager.start();
    await settle();

    const held = newMint();
    manager.enqueueHeliusCandidateMints([held]);
    t.mock.timers.tick(16 * 60_000);
    await settle();
    assert.deepEqual(lookups, [], "not looked up before the delay");
    assert.equal(await pollFinds(held), false, "polling skips a still-queued mint");

    t.mock.timers.tick(4 * 60_000);
    await settle();
    assert.deepEqual(lookups, [[held]], "looked up once the delay has passed");
    t.mock.timers.tick(30_000);
    await settle(); // let the scheduled poll finish, or pollFinds hits pollInFlight
    assert.equal(await pollFinds(held), false, "the mark outlives the delay");
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(await pollFinds(held), true, "and expires 60s after it");

    delayMs = Number.NaN;
    const fallback = newMint();
    manager.enqueueHeliusCandidateMints([fallback]);
    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(lookups.at(-1), [fallback], "a bad delay falls back to the fixed option");
    manager.stop();
  });

  it("keeps queued mints across socket close, idle watchdog and program-list reconnects", async (t) => {
    const queued = newMint();
    const h = startWsHarness(t, {
      getStabilizationDelayMs: () => 120_000,
      pairs: (mints) => new Map(mints.map((m) => [m, makePair(m)] as const)),
    });
    h.manager.enqueueHeliusCandidateMints([queued]);

    h.sockets[0].dispatchEvent(new Event("close"));
    t.mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 2, "reconnects after close");
    h.sockets[1].dispatchEvent(new Event("open"));

    t.mock.timers.tick(90_000);
    assert.equal(h.sockets[1].closed, true, "idle watchdog drops the silent socket");
    t.mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 3);
    h.sockets[2].dispatchEvent(new Event("open"));

    h.manager.updateConfig({ ...triggerConfig(true), heliusPrograms: ["raydium"] });
    assert.equal(h.sockets.length, 4, "program change reconnects");

    await settle();
    assert.deepEqual(h.pairLookups, []);
    t.mock.timers.tick(28_000); // 120s after queueing
    await settle();
    assert.deepEqual(h.pairLookups, [[queued]]);
    assert.equal(h.candidates[0]?.pair.mint, queued);
    h.manager.stop();
  });

  it("clears and releases queued mints when the WS is switched off or the manager stops", async (t) => {
    const h = startWsHarness(t, { getStabilizationDelayMs: () => 120_000 });
    const first = newMint();
    h.manager.enqueueHeliusCandidateMints([first]);

    h.manager.updateConfig(triggerConfig(false));
    assert.equal(h.sockets[0].closed, true);
    t.mock.timers.tick(120_000);
    await settle();
    assert.deepEqual(h.pairLookups, [], "switching the WS off drops the queue");

    h.manager.updateConfig(triggerConfig(true));
    h.manager.enqueueHeliusCandidateMints([first]);
    t.mock.timers.tick(120_000);
    await settle();
    assert.deepEqual(h.pairLookups, [[first]], "its mark was released, so it queues again");

    const second = newMint();
    h.manager.enqueueHeliusCandidateMints([second]);
    h.manager.stop();
    h.manager.start();
    h.manager.enqueueHeliusCandidateMints([second]);
    t.mock.timers.tick(120_000);
    await settle();
    assert.deepEqual(h.pairLookups, [[first], [second]], "stop() releases it too");
    h.manager.stop();
  });
});

describe("TriggerManager Helius WebSocket idle watchdog", () => {
  it("drops and reconnects a socket that went silent for 90s, but keeps one receiving frames", (t) => {
    const h = startWsHarness(t);
    assert.equal(h.manager.isHeliusWsConnected(), true);
    assert.equal(h.sockets[0].sent.length, 3, "one logsSubscribe per program");

    t.mock.timers.tick(30_000);
    t.mock.timers.tick(30_000);
    h.sockets[0].dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ jsonrpc: "2.0", id: 1, result: 7 }),
      })
    );
    t.mock.timers.tick(30_000);
    t.mock.timers.tick(30_000);
    assert.equal(h.manager.isHeliusWsConnected(), true, "a frame 60s ago keeps it alive");
    assert.equal(h.sockets.length, 1);

    t.mock.timers.tick(30_000);
    assert.equal(h.manager.isHeliusWsConnected(), false, "90s of silence drops it");
    assert.equal(h.sockets[0].closed, true);

    t.mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 2, "reconnects with the usual backoff");
    h.manager.stop();
  });

  it("stops the watchdog when the socket closes on its own", (t) => {
    const h = startWsHarness(t);
    t.mock.timers.tick(89_500);
    h.sockets[0].dispatchEvent(new Event("close"));
    assert.equal(h.manager.isHeliusWsConnected(), false);

    // A leaked watchdog would fire at 90s, cancel the pending 1s reconnect and back off further.
    t.mock.timers.tick(1_000);
    assert.equal(h.sockets.length, 2, "reconnects on the original 1s backoff");
    assert.equal(h.sockets[1].closed, false);
    h.manager.stop();
  });
});
