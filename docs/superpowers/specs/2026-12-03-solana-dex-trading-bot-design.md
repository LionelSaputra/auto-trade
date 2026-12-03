# LiTrade — Solana DEX Altcoin Trading Bot Design

**Date:** 2026-12-03
**Status:** Approved (2026-12-03)
**Scope Size:** Project (Multi-module full-stack addition to LiTrade)

---

## 1. Intent & Why

LiTrade currently provides quantitative analysis and browser-local paper trading (`localStorage`) for stocks (IDX/US), major crypto tickers (`BTC-USD`, `SOL-USD`), and commodities via Yahoo Finance. It has no on-chain DEX discovery, no anti-honeypot validation, no persistent background engine, and no real swap execution.

The user — a **beginner (*pemula*)** exploring Solana altcoin/memecoin DEX trading — wants to extend LiTrade with a safe, transparent, end-to-end **Solana DEX trading bot** following a 5-stage pipeline:

1. **Real-Time Discovery Trigger** (DexScreener new/updated/boosted tokens + optional Helius WebSocket pool launches)
2. **Token Scan & Custom Filter** (liquidity, volume, market cap/FDV, token age, buy/sell flow, on-chain holder metrics)
3. **Anti-Honeypot Safety Check** (deterministic on-chain & swap round-trip checks via Helius RPC, Jupiter, and Mobula.io)
4. **Optional LLM Second-Opinion Gate & Guided Self-Learning** (reusing LiTrade's existing LLM configuration for human-readable Indonesian risk commentary, optional vetoing, and closed-loop postmortem tuning)
5. **Execution & 24/7 TP/SL Monitoring** (Paper Trading by default; opt-in Live Solana swap execution via Jupiter with strict beginner guardrails)

Because the user is a beginner starting on **Free Tier APIs**, the entire architecture prioritizes:
- **Safety over speed:** Fail-closed on core anti-honeypot checks, Paper full-auto by default, Live mode Semi-Auto (manual approval) by default, hard capital & daily-loss caps, and private keys strictly isolated in `.env.local`.
- **Quota hygiene:** Funnel filtering (free DexScreener batching first → paid/credit-limited Helius, Mobula, Jupiter, and LLM only for pre-filtered survivors) so Free Tier credits last weeks instead of hours.
- **Transparency & learning:** Every rejection/approval reason, AI summary, and trade snapshot is logged in local SQLite (`node:sqlite`) so the user understands *why* the bot bought, skipped, or exited every token.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Add a dedicated **Solana DEX Bot** subsystem integrated into LiTrade as a 4th top-level tab (`DEX Bot`) plus a new `Solana / DEX API` tab in `SettingsModal`.
- Support **Dual-Mode execution**:
  - **Paper Mode (default):** Full-auto simulated entry & exit priced using real **Jupiter Swap v1 quotes** (capturing real slippage & route impact) against a strictly **SOL-denominated** virtual DEX wallet (default `10 SOL` starting balance, `0.5 SOL`/trade; USD shown purely as informational display).
  - **Live Mode (explicit opt-in):** Default **Semi-Auto** (candidates enter an approval queue with countdown TTL; user clicks *Approve Beli* in UI), switchable to **Full-Auto**, executing real Solana swaps via **Jupiter Swap v1** signed by a dedicated **Burner Hot Wallet** in `.env.local`, with automatic empty-ATA rent reclamation and on-chain balance reconciliation.
- Run scanning, approval queue expiration, and 24/7 TP/SL monitoring inside a **dedicated Node/`tsx` background worker process** (`Node v26.13.0`) backed by built-in **`node:sqlite`** so positions stay protected even when browser tabs close or Next.js reloads.
- Reuse LiTrade's existing LLM settings (`src/lib/aiSettings.ts`, `src/lib/aiNarrator.ts`) for an **optional LLM Gate** (Advisory or Veto mode) and **Guided Self-Learning** (1-click Apply & Rollback filter proposals + Lesson Memory).
- Deliver real-time UI updates via **SSE** and optional out-of-band alerts via **Telegram Bot API or Discord Webhook**.

### Non-Goals
- Multi-chain DEX execution (EVM/BSC/Base) — out of scope because Jupiter & Helius are Solana-native.
- Multi-user SaaS hosting, authentication, or cloud database deployment — LiTrade remains a single-user local/self-hosted app bound to `127.0.0.1`.
- Ultra-low-latency MEV/Jito block-0 sniping (competing in sub-100ms against institutional sandwich bots).
- Browser wallet (Phantom/Solflare) popup signing for live execution.
- Fully unsupervised AI self-modification of Live trading filters.
- Merging DEX SOL/USD positions into the existing browser-`localStorage` stock/crypto Paper Portfolio.

### Anti-Goals (Failure Modes to Explicitly Prevent)
- **Double-buy or dropped Stop-Loss** due to Next.js HMR reloads or closed browser tabs.
- **Private key exposure** through `.litrade.settings.json`, browser network responses, UI inputs, client bundles, logs, or git commits.
- **Free Tier quota exhaustion** within hours due to calling Helius/Mobula/LLM on every raw unvetted token.
- **False confidence from safety checks** — UI must clearly warn that post-entry rug pulls (e.g., distributed dev wallets dumping after entry) remain possible.
- **Silent bypass of safety gates** when Helius RPC or Jupiter API times out or returns errors.
- **Breaking existing LiTrade features** (`Analisis & Sinyal`, `Screener Peluang`, `Paper Portfolio & Jurnal`, `npm test`, `npm run build`).

---

## 3. Constraints & Environment

- **Platform & Runtime:** Local Windows workstation, **Node.js `v26.13.0`** (verified built-in `node:sqlite`, `fetch`, `WebSocket`), Next.js `15.3.0`, React `19.1.0`, TypeScript `5.8.0`, Tailwind CSS v4, `tsx` `4.19.0`.
- **Network / Security:** All local HTTP endpoints bound strictly to `127.0.0.1`. Next.js `/api/dex/*` mutation routes reuse `parseSameOriginJson` / `checkSameOriginJsonRequest` from `src/lib/requestGuard.ts`. Worker IPC server authenticates calls with a shared per-process/local bearer token or loopback-only secret so arbitrary local web pages cannot trigger live buys.
- **Secret Storage Boundary:**
  - Helius API key, Mobula API key, Jupiter API key, Telegram Bot Token / Chat ID, and Discord Webhook URL are stored in `.litrade.settings.json` (`chmod 0600`, atomic writes, masked in public GET responses, already gitignored).
  - **Solana Burner Wallet Private Key** (`SOLANA_BOT_PRIVATE_KEY`, base58 or JSON byte array) is **ONLY** read from `.env.local` / environment variables by the worker process — never accepted, saved, or returned by any web API or `.litrade.settings.json`.
  - SQLite database files (`.litrade.dex.db`, `.litrade.dex.db-wal`, `.litrade.dex.db-shm`) must be added to `.gitignore`.
- **Free Tier API Constraints:**
  - **DexScreener:** Free, no key. 60 req/min on `/token-profiles/latest/v1`, `/token-boosts/latest/v1`, `/token-boosts/top/v1`; 300 req/min on `/tokens/v1/solana/{mints}` (supports up to 30 comma-separated mints per request).
  - **Helius Free Tier:** ~1M credits/month, ~10 req/sec, supports JSON-RPC and WebSocket (`logsSubscribe`). Helius WS must default to **OFF** on fresh install and require explicit opt-in toggle.
  - **Mobula.io Free Tier:** Limited monthly credits (`https://api.mobula.io/api/2/token/details` with `Authorization` header; demo endpoint `https://demo-api.mobula.io/api/1` rate-limited). Only called *after* DexScreener pre-filter passes.
  - **Jupiter Swap API v1:** `https://api.jup.ag/swap/v1/quote` and `POST https://api.jup.ag/swap/v1/swap` using `x-api-key` header (free key via `portal.jup.ag`).
- **Minimal New Dependencies:** Only `@solana/web3.js` (v1.x, standard with Jupiter `VersionedTransaction` deserialization & signing) and `bs58` (if not re-exported cleanly). Zero external database packages (`node:sqlite` is built-in), zero external HTTP frameworks (`node:http` is built-in), zero external WebSocket packages (Node 26 `WebSocket` is built-in).

---

## 4. Architectural Approaches Considered

| Approach | Description | Trade-offs | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Dedicated `tsx` Worker + Atomic JSON State** | Standalone worker (`src/dex-worker/index.ts`) + loopback HTTP/SSE bridge + `.litrade.dex-state.json` (capped 500-event ring buffer). | Simplest persistence, zero SQL schema; however raw scan history must be truncated aggressively and multi-dimensional analytics for AI Self-Learning require in-memory scans. | Not chosen |
| **B. Dedicated `tsx` Worker + `node:sqlite` (Built-in Node 26)** | Standalone worker (`src/dex-worker/index.ts`) + loopback HTTP/SSE bridge + `.litrade.dex.db` (WAL mode via `node:sqlite`). | Zero external DB dependencies, crash-safe writes, retains rich scan/rejection/trade history for accurate SQL-backed AI Self-Learning aggregations, completely immune to Next.js HMR reloads. Slightly more upfront schema code. | **Selected by User** |
| **C. External Queue/DB Stack (Redis/BullMQ + PostgreSQL)** | Separate queue broker and relational database service. | Massive operational overhead for a single-user local Windows app on Free Tier APIs. | Rejected |

---

## 5. System Architecture (Approach B)

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Browser (Next.js UI — http://127.0.0.1:3000)                           │
│  ├── Tab 4: "DEX Bot" (Live Feed & Approve | Posisi & Jurnal |         │
│  │                     Filter & Risk | AI Self-Learning)               │
│  └── SettingsModal: Tab 3 "Solana / DEX API" (Keys + Test + Guides)    │
└──────────────┬────────────────────────────────────────┬─────────────────┘
               │ Same-Origin JSON (POST/GET)            │ EventSource (SSE)
┌──────────────▼────────────────────────────────────────▼─────────────────┐
│ Next.js App Router API Bridge (src/app/api/dex/*)                      │
│  - Reuses src/lib/requestGuard.ts (CSRF / same-origin protection)      │
│  - Proxies control/read/SSE requests to local Worker IPC               │
│  - Reads/tests DEX API keys via extended src/lib/aiSettings.ts         │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ HTTP + SSE on 127.0.0.1:3099
                                   │ (Header: x-litrade-worker-token)
┌──────────────────────────────────▼──────────────────────────────────────┐
│ Dedicated Background Worker (src/dex-worker/index.ts via `tsx`)        │
│  ├── TriggerManager (DexScreener Poll 5-10s + Optional Helius WS)      │
│  ├── PipelineProcessor (Dedupe -> Pre-Filter -> Enrich -> Safety ->    │
│  │                      Optional LLM Gate -> Paper/Live Entry)         │
│  ├── PositionMonitor (5s Jupiter Sell Quote loop -> TP1/BE/Trail/      │
│  │                    Hard SL/Time-Stop -> Kill-Switch check)          │
│  ├── SelfLearningEngine (SQL aggregates + LLM postmortem + snapshots)  │
│  ├── Notifier (SSE broadcast + Optional Telegram/Discord webhook)      │
│  └── Local State Store: `.litrade.dex.db` (node:sqlite, WAL mode)      │
│      + `.env.local` reader (SOLANA_BOT_PRIVATE_KEY — Live Mode only)   │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ HTTPS / WSS (Rate-limited & Cached)
      ┌────────────────────────────┼────────────────────────────┐
      ▼                            ▼                            ▼
 DexScreener v1          Helius RPC / WS & Mobula v2      Jupiter Swap v1
 (Free discovery)        (On-chain auth, holders, sec)   (Quote & Swap tx)
                                   │
                                   ▼
                     Existing LiTrade LLM Client
                     (Anthropic / OpenAI / Ollama)
```

### Process Lifecycle, Isolation & Restart Safety
- `npm run dex:worker` — Runs `node --use-system-ca --env-file-if-exists=.env.local ./node_modules/tsx/dist/cli.mjs src/dex-worker/index.ts` (headless 24/7 mode).
- `npm run dev:dex` / `npm run start:dex` — Small Node launcher script (`scripts/run-with-dex.mjs`, zero extra deps like `concurrently`) that starts both the DEX worker and Next.js (`dev` or `start`), forwarding clean `SIGINT`/`SIGTERM` shutdown to both processes and sharing a generated per-session IPC secret (`LITRADE_WORKER_TOKEN`, or a `0600` `.litrade.dex-worker.lock` file containing `{ pid, port, token }` so Next.js can also attach to an already-running headless worker!).
- **Single-instance guard:** The worker writes/validates `.litrade.dex-worker.lock` (PID + port + random 32-byte hex token) on startup and refuses to launch a duplicate instance if an existing PID is alive. This prevents duplicate buys or duplicate TP/SL sells.
- **Boot / Restart Safety (User Decision):** Whenever the worker starts or restarts (including after a crash or PC reboot), **Scanner always boots in `STOPPED` state** and **`liveAutoBuy` resets to Semi-Auto (`0`)** so a beginner never triggers surprise live buys on reboot. By contrast, **`PositionMonitor` immediately starts automatically** on boot to keep protecting all open Paper & Live positions 24/7.
- **`Stop` Button Scope (Designer Call):** Toggling `Stop` in the top status strip halts **new scanning & new entries only**, keeping 24/7 TP/SL exit protection active on all open positions (matching Kill-Switch behavior).
- **Strict `PAPER ↔ LIVE` Isolation (Designer Call):** Open slot caps (`maxConcurrentPositions`), Daily Loss Kill-Switch, consecutive loss streaks, and per-mint cooldowns are **strictly isolated per mode** — Paper losses or Paper slots never interfere with Live limits or vice versa. Switching the active scanner/UI mode between `PAPER` and `LIVE` **never suspends** `PositionMonitor` protection on open Live positions (UI displays a visible badge if Live positions are being guarded while viewing Paper mode).
- **Live On-Chain Startup & Pre-Exit Reconciliation (Designer Call):** On worker boot (and immediately before submitting any Live exit swap), the worker inspects any `EXITING` `pendingTxSig` via Helius `getSignatureStatuses` and checks real SPL / Token-2022 ATA balances via Helius `getTokenAccountsByOwner` / `getTokenAccountBalance`. If a mid-swap crash already landed on-chain or the user manually sold tokens outside LiTrade, SQLite `positions` is reconciled against actual on-chain balances before acting (preventing duplicate swaps or phantom sells).
- **Graceful degraded UI:** If the user runs plain `npm run dev` without the worker, the `DEX Bot` tab shows a clear banner (*"DEX Worker belum aktif — jalankan `npm run dev:dex` atau `npm run dex:worker`"*), while still allowing read-only inspection of `.litrade.dex.db` history and editing settings/presets.

---

## 6. Five-Stage Pipeline Design (Free-Tier Funnel)

To preserve Free Tier credits, every discovered token mint passes through strictly ordered stages. Tokens failing an earlier stage **never** consume downstream API credits.

### Stage 1: Hybrid Trigger Discovery
1. **DexScreener Polling (Always available, default ON, interval 8s configurable 5–30s):**
   - Polls `GET /token-profiles/latest/v1` and `GET /token-boosts/latest/v1` (alternating or staggered to stay well under 60 req/min — e.g. ~15 req/min total).
   - Filters results to `chainId === "solana"`.
   - Deduplicates mint addresses using a cooldown cache (default **15 minutes** per mint unless explicitly cleared, so the same token isn't rescanned every 8 seconds; open/recently traded tokens use a separate **trade cooldown**, default **60 minutes**).
   - Batches newly seen Solana mints (up to **30 mints per request**) into `GET /tokens/v1/solana/{mint1,mint2,...}` to fetch full pair snapshots (liquidity USD, volume `m5`/`h1`/`h24`, txns buys/sells `m5`/`h1`, priceChange `m5`/`h1`, `pairCreatedAt`, `fdv`/`marketCap`, `dexId`, `pairAddress`).
   - Selects the highest-liquidity Solana pair per mint.
2. **Helius WebSocket Listener (Optional toggle, default OFF to save credits):**
   - Connects to `wss://mainnet.helius-rpc.com/?api-key={key}` with exponential-backoff reconnect & ping/pong heartbeat.
   - Subscribes via `logsSubscribe` (`commitment: "confirmed"`) to selected Solana DEX pool creation programs (Raydium AMM V4 / CPMM, PumpSwap, Meteora DLMM — configurable checkboxes).
   - Extracts candidate mints from pool creation logs (rate-limited queue, max `N` lookups/min), waits a brief stabilization window (e.g., 15–30s or matches `minTokenAgeMinutes`), then feeds the mint into the exact same DexScreener batch lookup queue before continuing to Stage 2.

### Stage 2: Fast DexScreener Pre-Filter & Custom Filter Presets
Evaluated **in-memory** on DexScreener pair data before calling Helius, Mobula, or Jupiter:
- `minLiquidityUsd` (USD)
- `minVolume5mUsd`, `minVolume1hUsd`, `minVolume24hUsd`
- `minMarketCapUsd` / `maxMarketCapUsd` (using FDV/MC from DexScreener)
- `minTokenAgeMinutes` / `maxTokenAgeMinutes` (computed from `pairCreatedAt`)
- `minTxns5m` (buys + sells count)
- `minBuyRatio5m` (`buys / (buys + sells)`)
- `maxPriceChange5mPct` and `maxPriceChange1hPct` (anti-FOMO top-buying guard)
- `minLiquidityToMcapRatioPct` (flags thin pools with inflated FDV)

**Proposed Beginner Presets (Designer Call — editable & saveable as custom profiles in UI):**

| Parameter | Konservatif (Default) | Seimbang | Agresif |
| :--- | :---: | :---: | :---: |
| Min Liquidity (USD) | `$50,000` | `$25,000` | `$12,000` |
| Min Volume 5m / 1h | `$5,000` / `$25,000` | `$2,500` / `$12,000` | `$1,000` / `$5,000` |
| Market Cap / FDV Range | `$150k – $20M` | `$75k – $10M` | `$30k – $5M` |
| Token Age Range | `30m – 72h` | `10m – 48h` | `3m – 24h` |
| Min Txns (5m) | `30` | `15` | `8` |
| Min Buy Ratio (5m) | `55%` | `52%` | `50%` |
| Max 5m / 1h Pump | `+35%` / `+120%` | `+60%` / `+200%` | `+100%` / `+350%` |
| Min Liq / MC Ratio | `8%` | `5%` | `3%` |
| Max Top-10 Holder % (ex-LP) | `25%` | `35%` | `45%` |
| Max Dev / Bundler % (Mobula) | `5%` / `10%` | `8%` / `15%` | `12%` / `25%` |
| Max Round-Trip Loss % (Jupiter) | `5%` | `8%` | `12%` |

Tokens failing Stage 2 are logged in SQLite (`scan_events` with `stage = 'FILTER_REJECTED'` and exact failed rules) and stop immediately.

### Stage 3: On-Chain Enrichment & Anti-Honeypot Safety Gate
Only tokens passing Stage 2 call **Helius RPC**, **Jupiter Quote**, and **Mobula.io** (in parallel with per-API timeouts, e.g., 6s each, and short TTL caching):

1. **Core Checks — Strictly Fail-Closed in BOTH Paper and Live Modes:**
   - **Helius Mint & Freeze Authority + Token-2022 Extensions (`getAccountInfo` with `encoding: "jsonParsed"`):**
     - Must resolve valid SPL Token or Token-2022 mint account.
     - `mintAuthority` MUST be `null`.
     - `freezeAuthority` MUST be `null`.
     - If Token-2022 (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`), inspect `extensions`: **HARD REJECT** if `permanentDelegate`, `nonTransferable`, or `transferHook` is present, or if `transferFeeConfig` fee exceeds `maxTransferFeePct` (default `3%`).
   - **Helius Holder Concentration (`getTokenLargestAccounts` + `getTokenSupply`):**
     - Excludes known LP/pair vault addresses where identifiable (matching DexScreener `pairAddress` / known AMM authority owners when available, and clearly reporting raw vs ex-LP %).
     - **HARD REJECT** if Top-10 holder % exceeds active filter threshold, or if RPC call fails.
   - **Jupiter Round-Trip Buy→Sell Simulation (`GET /swap/v1/quote` twice):**
     - Call 1 (Buy): `SOL -> Token` using the configured trade size (e.g., `0.05 SOL`) and configured buy slippage. Must return valid route & `outAmount > 0`.
     - Call 2 (Sell): `Token -> SOL` using `outAmount` from Call 1. Must return valid route & `outAmount > 0`.
     - Compute `roundTripLossPct = (1 - sellOutLamports / buyInLamports) * 100` and check `priceImpactPct`.
     - **HARD REJECT** if either quote fails/has no route, or `roundTripLossPct > maxRoundTripLossPct`.
     - **Live Mode Extra Pre-Flight:** Before submitting any Live buy swap, run `simulateTransaction` via Helius RPC (or Jupiter simulation) and abort if simulation returns an error.
2. **Secondary Enrichment — Mobula.io (`GET /api/2/token/details`):**
   - Extracts `devHoldingsPercentage`, `insidersHoldingsPercentage`, `bundlersHoldingsPercentage`, `snipersHoldingsPercentage`, `top10HoldingsPercentage`, `security.buyTax`, `security.sellTax`, `isHoneypot`, `lpLockedPercentage`, and holder count.
   - If Mobula flags `isHoneypot === true`, or dev/bundler/tax exceeds filter thresholds → **HARD REJECT** in both Paper and Live.
   - **Availability policy (User Decision):**
     - If Mobula API key is missing, rate-limited (`429`), or times out:
       - **Live Mode:** **HARD REJECT** (`SAFETY_REJECTED: Mobula unavailable — fail-closed in Live mode`).
       - **Paper Mode:** Allowed to proceed ONLY if all Core Checks passed, tagged with explicit warning `MOBULA_UNAVAILABLE` (with a toggle to enforce strict Mobula in Paper Mode too).

### Stage 4: Optional LLM Second-Opinion Gate
Runs **only** for tokens passing Stage 2 & Stage 3, if LLM Gate is enabled and LiTrade's LLM provider is configured (`getResolvedAiSettings()`):
- **Input payload to LLM (structured JSON, compact to minimize cost/latency):**
  - Token metadata (symbol, name, age, DEX, socials present from DexScreener profile), liquidity/volume/MC/buy-sell metrics, Helius safety summary, Mobula bundler/dev/insider metrics, Jupiter round-trip loss & price impact, and the top active **Lesson Memory** notes from Guided Self-Learning.
- **Expected JSON response from LLM:**
  - `verdict`: `"PASS" | "CAUTION" | "REJECT"`
  - `confidence`: `0..100`
  - `riskFlags`: `string[]` (Bahasa Indonesia)
  - `summaryId`: `string` (2–3 kalimat ringkas Bahasa Indonesia untuk pemula)
- **Timeout & Fallback Policy (Designer Call):**
  - Dedicated fast timeout for DEX pipeline: default **8 seconds** (configurable 4–15s, independent of the 45s stock analysis timeout).
  - **Advisory Mode:** Runs asynchronously or within timeout; never blocks entry; attaches Indonesian summary & risk flags to the event/position record.
  - **Veto Mode:** Blocks entry if LLM returns `REJECT` (and optionally `CAUTION`, configurable). If LLM times out or errors in Veto Mode: **Live Mode = fail-closed (hold/reject)**; **Paper Mode = fallback to warning & proceed** (configurable fail-closed).

### Stage 5: Execution, Risk Controls & 24/7 Exit Monitor

#### Pre-Entry Risk Guardrails (Always Enforced — Isolated Per Mode)
1. **Kill-Switch / Daily Loss Limit (Per Mode):** Tracks realized + unrealized daily PnL in **SOL** for each mode independently (local calendar day boundary matching PC clock):
   - **Paper Mode:** Measured against **start-of-day Paper equity in SOL** (`cash + open mark-to-market` recorded at local midnight; defaults to starting `10 SOL` on first run/reset). Default limit: `-5%` daily loss OR `4` consecutive losses.
   - **Live Mode:** Measured as **net wallet SOL delta** (including network/priority gas fees and any unrecovered ATA rent, NOT gross swap quotes) against `maxDailyLossSol` (default `0.15 SOL`) OR `4` consecutive losses.
   - When triggered, that mode switches to `PAUSED_KILL_SWITCH` and blocks all new entries while **continuing to manage open positions' TP/SL**.
2. **Position Limits (Per Mode):**
   - **Paper Mode (Strictly SOL-Denominated — User Decision):** Default starting/reset balance **`10 SOL`**, default fixed buy size **`0.5 SOL`** per trade; USD amounts are computed purely for informational display via cached SOL/USD price and never sit in the execution or Kill-Switch path.
   - **Live Mode:** Default fixed buy size **`0.05 SOL`** per trade (hard max configurable with warning above `0.5 SOL`).
   - Max concurrent open positions: default `3` per mode (includes `OPEN`, `EXITING`, and parked `UNSELLABLE` / `EXIT_FAILED` positions until resolved/written off).
   - Duplicate mint guard: cannot hold two open positions in the same mint within the same mode; re-entry blocked during token cooldown (default `60 min`).
   - Live wallet SOL reserve check: always retain at least `0.03 SOL` in the burner wallet for rent/ATA creation & exit transaction gas fees (refuse buy if balance would drop below reserve).

#### Entry Modes
- **Paper Mode:** Full-Auto immediately opens a virtual position at the exact Jupiter Buy Quote `outAmount` (recording expected token qty, entry SOL value, simulated priority/slippage fee, and full entry snapshot in SQLite).
- **Live Mode (Default: Semi-Auto):**
  - Creates a `pending_approvals` record (default TTL **90 seconds**, configurable 30–300s) containing token metrics, Safety Gate checks, and LLM Indonesian summary, and fires SSE + optional Telegram/Discord alert.
  - User clicks **Approve Beli** or **Tolak** in UI. On Approve: worker fetches a **fresh Jupiter quote** (aborting if price moved more than `maxApproveDriftPct`, default `8%`, or safety/slippage fails), requests `POST /swap/v1/swap` with `dynamicComputeUnitLimit: true` and capped `prioritizationFeeLamports.priorityLevelWithMaxLamports`, signs with the `.env.local` burner keypair, simulates via Helius, submits via Helius `sendTransaction`, confirms via `getSignatureStatuses` polling (with blockhash expiry handling), and parses actual filled token balance & net SOL delta from the confirmed transaction (`meta.preBalances` / `meta.postBalances` + `meta.postTokenBalances`).
  - Live Mode can be toggled to **Full-Auto** only after explicit confirmation checkbox acknowledging real-fund risk and confirming Daily Loss Kill-Switch + trade size cap (and automatically resets back to Semi-Auto on worker restart).

#### 24/7 TP/SL Position Monitor, Failed Exits & ATA Rent Reclamation
- Runs every **5 seconds** (configurable 3–15s) across all `OPEN` Paper & Live positions (skipping parked `UNSELLABLE` / `EXIT_FAILED` rows so Free Tier Jupiter 1 RPS quota is never starved by dead tokens).
- Evaluates each open position using **Jupiter Sell Quote** (`remainingTokenAmount -> SOL`) so exit triggers reflect real executable value, not illusory mid-prices. (Falls back to DexScreener price *only* for display if Jupiter transiently 429s, retrying Jupiter before executing an exit.)
- **Supported Exit Rules (all editable in UI):**
  1. **Hard Stop-Loss (`stopLossPct`, default `-15%`):** Sell 100% immediately when realizable PnL ≤ `stopLossPct`.
  2. **Take-Profit (`takeProfitPct`, default `+35%`):**
     - If **Partial TP is OFF:** Sell 100% at `takeProfitPct`.
     - If **Partial TP is ON (default ON):** Sell `partialTpSellPct` (default `50%`) at `tp1Pct` (default `+30%`), automatically move Stop-Loss on remaining tokens to **Breakeven (`0%` or `+2%` to cover fees)**, and activate **Trailing Stop** on the remaining slice.
  3. **Trailing Stop (`trailingStopPct`, default `15%` from peak PnL):** Tracks `peakPnlPct` / `highestValueSol` in SQLite (survives restarts!); triggers sell of remaining tokens if drawdown from peak exceeds `trailingStopPct` (once armed, either after TP1 or above `trailingArmPct`).
  4. **Time-Stop (`maxHoldMinutes`, optional, default `180` min):** If position has not hit TP1 and PnL is stagnant within threshold after `maxHoldMinutes`, automatically exit to free capital from dead tokens.
  5. **Manual Panic Sell:** User can trigger immediate 100% sell on any open position from UI; Live exit uses slightly wider `emergencySlippageBps` (default `500` bps = 5%) and retries up to 3 times with fresh quotes if a transaction fails to land.
- **Failed Exits & Post-Entry Rug State Machine (User Decision):**
  - Position statuses: `OPEN` → `EXITING` (persists `pendingTxSig` before `sendTransaction` for crash recovery) → `CLOSED`, or → `UNSELLABLE` (permanent no-route / zero liquidity) / `EXIT_FAILED` (exhausted 3 retries).
  - Once parked in `UNSELLABLE` or `EXIT_FAILED`: automatic 5s retry stops immediately, an urgent alert fires to UI + Telegram/Discord, and the position row exposes manual **`[Coba Jual Lagi (Retry Sell)]`** and **`[Tandai Rug (-100% Write-Off)]`** actions.
  - **Conservative Kill-Switch & Slot Accounting (User Decision):** While parked in `UNSELLABLE` / `EXIT_FAILED`, the position is **immediately counted as `-100%` unrealized loss** in that mode's Daily Kill-Switch AND continues occupying 1 of the `maxConcurrentPositions` slots until resolved via manual Retry Sell or Write-Off.
- **Live Empty ATA Rent Reclamation (User Decision):**
  - Every new SPL token bought locks `~0.00204 SOL` in ATA rent (~4.1% of a `0.05 SOL` trade).
  - Immediately after any confirmed 100% Live sell (once on-chain ATA balance is verified `0`), the worker automatically builds, signs, and submits a lightweight SPL / Token-2022 `closeAccount` transaction (skipping WSOL and non-closable Token-2022 extensions) to reclaim `~0.00204 SOL` back to the burner wallet and records `rentRecoveredSol` on the closed trade.
  - In addition, the UI exposes a manual **`[Reclaim Rent (Tutup ATA Kosong)]`** button in Live Mode to scan the burner wallet for any leftover zero-balance ATAs and reclaim their rent in 1 click.

---

## 7. Guided Self-Learning Loop (LLM Postmortem & Filter Tuning)

Every closed trade (Paper or Live, clearly tagged by `mode`) records an immutable `entry_snapshot_json` plus exit metrics (`realized_pnl_sol`, `realized_pnl_pct`, `exit_reason`, `mae_pct`, `mfe_pct`, `hold_minutes`).

1. **Triggering Evaluation:**
   - User clicks **"Analisis & Usulkan Perbaikan"** in the `AI Self-Learning` sub-tab (or optional automatic reminder banner every `N` closed trades, default `15`).
   - Enforces a **minimum sample guardrail** (default **10 closed trades** minimum; warns if `< 20` trades due to small-sample variance).
2. **Deterministic SQL Feature Aggregation First (No LLM Hallucination on Math):**
   - Worker runs SQLite queries over `closed_trades` to compute win-rate, expectancy, profit factor, average MAE/MFE, and bucketed breakdown by: `exit_reason`, liquidity buckets, token age buckets, buy-ratio buckets, top-10 holder buckets, and LLM verdict accuracy.
3. **LLM Postmortem & Proposal Generation:**
   - Sends the deterministic statistics + recent worst/best anonymized trade snapshots + current filter config & guardrails to LiTrade's LLM.
   - LLM returns a structured proposal:
     - `diagnosisId`: Plain Indonesian analysis of what's working vs bleeding money.
     - `proposedLessons`: Up to 3 concise rules to add/update in `lesson_memory` (max 10 active lessons to keep LLM Gate prompt tight).
     - `proposedFilterChanges`: Specific numeric parameter deltas, strictly **clamped server-side** within hard safety bounds (e.g., LLM can never propose `minLiquidityUsd < $5,000` or disable mint/freeze checks — Core Safety checks are **immutable** to self-learning!).
4. **Human-in-the-Loop Apply & 1-Click Rollback:**
   - Proposals are saved as `PENDING` in SQLite.
   - UI renders a clear before/after diff table (`minLiquidityUsd: $25,000 → $40,000`) + rationale.
   - Clicking **Terapkan** saves the current active filter into `filter_versions` (snapshot) and applies the new version; clicking **Rollback** restores any previous version in 1 click.
   - Lessons can also be individually enabled/disabled or deleted by the user.

---

## 8. SQLite Data Model (`.litrade.dex.db`)

Stored locally at project root (`.litrade.dex.db`, WAL mode, `busy_timeout = 5000`), accessed via Node 26 built-in `node:sqlite`:

| Table | Purpose & Key Columns |
| :--- | :--- |
| `dex_config` | Singleton/key-value config: `mode` (`paper`/`live`), `liveAutoBuy` (ephemeral/reset to `0` on worker boot), `activePresetId`, `filterJson`, `exitConfigJson`, `riskConfigJson`, `llmGateConfigJson`, `triggerConfigJson`, `paperInitialBalanceSol` (default `10`), `paperBalanceSol`, `updatedAt`. (Scanner `running` state is intentionally ephemeral and always boots `false`.) |
| `mode_state` | Strict per-mode runtime risk state (`mode` PK: `'paper'` / `'live'`): `killSwitchActive` (`0`/`1`), `killSwitchReason`, `dayKey` (YYYY-MM-DD local), `startOfDayEquitySol`, `consecutiveLosses`, `updatedAt`. |
| `filter_versions` | Versioned snapshots for 1-click Rollback: `id`, `label`, `source` (`preset`/`manual`/`ai_proposal`/`rollback`), `filterJson`, `exitConfigJson`, `note`, `createdAt`. |
| `scan_events` | Pipeline audit trail (pruned/archived beyond 20,000 rows / 14 days): `id`, `mint`, `symbol`, `name`, `source` (`dexscreener_profile`/`dexscreener_boost`/`helius_ws`), `stage` (`FILTER_REJECTED`/`SAFETY_REJECTED`/`LLM_REJECTED`/`PENDING_APPROVAL`/`EXECUTED`/`SKIPPED_RISK`), `reasonsJson`, `metricsJson`, `safetyJson`, `llmJson`, `createdAt`. |
| `pending_approvals` | Live Semi-Auto queue: `id`, `mint`, `symbol`, `pairAddress`, `quoteJson`, `metricsJson`, `safetyJson`, `llmJson`, `status` (`PENDING`/`APPROVED`/`REJECTED`/`EXPIRED`/`FAILED`), `expiresAt`, `createdAt`, `resolvedAt`. |
| `positions` | Open & parked Paper/Live positions: `id`, `mode`, `status` (`OPEN`/`EXITING`/`EXIT_FAILED`/`UNSELLABLE`), `mint`, `symbol`, `name`, `pairAddress`, `decimals`, `tokenProgramId`, `ataAddress`, `entryPriceUsd`, `entrySol`, `entryFeesSol`, `initialTokenAmount`, `remainingTokenAmount`, `currentValueSol`, `unrealizedPnlPct`, `peakPnlPct`, `lowestPnlPct`, `stopLossPct`, `tp1Hit` (`0`/`1`), `trailingActive` (`0`/`1`), `entryTxSig`, `pendingTxSig`, `exitRetryCount`, `lastExitError`, `entrySnapshotJson`, `openedAt`, `updatedAt`. |
| `closed_trades` | Immutable trade journal (including partial TP slices): `id`, `positionId`, `mode`, `mint`, `symbol`, `entrySol`, `grossExitSol`, `feesSol`, `rentRecoveredSol`, `exitSol` (net), `realizedPnlSol` (net wallet delta), `realizedPnlPct`, `maePct`, `mfePct`, `holdMinutes`, `exitReason`, `entryTxSig`, `exitTxSig`, `ataClosed` (`0`/`1`), `entrySnapshotJson`, `openedAt`, `closedAt`. |
| `learning_proposals` | Guided Self-Learning runs: `id`, `modeFilter`, `sampleSize`, `statsJson`, `diagnosisId`, `proposedFilterDiffJson`, `proposedLessonsJson`, `status` (`PENDING`/`APPLIED`/`DISMISSED`), `appliedVersionId`, `createdAt`. |
| `lesson_memory` | Active AI Gate lessons: `id`, `ruleText`, `sourceProposalId`, `enabled` (`0`/`1`), `createdAt`. |

---

## 9. UI, Settings & Notification Integration

### 1. Header Tab 4: `DEX Bot` (`src/app/page.tsx`)
Matches LiTrade's existing *Banknote Intaglio* aesthetic (`#f6f3eb` paper ledger, `#12231e` dark green header, `#b45309` amber accents, `#157347` profit green, `#b91c1c` alert red).
- **Top Status Strip:** Worker status badge (`ONLINE` / `OFFLINE`), Bot Running toggle (`Start` / `Stop`), **Mode Pill** (`PAPER — Virtual` in green vs `LIVE — Uang Asli` in bold red/amber warning), Burner Wallet public address & SOL balance (in Live mode — never private key!), Daily PnL & Kill-Switch status (`AMAN` / `KILL-SWITCH AKTIF` with manual Reset button).
- **4 Sub-Tabs:**
  1. **Live Pipeline & Approve:** Live SSE event stream with stage badges (`Trigger`, `Filter`, `Safety`, `LLM`, `Eksekusi`) + expandable rejection/pass details; pinned **Antrean Approve (Semi-Auto Live)** cards with countdown timer, safety checklist, AI Indonesian summary, and `[Approve Beli]` / `[Tolak]` buttons.
  2. **Posisi & Jurnal DEX:** Open positions table with real-time Jupiter Sell Quote PnL (in SOL + informational USD), progress indicator (SL ↔ Entry ↔ TP1/Trailing), `[Panic Sell]` button, parked `UNSELLABLE` / `EXIT_FAILED` recovery actions (`[Coba Jual Lagi]` & `[Tandai Rug -100%]`), `[Reclaim Rent (Tutup ATA Kosong)]` utility button in Live Mode, active Live-protection indicator when browsing Paper Mode, plus closed trades journal with net PnL/fees/rent, MAE/MFE, win-rate/expectancy cards, Paper/Live filter toggle, and Reset Paper SOL balance (`10 SOL`) button.
  3. **Filter, Safety & Risiko:** Preset selector (`Konservatif` / `Seimbang` / `Agresif` + Custom), editable threshold form, Safety Gate toggles (including Helius WS toggle with credit warning), Exit TP/SL/Partial/Trailing/Time-Stop controls, LLM Gate toggle (`OFF` / `Advisory` / `Veto`), and Hard Risk Caps.
  4. **AI Self-Learning:** Performance breakdown by metric bucket, `[Analisis & Usulkan Perbaikan]` button, pending proposal diff card with `[Terapkan]` / `[Tolak]`, version history with `[Rollback]`, and editable `Lesson Memory` list.

### 2. Settings Modal: New Tab `Solana / DEX API` (`src/components/SettingsModal.tsx`)
- Adds a 3rd tab alongside `AI LLM` and `Data Pasar`: **`Solana / DEX API`**.
- Inputs (stored in `.litrade.settings.json`, masked on load, individual `Hapus Key` & `Tes Koneksi` buttons):
  - **DexScreener:** Badge *"Gratis · Tanpa API Key (Aktif Otomatis)"* + Test Connection button.
  - **Jupiter API Key** (`x-api-key`) + link hint to `portal.jup.ag` (Free Tier) + Test Connection (`SOL -> USDC` quote latency).
  - **Helius API Key** (auto-builds Mainnet RPC & WS URLs, optional custom RPC URL override) + link hint to `helius.dev` (Free 1M credits) + Test Connection (`getHealth` / `getSlot`).
  - **Mobula API Key** (optional in Paper Mode, required in Live Mode) + link hint to `mobula.io` + Test Connection.
  - **Notifikasi Webhook (Opsional):** Telegram (`Bot Token` + `Chat ID`) and/or Discord (`Webhook URL`) + Test Notification button.
  - **Live Burner Wallet Status (Read-Only):** Shows whether `SOLANA_BOT_PRIVATE_KEY` is detected in `.env.local` and displays **only its derived public address & SOL balance** — with clear beginner instructions on creating a separate burner wallet and never pasting private keys into the browser.

### 3. Notifications (Telegram / Discord)
Fire-and-forget async webhook calls (with 5s timeout, never blocking trading execution) on:
- Candidate waiting in Semi-Auto Live Approval Queue (includes mint, symbol, liquidity, safety status, AI summary, and expiry countdown).
- Order Executed (Buy / Partial TP / Full TP / Hard SL / Trailing Stop / Time-Stop) with realized PnL.
- Daily Loss Kill-Switch triggered or Worker critical error (e.g., repeated RPC auth failure).

---

## 10. Calls Made by Designer (Verify During Review)

These sensible defaults & engineering safety invariants were settled by us so the design is complete; let us know if you want any changed:
1. **Default Preset & Trade Caps:** `Konservatif` active on first run (see Section 6 table), with `0.05 SOL` default Live trade size, `0.5 SOL` default Paper trade size (out of `10 SOL` starting virtual wallet), max `3` concurrent positions per mode, and `0.03 SOL` mandatory Live gas reserve.
2. **Strict `PAPER ↔ LIVE` Mode Isolation & `Stop` Scope:** Slots, Kill-Switch, loss streaks, and cooldowns are completely isolated per mode; switching to Paper never stops Live TP/SL protection; clicking `Stop` halts new entries only while keeping TP/SL active 24/7.
3. **Live On-Chain Reconciliation & Net SOL PnL:** Worker reconciles in-flight `pendingTxSig` & SPL ATA balances via Helius on startup and prior to Live exits; Live PnL and Kill-Switch measure net wallet SOL delta (including gas/priority fees & unrecovered rent).
4. **Semi-Auto Approval TTL:** `90 seconds` default expiry + `8%` max price drift check upon clicking Approve (aborts if price spiked >8% while waiting).
5. **LLM Gate Fast Timeout:** `8 seconds` default for DEX pipeline (separate from LiTrade's 45s equity analysis timeout).
6. **Guided Self-Learning Guardrails:** Minimum `10` closed trades to run analysis (warning badge below `20`); LLM can only tune numeric Filter/Exit parameters within hard server-side bounds and **can never relax Core Safety Checks** (mint/freeze/Token-2022/Jupiter round-trip).
7. **Daily Kill-Switch Reset:** Resets at local midnight (PC clock) or via explicit manual reset button in UI; Paper baseline is start-of-day Paper equity in SOL.
8. **Worker IPC Port:** `127.0.0.1:3099` (overridable via `LITRADE_DEX_WORKER_PORT`), authenticated via a generated per-session random token stored in `.litrade.dex-worker.lock` (`0600`).
9. **Scan Event Retention:** Auto-prune `scan_events` older than 14 days or above 20,000 rows (`closed_trades`, `filter_versions`, and `lesson_memory` are kept indefinitely).

---

## 11. What's Left to the Builder

- Exact TypeScript interfaces, SQL migration/bootstrap helper structure, and module file breakdown inside `src/lib/dex/`, `src/dex-worker/`, `src/app/api/dex/`, and `src/components/dex/`.
- Exact rate-limiter token-bucket implementation and retry/backoff timings for DexScreener, Helius, Mobula, and Jupiter.
- Exact Solana program IDs and log parsers for Raydium / PumpSwap / Meteora pool creation when Helius WS is toggled on.
- Exact unit test suite layout (`tsx --test`) covering filter evaluation, fail-closed safety logic, TP/SL state transitions (TP1 → Breakeven → Trailing → Time-Stop), kill-switch math, SQLite persistence, and self-learning clamping.
- Visual styling details of the new `DEX Bot` tab components consistent with LiTrade's existing Tailwind v4 design system.
