import { NextResponse } from "next/server";
import {
  resolveDexSettingsWithDraft,
  SettingsValidationError,
} from "@/lib/aiSettings";
import { DEX_NO_STORE } from "@/lib/dex/apiBridge";
import { type DexProviderId, testDexProviderConnection } from "@/lib/dex/clients";
import { sendDexNotification } from "@/lib/dex/notifier";
import { fetchWalletSolBalance, loadBurnerKeypairFromEnv } from "@/lib/dex/solanaWallet";
import type { DexResolvedSettings, DexSettingsUpdateInput } from "@/lib/dex/types";
import { parseSameOriginJson } from "@/lib/requestGuard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const API_PROVIDERS: readonly DexProviderId[] = ["dexscreener", "helius", "mobula", "jupiter"];

function json(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: DEX_NO_STORE });
}

async function testWallet(settings: DexResolvedSettings): Promise<NextResponse> {
  // Public key only: the secret stays inside loadBurnerKeypairFromEnv.
  const wallet = loadBurnerKeypairFromEnv();
  if (!wallet.configured || !wallet.publicKey) {
    return json({
      ok: false,
      configured: false,
      publicKey: null,
      balanceSol: null,
      error: wallet.error ?? "SOLANA_BOT_PRIVATE_KEY belum diatur di .env.local.",
    });
  }
  if (!settings.heliusRpcUrl) {
    return json({
      ok: false,
      configured: true,
      publicKey: wallet.publicKey,
      balanceSol: null,
      error: "Isi Helius API key atau Custom RPC URL untuk membaca saldo burner wallet.",
    });
  }
  try {
    const balanceSol = await fetchWalletSolBalance(settings.heliusRpcUrl, wallet.publicKey);
    return json({ ok: true, configured: true, publicKey: wallet.publicKey, balanceSol });
  } catch (err) {
    return json({
      ok: false,
      configured: true,
      publicKey: wallet.publicKey,
      balanceSol: null,
      error: err instanceof Error ? err.message : "Gagal membaca saldo burner wallet.",
    });
  }
}

async function testWebhook(settings: DexResolvedSettings): Promise<NextResponse> {
  if (!settings.telegramBotToken && !settings.telegramChatId && !settings.discordWebhookUrl) {
    return json(
      { ok: false, error: "Belum ada Telegram Bot/Chat ID atau Discord Webhook yang diisi." },
      400
    );
  }
  const res = await sendDexNotification(settings, {
    kind: "TEST",
    title: "Tes Notifikasi LiTrade DEX Bot",
    lines: ["Jika pesan ini masuk, notifikasi DEX Bot sudah terhubung."],
  });
  return json({
    ok: !res.error && res.telegramOk !== false && res.discordOk !== false,
    ...res,
  });
}

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = await parseSameOriginJson(request, {
    invalidObjectError: "Payload tes koneksi DEX harus berupa objek JSON.",
  });
  if (!parsed.ok) {
    return json({ ok: false, error: parsed.error }, parsed.status);
  }

  const { provider, dex } = parsed.data;
  if (dex !== undefined && (!dex || typeof dex !== "object" || Array.isArray(dex))) {
    return json({ ok: false, error: 'Bagian "dex" harus berupa objek.' }, 400);
  }

  let settings: DexResolvedSettings;
  try {
    // Draft keys from the form are tested in memory only, never saved here.
    settings = resolveDexSettingsWithDraft((dex ?? {}) as DexSettingsUpdateInput);
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      return json({ ok: false, error: err.message }, 400);
    }
    return json({ ok: false, error: "Gagal membaca pengaturan DEX." }, 500);
  }

  if (provider === "wallet") return testWallet(settings);
  if (provider === "webhook") return testWebhook(settings);
  if (API_PROVIDERS.includes(provider as DexProviderId)) {
    return json({ ...(await testDexProviderConnection(provider as DexProviderId, settings)) });
  }
  return json(
    {
      ok: false,
      error: 'Parameter "provider" harus dexscreener, helius, mobula, jupiter, webhook, atau wallet.',
    },
    400
  );
}
