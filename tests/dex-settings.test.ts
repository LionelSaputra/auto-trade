import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  getPublicAiSettings,
  getPublicDexSettings,
  getResolvedAiSettings,
  getResolvedDexSettings,
  getResolvedMarketDataSettings,
  saveAiSettings,
  saveDexSettings,
  SettingsValidationError,
  validateWebhookUrl,
} from "../src/lib/aiSettings";
import {
  clampFilterConfig,
  createDefaultDexConfig,
  DEX_FILTER_HARD_BOUNDS,
  DEX_FILTER_PRESETS,
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../src/lib/dex/presets";

function makeTempSettingsFile(label: string): string {
  return path.join(
    os.tmpdir(),
    `litrade-dex-${label}-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}.json`
  );
}

describe("DEX Presets & Constants", () => {
  it("exports canonical Solana mint and token program constants", () => {
    assert.equal(SOL_MINT, "So11111111111111111111111111111111111111112");
    assert.equal(
      SPL_TOKEN_PROGRAM_ID,
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    );
    assert.equal(
      TOKEN_2022_PROGRAM_ID,
      "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    );
  });

  it("provides conservative default preset with exact spec thresholds and 10 SOL paper start", () => {
    const cfg = createDefaultDexConfig();
    assert.equal(cfg.mode, "paper");
    assert.equal(cfg.liveAutoBuy, false);
    assert.equal(cfg.strictMobulaInPaper, false);
    assert.equal(cfg.activePresetId, "conservative");
    assert.equal(cfg.paperInitialBalanceSol, 10);
    assert.equal(cfg.paperBalanceSol, 10);

    // Risk defaults
    assert.equal(cfg.risk.paperTradeSizeSol, 0.5);
    assert.equal(cfg.risk.liveTradeSizeSol, 0.05);
    assert.equal(cfg.risk.liveGasReserveSol, 0.03);
    assert.equal(cfg.risk.maxConcurrentPositions, 3);
    assert.equal(cfg.risk.paperMaxDailyLossPct, 5);
    assert.equal(cfg.risk.liveMaxDailyLossSol, 0.15);
    assert.equal(cfg.risk.maxConsecutiveLosses, 4);
    assert.equal(cfg.risk.tokenCooldownMinutes, 60);
    assert.equal(cfg.risk.approvalTtlSec, 90);
    assert.equal(cfg.risk.maxApproveDriftPct, 8);

    // Exit defaults
    assert.equal(cfg.exit.stopLossPct, -15);
    assert.equal(cfg.exit.takeProfitPct, 35);
    assert.equal(cfg.exit.partialTpEnabled, true);
    assert.equal(cfg.exit.tp1Pct, 30);
    assert.equal(cfg.exit.partialTpSellPct, 50);
    assert.equal(cfg.exit.breakevenOffsetPct, 2);
    assert.equal(cfg.exit.trailingStopEnabled, true);
    assert.equal(cfg.exit.trailingStopPct, 15);
    assert.equal(cfg.exit.timeStopEnabled, true);
    assert.equal(cfg.exit.maxHoldMinutes, 180);
    assert.equal(cfg.exit.buySlippageBps, 200);
    assert.equal(cfg.exit.sellSlippageBps, 300);
    assert.equal(cfg.exit.emergencySlippageBps, 500);
    assert.equal(cfg.exit.maxPriorityFeeLamports, 500_000);

    // LLM Gate defaults
    assert.equal(cfg.llmGate.mode, "advisory");
    assert.equal(cfg.llmGate.timeoutMs, 8_000);
    assert.equal(cfg.llmGate.blockOnCaution, false);
    assert.equal(cfg.llmGate.failClosedPaper, false);

    // Trigger defaults
    assert.equal(cfg.trigger.dexScreenerPollSec, 8);
    assert.equal(cfg.trigger.mintDedupeMinutes, 15);
    assert.equal(cfg.trigger.heliusWsEnabled, false);
    assert.deepEqual(cfg.trigger.heliusPrograms, [
      "raydium",
      "pumpswap",
      "meteora",
    ]);

    // Spec Section 6 preset table verification
    assert.equal(DEX_FILTER_PRESETS.conservative.minLiquidityUsd, 50_000);
    assert.equal(DEX_FILTER_PRESETS.conservative.minVolume5mUsd, 5_000);
    assert.equal(DEX_FILTER_PRESETS.conservative.minVolume1hUsd, 25_000);
    assert.equal(DEX_FILTER_PRESETS.conservative.minMarketCapUsd, 150_000);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxMarketCapUsd, 20_000_000);
    assert.equal(DEX_FILTER_PRESETS.conservative.minTokenAgeMinutes, 30);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxTokenAgeMinutes, 72 * 60);
    assert.equal(DEX_FILTER_PRESETS.conservative.minTxns5m, 30);
    assert.equal(DEX_FILTER_PRESETS.conservative.minBuyRatio5m, 0.55);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxPriceChange5mPct, 35);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxPriceChange1hPct, 120);
    assert.equal(DEX_FILTER_PRESETS.conservative.minLiquidityToMcapRatioPct, 8);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxTop10HolderPct, 25);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxDevHolderPct, 5);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxBundlerHolderPct, 10);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxTransferFeePct, 3);
    assert.equal(DEX_FILTER_PRESETS.conservative.maxRoundTripLossPct, 5);

    assert.equal(DEX_FILTER_PRESETS.balanced.minLiquidityUsd, 25_000);
    assert.equal(DEX_FILTER_PRESETS.balanced.minVolume5mUsd, 2_500);
    assert.equal(DEX_FILTER_PRESETS.balanced.minVolume1hUsd, 12_000);
    assert.equal(DEX_FILTER_PRESETS.balanced.minMarketCapUsd, 75_000);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxMarketCapUsd, 10_000_000);
    assert.equal(DEX_FILTER_PRESETS.balanced.minTokenAgeMinutes, 10);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxTokenAgeMinutes, 48 * 60);
    assert.equal(DEX_FILTER_PRESETS.balanced.minTxns5m, 15);
    assert.equal(DEX_FILTER_PRESETS.balanced.minBuyRatio5m, 0.52);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxPriceChange5mPct, 60);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxPriceChange1hPct, 200);
    assert.equal(DEX_FILTER_PRESETS.balanced.minLiquidityToMcapRatioPct, 5);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxTop10HolderPct, 35);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxDevHolderPct, 8);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxBundlerHolderPct, 15);
    assert.equal(DEX_FILTER_PRESETS.balanced.maxRoundTripLossPct, 8);

    assert.equal(DEX_FILTER_PRESETS.aggressive.minLiquidityUsd, 12_000);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minVolume5mUsd, 1_000);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minVolume1hUsd, 5_000);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minMarketCapUsd, 30_000);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxMarketCapUsd, 5_000_000);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minTokenAgeMinutes, 3);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxTokenAgeMinutes, 24 * 60);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minTxns5m, 8);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minBuyRatio5m, 0.5);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxPriceChange5mPct, 100);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxPriceChange1hPct, 350);
    assert.equal(DEX_FILTER_PRESETS.aggressive.minLiquidityToMcapRatioPct, 3);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxTop10HolderPct, 45);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxDevHolderPct, 12);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxBundlerHolderPct, 25);
    assert.equal(DEX_FILTER_PRESETS.aggressive.maxRoundTripLossPct, 12);
  });

  it("clamps unsafe filter proposals within hard safety bounds", () => {
    const base = DEX_FILTER_PRESETS.conservative;
    const { config, clampedFields } = clampFilterConfig(
      {
        minLiquidityUsd: 500,
        maxTop10HolderPct: 95,
        maxDevHolderPct: 45,
        maxBundlerHolderPct: 80,
        maxTransferFeePct: 12,
        maxRoundTripLossPct: 40,
      },
      base
    );

    assert.equal(config.minLiquidityUsd, DEX_FILTER_HARD_BOUNDS.minLiquidityUsd.min);
    assert.equal(config.minLiquidityUsd, 5_000);
    assert.equal(config.maxTop10HolderPct, 60);
    assert.equal(config.maxDevHolderPct, 25);
    assert.equal(config.maxBundlerHolderPct, 35);
    assert.equal(config.maxTransferFeePct, 5);
    assert.equal(config.maxRoundTripLossPct, 15);
    assert.ok(clampedFields.includes("minLiquidityUsd"));
    assert.ok(clampedFields.includes("maxTop10HolderPct"));
    assert.ok(clampedFields.includes("maxDevHolderPct"));
    assert.ok(clampedFields.includes("maxBundlerHolderPct"));
    assert.ok(clampedFields.includes("maxTransferFeePct"));
    assert.ok(clampedFields.includes("maxRoundTripLossPct"));

    // Valid values should not be clamped
    const valid = clampFilterConfig(
      { minLiquidityUsd: 35_000, maxTop10HolderPct: 30 },
      base
    );
    assert.equal(valid.config.minLiquidityUsd, 35_000);
    assert.equal(valid.config.maxTop10HolderPct, 30);
    assert.deepEqual(valid.clampedFields, []);

    // Range invariants: maxMarketCapUsd >= minMarketCapUsd & maxTokenAgeMinutes >= minTokenAgeMinutes
    const inverted = clampFilterConfig(
      { minMarketCapUsd: 1_000_000, maxMarketCapUsd: 200_000, minTokenAgeMinutes: 120, maxTokenAgeMinutes: 60 },
      base
    );
    assert.ok(inverted.config.maxMarketCapUsd >= inverted.config.minMarketCapUsd);
    assert.ok(inverted.config.maxTokenAgeMinutes >= inverted.config.minTokenAgeMinutes);
    assert.ok(inverted.clampedFields.includes("maxMarketCapUsd"));
    assert.ok(inverted.clampedFields.includes("maxTokenAgeMinutes"));

    // Out-of-bounds base config values must also be clamped even when partial omits them
    const corruptBase = {
      ...base,
      minLiquidityUsd: 100,
      maxTop10HolderPct: 99,
      maxRoundTripLossPct: 50,
    };
    const fromCorruptBase = clampFilterConfig({}, corruptBase);
    assert.equal(fromCorruptBase.config.minLiquidityUsd, 5_000);
    assert.equal(fromCorruptBase.config.maxTop10HolderPct, 60);
    assert.equal(fromCorruptBase.config.maxRoundTripLossPct, 15);
    assert.ok(fromCorruptBase.clampedFields.includes("minLiquidityUsd"));
    assert.ok(fromCorruptBase.clampedFields.includes("maxTop10HolderPct"));
    assert.ok(fromCorruptBase.clampedFields.includes("maxRoundTripLossPct"));
  });
});

describe("DEX Local Settings & Security Isolation", () => {
  it("saves masked DEX keys in .litrade.settings.json, blocks SSRF URLs, and never exposes SOLANA_BOT_PRIVATE_KEY", () => {
    const tmpFile = makeTempSettingsFile("keys-ssrf");
    const prevKey = process.env.SOLANA_BOT_PRIVATE_KEY;
    process.env.SOLANA_BOT_PRIVATE_KEY = "FAKE_SECRET_DO_NOT_LEAK";
    try {
      const pub = saveDexSettings(
        {
          heliusApiKey: "helius_1234567890abcdef",
          jupiterApiKey: "jup_1234567890abcdef",
          mobulaApiKey: "mob_1234567890abcdef",
          telegramBotToken: "123456:ABCDEF_telegram_token_secret",
          telegramChatId: "-1001234567890",
          discordWebhookUrl: "https://discord.com/api/webhooks/1/abc",
        },
        tmpFile
      );

      assert.equal(pub.hasHeliusApiKey, true);
      assert.ok(pub.heliusApiKeyMasked.includes("••••"));
      assert.equal(pub.heliusApiKeyMasked.includes("1234567890"), false);
      assert.equal(pub.hasJupiterApiKey, true);
      assert.ok(pub.jupiterApiKeyMasked.includes("••••"));
      assert.equal(pub.hasMobulaApiKey, true);
      assert.ok(pub.mobulaApiKeyMasked.includes("••••"));
      assert.equal(pub.hasTelegramBotToken, true);
      assert.ok(pub.telegramBotTokenMasked.includes("••••"));
      assert.equal(pub.telegramChatId, "-1001234567890");
      assert.equal(pub.hasDiscordWebhook, true);
      assert.ok(pub.discordWebhookUrlMasked.includes("discord.com"));

      // Private key must NEVER leak into public output, resolved DEX settings, or JSON file on disk
      assert.equal(JSON.stringify(pub).includes("FAKE_SECRET_DO_NOT_LEAK"), false);
      assert.equal(
        JSON.stringify(getResolvedDexSettings(tmpFile)).includes("FAKE_SECRET_DO_NOT_LEAK"),
        false
      );
      assert.equal(
        fs.readFileSync(tmpFile, "utf8").includes("FAKE_SECRET_DO_NOT_LEAK"),
        false
      );

      // Helius RPC/WS URL auto-construction
      const resolved = getResolvedDexSettings(tmpFile);
      assert.equal(
        resolved.heliusRpcUrl,
        "https://mainnet.helius-rpc.com/?api-key=helius_1234567890abcdef"
      );
      assert.equal(
        resolved.heliusWsUrl,
        "wss://mainnet.helius-rpc.com/?api-key=helius_1234567890abcdef"
      );

      // SSRF and protocol checks on Discord webhook & Helius custom RPC URL
      assert.throws(
        () =>
          saveDexSettings(
            { discordWebhookUrl: "http://169.254.169.254/latest" },
            tmpFile
          ),
        SettingsValidationError
      );
      assert.throws(
        () =>
          saveDexSettings(
            { discordWebhookUrl: "http://discord.com/api/webhooks/1/abc" },
            tmpFile
          ),
        SettingsValidationError
      );
      assert.throws(
        () =>
          saveDexSettings(
            { discordWebhookUrl: "https://127.0.0.1/hook" },
            tmpFile
          ),
        SettingsValidationError
      );
      assert.throws(
        () =>
          saveDexSettings(
            { discordWebhookUrl: "https://localhost/hook" },
            tmpFile
          ),
        SettingsValidationError
      );
      assert.throws(
        () =>
          saveDexSettings(
            { heliusRpcUrl: "http://169.254.169.254/latest/meta-data" },
            tmpFile
          ),
        SettingsValidationError
      );
      assert.throws(
        () =>
          saveDexSettings(
            { heliusRpcUrl: "http://10.0.0.5:8899" },
            tmpFile
          ),
        SettingsValidationError
      );
      assert.throws(
        () =>
          saveDexSettings(
            { heliusRpcUrl: "http://192.168.1.10:8899" },
            tmpFile
          ),
        SettingsValidationError
      );

      // Direct validateWebhookUrl helper checks
      assert.equal(
        validateWebhookUrl("https://discord.com/api/webhooks/1/abc"),
        "https://discord.com/api/webhooks/1/abc"
      );
      assert.throws(
        () => validateWebhookUrl("https://192.168.1.1/webhook"),
        SettingsValidationError
      );

      // Failed saves above must not corrupt existing saved webhook
      assert.equal(getPublicDexSettings(tmpFile).hasDiscordWebhook, true);

      // Reject any attempt to pass private key fields into saveDexSettings
      assert.throws(
        () =>
          saveDexSettings(
            {
              SOLANA_BOT_PRIVATE_KEY: "should_be_rejected",
            } as unknown as Parameters<typeof saveDexSettings>[0],
            tmpFile
          ),
        SettingsValidationError
      );

      // Individual clear flags preserve sibling DEX keys
      const afterClear = saveDexSettings({ clearMobulaApiKey: true }, tmpFile);
      assert.equal(afterClear.hasMobulaApiKey, false);
      assert.equal(afterClear.hasHeliusApiKey, true);
      assert.equal(afterClear.hasJupiterApiKey, true);
      assert.equal(afterClear.hasDiscordWebhook, true);
    } finally {
      if (prevKey === undefined) delete process.env.SOLANA_BOT_PRIVATE_KEY;
      else process.env.SOLANA_BOT_PRIVATE_KEY = prevKey;
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it("preserves AI and Market Data settings across DEX saves and preserves DEX settings across AI saves", () => {
    const tmpFile = makeTempSettingsFile("cross-save");
    try {
      // 1. Save AI + Market Data settings
      saveAiSettings(
        {
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          apiKey: "sk-openai-1234567890abcdef",
          timeoutMs: 30_000,
          marketDataProvider: "finnhub",
          marketDataApiKey: "finnhub-secret-1234567890",
        },
        tmpFile
      );

      // 2. Save DEX settings — AI + Market Data must stay intact
      saveDexSettings(
        {
          heliusApiKey: "helius_abcdef1234567890",
          jupiterApiKey: "jup_abcdef1234567890",
          discordWebhookUrl: "https://discord.com/api/webhooks/42/xyz",
        },
        tmpFile
      );

      const aiAfterDex = getResolvedAiSettings(tmpFile);
      const marketAfterDex = getResolvedMarketDataSettings(tmpFile);
      assert.equal(aiAfterDex.provider, "openai");
      assert.equal(aiAfterDex.model, "gpt-4o-mini");
      assert.equal(aiAfterDex.apiKey, "sk-openai-1234567890abcdef");
      assert.equal(marketAfterDex.provider, "finnhub");
      assert.equal(marketAfterDex.apiKey, "finnhub-secret-1234567890");

      // 3. Update AI settings — DEX settings must stay intact
      const aiPub = saveAiSettings(
        {
          model: "gpt-4.1-mini",
          timeoutMs: 25_000,
        },
        tmpFile
      );
      assert.equal(aiPub.model, "gpt-4.1-mini");
      assert.equal(getPublicAiSettings(tmpFile).hasApiKey, true);

      const dexAfterAi = getResolvedDexSettings(tmpFile);
      assert.equal(dexAfterAi.heliusApiKey, "helius_abcdef1234567890");
      assert.equal(dexAfterAi.jupiterApiKey, "jup_abcdef1234567890");
      assert.equal(
        dexAfterAi.discordWebhookUrl,
        "https://discord.com/api/webhooks/42/xyz"
      );
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it("masks custom RPC query/path tokens cleanly, blocks trailing-dot/sub.localhost SSRF, preserves empty heliusRpcUrl, and rejects top-level private keys in saveAiSettings", () => {
    const tmpFile = makeTempSettingsFile("hardening-r1");
    try {
      // 1. Custom RPC URL with query-param key must mask without percent-encoding ••••
      const withQueryRpc = saveDexSettings(
        {
          heliusRpcUrl:
            "https://mainnet.helius-rpc.com/?api-key=secret_query_key_123456&cluster=mainnet",
        },
        tmpFile
      );
      assert.equal(
        withQueryRpc.heliusRpcUrlCustom,
        "https://mainnet.helius-rpc.com?api-key=••••&cluster=mainnet"
      );
      assert.equal(withQueryRpc.heliusRpcUrlCustom.includes("%E2%80%A2"), false);
      assert.equal(
        withQueryRpc.heliusRpcUrlCustom.includes("secret_query_key_123456"),
        false
      );

      // 2. Custom RPC URL with path-embedded token must mask non-root path segments
      const withPathRpc = saveDexSettings(
        {
          heliusRpcUrl:
            "https://solana-mainnet.g.alchemy.com/v2/alchemy_secret_token_999",
        },
        tmpFile
      );
      assert.equal(
        withPathRpc.heliusRpcUrlCustom,
        "https://solana-mainnet.g.alchemy.com/••••"
      );
      assert.equal(
        withPathRpc.heliusRpcUrlCustom.includes("alchemy_secret_token_999"),
        false
      );
      assert.equal(withPathRpc.heliusRpcUrlCustom.includes("/v2/"), false);

      // 3. Passing heliusRpcUrl: "" without clearHeliusRpcUrl must preserve saved custom RPC URL
      const afterEmptyRpc = saveDexSettings({ heliusRpcUrl: "" }, tmpFile);
      assert.equal(
        afterEmptyRpc.heliusRpcUrlCustom,
        "https://solana-mainnet.g.alchemy.com/••••"
      );
      assert.equal(
        getResolvedDexSettings(tmpFile).heliusRpcUrl,
        "https://solana-mainnet.g.alchemy.com/v2/alchemy_secret_token_999"
      );

      // Explicit clearHeliusRpcUrl: true clears it cleanly
      const afterClearRpc = saveDexSettings(
        { clearHeliusRpcUrl: true },
        tmpFile
      );
      assert.equal(afterClearRpc.heliusRpcUrlCustom, "");
      assert.equal(getResolvedDexSettings(tmpFile).heliusRpcUrl, "");

      // 4. Default Helius RPC/WS interpolation encodes special characters safely
      saveDexSettings({ heliusApiKey: "key+with&special=chars" }, tmpFile);
      const resolvedEncoded = getResolvedDexSettings(tmpFile);
      assert.equal(
        resolvedEncoded.heliusRpcUrl,
        "https://mainnet.helius-rpc.com/?api-key=key%2Bwith%26special%3Dchars"
      );
      assert.equal(
        resolvedEncoded.heliusWsUrl,
        "wss://mainnet.helius-rpc.com/?api-key=key%2Bwith%26special%3Dchars"
      );

      // 5. SSRF trailing-dot & *.localhost & .local/.internal bypass regression checks
      for (const badWebhook of [
        "https://localhost./hook",
        "https://sub.localhost/hook",
        "https://sub.localhost./hook",
        "https://metadata.google.internal./",
        "https://printer.local./",
      ]) {
        assert.throws(
          () => validateWebhookUrl(badWebhook),
          SettingsValidationError,
          `Expected validateWebhookUrl to reject ${badWebhook}`
        );
        assert.throws(
          () => saveDexSettings({ discordWebhookUrl: badWebhook }, tmpFile),
          SettingsValidationError,
          `Expected saveDexSettings to reject webhook ${badWebhook}`
        );
      }

      for (const badRpc of [
        "https://metadata.google.internal./",
        "https://printer.local./",
      ]) {
        assert.throws(
          () => saveDexSettings({ heliusRpcUrl: badRpc }, tmpFile),
          SettingsValidationError,
          `Expected saveDexSettings to reject RPC ${badRpc}`
        );
      }

      // 6. Top-level SOLANA_BOT_PRIVATE_KEY on saveAiSettings must throw SettingsValidationError
      assert.throws(
        () =>
          saveAiSettings(
            {
              SOLANA_BOT_PRIVATE_KEY: "top_level_secret_should_throw",
            } as unknown as Parameters<typeof saveAiSettings>[0],
            tmpFile
          ),
        SettingsValidationError
      );
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});
