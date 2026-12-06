"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  PlugZap,
  RefreshCw,
  Send,
  Trash2,
  Wallet,
} from "lucide-react";
import type { DexSettingsPublic, DexSettingsUpdateInput } from "@/lib/dex/types";
import { formatSol, solscanUrl } from "./dexClient";

/** Secret-ish fields: empty input keeps the saved value; the clear flag removes it. */
type SecretField =
  | "jupiterApiKey"
  | "heliusApiKey"
  | "heliusRpcUrl"
  | "mobulaApiKey"
  | "telegramBotToken"
  | "discordWebhookUrl";

type TestProvider = "dexscreener" | "jupiter" | "helius" | "mobula" | "webhook" | "wallet";

export interface DexSettingsDraft {
  values: Record<SecretField, string>;
  clear: Record<SecretField, boolean>;
  telegramChatId: string;
}

interface TestState {
  loading: boolean;
  ok?: boolean;
  text?: string;
}

interface WalletState {
  loading: boolean;
  configured?: boolean;
  publicKey?: string | null;
  balanceSol?: number | null;
  error?: string;
}

const SECRET_FIELDS: SecretField[] = [
  "jupiterApiKey",
  "heliusApiKey",
  "heliusRpcUrl",
  "mobulaApiKey",
  "telegramBotToken",
  "discordWebhookUrl",
];

const CLEAR_FLAGS: Record<SecretField, keyof DexSettingsUpdateInput> = {
  jupiterApiKey: "clearJupiterApiKey",
  heliusApiKey: "clearHeliusApiKey",
  heliusRpcUrl: "clearHeliusRpcUrl",
  mobulaApiKey: "clearMobulaApiKey",
  telegramBotToken: "clearTelegramBotToken",
  discordWebhookUrl: "clearDiscordWebhookUrl",
};

const FIELD_LABELS: Record<SecretField, string> = {
  jupiterApiKey: "Jupiter API Key",
  heliusApiKey: "Helius API Key",
  heliusRpcUrl: "Custom RPC URL (opsional)",
  mobulaApiKey: "Mobula API Key",
  telegramBotToken: "Telegram Bot Token",
  discordWebhookUrl: "Discord Webhook URL",
};

export function createDexSettingsDraft(pub: DexSettingsPublic | null): DexSettingsDraft {
  const blank = Object.fromEntries(SECRET_FIELDS.map((k) => [k, ""])) as Record<SecretField, string>;
  const noClear = Object.fromEntries(SECRET_FIELDS.map((k) => [k, false])) as Record<SecretField, boolean>;
  return { values: blank, clear: noClear, telegramChatId: pub?.telegramChatId ?? "" };
}

/** Payload for POST /api/settings `{ dex }` and for /api/settings/test-dex drafts (tested in memory only). */
export function buildDexSettingsPayload(
  draft: DexSettingsDraft,
  pub: DexSettingsPublic | null
): DexSettingsUpdateInput {
  const out: Record<string, unknown> = {};
  for (const key of SECRET_FIELDS) {
    const value = draft.values[key].trim();
    if (value) out[key] = value;
    else if (draft.clear[key]) out[CLEAR_FLAGS[key]] = true;
  }
  if (draft.telegramChatId.trim() !== (pub?.telegramChatId ?? "")) {
    out.telegramChatId = draft.telegramChatId.trim();
  }
  return out as DexSettingsUpdateInput;
}

function savedValue(pub: DexSettingsPublic | null, key: SecretField): { has: boolean; masked: string } {
  if (!pub) return { has: false, masked: "" };
  switch (key) {
    case "jupiterApiKey":
      return { has: pub.hasJupiterApiKey, masked: pub.jupiterApiKeyMasked };
    case "heliusApiKey":
      return { has: pub.hasHeliusApiKey, masked: pub.heliusApiKeyMasked };
    case "heliusRpcUrl":
      return { has: Boolean(pub.heliusRpcUrlCustom), masked: pub.heliusRpcUrlCustom };
    case "mobulaApiKey":
      return { has: pub.hasMobulaApiKey, masked: pub.mobulaApiKeyMasked };
    case "telegramBotToken":
      return { has: pub.hasTelegramBotToken, masked: pub.telegramBotTokenMasked };
    case "discordWebhookUrl":
      return { has: pub.hasDiscordWebhook, masked: pub.discordWebhookUrlMasked };
  }
}

const INPUT_CLASS =
  "w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] pl-3 pr-10 py-2 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none font-mono disabled:opacity-60";
const TEST_BTN_CLASS =
  "inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-1.5 text-xs font-semibold text-[#14221c] hover:bg-[#f3ebd9] disabled:opacity-50 transition cursor-pointer";

function ExtLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-0.5 font-semibold text-[#9a5b13] hover:underline"
    >
      {children}
      <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function TestResult({ state }: { state?: TestState }) {
  if (!state || state.loading || state.ok === undefined) return null;
  return (
    <p
      className={`rounded-sm border px-2.5 py-1.5 text-[11px] ${
        state.ok
          ? "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]"
          : "border-[#9a5b13]/45 bg-[#fdf5e6] text-[#854d0e]"
      }`}
    >
      {state.text}
    </p>
  );
}

interface DexSettingsSectionProps {
  pub: DexSettingsPublic | null;
  draft: DexSettingsDraft;
  onChange: (next: DexSettingsDraft) => void;
  disabled: boolean;
}

export default function DexSettingsSection({ pub, draft, onChange, disabled }: DexSettingsSectionProps) {
  const [show, setShow] = useState<Partial<Record<SecretField, boolean>>>({});
  const [tests, setTests] = useState<Partial<Record<TestProvider, TestState>>>({});
  const [wallet, setWallet] = useState<WalletState>({ loading: false });
  const abortRef = useRef<AbortController | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // Reset (not just abort) so a StrictMode remount or reopen never reuses an aborted controller.
  useEffect(
    () => () => {
      abortRef.current?.abort();
      abortRef.current = null;
    },
    []
  );

  const postTest = useCallback(
    async (provider: TestProvider): Promise<Record<string, unknown>> => {
      abortRef.current ??= new AbortController();
      const res = await fetch("/api/settings/test-dex", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, dex: buildDexSettingsPayload(draftRef.current, pub) }),
        signal: abortRef.current.signal,
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok && typeof body.ok !== "boolean") {
        return { ok: false, error: typeof body.error === "string" ? body.error : `HTTP ${res.status}` };
      }
      return body;
    },
    [pub]
  );

  const checkWallet = useCallback(async () => {
    setWallet({ loading: true });
    try {
      const body = await postTest("wallet");
      setWallet({
        loading: false,
        configured: body.configured === true,
        publicKey: typeof body.publicKey === "string" ? body.publicKey : null,
        balanceSol: typeof body.balanceSol === "number" ? body.balanceSol : null,
        error: typeof body.error === "string" ? body.error : undefined,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setWallet({ loading: false, error: "Gagal memeriksa burner wallet." });
    }
  }, [postTest]);

  // Read-only burner status (public key + balance only) whenever the tab opens.
  useEffect(() => {
    void checkWallet();
  }, [checkWallet]);

  async function runTest(provider: TestProvider) {
    setTests((t) => ({ ...t, [provider]: { loading: true } }));
    try {
      const body = await postTest(provider);
      const ok = body.ok === true;
      let text: string;
      if (provider === "webhook") {
        const parts = [
          body.telegramOk === undefined ? null : `Telegram ${body.telegramOk ? "OK" : "gagal"}`,
          body.discordOk === undefined ? null : `Discord ${body.discordOk ? "OK" : "gagal"}`,
        ].filter(Boolean);
        text = [ok ? "Notifikasi terkirim." : "Notifikasi gagal.", parts.join(" · "), body.error].filter(Boolean).join(" ");
      } else {
        const latency = typeof body.latencyMs === "number" && body.latencyMs > 0 ? ` · ${body.latencyMs} ms` : "";
        text = ok
          ? `Terhubung${latency}${typeof body.detail === "string" ? ` · ${body.detail}` : ""}`
          : `Gagal${latency}: ${typeof body.error === "string" ? body.error : "tidak diketahui"}`;
      }
      setTests((t) => ({ ...t, [provider]: { loading: false, ok, text } }));
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setTests((t) => ({ ...t, [provider]: { loading: false, ok: false, text: "Tidak dapat menghubungi server." } }));
    }
  }

  const setValue = (key: SecretField, value: string) =>
    onChange({
      ...draft,
      values: { ...draft.values, [key]: value },
      clear: { ...draft.clear, [key]: value.trim() ? false : draft.clear[key] },
    });
  const setClear = (key: SecretField, clear: boolean) =>
    onChange({ ...draft, values: { ...draft.values, [key]: "" }, clear: { ...draft.clear, [key]: clear } });

  const secretInput = (key: SecretField, placeholder: string, hint?: React.ReactNode) => {
    const saved = savedValue(pub, key);
    const id = `dex-setting-${key}`;
    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={id} className="block text-xs font-bold text-[#14221c]">
            {FIELD_LABELS[key]}
          </label>
          {saved.has &&
            (draft.clear[key] ? (
              <button
                type="button"
                onClick={() => setClear(key, false)}
                className="text-[11px] font-bold text-[#9a5b13] hover:text-[#b45309] transition cursor-pointer"
              >
                Batal Hapus
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setClear(key, true)}
                disabled={disabled}
                className="inline-flex items-center gap-1 rounded border border-[#b91c1c]/45 bg-[#fcecec] px-2 py-0.5 text-[11px] font-semibold text-[#991b1b] hover:bg-[#f8d7d7] transition cursor-pointer"
              >
                <Trash2 className="h-3 w-3" />
                Hapus
              </button>
            ))}
        </div>
        <div className="relative">
          <input
            id={id}
            type={show[key] ? "text" : "password"}
            value={draft.values[key]}
            onChange={(e) => setValue(key, e.target.value)}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              draft.clear[key]
                ? "Akan dihapus saat disimpan"
                : saved.has
                  ? `Tersimpan: ${saved.masked} (kosongkan jika tetap)`
                  : placeholder
            }
            className={INPUT_CLASS}
          />
          <button
            type="button"
            onClick={() => setShow((s) => ({ ...s, [key]: !s[key] }))}
            aria-label={show[key] ? `Sembunyikan ${FIELD_LABELS[key]}` : `Tampilkan ${FIELD_LABELS[key]}`}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[#5c584e] hover:text-[#14221c] transition cursor-pointer"
          >
            {show[key] ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
        {hint && <p className="text-[11px] text-[#5c584e]">{hint}</p>}
      </div>
    );
  };

  const testButton = (provider: TestProvider, label: string, Icon = PlugZap) => (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => void runTest(provider)}
        disabled={disabled || tests[provider]?.loading}
        className={TEST_BTN_CLASS}
      >
        {tests[provider]?.loading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#b45309]" />
        ) : (
          <Icon className="h-3.5 w-3.5 text-[#b45309]" />
        )}
        {label}
      </button>
      <TestResult state={tests[provider]} />
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Free Tier guide */}
      <div className="rounded-sm border border-[#157347]/40 bg-[#e7f5ee] px-3.5 py-3 text-xs text-[#14221c] leading-relaxed space-y-1.5">
        <strong className="text-[#0f5b38]">Panduan Free Tier (semua gratis untuk mulai):</strong>
        <ol className="list-decimal space-y-0.5 pl-4 text-[11px]">
          <li>
            <strong>Jupiter</strong> (quote &amp; swap): buat API key gratis di <ExtLink href="https://portal.jup.ag">portal.jup.ag</ExtLink>
            {" "}— batas ±1 request/detik.
          </li>
          <li>
            <strong>Helius</strong> (RPC Solana, saldo &amp; safety on-chain): daftar di{" "}
            <ExtLink href="https://www.helius.dev">helius.dev</ExtLink> — paket Free ±1 juta kredit/bulan.
          </li>
          <li>
            <strong>Mobula</strong> (data holder dev/bundler): key di <ExtLink href="https://mobula.io">mobula.io</ExtLink> —
            opsional di Paper, <strong>wajib</strong> di Live.
          </li>
          <li>Tempel key di bawah → Tes Koneksi → Simpan. Helius WebSocket tetap OFF agar kredit awet.</li>
        </ol>
      </div>

      {/* DexScreener */}
      <div className="space-y-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-bold text-[#14221c]">DexScreener (sumber token baru)</span>
          <span className="rounded-sm border border-[#157347] bg-[#e7f5ee] px-1.5 py-0.5 text-[10px] font-bold text-[#0f5b38]">
            Gratis · Tanpa API Key
          </span>
        </div>
        {testButton("dexscreener", "Tes Koneksi DexScreener")}
      </div>

      {/* Provider keys */}
      <div className="space-y-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3">
        {secretInput("jupiterApiKey", "Tempel API key dari portal.jup.ag")}
        {testButton("jupiter", "Tes Koneksi Jupiter (quote SOL → USDC)")}
      </div>

      <div className="space-y-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3">
        {secretInput("heliusApiKey", "Tempel API key dari dashboard Helius")}
        {secretInput(
          "heliusRpcUrl",
          "https://... (kosongkan untuk RPC Helius otomatis)",
          "Hanya isi jika memakai RPC lain. RPC & WebSocket mainnet Helius dibuat otomatis dari API key."
        )}
        {testButton("helius", "Tes Koneksi Helius")}
      </div>

      <div className="space-y-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3">
        {secretInput("mobulaApiKey", "Tempel API key Mobula", "Opsional di Paper · wajib untuk Live (cek dev/bundler holder).")}
        {testButton("mobula", "Tes Koneksi Mobula")}
      </div>

      {/* Notifications */}
      <div className="space-y-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3">
        <div className="text-xs font-bold text-[#14221c]">Notifikasi Webhook (Opsional)</div>
        {secretInput("telegramBotToken", "123456:ABC... dari @BotFather")}
        <div className="space-y-1">
          <label htmlFor="dex-setting-telegramChatId" className="block text-xs font-bold text-[#14221c]">
            Telegram Chat ID
          </label>
          <input
            id="dex-setting-telegramChatId"
            type="text"
            value={draft.telegramChatId}
            onChange={(e) => onChange({ ...draft, telegramChatId: e.target.value })}
            disabled={disabled}
            maxLength={64}
            autoComplete="off"
            placeholder="mis. 123456789"
            className={INPUT_CLASS}
          />
        </div>
        {secretInput("discordWebhookUrl", "https://discord.com/api/webhooks/...")}
        {testButton("webhook", "Tes Notifikasi", Send)}
      </div>

      {/* Burner wallet (read-only) */}
      <div className="space-y-2 rounded-sm border-2 border-[#b91c1c]/60 bg-[#fffdf8] p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#14221c]">
            <Wallet className="h-4 w-4 text-[#b91c1c]" /> Status Burner Wallet (Mode Live) — hanya baca
          </span>
          <button
            type="button"
            onClick={() => void checkWallet()}
            disabled={wallet.loading}
            aria-label="Cek ulang burner wallet"
            className="rounded p-1 text-[#5c584e] hover:text-[#14221c] disabled:opacity-50 transition cursor-pointer"
          >
            {wallet.loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
        </div>
        <dl className="space-y-1 text-[11px]">
          <div className="flex justify-between gap-2">
            <dt className="text-[#5c584e]">SOLANA_BOT_PRIVATE_KEY</dt>
            <dd className={`font-bold ${wallet.configured ? "text-[#157347]" : "text-[#991b1b]"}`}>
              {wallet.loading ? "memeriksa..." : wallet.configured ? (
                <span className="inline-flex items-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5" /> Terdeteksi di .env.local
                </span>
              ) : (
                "Belum diatur"
              )}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-[#5c584e]">Alamat publik</dt>
            <dd className="min-w-0 truncate font-mono text-[#14221c]">
              {wallet.publicKey ? (
                <ExtLink href={solscanUrl("account", wallet.publicKey)}>{wallet.publicKey}</ExtLink>
              ) : (
                "-"
              )}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-[#5c584e]">Saldo</dt>
            <dd className="font-mono font-bold tabular-nums text-[#14221c]">{formatSol(wallet.balanceSol)}</dd>
          </div>
        </dl>
        {wallet.error && <p className="text-[11px] text-[#854d0e]">{wallet.error}</p>}
        <div className="flex items-start gap-2 rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-2.5 py-2 text-[11px] leading-relaxed text-[#991b1b]">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p>
              <strong>Jangan pernah menempel private key di browser.</strong> LiTrade tidak punya kolom private key dan tidak
              akan memintanya di sini.
            </p>
            <ol className="list-decimal space-y-0.5 pl-4">
              <li>Buat wallet Solana BARU khusus bot (burner) — jangan pakai wallet utama Anda.</li>
              <li>Isi saldo kecil saja (mis. 0,1–0,3 SOL) yang siap hilang.</li>
              <li>
                Tambahkan ke file <code className="font-mono">.env.local</code> di folder LiTrade:{" "}
                <code className="font-mono">SOLANA_BOT_PRIVATE_KEY=&lt;private key base58&gt;</code>
              </li>
              <li>
                Restart <code className="font-mono">npm run dev:dex</code>, lalu klik tombol cek ulang di atas.
              </li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
