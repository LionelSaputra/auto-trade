import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { POST as controlPOST } from "../src/app/api/dex/control/route";
import { POST as learningPOST } from "../src/app/api/dex/learning/route";
import { GET as statusGET } from "../src/app/api/dex/status/route";
import { GET as streamGET } from "../src/app/api/dex/stream/route";
import { POST as settingsPOST } from "../src/app/api/settings/route";
import { POST as testDexPOST } from "../src/app/api/settings/test-dex/route";
import { DexBotEngine, type DexEngineClients } from "../src/dex-worker/engine";
import { createDexWorkerServer } from "../src/dex-worker/ipcServer";
import { DexDatabase } from "../src/lib/dex/db";

// Routes use cwd-relative defaults (.litrade.dex.db, settings, lockfile): isolate them.
const originalCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litrade-dex-api-"));
const keypair = Keypair.generate();
const secret = bs58.encode(keypair.secretKey);
const realFetch = globalThis.fetch;

before(() => {
  process.chdir(tmpDir);
  process.env.SOLANA_BOT_PRIVATE_KEY = secret;
  delete process.env.LITRADE_WORKER_TOKEN;
  delete process.env.LITRADE_DEX_WORKER_PORT;
});

after(() => {
  globalThis.fetch = realFetch;
  delete process.env.SOLANA_BOT_PRIVATE_KEY;
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function postReq(route: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost:3000${route}`, {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function readJson(res: Response): Promise<{ text: string; body: Record<string, any> }> {
  const text = await res.text();
  return { text, body: JSON.parse(text) };
}

function stubFetch(handler: (url: string, init?: RequestInit) => unknown): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    return new Response(JSON.stringify(handler(url, init)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return urls;
}

describe("DEX API routes — worker offline", () => {
  it("rejects cross-origin and non-JSON control requests", async () => {
    const cross = await controlPOST(
      postReq("/api/dex/control", { action: "start" }, { origin: "https://evil.example" })
    );
    assert.equal(cross.status, 403);
    const plain = await controlPOST(
      postReq("/api/dex/control", { action: "start" }, { "content-type": "text/plain" })
    );
    assert.equal(plain.status, 415);
  });

  it("serves a read-only offline status with the burner public key only", async () => {
    const { text, body } = await readJson(await statusGET());
    assert.equal(body.workerOnline, false);
    assert.equal(body.snapshot.scannerRunning, false);
    assert.equal(body.snapshot.config.mode, "paper");
    assert.equal(body.walletStatus.configured, true);
    assert.equal(body.walletStatus.publicKey, keypair.publicKey.toBase58());
    assert.match(body.workerError, /belum aktif/);
    assert.equal(text.includes(secret), false);
    // Read-only path must not create the database file.
    assert.equal(fs.existsSync(path.join(tmpDir, ".litrade.dex.db")), false);
  });

  it("streams a single worker_offline event with a 10s retry", async () => {
    const res = await streamGET(new Request("http://localhost:3000/api/dex/stream"));
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /^retry: 10000\n/);
    assert.match(text, /"type":"worker_offline"/);
  });

  it("saves dex-only settings masked and refuses private-key fields", async () => {
    const saved = await readJson(
      await settingsPOST(postReq("/api/settings", { dex: { heliusApiKey: "helius-secret-key-123456" } }))
    );
    assert.equal(saved.body.dex.hasHeliusApiKey, true);
    assert.equal(saved.text.includes("helius-secret-key-123456"), false);
    const stored = fs.readFileSync(path.join(tmpDir, ".litrade.settings.json"), "utf8");
    assert.ok(stored.includes("helius-secret-key-123456"));

    const forbidden = await settingsPOST(
      postReq("/api/settings", { dex: { SOLANA_BOT_PRIVATE_KEY: secret } })
    );
    assert.equal(forbidden.status, 400);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, ".litrade.settings.json"), "utf8").includes(secret),
      false
    );
  });

  it("tests the wallet balance, draft provider keys in memory, and validates providers", async () => {
    try {
      const urls = stubFetch((url, init) => {
        const method = JSON.parse(String(init?.body ?? "{}")).method;
        return method === "getBalance"
          ? { jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: 1_500_000_000 } }
          : { jsonrpc: "2.0", id: 1, result: 123_456 };
      });

      const wallet = await readJson(await testDexPOST(postReq("/api/settings/test-dex", { provider: "wallet" })));
      assert.equal(wallet.body.ok, true);
      assert.equal(wallet.body.publicKey, keypair.publicKey.toBase58());
      assert.equal(wallet.body.balanceSol, 1.5);
      assert.equal(wallet.text.includes(secret), false);
      assert.equal(wallet.text.includes("helius-secret-key-123456"), false);

      const settingsBefore = fs.readFileSync(path.join(tmpDir, ".litrade.settings.json"), "utf8");
      const draft = await readJson(
        await testDexPOST(
          postReq("/api/settings/test-dex", { provider: "helius", dex: { heliusApiKey: "draft-helius-key" } })
        )
      );
      assert.equal(draft.body.ok, true, draft.body.error);
      assert.ok(urls.some((u) => u.includes("api-key=draft-helius-key")));
      assert.equal(
        fs.readFileSync(path.join(tmpDir, ".litrade.settings.json"), "utf8"),
        settingsBefore
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(
      (await testDexPOST(postReq("/api/settings/test-dex", { provider: "bogus" }))).status,
      400
    );
    assert.equal(
      (await testDexPOST(postReq("/api/settings/test-dex", { provider: "webhook" }))).status,
      400
    );
  });

  it("applies config-only actions directly to SQLite and refuses trading actions with 503", async () => {
    const clamped = await readJson(
      await controlPOST(
        postReq("/api/dex/control", {
          action: "update_config",
          patch: { risk: { maxConcurrentPositions: 99 } },
        })
      )
    );
    assert.equal(clamped.body.ok, true);
    assert.equal(clamped.body.workerOnline, false);
    assert.ok(clamped.body.clampedFields.includes("risk.maxConcurrentPositions"));
    assert.equal(clamped.body.snapshot.config.risk.maxConcurrentPositions, 10);
    const db = new DexDatabase(path.join(tmpDir, ".litrade.dex.db"), { readonly: true });
    try {
      assert.equal(db.getConfig().risk.maxConcurrentPositions, 10);
    } finally {
      db.close();
    }

    const badPatch = await controlPOST(
      postReq("/api/dex/control", { action: "update_config", patch: { mode: "live" } })
    );
    assert.equal(badPatch.status, 400);

    const approve = await readJson(
      await controlPOST(postReq("/api/dex/control", { action: "approve_buy", approvalId: "x" }))
    );
    assert.equal(approve.body.ok, false);
    assert.match(approve.body.error, /belum aktif/);
    assert.equal(
      (await controlPOST(postReq("/api/dex/control", { action: "start" }))).status,
      503
    );

    const dismiss = await learningPOST(
      postReq("/api/dex/learning", { action: "dismiss_proposal", proposalId: "missing" })
    );
    assert.equal(dismiss.status, 409);
    const toggle = await learningPOST(
      postReq("/api/dex/learning", { action: "toggle_lesson", lessonId: "x" })
    );
    assert.equal(toggle.status, 400);
  });
});

describe("DEX API routes — worker online bridge", () => {
  it("forwards status, control, and stream to the worker; never writes offline while a worker holds the lock", async () => {
    const token = "f".repeat(64);
    const engine = new DexBotEngine({
      env: { SOLANA_BOT_PRIVATE_KEY: secret },
      disableBackgroundTimers: true,
      clients: {
        fetchDexScreenerLatestSolanaMints: async () => [],
        fetchDexScreenerPairsBatch: async () => new Map(),
        getWalletSolBalance: async () => 3,
        fetchSolUsdPrice: async () => 150,
        reconcileLivePositionsOnChain: async () => [],
      } as unknown as Partial<DexEngineClients>,
    });
    await engine.boot();
    const server = createDexWorkerServer({ engine, token, heartbeatMs: 60_000 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const lockPath = path.join(tmpDir, ".litrade.dex-worker.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port, token }));

    try {
      const status = await readJson(await statusGET());
      assert.equal(status.body.workerOnline, true);
      assert.equal(status.body.snapshot.workerOnline, true);
      assert.equal(status.body.walletStatus.balanceSol, 3);
      assert.equal(status.text.includes(secret), false);
      assert.equal(status.text.includes(token), false);

      const noAck = await readJson(
        await controlPOST(postReq("/api/dex/control", { action: "set_mode", mode: "live" }))
      );
      assert.equal(noAck.body.workerOnline, true);
      assert.equal(noAck.body.ok, false);
      assert.equal(engine.db.getConfig().mode, "paper");

      const started = await readJson(await controlPOST(postReq("/api/dex/control", { action: "start" })));
      assert.equal(started.body.ok, true);
      assert.equal(started.body.snapshot.scannerRunning, true);
      engine.stopScanner();

      const stream = await streamGET(new Request("http://localhost:3000/api/dex/stream"));
      const reader = stream.body!.getReader();
      let buf = "";
      while (!buf.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      await reader.cancel();
      const first = JSON.parse(buf.slice("data: ".length, buf.indexOf("\n\n")));
      assert.equal(first.type, "snapshot");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }

    // Lock still held by a live PID but the worker does not answer: no offline write.
    const stalled = await controlPOST(
      postReq("/api/dex/control", { action: "update_config", patch: { risk: { maxConcurrentPositions: 2 } } })
    );
    assert.equal(stalled.status, 503);
    assert.notEqual(engine.db.getConfig().risk.maxConcurrentPositions, 2);
    fs.rmSync(lockPath, { force: true });
    await engine.shutdown();
  });
});
