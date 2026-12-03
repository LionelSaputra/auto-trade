# Solana DEX Trading Bot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Dual-Mode (SOL Paper default + opt-in Solana Live) 5-stage DEX trading bot subsystem to LiTrade with a dedicated Node/`tsx` background worker, built-in `node:sqlite` persistence, fail-closed anti-honeypot checks, optional LLM second-opinion gate, guided self-learning with 1-click rollback, 24/7 Jupiter Sell-Quote TP/SL monitoring, and a 4th `DEX Bot` UI tab.

**Architecture:** All pure DEX logic, rate-limited API clients (DexScreener v1, Helius RPC/WS, Mobula v2, Jupiter Swap v1), and `node:sqlite` data access live under `src/lib/dex/`. A standalone single-instance worker (`src/dex-worker/index.ts`) runs on `127.0.0.1:3099` with per-session token auth (`.litrade.dex-worker.lock`), while Next.js `/api/dex/*` routes enforce same-origin checks (`src/lib/requestGuard.ts`) and proxy HTTP/SSE requests (falling back to read-only SQLite inspection when the worker is offline).

**Tech Stack:** Next.js 15 (App Router), React 19, TypeScript 5.8 (`strict: true`), Tailwind CSS v4, Node.js `v26.13.0` (`node:sqlite`, `node:http`, native `fetch` & `WebSocket`), `tsx`, `@solana/web3.js` v1.x, `bs58`, `node:test`.

**Spec:** [docs/superpowers/specs/2026-12-03-solana-dex-trading-bot-design.md](../specs/2026-12-03-solana-dex-trading-bot-design.md)

## Global Constraints

- Platform: Local Windows workstation running Node.js `v26.13.0` (`node:sqlite`, `fetch`, `WebSocket` built-in); do not add SQLite, HTTP server, WebSocket, or process-runner npm dependencies. Because this environment uses a Windows system root CA, run `npm install` with `NODE_OPTIONS=--use-system-ca` and pass `--use-system-ca` to Node commands that make outbound HTTPS calls (`dex:worker`, `dev:dex`, `start:dex`).
- Minimal new dependencies: ONLY `@solana/web3.js` (v1.x) and `bs58`.
- Loopback security: Bind worker IPC strictly to `127.0.0.1` (`LITRADE_DEX_WORKER_PORT`, default `3099`), authenticated via 32-byte random token in `.litrade.dex-worker.lock` (`0600`); all Next.js `/api/dex/*` POST routes must validate via `parseSameOriginJson` (`src/lib/requestGuard.ts`).
- Secret isolation: Helius, Mobula, Jupiter, Telegram, and Discord credentials live in `.litrade.settings.json` (`0600`, masked on GET); `SOLANA_BOT_PRIVATE_KEY` is read ONLY from `process.env` (`.env.local`) by the worker and is never accepted, persisted to JSON, logged, or returned by any HTTP API.
- Git hygiene: `.litrade.dex.db`, `.litrade.dex.db-wal`, `.litrade.dex.db-shm`, and `.litrade.dex-worker.lock` must be listed in `.gitignore`.
- Free Tier funnel: Call Helius, Mobula, Jupiter, and LLM ONLY after DexScreener pre-filter passes; Helius WS defaults OFF; Core Safety (Helius mint/freeze/Token-2022 + Top-10 holders + Jupiter Buy→Sell round-trip) is strictly fail-closed in BOTH Paper and Live modes.
- Mode isolation & restart safety: Paper (strictly SOL-denominated, `10 SOL` start / `0.5 SOL` trade) and Live (`0.05 SOL` trade, `0.03 SOL` reserve, net wallet SOL delta PnL) have completely isolated slots, Kill-Switch, loss streaks, and cooldowns; worker ALWAYS boots with Scanner STOPPED and `liveAutoBuy = false` while `PositionMonitor` immediately starts protecting open positions in both modes; `Stop` halts new entries only.
- Atomic token amounts: Represent raw SPL token quantities (`initialTokenAmount`, `remainingTokenAmount`, quote lamports) as decimal integer strings parsed with `BigInt` — never floating-point numbers.
- Language & UI theme: Indonesian UI copy matching LiTrade's *Banknote Intaglio* palette (`#f6f3eb`, `#12231e`, `#b45309`, `#157347`, `#b91c1c`), zero regressions to existing tabs or `tests/core.test.ts`.

## Review Focus

1. **Stale vs live worker lockfile on Windows after crash:** A dead PID in `.litrade.dex-worker.lock` must be detected and cleaned up so the worker restarts smoothly, whereas a live PID must block a duplicate worker launch (tested in Task 8).
2. **Token-2022 malicious extensions & high transfer fees:** Mints with `mintAuthority === null` and `freezeAuthority === null` but `permanentDelegate`, `nonTransferable`, `transferHook`, or `transferFeeConfig > 3%` must still be HARD REJECTED in both Paper and Live modes (tested in Task 4).
3. **Partial TP `BigInt` slicing & parked `UNSELLABLE` risk accounting:** Splitting a position 50% at TP1 must leave exact `BigInt` remainder without rounding drift, move SL to Breakeven, and any parked `UNSELLABLE`/`EXIT_FAILED` position must count as `-100%` unrealized loss in its mode's Daily Kill-Switch while still occupying 1 slot until manual Write-Off (tested in Task 5).
4. **Live Semi-Auto Approve race, TTL expiry & >8% price drift:** Concurrent double-clicks on Approve must execute at most once (atomic `PENDING -> APPROVING` lock), expired approvals (>90s) must fail cleanly, and fresh quotes drifting `> 8%` from approval quote must abort before signing (tested in Task 8).
5. **Cross-origin CSRF & private key non-leakage:** Cross-origin `POST /api/dex/control` must return HTTP `403`, and `SOLANA_BOT_PRIVATE_KEY` set in env must never appear in `/api/settings`, `/api/settings/test-dex`, or `/api/dex/status` responses (tested in Task 1 and Task 9).

---

## File Structure

- **Config & Declarations:** `.gitignore`, `.env.example`, `package.json`, `src/types/node-sqlite.d.ts`
- **Shared Types, Presets & Settings:** `src/lib/dex/types.ts`, `src/lib/dex/presets.ts`, `src/lib/types.ts`, `src/lib/aiSettings.ts`
- **Persistence:** `src/lib/dex/db.ts`
- **Rate Limiting & API Clients:** `src/lib/dex/rateLimit.ts`, `src/lib/dex/clients.ts`
- **Pipeline Gates & Risk Logic:** `src/lib/dex/filter.ts`, `src/lib/dex/safety.ts`, `src/lib/dex/llmGate.ts`, `src/lib/dex/riskAndExit.ts`
- **Solana Wallet & Reconciliation:** `src/lib/dex/solanaWallet.ts`
- **Self-Learning & Notifications:** `src/lib/dex/selfLearning.ts`, `src/lib/dex/notifier.ts`
- **Worker & Launcher:** `src/dex-worker/triggerManager.ts`, `src/dex-worker/engine.ts`, `src/dex-worker/index.ts`, `src/lib/dex/workerClient.ts`, `scripts/run-with-dex.mjs`
- **Next.js API Bridge:** `src/app/api/settings/test-dex/route.ts`, `src/app/api/dex/status/route.ts`, `src/app/api/dex/stream/route.ts`, `src/app/api/dex/control/route.ts`, `src/app/api/dex/learning/route.ts`
- **UI Components:** `src/components/SettingsModal.tsx`, `src/components/dex/DexBotPanel.tsx`, `src/components/dex/DexLiveFeedTab.tsx`, `src/components/dex/DexPositionsTab.tsx`, `src/components/dex/DexConfigTab.tsx`, `src/components/dex/DexLearningTab.tsx`, `src/app/page.tsx`
- **Test Suites:** `tests/dex-settings.test.ts`, `tests/dex-db.test.ts`, `tests/dex-clients.test.ts`, `tests/dex-pipeline-gates.test.ts`, `tests/dex-risk-exit.test.ts`, `tests/dex-solana-wallet.test.ts`, `tests/dex-learning-notifier.test.ts`, `tests/dex-worker.test.ts`, `tests/dex-api-routes.test.ts`

---

### Task 1: Dependencies, Ambient `node:sqlite` Types, DEX Types, Presets & Extended Local Settings

**Files:**
- Modify: `.gitignore`
- Modify: `.env.example`
- Modify: `package.json`
- Create: `src/types/node-sqlite.d.ts`
- Create: `src/lib/dex/types.ts`
- Create: `src/lib/dex/presets.ts`
- Modify: `src/lib/types.ts:309-335`
- Modify: `src/lib/aiSettings.ts:29-56,343-538`
- Test: `tests/dex-settings.test.ts`

**Interfaces:**
- Consumes: `validateBaseUrl`, `maskApiKey`, `SettingsValidationError`, `getSettingsFilePath` from `src/lib/aiSettings.ts`.
- Produces:
  - `src/lib/dex/types.ts`: `DexMode` (`"paper" | "live"`), `DexPresetId` (`"conservative" | "balanced" | "aggressive" | "custom"`), `DexFilterConfig`, `DexExitConfig`, `DexRiskConfig`, `DexLlmGateConfig`, `DexTriggerConfig`, `DexConfig`, `DexModeState`, `DexPairSnapshot`, `DexSafetyReport`, `DexLlmVerdict`, `DexScanStage`, `DexScanEvent`, `DexPendingApproval`, `DexPositionStatus` (`"OPEN" | "EXITING" | "EXIT_FAILED" | "UNSELLABLE"`), `DexPosition`, `DexClosedTrade`, `DexFilterVersion`, `DexLearningProposal`, `DexLessonMemory`, `DexSettingsPublic`, `DexSettingsUpdateInput`, `DexResolvedSettings`, `DexSseMessage`, `DexDashboardSnapshot`.
  - `src/lib/dex/presets.ts`: `DEX_FILTER_PRESETS`, `DEX_FILTER_HARD_BOUNDS`, `createDefaultDexConfig(): DexConfig`, `clampFilterConfig(partial: Partial<DexFilterConfig>, base: DexFilterConfig): { config: DexFilterConfig; clampedFields: string[] }`.
  - `src/lib/aiSettings.ts`: `getResolvedDexSettings(filePath?: string): DexResolvedSettings`, `getPublicDexSettings(filePath?: string): DexSettingsPublic`, `saveDexSettings(input: DexSettingsUpdateInput, filePath?: string): DexSettingsPublic`, `validateWebhookUrl(raw: string): string`.

- [ ] **Step 1: Install dependencies (`NODE_OPTIONS=--use-system-ca`) and update `.gitignore`, `.env.example`, `package.json`, and `src/types/node-sqlite.d.ts`**

Run (PowerShell): `$env:NODE_OPTIONS="--use-system-ca"; npm install; npm install @solana/web3.js@^1.98.0 bs58@^6.0.0`
- Append `.litrade.dex.db`, `.litrade.dex.db-wal`, `.litrade.dex.db-shm`, `.litrade.dex-worker.lock` to `.gitignore`.
- Document `SOLANA_BOT_PRIVATE_KEY=` (burner wallet only, never main wallet) and `LITRADE_DEX_WORKER_PORT=3099` in `.env.example`.
- Add npm scripts to `package.json`: `"dex:worker"`, `"dev:dex"`, `"start:dex"`, `"test:dex"` (explicit list of `tests/dex-*.test.ts` files), and update `"test"` to run both `tests/core.test.ts` and `tests/dex-*.test.ts`.
- Create `src/types/node-sqlite.d.ts` (if `node_modules/@types/node/sqlite.d.ts` is absent) declaring `module "node:sqlite"` (`DatabaseSync`, `StatementSync`, `SQLInputValue`).

- [ ] **Step 2: Write the failing tests in `tests/dex-settings.test.ts`**

```ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { getPublicDexSettings, getResolvedDexSettings, saveDexSettings, SettingsValidationError } from "../src/lib/aiSettings";
import { clampFilterConfig, createDefaultDexConfig, DEX_FILTER_PRESETS } from "../src/lib/dex/presets";

describe("DEX Presets & Settings", () => {
  it("provides conservative default preset with exact spec thresholds and 10 SOL paper start", () => {
    const cfg = createDefaultDexConfig();
    assert.equal(cfg.mode, "paper");
    assert.equal(cfg.liveAutoBuy, false);
    assert.equal(cfg.activePresetId, "conservative");
    assert.equal(cfg.paperInitialBalanceSol, 10);
    assert.equal(cfg.risk.paperTradeSizeSol, 0.5);
    assert.equal(cfg.risk.liveTradeSizeSol, 0.05);
    assert.equal(cfg.risk.liveGasReserveSol, 0.03);
    assert.equal(cfg.risk.maxConcurrentPositions, 3);
    assert.equal(cfg.trigger.heliusWsEnabled, false);
    assert.equal(DEX_FILTER_PRESETS.conservative.minLiquidityUsd, 50_000);
    assert.equal(DEX_FILTER_PRESETS.balanced.minLiquidityUsd, 25_000);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minLiquidityUsd, 12_000);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxRoundTripLossPct, 5);
  });

  it("clamps unsafe filter proposals within hard safety bounds", () => {
    const base = DEX_FILTER_PRESETS.conservative;
    const { config, clampedFields } = clampFilterConfig({ minLiquidityUsd: 500, maxTop10HolderPct: 95, maxRoundTripLossPct: 40 }, base);
    assert.equal(config.minLiquidityUsd, 5_000);
    assert.equal(config.maxTop10HolderPct, 60);
    assert.equal(config.maxRoundTripLossPct, 15);
    assert.ok(clampedFields.includes("minLiquidityUsd"));
  });

  it("saves masked DEX keys in .litrade.settings.json, blocks SSRF webhook URLs, and never exposes SOLANA_BOT_PRIVATE_KEY", () => {
    const tmpFile = path.join(os.tmpdir(), `litrade-dex-test-${Date.now()}.json`);
    const prevKey = process.env.SOLANA_BOT_PRIVATE_KEY;
    process.env.SOLANA_BOT_PRIVATE_KEY = "FAKE_SECRET_DO_NOT_LEAK";
    try {
      const pub = saveDexSettings({ heliusApiKey: "helius_1234567890abcdef", jupiterApiKey: "jup_1234567890abcdef", mobulaApiKey: "mob_1234567890abcdef", discordWebhookUrl: "https://discord.com/api/webhooks/1/abc" }, tmpFile);
      assert.equal(pub.hasHeliusApiKey, true);
      assert.ok(pub.heliusApiKeyMasked.includes("••••"));
      assert.equal(JSON.stringify(pub).includes("FAKE_SECRET_DO_NOT_LEAK"), false);
      assert.equal(fs.readFileSync(tmpFile, "utf8").includes("FAKE_SECRET_DO_NOT_LEAK"), false);
      assert.equal(getResolvedDexSettings(tmpFile).heliusRpcUrl, "https://mainnet.helius-rpc.com/?api-key=helius_1234567890abcdef");
      assert.throws(() => saveDexSettings({ discordWebhookUrl: "http://169.254.169.254/latest" }, tmpFile), SettingsValidationError);
      assert.equal(getPublicDexSettings(tmpFile).hasDiscordWebhook, true);
    } finally {
      if (prevKey === undefined) delete process.env.SOLANA_BOT_PRIVATE_KEY;
      else process.env.SOLANA_BOT_PRIVATE_KEY = prevKey;
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx tsx --test tests/dex-settings.test.ts`
Expected: FAIL with module/export not found.

- [ ] **Step 4: Implement `src/lib/dex/types.ts`, `src/lib/dex/presets.ts`, and extend `src/lib/types.ts` & `src/lib/aiSettings.ts`**

- Define all interfaces listed in `Interfaces -> Produces` in `src/lib/dex/types.ts`.
- Define the exact preset table from Spec Section 6 in `src/lib/dex/presets.ts` (`Konservatif`, `Seimbang`, `Agresif`), hard bounds (`minLiquidityUsd >= 5000`, `maxTop10HolderPct <= 60`, `maxDevHolderPct <= 25`, `maxBundlerHolderPct <= 35`, `maxTransferFeePct <= 5`, `maxRoundTripLossPct <= 15`), and `createDefaultDexConfig()` (`exit`: `stopLossPct: -15`, `takeProfitPct: 35`, `partialTpEnabled: true`, `tp1Pct: 30`, `partialTpSellPct: 50`, `breakevenOffsetPct: 2`, `trailingStopEnabled: true`, `trailingStopPct: 15`, `timeStopEnabled: true`, `maxHoldMinutes: 180`, `buySlippageBps: 200`, `sellSlippageBps: 300`, `emergencySlippageBps: 500`, `maxPriorityFeeLamports: 500_000`; `llmGate`: `mode: "advisory"`, `timeoutMs: 8_000`, `blockOnCaution: false`, `failClosedPaper: false`; `trigger`: `dexScreenerPollSec: 8`, `mintDedupeMinutes: 15`, `heliusWsEnabled: false`, `heliusPrograms: ["raydium", "pumpswap", "meteora"]`).
- Extend `StoredAiSettings` in `src/lib/aiSettings.ts` with optional `dex` sub-object while preserving 100% backward compatibility with existing `saveAiSettings` / `getPublicAiSettings` (writing AI settings preserves `dex`, writing DEX settings preserves AI/marketData). Validate `heliusRpcUrl` and `discordWebhookUrl` against `isBlockedPrivateOrMetadataHost` (Discord webhook must use `https:` on public host; never accept private keys in `saveDexSettings`).

- [ ] **Step 5: Run tests and verify pass**

Run: `npx tsx --test tests/dex-settings.test.ts` and `npx tsx --test tests/core.test.ts`
Expected: PASS (all new and existing tests green).

- [ ] **Step 6: Commit**

```bash
git add .gitignore .env.example package.json package-lock.json src/types/node-sqlite.d.ts src/lib/dex/types.ts src/lib/dex/presets.ts src/lib/types.ts src/lib/aiSettings.ts tests/dex-settings.test.ts
git commit -m "feat(dex): add Solana deps, DEX types, presets, and local settings storage"
```

---

### Task 2: `node:sqlite` Persistence Layer (`DexDatabase`)

**Files:**
- Create: `src/lib/dex/db.ts`
- Test: `tests/dex-db.test.ts`

**Interfaces:**
- Consumes: `DexConfig`, `DexMode`, `DexModeState`, `DexScanEvent`, `DexPendingApproval`, `DexPosition`, `DexPositionStatus`, `DexClosedTrade`, `DexFilterVersion`, `DexLearningProposal`, `DexLessonMemory` from `src/lib/dex/types.ts`; `createDefaultDexConfig` from `src/lib/dex/presets.ts`.
- Produces:
  - `getDexDbPath(filePath?: string): string` (defaults to `path.join(process.cwd(), ".litrade.dex.db")`).
  - `class DexDatabase`:
    - `constructor(filePath?: string, options?: { readonly?: boolean })` — enables WAL mode & `busy_timeout = 5000` (when writable) and creates all 9 tables + indexes from Spec Section 8.
    - `close(): void`
    - `getConfig(): DexConfig`, `saveConfig(config: DexConfig): DexConfig`, `resetBootEphemeralFlags(): void` (sets `liveAutoBuy = 0` on boot).
    - `getModeState(mode: DexMode, todayKey: string): DexModeState`, `saveModeState(state: DexModeState): void`.
    - `saveFilterVersion(input: Omit<DexFilterVersion, "id" | "createdAt">): DexFilterVersion`, `listFilterVersions(limit?: number): DexFilterVersion[]`, `getFilterVersion(id: string): DexFilterVersion | null`.
    - `insertScanEvent(ev: Omit<DexScanEvent, "id" | "createdAt">): DexScanEvent`, `listScanEvents(limit?: number): DexScanEvent[]`, `pruneScanEvents(maxRows?: number, maxAgeDays?: number): number`.
    - `createPendingApproval(item: Omit<DexPendingApproval, "createdAt" | "resolvedAt">): DexPendingApproval`, `listPendingApprovals(status?: DexPendingApproval["status"]): DexPendingApproval[]`, `claimApprovalForExecution(id: string, nowIso: string): { ok: true; item: DexPendingApproval } | { ok: false; reason: "NOT_FOUND" | "ALREADY_RESOLVED" | "EXPIRED" }`, `resolvePendingApproval(id: string, status: DexPendingApproval["status"], note?: string): void`, `expireStaleApprovals(nowIso: string): number`.
    - `upsertPosition(pos: DexPosition): void`, `listPositions(filter?: { mode?: DexMode; statuses?: DexPositionStatus[] }): DexPosition[]`, `getPosition(id: string): DexPosition | null`, `deletePosition(id: string): void`.
    - `insertClosedTrade(trade: DexClosedTrade): void`, `listClosedTrades(filter?: { mode?: DexMode; limit?: number }): DexClosedTrade[]`, `getLastTradedAt(mode: DexMode, mint: string): string | null`.
    - `insertLearningProposal(p: DexLearningProposal): void`, `listLearningProposals(limit?: number): DexLearningProposal[]`, `updateLearningProposalStatus(id: string, status: DexLearningProposal["status"], appliedVersionId?: string | null): void`.
    - `listLessons(onlyEnabled?: boolean): DexLessonMemory[]`, `addLesson(ruleText: string, sourceProposalId?: string | null): DexLessonMemory`, `setLessonEnabled(id: string, enabled: boolean): void`, `deleteLesson(id: string): void`.

- [ ] **Step 1: Write failing tests in `tests/dex-db.test.ts`**

Test assertions:
- Bootstraps all 9 tables on a temp file in `os.tmpdir()` and returns `createDefaultDexConfig()`.
- `resetBootEphemeralFlags()` forces `liveAutoBuy = false` while keeping `mode` and presets intact.
- `getModeState("paper", "2026-12-03")` and `getModeState("live", "2026-12-03")` stay strictly isolated when paper kill-switch triggers.
- `claimApprovalForExecution()` succeeds once on a `PENDING` non-expired approval, then returns `{ ok: false, reason: "ALREADY_RESOLVED" }` on a second concurrent call, and `{ ok: false, reason: "EXPIRED" }` when `nowIso > expiresAt`.
- `pruneScanEvents(5, 14)` deletes oldest rows keeping the 5 newest.
- Opening a second `new DexDatabase(tmpDb, { readonly: true })` reads positions/trades cleanly without failing.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-db.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/lib/dex/db.ts`**

Use `DatabaseSync` from `"node:sqlite"`. Run `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;` on writable connections. Use a single atomic `UPDATE pending_approvals SET status = 'APPROVING' WHERE id = ? AND status = 'PENDING' AND expires_at > ?` inside `claimApprovalForExecution` so double-clicks cannot double-buy. Seed an initial `filter_versions` snapshot (`v1 — Preset Konservatif`) on first DB initialization.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-db.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dex/db.ts tests/dex-db.test.ts
git commit -m "feat(dex): add node:sqlite persistence layer and atomic approval claims"
```

---

### Task 3: Free-Tier Rate Limiter & External API Clients (DexScreener, Helius, Mobula, Jupiter)

**Files:**
- Create: `src/lib/dex/rateLimit.ts`
- Create: `src/lib/dex/clients.ts`
- Test: `tests/dex-clients.test.ts`

**Interfaces:**
- Consumes: `DexPairSnapshot`, `DexResolvedSettings` from `src/lib/dex/types.ts`.
- Produces:
  - `src/lib/dex/rateLimit.ts`: `class TokenBucketRateLimiter` (`constructor(maxPerWindow: number, windowMs: number)`, `acquire(signal?: AbortSignal): Promise<void>`), `class TtlCache<T>` (`constructor(maxEntries: number)`, `get(key: string): T | undefined`, `set(key: string, val: T, ttlMs: number): void`, `has(key: string): boolean`).
  - `src/lib/dex/clients.ts`:
    - `SOL_MINT = "So11111111111111111111111111111111111111112"`, `TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"`, `SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"`.
    - `fetchDexScreenerLatestSolanaMints(fetchImpl?: typeof fetch): Promise<Array<{ mint: string; source: "dexscreener_profile" | "dexscreener_boost"; hasSocials: boolean }>>` (polls `/token-profiles/latest/v1` and `/token-boosts/latest/v1`, filters `chainId === "solana"`).
    - `fetchDexScreenerPairsBatch(mints: string[], fetchImpl?: typeof fetch): Promise<Map<string, DexPairSnapshot>>` (chunks by 30 mints into `/tokens/v1/solana/{mints}`, selects highest-liquidity Solana pair per mint).
    - `fetchHeliusMintAndHolders(rpcUrl: string, mint: string, pairAddress?: string, fetchImpl?: typeof fetch): Promise<HeliusOnChainCheckResult>` (calls `getAccountInfo` `jsonParsed` + `getTokenSupply` + `getTokenLargestAccounts` + `getMultipleAccounts` to exclude LP vault owners where identifiable).
    - `fetchMobulaTokenSecurity(mint: string, apiKey: string, fetchImpl?: typeof fetch): Promise<MobulaSecurityResult>` (`GET https://api.mobula.io/api/2/token/details?blockchain=solana&address={mint}` with `Authorization` header; handles flat or nested `security` fields).
    - `fetchJupiterQuote(params: { inputMint: string; outputMint: string; amount: string; slippageBps: number; apiKey: string }, fetchImpl?: typeof fetch): Promise<JupiterQuoteResponse>` (`GET https://api.jup.ag/swap/v1/quote` with `x-api-key`).
    - `fetchJupiterSwapTx(params: { quoteResponse: JupiterQuoteResponse; userPublicKey: string; maxPriorityFeeLamports: number; apiKey: string }, fetchImpl?: typeof fetch): Promise<{ swapTransaction: string; lastValidBlockHeight: number }>` (`POST https://api.jup.ag/swap/v1/swap`).
    - `fetchSolUsdPrice(fetchImpl?: typeof fetch): Promise<number | null>` (cached 60s informational price from DexScreener SOL/USDC pair).
    - `testDexProviderConnection(provider: "dexscreener" | "helius" | "mobula" | "jupiter", settings: DexResolvedSettings, fetchImpl?: typeof fetch): Promise<{ ok: boolean; latencyMs: number; detail?: string; error?: string }>`.

- [ ] **Step 1: Write failing tests in `tests/dex-clients.test.ts`**

Test assertions (with injected mock `fetchImpl`, zero live network):
- `fetchDexScreenerPairsBatch` splits 35 mints into 2 batched requests (30 + 5) and picks the pair with higher `liquidity.usd` when a mint has 2 Solana pairs.
- `fetchHeliusMintAndHolders` parses both SPL (`mintAuthority: null`, `freezeAuthority: null`) and Token-2022 extensions (`transferFeeConfig.newerTransferFee.transferFeeBasisPoints = 500` → `5%`, `permanentDelegate`), excludes a largest account owned by the pair/AMM vault from `top10ExLpPct`, and surfaces RPC errors cleanly without swallowing them.
- `fetchMobulaTokenSecurity` extracts `devHoldingsPercentage`, `bundlersHoldingsPercentage`, `insidersHoldingsPercentage`, `isHoneypot`, and returns `{ available: false, reason }` on HTTP 429 / missing key.
- `fetchJupiterQuote` sends `x-api-key` header and parses `outAmount` & `priceImpactPct`; `TtlCache` expires entries after TTL and evicts oldest past `maxEntries`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-clients.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/lib/dex/rateLimit.ts` and `src/lib/dex/clients.ts`**

Use explicit `AbortController` timeouts (6s default per API call), exponential backoff on transient 429s only for non-critical reads (never hang forever), and safe numeric parsing (reject `NaN`/`Infinity`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-clients.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dex/rateLimit.ts src/lib/dex/clients.ts tests/dex-clients.test.ts
git commit -m "feat(dex): add rate limiter, TTL cache, and DexScreener/Helius/Mobula/Jupiter clients"
```

---

### Task 4: Pipeline Gates — Stage 2 Pre-Filter, Stage 3 Fail-Closed Safety Gate & Stage 4 LLM Gate

**Files:**
- Create: `src/lib/dex/filter.ts`
- Create: `src/lib/dex/safety.ts`
- Create: `src/lib/dex/llmGate.ts`
- Test: `tests/dex-pipeline-gates.test.ts`

**Interfaces:**
- Consumes: `DexFilterConfig`, `DexLlmGateConfig`, `DexMode`, `DexPairSnapshot`, `DexSafetyReport`, `DexLlmVerdict`, `DexLessonMemory` from `src/lib/dex/types.ts`; `HeliusOnChainCheckResult`, `MobulaSecurityResult`, `JupiterQuoteResponse` from `src/lib/dex/clients.ts`; `getResolvedAiSettings`, `resolveAnthropicMessagesUrl`, `resolveOpenAiChatUrl` from `src/lib/aiSettings.ts`.
- Produces:
  - `evaluatePreFilter(pair: DexPairSnapshot, filter: DexFilterConfig, nowMs?: number): { passed: boolean; failedRules: string[] }`
  - `evaluateSafetyGate(input: { mode: DexMode; filter: DexFilterConfig; strictMobulaInPaper: boolean; helius: HeliusOnChainCheckResult | null; heliusError?: string; buyQuote: JupiterQuoteResponse | null; sellQuote: JupiterQuoteResponse | null; buyInLamports: string; jupiterError?: string; mobula: MobulaSecurityResult | null }): DexSafetyReport`
  - `runDexLlmGate(input: { mode: DexMode; config: DexLlmGateConfig; pair: DexPairSnapshot; safety: DexSafetyReport; lessons: DexLessonMemory[]; settingsFilePath?: string; fetchImpl?: typeof fetch }): Promise<{ allowed: boolean; verdict: DexLlmVerdict | null; warning?: string; blockedReason?: string }>`

- [ ] **Step 1: Write failing tests in `tests/dex-pipeline-gates.test.ts`**

Test assertions (including Review Focus #2):
- `evaluatePreFilter`: passes a healthy Solana pair against `Konservatif` preset; rejects pairs violating `minLiquidityUsd`, `minVolume5mUsd`, `minTokenAgeMinutes`, `maxPriceChange5mPct`, `minBuyRatio5m`, or `minLiquidityToMcapRatioPct` with clear Indonesian reason strings.
- `evaluateSafetyGate` (Core Fail-Closed):
  - Rejects when `mintAuthority !== null` OR `freezeAuthority !== null`.
  - Rejects Token-2022 mint with `mintAuthority: null` & `freezeAuthority: null` when `permanentDelegate` is set, OR `nonTransferable: true`, OR `transferHook` is set, OR `transferFeePct: 10 > maxTransferFeePct (3)` (Review Focus #2).
  - Rejects in BOTH Paper and Live when `helius` is null/errored OR `sellQuote` is null/0 OR `roundTripLossPct > filter.maxRoundTripLossPct`.
  - Rejects when `mobula.isHoneypot === true` or `devHoldingsPct > filter.maxDevHolderPct` or `bundlersHoldingsPct > filter.maxBundlerHolderPct`.
  - When `mobula.available === false`: returns `passed: false` in `mode: "live"`, and `passed: true` with `"MOBULA_UNAVAILABLE"` warning in `mode: "paper"` when `strictMobulaInPaper: false` (and `passed: false` when `strictMobulaInPaper: true`).
- `runDexLlmGate`:
  - Injects enabled `lessons` into prompt, parses valid JSON `{ verdict, confidence, riskFlags, summaryId }`.
  - In `advisory` mode: returns `allowed: true` even if LLM returns `REJECT` or times out.
  - In `veto` mode: returns `allowed: false` on `REJECT`; on timeout/error returns `allowed: false` in `live` mode (fail-closed) and `allowed: true` with warning in `paper` mode when `failClosedPaper: false`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-pipeline-gates.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/lib/dex/filter.ts`, `src/lib/dex/safety.ts`, and `src/lib/dex/llmGate.ts`**

Compute Jupiter `roundTripLossPct` using `BigInt` (`Number(buyIn - sellOut) / Number(buyIn) * 100` safely). In `llmGate.ts`, support both Anthropic and OpenAI-compatible endpoints from `getResolvedAiSettings()`, strip `<think>` blocks before JSON extraction, enforce `config.timeoutMs` (default 8s), and ask for concise Bahasa Indonesia output.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-pipeline-gates.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dex/filter.ts src/lib/dex/safety.ts src/lib/dex/llmGate.ts tests/dex-pipeline-gates.test.ts
git commit -m "feat(dex): implement pre-filter, fail-closed safety gate, and optional LLM gate"
```

---

### Task 5: Per-Mode Risk Guardrails & 24/7 TP/SL Exit State Machine

**Files:**
- Create: `src/lib/dex/riskAndExit.ts`
- Test: `tests/dex-risk-exit.test.ts`

**Interfaces:**
- Consumes: `DexExitConfig`, `DexMode`, `DexModeState`, `DexPosition`, `DexRiskConfig`, `DexClosedTrade` from `src/lib/dex/types.ts`.
- Produces:
  - `getLocalDayKey(now?: Date): string` (`YYYY-MM-DD` in local timezone).
  - `computeModeDailyPnlSol(input: { mode: DexMode; dayKey: string; closedTradesToday: DexClosedTrade[]; openAndParkedPositions: DexPosition[] }): { realizedSol: number; unrealizedSol: number; totalDailyPnlSol: number }` (treats `UNSELLABLE` / `EXIT_FAILED` positions conservatively as `-entrySol` = `-100%` unrealized loss).
  - `evaluateKillSwitch(input: { mode: DexMode; state: DexModeState; risk: DexRiskConfig; totalDailyPnlSol: number }): { triggered: boolean; reason: string | null }` (Paper checks `totalDailyPnlSol / state.startOfDayEquitySol * 100 <= -risk.paperMaxDailyLossPct` or `consecutiveLosses >= risk.maxConsecutiveLosses`; Live checks `totalDailyPnlSol <= -risk.liveMaxDailyLossSol` or `consecutiveLosses >= risk.maxConsecutiveLosses`).
  - `evaluatePreEntryRisk(input: { mode: DexMode; mint: string; state: DexModeState; risk: DexRiskConfig; modePositions: DexPosition[]; lastTradedAtIso: string | null; availableSol: number; nowMs?: number }): { allowed: boolean; reason?: string }` (checks kill-switch, `modePositions.length < maxConcurrentPositions`, duplicate mint, cooldown, and available SOL >= tradeSize + `liveGasReserveSol` in Live / >= tradeSize in Paper).
  - `computeApprovalDriftPct(approvalOutAmount: string, freshOutAmount: string): number` (positive when token got more expensive, i.e., fewer tokens for same SOL).
  - `evaluatePositionExit(input: { position: DexPosition; currentValueSol: number; exitConfig: DexExitConfig; nowMs?: number }): { action: "HOLD" | "PARTIAL_TP1" | "SELL_ALL"; reason?: string; sellAmountRaw?: string; updatedPeakPnlPct: number; updatedLowestPnlPct: number; nextStopLossPct: number; nextTp1Hit: boolean; nextTrailingActive: boolean }`.

- [ ] **Step 1: Write failing tests in `tests/dex-risk-exit.test.ts`**

Test assertions (including Review Focus #3):
- `computeModeDailyPnlSol` counts a parked `UNSELLABLE` position (`entrySol: 0.05`) immediately as `-0.05 SOL` unrealized loss and `evaluateKillSwitch` trips Live Kill-Switch at `-0.15 SOL` even before manual Write-Off.
- `evaluatePreEntryRisk` counts `UNSELLABLE` / `EXIT_FAILED` positions toward `maxConcurrentPositions` (3), blocks Live entry if `availableSol - liveTradeSizeSol < 0.03`, and isolates Paper vs Live states completely.
- `evaluatePositionExit`:
  - Triggers `PARTIAL_TP1` at `+30%` on `remainingTokenAmount: "1000000001"` returning exact `BigInt` `sellAmountRaw: "500000000"`, `nextTp1Hit: true`, `nextStopLossPct: 2` (breakeven + fee offset), `nextTrailingActive: true`.
  - After TP1, updates `peakPnlPct` to `+60%` then triggers `SELL_ALL` (`Trailing Stop`) when PnL drops to `+44%` (drawdown `16% > 15%`), selling full remaining `"500000001"`.
  - Triggers `SELL_ALL` (`Hard Stop-Loss`) when PnL ≤ `-15%`.
  - Triggers `SELL_ALL` (`Time-Stop`) when held `>= 180` min without hitting TP1 and PnL stagnant.
- `computeApprovalDriftPct("1000000", "900000")` returns `10` (`> 8%` max drift).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-risk-exit.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/lib/dex/riskAndExit.ts`**

Use pure functions with `BigInt` arithmetic for `sellAmountRaw = (BigInt(remainingTokenAmount) * BigInt(Math.round(partialTpSellPct))) / 100n`. For remaining slices after TP1, evaluate PnL relative to the remaining position's proportional cost basis (`entrySol * remaining / initial`) so partial TP does not falsely look like a `-50%` loss!

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-risk-exit.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dex/riskAndExit.ts tests/dex-risk-exit.test.ts
git commit -m "feat(dex): implement per-mode risk guardrails and BigInt TP/SL exit engine"
```

---

### Task 6: Solana Burner Wallet, Net SOL PnL Accounting, ATA Rent Reclaimer & On-Chain Reconciler

**Files:**
- Create: `src/lib/dex/solanaWallet.ts`
- Test: `tests/dex-solana-wallet.test.ts`

**Interfaces:**
- Consumes: `DexPosition` from `src/lib/dex/types.ts`; `SOL_MINT`, `SPL_TOKEN_PROGRAM_ID`, `TOKEN_2022_PROGRAM_ID` from `src/lib/dex/clients.ts`; `@solana/web3.js`, `bs58`.
- Produces:
  - `loadBurnerKeypairFromEnv(env?: NodeJS.ProcessEnv): { configured: boolean; keypair: Keypair | null; publicKey: string | null; error?: string }` (accepts base58 secret key or JSON 64-byte array strictly from `SOLANA_BOT_PRIVATE_KEY`).
  - `signJupiterVersionedTransaction(base64Tx: string, keypair: Keypair): { signedBase64: string; signature: string }` (deserializes `VersionedTransaction`, signs, re-serializes, extracts base58 signature before broadcast so `pendingTxSig` can be persisted first).
  - `parseConfirmedSwapBalances(txResult: { meta?: { preBalances?: number[]; postBalances?: number[]; fee?: number; preTokenBalances?: Array<{ owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>; postTokenBalances?: Array<{ owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }> }; transaction?: { message?: { accountKeys?: Array<string | { pubkey: string }> } } }, walletPubkey: string, mint: string): { netSolDeltaSol: number; feeSol: number; tokenDeltaRaw: string; postTokenAmountRaw: string }`.
  - `buildCloseAtaInstruction(params: { ataAddress: string; ownerPubkey: string; tokenProgramId: string }): TransactionInstruction` (builds SPL Token / Token-2022 `CloseAccount` instruction index `9` with `[ata, destination=owner, authority=owner]` — zero extra `@solana/spl-token` dep needed!).
  - `canSafelyCloseAta(account: { mint: string; amountRaw: string; tokenProgramId: string; extensions?: string[] }): boolean` (returns `false` for `SOL_MINT`, non-zero balance, or non-closable Token-2022 extensions like `confidentialTransferAccount`/`nonTransferable`).
  - `reconcileLivePositionsOnChain(params: { positions: DexPosition[]; rpcUrl: string; walletPubkey: string; fetchImpl?: typeof fetch }): Promise<Array<{ positionId: string; action: "UNCHANGED" | "UPDATE_BALANCE" | "MARK_EXTERNALLY_CLOSED" | "RESUME_PENDING_TX"; onChainAmountRaw?: string; ataAddress?: string; note: string }>>`.

- [ ] **Step 1: Write failing tests in `tests/dex-solana-wallet.test.ts`**

Test assertions:
- `loadBurnerKeypairFromEnv` parses both bs58 and JSON-array secret keys from a freshly generated `Keypair.generate()`, returns `{ configured: false, keypair: null, publicKey: null }` when unset, and never throws uncaught errors on malformed keys.
- `parseConfirmedSwapBalances` computes exact net wallet SOL delta including priority + base fee (`(post - pre) / 1e9`) and exact `BigInt` token delta.
- `canSafelyCloseAta` returns `true` for zero-balance standard SPL ATA, `false` for `SOL_MINT` (WSOL), `false` for non-zero balance, and `false` for `confidentialTransferAccount`.
- `buildCloseAtaInstruction` encodes opcode byte `9` targeting the given `tokenProgramId` with exact 3 account metas (`ata` writable, `owner` writable, `owner` signer).
- `reconcileLivePositionsOnChain` marks a position `MARK_EXTERNALLY_CLOSED` when on-chain ATA balance is `0` and no `pendingTxSig` exists, and `UPDATE_BALANCE` when on-chain balance is lower than SQLite `remainingTokenAmount`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-solana-wallet.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/lib/dex/solanaWallet.ts`**

Use `@solana/web3.js` (`Keypair`, `PublicKey`, `Transaction`, `TransactionInstruction`, `VersionedTransaction`) and `bs58`. Never log secret key material in error messages.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-solana-wallet.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dex/solanaWallet.ts tests/dex-solana-wallet.test.ts
git commit -m "feat(dex): add Solana burner wallet signing, net PnL parser, ATA close, and reconciler"
```

---

### Task 7: Guided Self-Learning Engine & Telegram/Discord Notifier

**Files:**
- Create: `src/lib/dex/selfLearning.ts`
- Create: `src/lib/dex/notifier.ts`
- Test: `tests/dex-learning-notifier.test.ts`

**Interfaces:**
- Consumes: `DexDatabase` from `src/lib/dex/db.ts`; `clampFilterConfig` from `src/lib/dex/presets.ts`; `getResolvedAiSettings`, `validateWebhookUrl` from `src/lib/aiSettings.ts`; `DexClosedTrade`, `DexConfig`, `DexLearningProposal`, `DexResolvedSettings` from `src/lib/dex/types.ts`.
- Produces:
  - `computeDeterministicLearningStats(trades: DexClosedTrade[]): LearningStatsReport` (groups by `positionId` so partial TP + remainder count as 1 logical trade for win-rate/expectancy; buckets by `exitReason`, liquidity, token age, buy-ratio, top-10 holder %, and LLM verdict).
  - `generateLearningProposal(input: { db: DexDatabase; modeFilter: "paper" | "live" | "all"; settingsFilePath?: string; fetchImpl?: typeof fetch }): Promise<{ ok: true; proposal: DexLearningProposal; smallSampleWarning: boolean } | { ok: false; error: string }>` (enforces minimum `10` logical closed trades, warns if `< 20`, clamps every proposed filter change via `clampFilterConfig`, strips any attempt to alter Core Safety booleans, persists `PENDING` proposal).
  - `applyLearningProposal(db: DexDatabase, proposalId: string): { ok: true; config: DexConfig; versionId: string } | { ok: false; error: string }` (snapshots current config to `filter_versions` before applying, adds up to 3 lessons capping active lessons at 10).
  - `rollbackFilterVersion(db: DexDatabase, versionId: string): { ok: true; config: DexConfig } | { ok: false; error: string }`.
  - `sendDexNotification(settings: DexResolvedSettings, event: { kind: "APPROVAL_NEEDED" | "ORDER_EXECUTED" | "KILL_SWITCH" | "UNSELLABLE" | "TEST"; title: string; lines: string[] }, fetchImpl?: typeof fetch): Promise<{ telegramOk?: boolean; discordOk?: boolean; error?: string }>`.

- [ ] **Step 1: Write failing tests in `tests/dex-learning-notifier.test.ts`**

Test assertions:
- `generateLearningProposal` rejects when `< 10` closed trades exist (`"Minimal 10 trade tertutup"`).
- With 12 mocked trades (including partial TP slices sharing a `positionId`), `computeDeterministicLearningStats` aggregates slices by `positionId` cleanly, sets `smallSampleWarning: true` (`12 < 20`), clamps a malicious/extreme LLM proposal (`minLiquidityUsd: 100` → `5000`), and `applyLearningProposal` + `rollbackFilterVersion` cleanly restore the exact previous filter snapshot.
- `sendDexNotification` fires both Telegram (`api.telegram.org/bot.../sendMessage`) and Discord webhook payloads with 5s timeout, rejects private-IP Discord URLs, and never throws on network error.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-learning-notifier.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/lib/dex/selfLearning.ts` and `src/lib/dex/notifier.ts`**

Keep Core Safety flags completely absent from `proposedFilterDiffJson` schema so the LLM can never disable mint/freeze/Token-2022/Jupiter round-trip checks. Cap active `lesson_memory` entries at 10 (oldest enabled pruned or user-managed).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-learning-notifier.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dex/selfLearning.ts src/lib/dex/notifier.ts tests/dex-learning-notifier.test.ts
git commit -m "feat(dex): add guided LLM self-learning engine with rollback and webhook notifier"
```

---

### Task 8: Dedicated Background Worker, Hybrid TriggerManager, IPC Server & Launcher

**Files:**
- Create: `src/dex-worker/triggerManager.ts`
- Create: `src/dex-worker/engine.ts`
- Create: `src/dex-worker/index.ts`
- Create: `src/lib/dex/workerClient.ts`
- Create: `scripts/run-with-dex.mjs`
- Test: `tests/dex-worker.test.ts`

**Interfaces:**
- Consumes: `DexDatabase` (Task 2), API clients & rate limiters (Task 3), `evaluatePreFilter`/`evaluateSafetyGate`/`runDexLlmGate` (Task 4), `riskAndExit` (Task 5), `solanaWallet` (Task 6), `selfLearning` & `notifier` (Task 7), `getResolvedDexSettings` (Task 1).
- Produces:
  - `TriggerManager` (`start()`, `stop()`, `updateConfig(cfg)`, emits normalized candidate mint batches from DexScreener staggered polling + optional Helius WS `logsSubscribe` for Raydium AMM V4 `675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8`, PumpSwap `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`, Meteora DLMM `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`).
  - `DexBotEngine`:
    - `boot(): Promise<void>` (resets `liveAutoBuy = false`, keeps `scannerRunning = false`, runs Live on-chain reconciliation, immediately starts 5s `PositionMonitor` across Paper & Live positions).
    - `startScanner(): void`, `stopScanner(): void` (halts scanner only; `PositionMonitor` stays running!).
    - `processCandidatePair(pair: DexPairSnapshot, source: DexScanEvent["source"]): Promise<void>`
    - `approvePendingBuy(approvalId: string): Promise<{ ok: boolean; positionId?: string; error?: string }>` (atomic claim, fresh Jupiter quote, 8% drift check, Live sign + simulate + send + confirm + parse net delta).
    - `rejectPendingBuy(approvalId: string): void`, `panicSellPosition(positionId: string): Promise<{ ok: boolean; error?: string }>`, `retryFailedSell(positionId: string): Promise<{ ok: boolean; error?: string }>`, `writeOffRugPosition(positionId: string): { ok: boolean; error?: string }`, `reclaimEmptyAtas(): Promise<{ ok: boolean; closedCount: number; reclaimedSol: number; error?: string }>`, `getSnapshot(): DexDashboardSnapshot`, `subscribeSse(listener: (msg: DexSseMessage) => void): () => void`.
  - Lockfile & IPC helpers: `acquireWorkerLock(lockPath: string, port: number): { token: string; release: () => void }` (replaces stale dead-PID lockfiles, throws if PID is alive), `readWorkerLock(lockPath?: string): { pid: number; port: number; token: string } | null`, `callDexWorker<T>(path: string, init?: { method?: string; body?: unknown }): Promise<{ online: true; status: number; data: T } | { online: false; error: string }>`.
  - `scripts/run-with-dex.mjs`: spawns `dex:worker` + `next dev|start`, forwards `SIGINT`/`SIGTERM` cleanly to both child processes.

- [ ] **Step 1: Write failing tests in `tests/dex-worker.test.ts`**

Test assertions (including Review Focus #1 & #4):
- Lockfile test (Review Focus #1): writing a lockfile with dead PID `999999` is cleanly overwritten by `acquireWorkerLock`; calling `acquireWorkerLock` a second time with current live `process.pid` throws `"Worker DEX sudah berjalan"`.
- Boot & Stop safety: `engine.boot()` forces `scannerRunning === false` and `config.liveAutoBuy === false` even if DB had `liveAutoBuy: true`, while `positionMonitorActive === true`; `engine.stopScanner()` stops scanner while keeping `positionMonitorActive === true`.
- Paper Full-Auto end-to-end (mocked clients): candidate passing Stage 2 + Stage 3 + Stage 4 automatically opens a `0.5 SOL` Paper position, deducts `paperBalanceSol`, then a mocked 5s monitor tick at `+32%` triggers Partial TP1 (50% sold, SL moved to `+2%`, `trailingActive: true`).
- Live Semi-Auto approval race, TTL & drift test (Review Focus #4): candidate creates `PENDING` approval; two concurrent `approvePendingBuy(id)` calls execute at most once; approving an expired record returns `error`; approving when fresh quote drifted `+10% > 8%` aborts with drift error without sending any tx.
- Live failed exit after 3 retries transitions position to `UNSELLABLE`, skips subsequent automatic monitor ticks, and `writeOffRugPosition` records `-100%` closed trade & frees the slot.
- Worker HTTP IPC rejects requests missing or with wrong `x-litrade-worker-token` with `401`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-worker.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/dex-worker/triggerManager.ts`, `src/dex-worker/engine.ts`, `src/dex-worker/index.ts`, `src/lib/dex/workerClient.ts`, and `scripts/run-with-dex.mjs`**

Ensure `DexBotEngine` accepts injectable `clients` / `fetchImpl` for deterministic testing. On Live 100% exit confirmation, automatically attempt `closeAccount` on the empty SPL/Token-2022 ATA (when `canSafelyCloseAta` is true) and record `rentRecoveredSol` & `ataClosed = 1` on `closed_trades`. On Live `sendTransaction`, persist `pendingTxSig` to SQLite (`status = 'EXITING'`) *before* calling `sendTransaction`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-worker.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/dex-worker/triggerManager.ts src/dex-worker/engine.ts src/dex-worker/index.ts src/lib/dex/workerClient.ts scripts/run-with-dex.mjs tests/dex-worker.test.ts
git commit -m "feat(dex): implement background worker, hybrid triggers, IPC server, and launcher"
```

---

### Task 9: Next.js API Bridge Routes & DEX Settings Connection Tester

**Files:**
- Create: `src/app/api/settings/test-dex/route.ts`
- Create: `src/app/api/dex/status/route.ts`
- Create: `src/app/api/dex/stream/route.ts`
- Create: `src/app/api/dex/control/route.ts`
- Create: `src/app/api/dex/learning/route.ts`
- Modify: `src/app/api/settings/route.ts` (include `dex` public settings on GET and accept optional `dex` patch on POST)
- Test: `tests/dex-api-routes.test.ts`

**Interfaces:**
- Consumes: `parseSameOriginJson` (`src/lib/requestGuard.ts`), `getPublicDexSettings`, `saveDexSettings`, `getResolvedDexSettings` (`src/lib/aiSettings.ts`), `testDexProviderConnection` (`src/lib/dex/clients.ts`), `sendDexNotification` (`src/lib/dex/notifier.ts`), `loadBurnerKeypairFromEnv` (`src/lib/dex/solanaWallet.ts`), `callDexWorker`, `readWorkerLock` (`src/lib/dex/workerClient.ts`), `DexDatabase` (`src/lib/dex/db.ts`).
- Produces:
  - `GET /api/dex/status`: returns `{ workerOnline, snapshot, walletStatus: { configured, publicKey, balanceSol } }`; when worker is offline, opens `DexDatabase` read-only to return stored config, positions, closed trades, learning proposals, lessons, and filter versions.
  - `GET /api/dex/stream`: pipes `text/event-stream` SSE from worker IPC (or sends single `worker_offline` SSE event + closes cleanly if offline).
  - `POST /api/dex/control`: `parseSameOriginJson` guarded; dispatches `start`, `stop`, `set_mode`, `set_live_auto_buy`, `update_config`, `apply_preset`, `reset_kill_switch`, `reset_paper_wallet`, `approve_buy`, `reject_buy`, `panic_sell`, `retry_sell`, `write_off_rug`, `reclaim_rent` (allowing `update_config`/`apply_preset`/`reset_paper_wallet` directly on SQLite even while worker is offline; requiring worker online for live runtime commands).
  - `POST /api/dex/learning`: `parseSameOriginJson` guarded; dispatches `run_analysis`, `apply_proposal`, `dismiss_proposal`, `rollback_version`, `toggle_lesson`, `delete_lesson`.
  - `POST /api/settings/test-dex`: `parseSameOriginJson` guarded; tests `dexscreener | helius | mobula | jupiter | webhook` or returns read-only `wallet` status (`configured`, `publicKey`, never private key!).

- [ ] **Step 1: Write failing tests in `tests/dex-api-routes.test.ts`**

Test assertions (including Review Focus #5):
- `POST /api/dex/control` with cross-origin `Origin: https://evil.example` returns HTTP `403`.
- `GET /api/dex/status` when no worker lock exists returns `200` with `workerOnline: false` and valid read-only snapshot, and never includes `SOLANA_BOT_PRIVATE_KEY` even when set in `process.env`.
- `POST /api/settings/test-dex` with `{ provider: "wallet" }` returns `{ configured: true, publicKey: "..." }` and zero occurrence of the secret key string.
- `GET /api/settings` includes `dex` public masked settings without breaking existing `AiSettingsPublic` fields.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/dex-api-routes.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement all 5 new API routes and update `src/app/api/settings/route.ts`**

Set `export const dynamic = "force-dynamic";` and `export const runtime = "nodejs";` on every DEX API route.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/dex-api-routes.test.ts` and `npx tsx --test tests/core.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/api/settings/route.ts src/app/api/settings/test-dex/route.ts src/app/api/dex/status/route.ts src/app/api/dex/stream/route.ts src/app/api/dex/control/route.ts src/app/api/dex/learning/route.ts tests/dex-api-routes.test.ts
git commit -m "feat(dex): add Next.js DEX API bridge routes and connection tester"
```

---

### Task 10: LiTrade UI Integration (`SettingsModal` DEX Tab + 4th Header Tab `DEX Bot`) & Final Verification

**Files:**
- Modify: `src/components/SettingsModal.tsx` (add 3rd tab `Solana / DEX API`)
- Create: `src/components/dex/DexBotPanel.tsx`
- Create: `src/components/dex/DexLiveFeedTab.tsx`
- Create: `src/components/dex/DexPositionsTab.tsx`
- Create: `src/components/dex/DexConfigTab.tsx`
- Create: `src/components/dex/DexLearningTab.tsx`
- Modify: `src/app/page.tsx:71,846-900,1300-1340` (add `"dex"` to `ActiveTab`, add 4th nav button `DEX Bot`, mount `DexBotPanel`)

**Interfaces:**
- Consumes: `/api/dex/status`, `/api/dex/stream`, `/api/dex/control`, `/api/dex/learning`, `/api/settings`, `/api/settings/test-dex`, and types from `src/lib/dex/types.ts`.
- Produces: Complete 4-subtab `DEX Bot` workspace and 3rd `SettingsModal` tab (`Solana / DEX API`).

- [ ] **Step 1: Extend `src/components/SettingsModal.tsx` with `Solana / DEX API` tab**

Add 3rd tab button (`grid-cols-3` for `AI LLM`, `Data Pasar`, `Solana / DEX API`):
- DexScreener badge (*"Gratis · Tanpa API Key"*) + `Tes Koneksi`.
- Jupiter API Key (`portal.jup.ag` Free Tier link hint), Helius API Key (`helius.dev` Free 1M credits link hint + optional custom RPC URL), Mobula API Key (`mobula.io` link hint, marked opsional di Paper / wajib di Live) — each with show/hide, `Hapus Key`, and `Tes Koneksi`.
- Optional Notification section: Telegram Bot Token + Chat ID, Discord Webhook URL + `Tes Notifikasi`.
- Read-only **Burner Wallet Status (Live Mode)** box displaying only `configured`, `publicKey`, and `balanceSol`, with a clear red/amber beginner note explaining how to set `SOLANA_BOT_PRIVATE_KEY` in `.env.local` using a dedicated small-balance burner wallet (no private key input field in browser!).

- [ ] **Step 2: Build `src/components/dex/*` components**

Follow LiTrade's *Banknote Intaglio* visual classes (`sheet-ledger`, `#12231e`, `#f6f3eb`, `#b45309`, `#157347`, `#b91c1c`, `font-mono tabular-nums`):
- `DexBotPanel.tsx`: Top Status Strip (Worker `ONLINE`/`OFFLINE` badge, `Start`/`Stop` scanner button with tooltip explaining TP/SL stays active 24/7, `PAPER — Virtual` vs `LIVE — Uang Asli` switcher with confirmation dialog when entering Live, Live Burner public address + SOL balance, Daily PnL + Kill-Switch badge with Reset button, explicit post-entry rug pull disclaimer banner) + offline banner (`npm run dev:dex` / `npm run dex:worker`) + `EventSource("/api/dex/stream")` live updates + 4 sub-tabs.
- `DexLiveFeedTab.tsx`: Pinned **Antrean Approve (Semi-Auto Live)** cards with live countdown timer (`expiresAt`), Core Safety checklist badges, Mobula dev/bundler stats, LLM Bahasa Indonesia summary, `[Approve Beli]` & `[Tolak]` buttons; below it, filterable real-time pipeline event table (`Trigger → Filter → Safety → LLM → Eksekusi`) with expandable failure reasons.
- `DexPositionsTab.tsx`: Active Live-protection indicator badge when viewing Paper mode; open & parked `UNSELLABLE`/`EXIT_FAILED` positions table with Jupiter Sell Quote PnL (SOL + info USD), SL/TP1/Trailing progress bar, `[Panic Sell]`, `[Coba Jual Lagi]`, `[Tandai Rug -100%]`; Live `[Reclaim Rent (Tutup ATA Kosong)]` button & Paper `[Reset 10 SOL]` button; closed trades journal with net PnL, fees, `rentRecoveredSol`, MAE/MFE, and Paper/Live filter.
- `DexConfigTab.tsx`: Preset buttons (`Konservatif`, `Seimbang`, `Agresif`, `Custom`), editable numeric filter thresholds, Helius WS opt-in toggle (with Free Tier credit warning) + program checkboxes, Exit TP/SL/Partial TP/Breakeven/Trailing/Time-Stop controls, LLM Gate (`OFF`/`Advisory`/`Veto`) + fast timeout, Live Auto-Buy opt-in checkbox with risk acknowledgment, and Hard Risk Caps (`liveTradeSizeSol`, `paperTradeSizeSol`, `maxConcurrentPositions`, Daily Loss limits, `liveGasReserveSol`).
- `DexLearningTab.tsx`: Performance summary & SQL metric bucket breakdown, `[Analisis & Usulkan Perbaikan]` button (disabled below 10 closed trades, small-sample warning below 20), pending proposal card with before/after diff table + `[Terapkan]` / `[Tolak]`, filter version history with 1-click `[Rollback]`, and `Lesson Memory` toggle/delete list.

- [ ] **Step 3: Wire Tab 4 (`DEX Bot`) into `src/app/page.tsx`**

Update `ActiveTab` to `"analyze" | "screener" | "portfolio" | "dex"`, add the 4th tab button (`Bot` icon from `lucide-react`, label `DEX Bot`), and render `<DexBotPanel onOpenSettings={() => setSettingsOpen(true)} />` when `activeTab === "dex"`.

- [ ] **Step 4: Run full verification suite**

Run:
1. `npm test` (must pass ALL tests in `tests/core.test.ts` AND all `tests/dex-*.test.ts`)
2. `npx tsc --noEmit` (must exit 0 with zero TypeScript errors)
3. `npm run build` (must succeed cleanly with Next.js production build)
4. Smoke-check worker boot + graceful shutdown: start `npm run dex:worker` briefly, confirm lockfile created, `GET /api/dex/status` logic / loopback health responds `200`, and `SIGTERM` removes lockfile cleanly.

- [ ] **Step 5: Commit**

```bash
git add src/components/SettingsModal.tsx src/components/dex src/app/page.tsx
git commit -m "feat(dex): integrate DEX Bot workspace tab and Solana API settings UI"
```

---

## Self-Review Notes (Completed)

- **Spec Coverage:** Every section of [2026-12-03-solana-dex-trading-bot-design.md](../specs/2026-12-03-solana-dex-trading-bot-design.md) is covered: Hybrid trigger (Task 3, 8), 3 presets + custom thresholds (Task 1, 4, 10), Core fail-closed safety + Token-2022 + Mobula Paper/Live policy (Task 3, 4), Optional LLM Gate Advisory/Veto (Task 4), Guided Self-Learning + clamping + rollback + Lesson Memory (Task 7, 10), Dedicated `tsx` worker + `node:sqlite` + boot STOPPED + `liveAutoBuy=0` + Stop scope + mode isolation (Task 2, 5, 8), SOL-denominated Paper 10 SOL / 0.5 SOL (Task 1, 5, 8), Live Semi-Auto 90s TTL / 8% drift + net wallet SOL delta PnL + auto/manual ATA rent close + on-chain startup/pre-exit reconciliation + `UNSELLABLE` -100% Kill-Switch & slot policy (Task 5, 6, 8), Telegram/Discord webhook (Task 7, 9), UI Tab 4 + SettingsModal Tab 3 (Task 9, 10).
- **Type Consistency:** All cross-task types (`DexConfig`, `DexModeState`, `DexPosition`, `DexClosedTrade`, `DexSafetyReport`, `DexLlmVerdict`, `DexPendingApproval`) originate from `src/lib/dex/types.ts` (Task 1).
- **Review Focus Pinned:** All 5 failure modes have explicit assertions in Tasks 1, 4, 5, 8, and 9.
