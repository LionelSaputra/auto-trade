import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPatch, toDraft } from "../src/components/dex/DexConfigTab";
import {
  buildDexSettingsPayload,
  createDexSettingsDraft,
} from "../src/components/dex/DexSettingsSection";
import {
  formatTokenAmount,
  parseDexSseMessage,
  summarizeClosedTrades,
} from "../src/components/dex/dexClient";
import { createDefaultDexConfig } from "../src/lib/dex/presets";
import type { DexClosedTrade, DexSettingsPublic } from "../src/lib/dex/types";

describe("DEX UI pure helpers", () => {
  it("buildPatch scales minBuyRatio5m, converts stop-loss magnitude to negative, and rejects non-numeric input", () => {
    const base = createDefaultDexConfig("2026-12-08T00:00:00.000Z");
    const draft = toDraft(base);

    // Unchanged draft produces an empty patch.
    assert.deepEqual(buildPatch(base, draft), { patch: {} });

    // 62% UI input -> 0.62 stored; positive "20" on stopLossPct -> -20 stored.
    const edited = {
      ...draft,
      nums: {
        ...draft.nums,
        "filter.minBuyRatio5m": "62",
        "exit.stopLossPct": "20",
      },
      flags: {
        ...draft.flags,
        "trigger.heliusWsEnabled": true,
      },
    };
    const res = buildPatch(base, edited);
    assert.equal(res.error, undefined);
    assert.deepEqual(res.patch, {
      filter: { minBuyRatio5m: 0.62 },
      exit: { stopLossPct: -20 },
      trigger: { heliusWsEnabled: true },
    });

    // Empty / non-numeric field returns a clear error instead of NaN.
    const bad = buildPatch(base, {
      ...draft,
      nums: { ...draft.nums, "risk.liveTradeSizeSol": "" },
    });
    assert.match(bad.error ?? "", /angka/i);
    assert.deepEqual(bad.patch, {});
  });

  it("formatTokenAmount preserves precision above MAX_SAFE_INTEGER and handles invalid inputs", () => {
    assert.equal(formatTokenAmount("12345678901234567890123456", 6), "12.345.678.901.234.567.890,1234");
    assert.equal(formatTokenAmount("500000000", 9), "0,5");
    assert.equal(formatTokenAmount("-1500", 2), "-15");
    assert.equal(formatTokenAmount("not-a-bigint", 6), "-");
  });

  it("parseDexSseMessage accepts valid frames and rejects malformed JSON", () => {
    const ok = parseDexSseMessage(
      JSON.stringify({
        type: "heartbeat",
        payload: { scannerRunning: true, positionMonitorActive: true },
        timestamp: "2026-12-08T00:00:00.000Z",
      })
    );
    assert.equal(ok?.type, "heartbeat");
    assert.equal(parseDexSseMessage("{broken"), null);
    assert.equal(parseDexSseMessage("123"), null);
  });

  it("summarizeClosedTrades groups partial-TP slices by positionId", () => {
    const makeTrade = (over: Partial<DexClosedTrade>): DexClosedTrade => ({
      id: "t1",
      positionId: "pos-1",
      mode: "paper",
      mint: "Mint111",
      symbol: "AAA",
      entrySol: 0.5,
      grossExitSol: 0.6,
      feesSol: 0.002,
      rentRecoveredSol: 0.001,
      exitSol: 0.599,
      realizedPnlSol: 0.1,
      realizedPnlPct: 20,
      maePct: -2,
      mfePct: 25,
      holdMinutes: 5,
      exitReason: "PARTIAL_TP1",
      entryTxSig: null,
      exitTxSig: null,
      ataClosed: false,
      entrySnapshot: null,
      openedAt: "2026-12-08T00:00:00.000Z",
      closedAt: "2026-12-08T00:05:00.000Z",
      ...over,
    });

    const stats = summarizeClosedTrades([
      makeTrade({ id: "t1", positionId: "pos-1", realizedPnlSol: 0.2, feesSol: 0.002, rentRecoveredSol: 0 }),
      makeTrade({ id: "t2", positionId: "pos-1", realizedPnlSol: -0.05, feesSol: 0.001, rentRecoveredSol: 0.002 }),
      makeTrade({ id: "t3", positionId: "pos-2", realizedPnlSol: -0.1, feesSol: 0.001, rentRecoveredSol: 0 }),
    ]);

    assert.equal(stats.logicalTrades, 2);
    assert.equal(stats.wins, 1);
    assert.equal(stats.winRatePct, 50);
    assert.ok(Math.abs(stats.netPnlSol - 0.05) < 1e-9);
    assert.ok(Math.abs(stats.fees - 0.004) < 1e-9);
    assert.ok(Math.abs(stats.rent - 0.002) < 1e-9);
  });

  it("buildDexSettingsPayload emits only edited or explicitly cleared fields", () => {
    const pub: DexSettingsPublic = {
      hasHeliusApiKey: true,
      heliusApiKeyMasked: "heli••••1234",
      heliusRpcUrlCustom: "",
      hasMobulaApiKey: false,
      mobulaApiKeyMasked: "",
      hasJupiterApiKey: true,
      jupiterApiKeyMasked: "jup_••••9999",
      hasTelegramBotToken: false,
      telegramBotTokenMasked: "",
      telegramChatId: "12345",
      hasDiscordWebhook: false,
      discordWebhookUrlMasked: "",
    };

    const draft = createDexSettingsDraft(pub);
    assert.deepEqual(buildDexSettingsPayload(draft, pub), {});

    const updated = {
      ...draft,
      values: { ...draft.values, mobulaApiKey: "mob_new_key" },
      clear: { ...draft.clear, jupiterApiKey: true },
      telegramChatId: "67890",
    };
    assert.deepEqual(buildDexSettingsPayload(updated, pub), {
      mobulaApiKey: "mob_new_key",
      clearJupiterApiKey: true,
      telegramChatId: "67890",
    });
  });
});
