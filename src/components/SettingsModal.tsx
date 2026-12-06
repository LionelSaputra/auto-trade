"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  Cpu,
  Database,
  Eye,
  EyeOff,
  Loader2,
  PlugZap,
  Save,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import DexSettingsSection, {
  buildDexSettingsPayload,
  createDexSettingsDraft,
  type DexSettingsDraft,
} from "@/components/dex/DexSettingsSection";
import type { DexSettingsPublic } from "@/lib/dex/types";
import type {
  AiSettingsPublic,
  AiSettingsUpdateInput,
  AiTestConnectionResult,
  LlmProvider,
  MarketDataProvider,
  MarketDataTestResult,
} from "@/lib/types";

type SettingsTab = "ai" | "market" | "dex";

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  /** Tab to show when the modal opens (e.g. "dex" from the DEX Bot workspace). */
  initialTab?: SettingsTab;
}

type PresetId = "anthropic" | "openai" | "openrouter" | "ollama" | "custom";

interface PresetDefinition {
  id: PresetId;
  label: string;
  provider?: LlmProvider;
  baseUrl?: string;
  model?: string;
}

const PRESETS: PresetDefinition[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-3-5-sonnet-latest",
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-3.5-sonnet",
  },
  {
    id: "ollama",
    label: "Ollama Lokal",
    provider: "openai",
    baseUrl: "http://localhost:11434/v1",
    model: "llama3.1",
  },
  {
    id: "custom",
    label: "Custom / Proxy",
  },
];

function detectPreset(provider: LlmProvider, baseUrl: string): PresetId {
  const normalized = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (
    provider === "anthropic" &&
    normalized === "https://api.anthropic.com"
  ) {
    return "anthropic";
  }
  if (provider === "openai" && normalized === "https://api.openai.com/v1") {
    return "openai";
  }
  if (provider === "openai" && normalized === "https://openrouter.ai/api/v1") {
    return "openrouter";
  }
  if (
    provider === "openai" &&
    (normalized === "http://localhost:11434/v1" ||
      normalized === "http://127.0.0.1:11434/v1")
  ) {
    return "ollama";
  }
  return "custom";
}

function sourceLabel(source: AiSettingsPublic["source"]): string {
  if (source === "file") return "File lokal (.litrade.settings.json)";
  if (source === "env") return "Variabel environment (.env)";
  return "Default (belum ada API key)";
}

export default function SettingsModal({
  open,
  onClose,
  onSaved,
  initialTab,
}: SettingsModalProps) {
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(true);
  const [provider, setProvider] = useState<LlmProvider>("anthropic");
  const [baseUrl, setBaseUrl] = useState("https://api.anthropic.com");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [apiKeyMasked, setApiKeyMasked] = useState("");
  const [source, setSource] = useState<AiSettingsPublic["source"]>("none");
  const [model, setModel] = useState("claude-3-5-sonnet-latest");
  const [timeoutSec, setTimeoutSec] = useState<string>("45");
  const [activePreset, setActivePreset] = useState<PresetId>("anthropic");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("ai");
  const [dexPublic, setDexPublic] = useState<DexSettingsPublic | null>(null);
  const [dexDraft, setDexDraft] = useState<DexSettingsDraft>(() =>
    createDexSettingsDraft(null)
  );

  const [marketDataProvider, setMarketDataProvider] =
    useState<MarketDataProvider>("none");
  const [marketDataApiKey, setMarketDataApiKey] = useState("");
  const [showMarketKey, setShowMarketKey] = useState(false);
  const [clearMarketKey, setClearMarketKey] = useState(false);
  const [hasMarketKey, setHasMarketKey] = useState(false);
  const [marketKeyMasked, setMarketKeyMasked] = useState("");

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiTestConnectionResult | null>(
    null
  );
  const [testingMarket, setTestingMarket] = useState(false);
  const [marketTestResult, setMarketTestResult] =
    useState<MarketDataTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const [reloadKey, setReloadKey] = useState<number>(0);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  // Clear pending timers & in-flight test requests on unmount
  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
      }
      testAbortRef.current?.abort();
    };
  }, []);

  // Load current settings whenever modal opens; abort & reset in-flight tests on close
  useEffect(() => {
    if (!open) {
      testAbortRef.current?.abort();
      testAbortRef.current = null;
      setTesting(false);
      setTestingMarket(false);
      return;
    }

    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    const controller = new AbortController();

    async function fetchSettings() {
      setLoading(true);
      setLoadError(null);
      setTestResult(null);
      setMarketTestResult(null);
      setSaveError(null);
      setSaveSuccess(false);
      setApiKey("");
      setShowApiKey(false);
      setClearApiKey(false);
      setMarketDataApiKey("");
      setShowMarketKey(false);
      setClearMarketKey(false);

      try {
        const res = await fetch("/api/settings", {
          cache: "no-store",
          signal: controller.signal,
        });
        const body = (await res.json().catch(() => ({}))) as Partial<
          AiSettingsPublic & { error?: string }
        >;
        if (!res.ok) {
          throw new Error(body.error ?? `Gagal memuat pengaturan (HTTP ${res.status})`);
        }
        if (controller.signal.aborted) return;

        const nextProvider: LlmProvider =
          body.provider === "openai" ? "openai" : "anthropic";
        const nextBaseUrl =
          typeof body.baseUrl === "string" && body.baseUrl.trim()
            ? body.baseUrl
            : "https://api.anthropic.com";
        const nextModel =
          typeof body.model === "string" && body.model.trim()
            ? body.model
            : "claude-3-5-sonnet-latest";
        const nextTimeoutMs =
          typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
            ? body.timeoutMs
            : 45_000;
        const clampedSec = Math.min(
          120,
          Math.max(3, Math.round(nextTimeoutMs / 1000))
        );

        setEnabled(body.enabled !== false);
        setProvider(nextProvider);
        setBaseUrl(nextBaseUrl);
        setModel(nextModel);
        setTimeoutSec(String(clampedSec));
        setHasApiKey(Boolean(body.hasApiKey));
        setApiKeyMasked(body.apiKeyMasked ?? "");
        setSource(body.source ?? "none");
        setActivePreset(detectPreset(nextProvider, nextBaseUrl));
        const nextMdProvider: MarketDataProvider =
          body.marketDataProvider === "finnhub" ||
          body.marketDataProvider === "fmp"
            ? body.marketDataProvider
            : "none";
        setMarketDataProvider(nextMdProvider);
        setHasMarketKey(Boolean(body.hasMarketDataApiKey));
        setMarketKeyMasked(body.marketDataApiKeyMasked ?? "");
        setDexPublic(body.dex ?? null);
        setDexDraft(createDexSettingsDraft(body.dex ?? null));
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setLoadError(
          err instanceof Error
            ? err.message
            : "Gagal memuat pengaturan AI dari server."
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void fetchSettings();
    return () => controller.abort();
  }, [open, reloadKey]);

  useEffect(() => {
    if (open && initialTab) setSettingsTab(initialTab);
  }, [open, initialTab]);

  // Close on Escape key
  useEffect(() => {
    if (!open) return;

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !saving) {
        onClose();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  function buildPayload(): AiSettingsUpdateInput {
    const parsedSec = Number(timeoutSec);
    const clampedSec = Number.isFinite(parsedSec)
      ? Math.min(120, Math.max(3, Math.round(parsedSec)))
      : 45;

    const payload: AiSettingsUpdateInput = {
      enabled,
      provider,
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      timeoutMs: clampedSec * 1000,
      marketDataProvider,
    };

    const trimmedKey = apiKey.trim();
    if (trimmedKey.length > 0) {
      payload.apiKey = trimmedKey;
    } else if (clearApiKey) {
      payload.clearApiKey = true;
    }

    const trimmedMarketKey = marketDataApiKey.trim();
    if (trimmedMarketKey.length > 0) {
      payload.marketDataApiKey = trimmedMarketKey;
    } else if (clearMarketKey) {
      payload.clearMarketDataApiKey = true;
    }

    return payload;
  }

  function handleSelectPreset(preset: PresetDefinition) {
    setActivePreset(preset.id);
    setTestResult(null);
    setSaveError(null);
    if (preset.provider) {
      setProvider(preset.provider);
    }
    if (preset.baseUrl) {
      setBaseUrl(preset.baseUrl);
    }
    if (preset.model) {
      setModel(preset.model);
    }
  }

  async function handleTestConnection() {
    if (loadError) return;
    testAbortRef.current?.abort();
    const controller = new AbortController();
    testAbortRef.current = controller;
    setTesting(true);
    setTestResult(null);
    setSaveError(null);

    try {
      const res = await fetch("/api/settings/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildPayload()),
        signal: controller.signal,
      });

      const body = (await res.json().catch(() => ({}))) as Partial<
        AiTestConnectionResult & { error?: string }
      >;

      if (controller.signal.aborted) return;

      if (!res.ok && typeof body.ok !== "boolean") {
        setTestResult({
          ok: false,
          provider,
          model: model.trim() || "-",
          baseUrlHost: baseUrl.trim() || "-",
          latencyMs: 0,
          error: body.error ?? `Permintaan tes gagal (HTTP ${res.status}).`,
        });
        return;
      }

      setTestResult({
        ok: Boolean(body.ok),
        provider: body.provider ?? provider,
        model: body.model ?? (model.trim() || "-"),
        baseUrlHost: body.baseUrlHost ?? (baseUrl.trim() || "-"),
        latencyMs: typeof body.latencyMs === "number" ? body.latencyMs : 0,
        replyPreview: body.replyPreview,
        error: body.error,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setTestResult({
        ok: false,
        provider,
        model: model.trim() || "-",
        baseUrlHost: baseUrl.trim() || "-",
        latencyMs: 0,
        error:
          err instanceof Error
            ? err.message
            : "Gagal menghubungi endpoint tes koneksi.",
      });
    } finally {
      if (!controller.signal.aborted) {
        setTesting(false);
      }
    }
  }

  async function handleTestMarketData() {
    if (loadError) return;
    testAbortRef.current?.abort();
    const controller = new AbortController();
    testAbortRef.current = controller;
    setTestingMarket(true);
    setMarketTestResult(null);
    setSaveError(null);
    try {
      const payload: {
        marketDataProvider: MarketDataProvider;
        marketDataApiKey?: string;
        clearMarketDataApiKey?: boolean;
      } = { marketDataProvider };
      if (marketDataApiKey.trim()) {
        payload.marketDataApiKey = marketDataApiKey.trim();
      } else if (clearMarketKey) {
        payload.clearMarketDataApiKey = true;
      }
      const res = await fetch("/api/settings/test-market-data", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => ({}))) as Partial<
        MarketDataTestResult & { error?: string }
      >;
      if (controller.signal.aborted) return;
      setMarketTestResult({
        ok: Boolean(body.ok),
        provider: body.provider ?? marketDataProvider,
        latencyMs: typeof body.latencyMs === "number" ? body.latencyMs : 0,
        sampleNote: body.sampleNote,
        error: body.error,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setMarketTestResult({
        ok: false,
        provider: marketDataProvider,
        latencyMs: 0,
        error:
          err instanceof Error
            ? err.message
            : "Gagal menguji koneksi Data Pasar.",
      });
    } finally {
      if (!controller.signal.aborted) {
        setTestingMarket(false);
      }
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (loadError) return;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(false);

    try {
      // A DEX-only save sends just `dex` (env-derived AI values stay unpersisted); otherwise
      // typed edits from both tabs go together so neither is silently dropped.
      const dex = buildDexSettingsPayload(dexDraft, dexPublic);
      const aiDirty = Boolean(
        apiKey.trim() || clearApiKey || marketDataApiKey.trim() || clearMarketKey
      );
      const payload =
        settingsTab === "dex" && !aiDirty
          ? { dex }
          : { ...buildPayload(), ...(Object.keys(dex).length > 0 ? { dex } : {}) };
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const body = (await res.json().catch(() => ({}))) as Partial<
        AiSettingsPublic & { error?: string }
      >;

      if (!res.ok) {
        throw new Error(
          body.error ?? `Gagal menyimpan pengaturan (HTTP ${res.status}).`
        );
      }

      setHasApiKey(Boolean(body.hasApiKey));
      setApiKeyMasked(body.apiKeyMasked ?? "");
      setSource(body.source ?? "file");
      setApiKey("");
      setClearApiKey(false);
      setHasMarketKey(Boolean(body.hasMarketDataApiKey));
      setMarketKeyMasked(body.marketDataApiKeyMasked ?? "");
      setMarketDataApiKey("");
      setClearMarketKey(false);
      setDexPublic(body.dex ?? null);
      setDexDraft(createDexSettingsDraft(body.dex ?? null));
      setSaveSuccess(true);

      onSaved();

      closeTimerRef.current = setTimeout(() => {
        onClose();
      }, 450);
    } catch (err) {
      setSaveError(
        err instanceof Error
          ? err.message
          : "Terjadi kendala saat menyimpan pengaturan."
      );
    } finally {
      setSaving(false);
    }
  }

  const keyPlaceholder = clearApiKey
    ? "API key tersimpan akan dihapus saat disimpan (atau ketik key baru)"
    : hasApiKey
    ? `Tersimpan: ${apiKeyMasked} (kosongkan jika tidak ingin mengubah)`
    : provider === "anthropic"
    ? "sk-ant-..."
    : "sk-... (opsional untuk Ollama lokal)";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#12231e]/60 backdrop-blur-xs p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div className="sheet-ledger relative w-full max-w-xl rounded-sm my-auto overflow-hidden">
        {/* Modal Header */}
        <div className="flex items-start justify-between gap-3 border-b-2 border-[#b45309] bg-[#12231e] px-5 py-4 text-[#f6f3eb]">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm border border-[#b45309]/70 bg-[#1f3b32] text-[#f5d08c]">
              <Settings className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2
                id="settings-modal-title"
                className="text-base font-bold text-[#f6f3eb]"
              >
                Pengaturan AI &amp; Endpoint
              </h2>
              <p className="text-xs text-[#cfc5b0]">
                Hubungkan API Key &amp; endpoint Anthropic atau OpenAI-compatible
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Tutup pengaturan"
            className="rounded-sm border border-[#2f5246] bg-[#1f3b32] p-1.5 text-[#f6f3eb] hover:border-[#b45309] disabled:opacity-50 transition cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Modal Body */}
        <form onSubmit={handleSave} className="bg-[#f6f3eb] p-5 space-y-4 max-h-[80vh] overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2.5 py-12 text-xs font-medium text-[#5c584e]">
              <Loader2 className="h-4 w-4 animate-spin text-[#b45309]" />
              <span>Memuat pengaturan AI saat ini...</span>
            </div>
          ) : (
            <>
              {loadError && (
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-sm border border-[#b91c1c]/50 bg-[#fcecec] px-3.5 py-2.5 text-xs text-[#991b1b]">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-[#b91c1c] mt-0.5" />
                    <span>
                      {loadError} Muat ulang sebelum menyimpan agar API key
                      tersimpan tidak tertimpa.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReloadKey((k) => k + 1)}
                    className="rounded-sm border border-[#b91c1c] bg-[#b91c1c] px-2.5 py-1 text-[11px] font-bold text-[#fffdf8] hover:bg-[#991b1b] transition cursor-pointer shrink-0"
                  >
                    Muat Ulang
                  </button>
                </div>
              )}

              {/* Settings Sub-Tabs: AI LLM vs Market Data */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-1">
                <button
                  type="button"
                  onClick={() => setSettingsTab("ai")}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                    settingsTab === "ai"
                      ? "bg-[#12231e] text-[#f6f3eb]"
                      : "text-[#4a463e] hover:text-[#14221c]"
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>AI LLM (Analis &amp; Chat)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsTab("market")}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                    settingsTab === "market"
                      ? "bg-[#12231e] text-[#f6f3eb]"
                      : "text-[#4a463e] hover:text-[#14221c]"
                  }`}
                >
                  <Database className="h-3.5 w-3.5" />
                  <span>Data Pasar (Opsional)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsTab("dex")}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                    settingsTab === "dex"
                      ? "bg-[#12231e] text-[#f6f3eb]"
                      : "text-[#4a463e] hover:text-[#14221c]"
                  }`}
                >
                  <Coins className="h-3.5 w-3.5" />
                  <span>Solana / DEX API</span>
                </button>
              </div>

              {settingsTab === "dex" ? (
                <DexSettingsSection
                  pub={dexPublic}
                  draft={dexDraft}
                  onChange={(next) => {
                    setDexDraft(next);
                    setSaveError(null);
                  }}
                  disabled={Boolean(loadError) || saving}
                />
              ) : settingsTab === "market" ? (
                <div className="space-y-4">
                  <div className="rounded-sm border border-[#157347]/40 bg-[#e7f5ee] px-3.5 py-3 text-xs text-[#14221c] leading-relaxed">
                    <strong className="text-[#0f5b38]">
                      Default 100% Gratis (Yahoo Finance):
                    </strong>{" "}
                    LiTrade sudah mengambil harga, PER, PBV, Market Cap,
                    Dividen, ROE, profil bisnis, dan berita secara otomatis
                    tanpa API key. Tambahkan <strong>Finnhub</strong> atau{" "}
                    <strong>FMP</strong> di bawah hanya jika ingin cadangan
                    fundamental saham yang lebih dalam.
                  </div>

                  <div className="space-y-2">
                    <label className="block text-xs font-bold text-[#14221c]">
                      Provider Data Fundamental Tambahan
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {(
                        [
                          {
                            id: "none",
                            title: "Yahoo Gratis Saja",
                            desc: "Default tanpa key",
                          },
                          {
                            id: "finnhub",
                            title: "Finnhub",
                            desc: "Rasio saham US",
                          },
                          {
                            id: "fmp",
                            title: "FMP (Financial Modeling Prep)",
                            desc: "Profil & valuasi global",
                          },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setMarketDataProvider(opt.id);
                            setSaveError(null);
                          }}
                          className={`rounded-sm border px-3 py-2.5 text-left transition cursor-pointer ${
                            marketDataProvider === opt.id
                              ? "border-[#b45309] bg-[#f3ebd9] text-[#14221c]"
                              : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309]/60 hover:text-[#14221c]"
                          }`}
                        >
                          <div className="text-xs font-bold">
                            {opt.title}
                          </div>
                          <div className="text-[10px] text-[#5c584e] mt-0.5">
                            {opt.desc}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {marketDataProvider !== "none" && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="settings-market-key"
                          className="block text-xs font-bold text-[#14221c]"
                        >
                          API Key{" "}
                          {marketDataProvider === "finnhub" ? "Finnhub" : "FMP"}
                        </label>
                        {hasMarketKey && !clearMarketKey && (
                          <button
                            type="button"
                            onClick={() => {
                              setClearMarketKey(true);
                              setMarketDataApiKey("");
                            }}
                            className="inline-flex items-center gap-1 rounded border border-[#b91c1c]/45 bg-[#fcecec] px-2 py-0.5 text-[11px] font-semibold text-[#991b1b] hover:bg-[#f8d7d7] transition cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>Hapus Key</span>
                          </button>
                        )}
                        {hasMarketKey && clearMarketKey && (
                          <button
                            type="button"
                            onClick={() => setClearMarketKey(false)}
                            className="text-[11px] font-bold text-[#9a5b13] hover:text-[#b45309] transition cursor-pointer"
                          >
                            Batal Hapus Key
                          </button>
                        )}
                      </div>

                      <div className="relative">
                        <input
                          id="settings-market-key"
                          type={showMarketKey ? "text" : "password"}
                          value={marketDataApiKey}
                          onChange={(e) => {
                            setMarketDataApiKey(e.target.value);
                            if (
                              e.target.value.trim().length > 0 &&
                              clearMarketKey
                            ) {
                              setClearMarketKey(false);
                            }
                          }}
                          placeholder={
                            clearMarketKey
                              ? "API key akan dihapus saat disimpan"
                              : hasMarketKey
                                ? `Tersimpan: ${marketKeyMasked} (kosongkan jika tetap)`
                                : `Masukkan API key ${
                                    marketDataProvider === "finnhub"
                                      ? "Finnhub"
                                      : "FMP"
                                  }...`
                          }
                          autoComplete="off"
                          className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] pl-3 pr-10 py-2 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none font-mono"
                        />
                        <button
                          type="button"
                          onClick={() => setShowMarketKey((v) => !v)}
                          aria-label={
                            showMarketKey
                              ? "Sembunyikan API key Data Pasar"
                              : "Tampilkan API key Data Pasar"
                          }
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[#5c584e] hover:text-[#14221c] transition cursor-pointer"
                        >
                          {showMarketKey ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                      <div className="pt-1 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleTestMarketData()}
                          disabled={Boolean(loadError) || testingMarket || saving}
                          className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-1.5 text-xs font-semibold text-[#14221c] hover:bg-[#f3ebd9] disabled:opacity-50 transition cursor-pointer"
                        >
                          {testingMarket ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#b45309]" />
                          ) : (
                            <PlugZap className="h-3.5 w-3.5 text-[#b45309]" />
                          )}
                          <span>
                            {testingMarket
                              ? "Menguji Key..."
                              : `Tes Koneksi ${marketDataProvider.toUpperCase()}`}
                          </span>
                        </button>
                      </div>

                      {marketTestResult && (
                        <div
                          className={`rounded-sm border px-3 py-2.5 text-xs space-y-1 ${
                            marketTestResult.ok
                              ? "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]"
                              : "border-[#9a5b13]/45 bg-[#fdf5e6] text-[#854d0e]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 font-bold">
                            <span>
                              {marketTestResult.ok
                                ? "Koneksi Data Pasar Berhasil!"
                                : "Koneksi Data Pasar Gagal"}
                            </span>
                            {marketTestResult.latencyMs > 0 && (
                              <span className="text-[10px] font-mono">
                                {marketTestResult.latencyMs} ms
                              </span>
                            )}
                          </div>
                          {marketTestResult.sampleNote && (
                            <p className="text-[11px]">
                              {marketTestResult.sampleNote}
                            </p>
                          )}
                          {marketTestResult.error && (
                            <p className="text-[11px]">
                              {marketTestResult.error}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>

              {/* 1. Status AI LLM Toggle */}
              <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-bold text-[#14221c]">
                      Status AI LLM
                    </span>
                    <p className="text-[11px] text-[#5c584e]">
                      Sumber aktif: {sourceLabel(source)}
                    </p>
                  </div>

                  <div className="inline-flex rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEnabled(true);
                        setTestResult(null);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-bold transition cursor-pointer ${
                        enabled
                          ? "bg-[#157347] text-[#fffdf8]"
                          : "text-[#4a463e] hover:text-[#14221c]"
                      }`}
                    >
                      <Sparkles className="h-3 w-3" />
                      <span>Aktif</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEnabled(false);
                        setTestResult(null);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-bold transition cursor-pointer ${
                        !enabled
                          ? "bg-[#12231e] text-[#f6f3eb]"
                          : "text-[#4a463e] hover:text-[#14221c]"
                      }`}
                    >
                      <Cpu className="h-3 w-3" />
                      <span>Nonaktif (Mode Kuantitatif)</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* 2. Preset Cepat */}
              <div className="space-y-2">
                <label className="block text-xs font-bold text-[#14221c]">
                  Preset Cepat
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {PRESETS.map((preset) => {
                    const isSelected = activePreset === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => handleSelectPreset(preset)}
                        className={`rounded-sm px-2.5 py-1.5 text-xs font-semibold transition cursor-pointer border ${
                          isSelected
                            ? "border-[#12231e] bg-[#12231e] text-[#f6f3eb]"
                            : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309] hover:text-[#14221c]"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 3. Format Protokol */}
              <div className="space-y-2">
                <label className="block text-xs font-bold text-[#14221c]">
                  Format Protokol
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setProvider("anthropic");
                      setActivePreset(detectPreset("anthropic", baseUrl));
                      setTestResult(null);
                    }}
                    className={`rounded-sm border px-3 py-2.5 text-left transition cursor-pointer ${
                      provider === "anthropic"
                        ? "border-[#b45309] bg-[#f3ebd9] text-[#14221c]"
                        : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309]/60 hover:text-[#14221c]"
                    }`}
                  >
                    <div className="text-xs font-bold">Anthropic</div>
                    <div className="text-[11px] text-[#5c584e] font-mono">
                      /v1/messages
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setProvider("openai");
                      setActivePreset(detectPreset("openai", baseUrl));
                      setTestResult(null);
                    }}
                    className={`rounded-sm border px-3 py-2.5 text-left transition cursor-pointer ${
                      provider === "openai"
                        ? "border-[#b45309] bg-[#f3ebd9] text-[#14221c]"
                        : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309]/60 hover:text-[#14221c]"
                    }`}
                  >
                    <div className="text-xs font-bold">OpenAI-Compatible</div>
                    <div className="text-[11px] text-[#5c584e] font-mono">
                      /v1/chat/completions
                    </div>
                  </button>
                </div>
              </div>

              {/* 4. Endpoint Base URL */}
              <div className="space-y-1.5">
                <label
                  htmlFor="settings-base-url"
                  className="block text-xs font-bold text-[#14221c]"
                >
                  Endpoint Base URL
                </label>
                <input
                  id="settings-base-url"
                  type="text"
                  value={baseUrl}
                  onChange={(e) => {
                    const val = e.target.value;
                    setBaseUrl(val);
                    setActivePreset(detectPreset(provider, val));
                    setTestResult(null);
                  }}
                  placeholder={
                    provider === "anthropic"
                      ? "https://api.anthropic.com"
                      : "https://api.openai.com/v1"
                  }
                  required
                  className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none font-mono"
                />
                <p className="text-[11px] text-[#5c584e]">
                  Isi URL dasar (http:// atau https://) tanpa path akhir. Cocok
                  untuk API resmi, OpenRouter, Ollama lokal, atau reverse proxy.
                </p>
              </div>

              {/* 5. API Key */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="settings-api-key"
                    className="block text-xs font-bold text-[#14221c]"
                  >
                    API Key
                  </label>

                  {hasApiKey && !clearApiKey && (
                    <button
                      type="button"
                      onClick={() => {
                        setClearApiKey(true);
                        setApiKey("");
                        setTestResult(null);
                      }}
                      className="inline-flex items-center gap-1 rounded border border-[#b91c1c]/45 bg-[#fcecec] px-2 py-0.5 text-[11px] font-semibold text-[#991b1b] hover:bg-[#f8d7d7] transition cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>Hapus Key</span>
                    </button>
                  )}

                  {hasApiKey && clearApiKey && (
                    <button
                      type="button"
                      onClick={() => setClearApiKey(false)}
                      className="text-[11px] font-bold text-[#9a5b13] hover:text-[#b45309] transition cursor-pointer"
                    >
                      Batal Hapus Key
                    </button>
                  )}
                </div>

                <div className="relative">
                  <input
                    id="settings-api-key"
                    type={showApiKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (e.target.value.trim().length > 0 && clearApiKey) {
                        setClearApiKey(false);
                      }
                      setTestResult(null);
                    }}
                    placeholder={keyPlaceholder}
                    autoComplete="off"
                    className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] pl-3 pr-10 py-2 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowApiKey((v) => !v)}
                    aria-label={
                      showApiKey ? "Sembunyikan API key" : "Tampilkan API key"
                    }
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[#5c584e] hover:text-[#14221c] transition cursor-pointer"
                  >
                    {showApiKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              {/* 6. Nama Model & 7. Timeout (detik) */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2 space-y-1.5">
                  <label
                    htmlFor="settings-model"
                    className="block text-xs font-bold text-[#14221c]"
                  >
                    Nama Model
                  </label>
                  <input
                    id="settings-model"
                    type="text"
                    value={model}
                    onChange={(e) => {
                      setModel(e.target.value);
                      setTestResult(null);
                    }}
                    placeholder="claude-3-5-sonnet-latest / gpt-4o-mini / deepseek/deepseek-chat"
                    required
                    maxLength={120}
                    className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="settings-timeout"
                    className="block text-xs font-bold text-[#14221c]"
                  >
                    Timeout (detik)
                  </label>
                  <input
                    id="settings-timeout"
                    type="number"
                    min={3}
                    max={120}
                    step={1}
                    value={timeoutSec}
                    onChange={(e) => setTimeoutSec(e.target.value)}
                    required
                    className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3 py-2 font-mono text-xs text-[#14221c] tabular-nums focus:border-[#b45309] focus:outline-none"
                  />
                  <p className="text-[10px] text-[#5c584e]">Rentang 3–120 detik</p>
                  {/(opus|reason|r1|\bo1\b|\bo3\b|\bo4\b|think|qwq)/i.test(
                    model
                  ) && Number(timeoutSec) < 30 ? (
                    <div className="rounded-sm border border-[#9a5b13]/45 bg-[#fdf5e6] px-2 py-1 text-[10px] text-[#854d0e] leading-snug space-y-1">
                      <div>
                        Timeout &lt; 30 dtk terlalu singkat untuk model{" "}
                        <code className="font-mono font-bold">{model}</code>.
                      </div>
                      <button
                        type="button"
                        onClick={() => setTimeoutSec("45")}
                        className="font-bold text-[#9a5b13] underline underline-offset-2 cursor-pointer"
                      >
                        Set 45 dtk
                      </button>
                    </div>
                  ) : (
                    <p className="text-[10px] text-[#5c584e] leading-snug">
                      Model reasoning/Opus disarankan 45–60 detik
                    </p>
                  )}
                </div>
              </div>
                </>
              )}

              {/* Test Connection Result */}
              {testResult && (
                <div
                  className={`rounded-sm border px-3.5 py-3 text-xs space-y-1.5 ${
                    testResult.ok
                      ? "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]"
                      : "border-[#9a5b13]/45 bg-[#fdf5e6] text-[#854d0e]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-bold">
                      {testResult.ok ? (
                        <CheckCircle2 className="h-4 w-4 text-[#157347] shrink-0" />
                      ) : (
                        <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0" />
                      )}
                      <span>
                        {testResult.ok
                          ? "Koneksi AI Berhasil!"
                          : "Koneksi AI Gagal"}
                      </span>
                    </div>
                    {testResult.latencyMs > 0 && (
                      <span className="rounded border border-[#cfc5b0] bg-[#fffdf8] px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-[#14221c]">
                        {testResult.latencyMs} ms
                      </span>
                    )}
                  </div>

                  <div className="text-[11px] flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>
                      Model:{" "}
                      <code className="font-mono font-semibold">{testResult.model}</code>
                    </span>
                    <span>
                      Host:{" "}
                      <code className="font-mono font-semibold">{testResult.baseUrlHost}</code>
                    </span>
                  </div>

                  {testResult.ok && testResult.replyPreview && (
                    <p className="rounded bg-[#fffdf8] border border-[#157347]/30 px-2.5 py-1.5 text-[11px] text-[#14221c] font-mono break-words">
                      Balasan: &ldquo;{testResult.replyPreview}&rdquo;
                    </p>
                  )}

                  {!testResult.ok && testResult.error && (
                    <p className="text-[11px] leading-relaxed break-words">
                      {testResult.error}
                    </p>
                  )}
                </div>
              )}

              {/* Save Error / Success Feedback */}
              {saveError && (
                <div className="flex items-start gap-2 rounded-sm border border-[#b91c1c]/45 bg-[#fcecec] px-3.5 py-2.5 text-xs text-[#991b1b]">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-[#b91c1c] mt-0.5" />
                  <span>{saveError}</span>
                </div>
              )}

              {saveSuccess && (
                <div className="flex items-center gap-2 rounded-sm border border-[#157347]/45 bg-[#e7f5ee] px-3.5 py-2.5 text-xs text-[#0f5b38] font-bold">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[#157347]" />
                  <span>
                    Pengaturan berhasil disimpan! Memperbarui status &amp; analisis...
                  </span>
                </div>
              )}

              {/* Local Security Note */}
              <div className="flex items-start gap-2 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-2.5 text-[11px] text-[#4a463e] leading-relaxed">
                <ShieldCheck className="h-4 w-4 shrink-0 text-[#157347] mt-0.5" />
                <span>
                  Disimpan lokal di file{" "}
                  <code className="font-mono font-semibold text-[#14221c]">
                    .litrade.settings.json
                  </code>{" "}
                  (diabaikan oleh git) dan langsung aktif tanpa restart server.
                </span>
              </div>
            </>
          )}

          {/* Action Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rule-double-top pt-4">
            {settingsTab !== "dex" && (
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={loading || Boolean(loadError) || testing || saving}
                className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3.5 py-2 text-xs font-semibold text-[#14221c] hover:bg-[#f3ebd9] disabled:opacity-50 transition cursor-pointer"
              >
                {testing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#b45309]" />
                ) : (
                  <PlugZap className="h-3.5 w-3.5 text-[#b45309]" />
                )}
                <span>{testing ? "Menguji..." : "Tes Koneksi"}</span>
              </button>
            )}

            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3.5 py-2 text-xs font-semibold text-[#4a463e] hover:bg-[#ebe5d6] disabled:opacity-50 transition cursor-pointer"
              >
                Batal
              </button>

              <button
                type="submit"
                disabled={loading || Boolean(loadError) || saving || testing}
                className="inline-flex items-center gap-1.5 rounded-sm bg-[#157347] px-4 py-2 text-xs font-bold text-[#fffdf8] hover:bg-[#0f5b38] disabled:bg-[#cfc5b0] disabled:text-[#4a463e] disabled:cursor-not-allowed transition cursor-pointer"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>{saving ? "Menyimpan..." : "Simpan Pengaturan"}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
