"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, Loader2, Save, Undo2, Zap } from "lucide-react";
import { formatNumber } from "@/lib/format";
import {
  type ConfigBound,
  DEX_EXIT_BOUNDS,
  DEX_HELIUS_PROGRAM_IDS,
  DEX_LLM_GATE_BOUNDS,
  DEX_RISK_BOUNDS,
  DEX_TRIGGER_BOUNDS,
  LIVE_TRADE_SIZE_WARNING_SOL,
} from "@/lib/dex/configOps";
import { DEX_FILTER_HARD_BOUNDS, DEX_PRESET_LABELS } from "@/lib/dex/presets";
import type { DexConfig, DexHeliusProgramId, DexLlmGateConfig, DexPresetId } from "@/lib/dex/types";
import { DEX_BTN, type DexSubTabProps, formatSol, WORKER_REQUIRED_TITLE } from "./dexClient";

type Section = "filter" | "exit" | "risk" | "llmGate" | "trigger";

interface NumField {
  section: Section;
  key: string;
  label: string;
  unit?: string;
  /** UI value = stored value × scale (0.55 is shown as 55%). */
  scale?: number;
}

const BOUNDS: Record<Section, Record<string, ConfigBound>> = {
  filter: DEX_FILTER_HARD_BOUNDS,
  exit: DEX_EXIT_BOUNDS,
  risk: DEX_RISK_BOUNDS,
  llmGate: DEX_LLM_GATE_BOUNDS,
  trigger: DEX_TRIGGER_BOUNDS,
};

const f = (section: Section, key: string, label: string, unit?: string, scale?: number): NumField => ({
  section,
  key,
  label,
  unit,
  scale,
});

const FILTER_FIELDS = [
  f("filter", "minLiquidityUsd", "Min. likuiditas", "USD"),
  f("filter", "minVolume5mUsd", "Min. volume 5m", "USD"),
  f("filter", "minVolume1hUsd", "Min. volume 1j", "USD"),
  f("filter", "minVolume24hUsd", "Min. volume 24j", "USD"),
  f("filter", "minMarketCapUsd", "Min. market cap", "USD"),
  f("filter", "maxMarketCapUsd", "Maks. market cap", "USD"),
  f("filter", "minTokenAgeMinutes", "Min. umur token", "mnt"),
  f("filter", "maxTokenAgeMinutes", "Maks. umur token", "mnt"),
  f("filter", "minTxns5m", "Min. transaksi 5m"),
  f("filter", "minBuyRatio5m", "Min. buy ratio 5m", "%", 100),
  f("filter", "maxPriceChange5mPct", "Maks. kenaikan 5m", "%"),
  f("filter", "maxPriceChange1hPct", "Maks. kenaikan 1j", "%"),
  f("filter", "minLiquidityToMcapRatioPct", "Min. likuiditas / mcap", "%"),
  f("filter", "maxTop10HolderPct", "Maks. top-10 holder", "%"),
  f("filter", "maxDevHolderPct", "Maks. dev holder", "%"),
  f("filter", "maxBundlerHolderPct", "Maks. bundler holder", "%"),
  f("filter", "maxTransferFeePct", "Maks. transfer fee", "%"),
  f("filter", "maxRoundTripLossPct", "Maks. rugi jual-balik", "%"),
  f("filter", "maxPriceImpactPct", "Maks. price impact", "%"),
];

const EXIT_FIELDS = [
  f("exit", "stopLossPct", "Stop-loss", "%"),
  f("exit", "takeProfitPct", "Take-profit (tanpa partial)", "%"),
  f("exit", "tp1Pct", "TP1", "%"),
  f("exit", "partialTpSellPct", "Jual saat TP1", "%"),
  f("exit", "breakevenOffsetPct", "SL setelah TP1 (breakeven +)", "%"),
  f("exit", "trailingStopPct", "Trailing: turun dari puncak", "%"),
  f("exit", "trailingArmPct", "Trailing aktif mulai", "%"),
  f("exit", "maxHoldMinutes", "Time-stop: maks. hold", "mnt"),
  f("exit", "timeStopMinPnlPct", "Time-stop: min. PnL", "%"),
  f("exit", "monitorIntervalSec", "Interval monitor TP/SL", "detik"),
  f("exit", "buySlippageBps", "Slippage beli", "bps"),
  f("exit", "sellSlippageBps", "Slippage jual", "bps"),
  f("exit", "emergencySlippageBps", "Slippage darurat (Panic)", "bps"),
  f("exit", "maxPriorityFeeLamports", "Maks. priority fee", "lamports"),
];

const RISK_FIELDS = [
  f("risk", "paperTradeSizeSol", "Ukuran trade Paper", "SOL"),
  f("risk", "liveTradeSizeSol", "Ukuran trade Live", "SOL"),
  f("risk", "liveGasReserveSol", "Cadangan gas Live", "SOL"),
  f("risk", "maxConcurrentPositions", "Maks. posisi per mode"),
  f("risk", "paperMaxDailyLossPct", "Batas rugi harian Paper", "%"),
  f("risk", "liveMaxDailyLossSol", "Batas rugi harian Live", "SOL"),
  f("risk", "maxConsecutiveLosses", "Maks. rugi beruntun"),
  f("risk", "tokenCooldownMinutes", "Cooldown token sama", "mnt"),
  f("risk", "approvalTtlSec", "Batas waktu Approve", "detik"),
  f("risk", "maxApproveDriftPct", "Maks. selisih harga saat Approve", "%"),
];

const LLM_FIELDS = [f("llmGate", "timeoutMs", "Timeout LLM (cepat)", "ms")];
const TRIGGER_FIELDS = [
  f("trigger", "dexScreenerPollSec", "Polling DexScreener", "detik"),
  f("trigger", "mintDedupeMinutes", "Abaikan mint yang sama selama", "mnt"),
];
const ALL_NUM_FIELDS = [...FILTER_FIELDS, ...EXIT_FIELDS, ...RISK_FIELDS, ...LLM_FIELDS, ...TRIGGER_FIELDS];

const FLAG_LABELS: Record<string, string> = {
  "exit.partialTpEnabled": "Partial TP (jual sebagian di TP1, SL pindah ke breakeven)",
  "exit.trailingStopEnabled": "Trailing stop",
  "exit.timeStopEnabled": "Time-stop (keluar jika tidak bergerak)",
  "llmGate.blockOnCaution": "Veto juga memblokir CAUTION",
  "llmGate.failClosedPaper": "Paper: tolak token jika LLM error/timeout",
  "trigger.heliusWsEnabled": "Helius WebSocket (deteksi pool baru real-time)",
  strictMobulaInPaper: "Wajibkan data Mobula di Paper (Live selalu wajib)",
};

const LLM_MODES: { id: DexLlmGateConfig["mode"]; label: string; desc: string }[] = [
  { id: "off", label: "OFF", desc: "Tanpa LLM" },
  { id: "advisory", label: "Advisory", desc: "Hanya catatan" },
  { id: "veto", label: "Veto", desc: "Bisa menolak" },
];

const PROGRAM_LABELS: Record<DexHeliusProgramId, string> = {
  raydium: "Raydium",
  pumpswap: "PumpSwap",
  meteora: "Meteora",
};

const PRESETS: Exclude<DexPresetId, "custom">[] = ["conservative", "balanced", "aggressive"];

interface Draft {
  nums: Record<string, string>;
  flags: Record<string, boolean>;
  llmMode: DexLlmGateConfig["mode"];
  programs: DexHeliusProgramId[];
}

const fieldId = (field: NumField) => `${field.section}.${field.key}`;
const clean = (v: number) => Number(v.toPrecision(12));

function readPath(config: DexConfig, id: string): unknown {
  const [a, b] = id.split(".");
  const top = (config as unknown as Record<string, unknown>)[a];
  return b === undefined ? top : (top as Record<string, unknown>)[b];
}

export function toDraft(config: DexConfig): Draft {
  const nums: Record<string, string> = {};
  for (const field of ALL_NUM_FIELDS) {
    nums[fieldId(field)] = String(clean((readPath(config, fieldId(field)) as number) * (field.scale ?? 1)));
  }
  const flags: Record<string, boolean> = {};
  for (const id of Object.keys(FLAG_LABELS)) flags[id] = readPath(config, id) === true;
  return { nums, flags, llmMode: config.llmGate.mode, programs: [...config.trigger.heliusPrograms] };
}

/** Only fields the user changed relative to `base` are sent, so the server merges them onto its latest config. */
export function buildPatch(base: DexConfig, draft: Draft): { patch: Record<string, unknown>; error?: string } {
  const patch: Record<string, unknown> = {};
  const set = (id: string, value: unknown) => {
    const [a, b] = id.split(".");
    patch[a] = b === undefined ? value : { ...(patch[a] as Record<string, unknown> | undefined), [b]: value };
  };
  for (const field of ALL_NUM_FIELDS) {
    const id = fieldId(field);
    const raw = (draft.nums[id] ?? "").trim();
    const parsed = Number(raw);
    if (raw === "" || !Number.isFinite(parsed)) {
      return { patch: {}, error: `${field.label} harus berupa angka.` };
    }
    const scaled = clean(parsed / (field.scale ?? 1));
    // Negative-only fields (stop-loss) take the magnitude: "20" means -20%, not a clamp to -1%.
    const value = (BOUNDS[field.section][field.key]?.max ?? 0) < 0 ? -Math.abs(scaled) : scaled;
    if (Math.abs(value - (readPath(base, id) as number)) > 1e-12) set(id, value);
  }
  for (const id of Object.keys(FLAG_LABELS)) {
    if (draft.flags[id] !== readPath(base, id)) set(id, draft.flags[id]);
  }
  if (draft.llmMode !== base.llmGate.mode) set("llmGate.mode", draft.llmMode);
  if ([...draft.programs].sort().join() !== [...base.trigger.heliusPrograms].sort().join()) {
    set("trigger.heliusPrograms", draft.programs);
  }
  return { patch };
}

function Card({ title, children, note }: { title: string; children: React.ReactNode; note?: React.ReactNode }) {
  return (
    <section className="sheet-ledger rounded-sm">
      <header className="rule-double-bottom px-4 py-2.5">
        <h3 className="text-sm font-bold text-[#14221c]">{title}</h3>
        {note && <div className="mt-0.5 text-[11px] text-[#5c584e]">{note}</div>}
      </header>
      <div className="space-y-3 p-4">{children}</div>
    </section>
  );
}

export default function DexConfigTab({ snapshot, workerOnline, busyKeys, runControl, notify }: DexSubTabProps) {
  const { config } = snapshot;
  const [base, setBase] = useState<DexConfig>(config);
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  const [autoAck, setAutoAck] = useState(false);
  const busy = busyKeys.size > 0;

  const { patch, error } = useMemo(() => buildPatch(base, draft), [base, draft]);
  const dirty = Boolean(error) || Object.keys(patch).length > 0;

  // Follow server-side changes (other tab, preset, AI proposal) while the form has no unsaved edits.
  if (config.updatedAt !== base.updatedAt && !dirty) {
    setBase(config);
    setDraft(toDraft(config));
  }

  function reset(next: DexConfig) {
    setBase(next);
    setDraft(toDraft(next));
  }

  async function save() {
    if (error) {
      notify("error", error);
      return;
    }
    const res = await runControl("update_config", { patch }, "update_config");
    if (!res.ok) return;
    reset(res.snapshot?.config ?? config);
    const clamped = Array.isArray(res.clampedFields) ? (res.clampedFields as string[]) : [];
    notify(
      clamped.length > 0 ? "warn" : "ok",
      clamped.length > 0
        ? `Konfigurasi disimpan. Nilai berikut disesuaikan ke batas aman: ${clamped.join(", ")}.`
        : "Konfigurasi disimpan."
    );
  }

  async function applyPreset(id: Exclude<DexPresetId, "custom">) {
    if (dirty && !window.confirm("Perubahan form yang belum disimpan akan dibuang. Lanjut terapkan preset?")) return;
    const res = await runControl("apply_preset", { presetId: id }, `apply_preset:${id}`);
    if (!res.ok) return;
    reset(res.snapshot?.config ?? config);
    notify("ok", `Preset ${DEX_PRESET_LABELS[id]} diterapkan ke filter token.`);
  }

  async function setAutoBuy(enabled: boolean) {
    const res = await runControl(
      "set_live_auto_buy",
      enabled ? { enabled: true, acknowledgeRisk: true } : { enabled: false },
      "set_live_auto_buy"
    );
    if (!res.ok) return;
    setAutoAck(false);
    notify(enabled ? "warn" : "ok", enabled ? "LIVE Full-Auto aktif: bot membeli tanpa Approve." : "LIVE Full-Auto dimatikan.");
  }

  const numInput = (field: NumField) => {
    const id = fieldId(field);
    const bound = BOUNDS[field.section][field.key];
    const scale = field.scale ?? 1;
    return (
      <label key={id} className="block space-y-0.5">
        <span className="flex items-baseline justify-between gap-2 text-[11px] font-semibold text-[#14221c]">
          {field.label}
          {bound && (
            <span className="font-mono text-[10px] font-normal text-[#5c584e]">
              {formatNumber(clean(bound.min * scale), 4)}–{formatNumber(clean(bound.max * scale), 4)} {field.unit ?? ""}
            </span>
          )}
        </span>
        <input
          type="number"
          step="any"
          inputMode="decimal"
          min={bound ? clean(bound.min * scale) : undefined}
          max={bound ? clean(bound.max * scale) : undefined}
          value={draft.nums[id] ?? ""}
          onChange={(e) => setDraft((d) => ({ ...d, nums: { ...d.nums, [id]: e.target.value } }))}
          className="w-full rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-2 py-1 font-mono text-xs tabular-nums text-[#14221c] focus:border-[#b45309] focus:outline-none"
        />
      </label>
    );
  };

  const flagInput = (id: string) => (
    <label key={id} className="flex items-start gap-2 text-[11px] font-semibold text-[#14221c]">
      <input
        type="checkbox"
        checked={draft.flags[id] ?? false}
        onChange={(e) => setDraft((d) => ({ ...d, flags: { ...d.flags, [id]: e.target.checked } }))}
        className="mt-0.5 accent-[#157347]"
      />
      {FLAG_LABELS[id]}
    </label>
  );

  const grid = (fields: NumField[]) => (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">{fields.map(numInput)}</div>
  );

  const draftLiveSize = Number(draft.nums["risk.liveTradeSizeSol"]);

  return (
    <div className="space-y-4">
      {/* Presets */}
      <Card
        title="Preset Filter"
        note="Preset hanya mengganti ambang filter token. Exit, risiko, dan LLM Gate tidak berubah."
      >
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {PRESETS.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => void applyPreset(id)}
              disabled={busy}
              className={`rounded-sm border px-3 py-2 text-xs font-bold transition cursor-pointer disabled:opacity-50 ${
                config.activePresetId === id
                  ? "border-[#12231e] bg-[#12231e] text-[#f6f3eb]"
                  : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309]"
              }`}
            >
              {busyKeys.has(`apply_preset:${id}`) && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
              {DEX_PRESET_LABELS[id]}
            </button>
          ))}
          <span
            title="Otomatis aktif saat Anda menyimpan perubahan filter manual."
            className={`rounded-sm border px-3 py-2 text-center text-xs font-bold ${
              config.activePresetId === "custom"
                ? "border-[#b45309] bg-[#fdf5e6] text-[#854d0e]"
                : "border-dashed border-[#cfc5b0] text-[#5c584e]"
            }`}
          >
            {DEX_PRESET_LABELS.custom}
          </span>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title="Filter Token" note="Ambang dibatasi batas keras (hard bounds) yang sama dengan AI Self-Learning.">
          {grid(FILTER_FIELDS)}
          {flagInput("strictMobulaInPaper")}
        </Card>

        <div className="space-y-4">
          <Card title="Exit: SL / TP / Trailing / Time-Stop" note="Harga exit dihitung dari quote jual Jupiter (nilai SOL nyata).">
            <div className="space-y-1.5">
              {flagInput("exit.partialTpEnabled")}
              {flagInput("exit.trailingStopEnabled")}
              {flagInput("exit.timeStopEnabled")}
            </div>
            {grid(EXIT_FIELDS)}
          </Card>
        </div>

        <Card title="Batas Risiko (Hard Caps)" note="Kill-switch harian menghentikan entry baru per mode; TP/SL posisi tetap jalan.">
          {grid(RISK_FIELDS)}
          {Number.isFinite(draftLiveSize) && draftLiveSize > LIVE_TRADE_SIZE_WARNING_SOL && (
            <p className="flex items-start gap-1.5 rounded-sm border border-[#9a5b13]/45 bg-[#fdf5e6] px-2.5 py-2 text-[11px] text-[#854d0e]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              Ukuran trade Live di atas {formatSol(LIVE_TRADE_SIZE_WARNING_SOL)} sangat berisiko untuk token meme. Pertimbangkan
              ukuran lebih kecil.
            </p>
          )}
        </Card>

        <div className="space-y-4">
          <Card title="LLM Gate" note="Opsional. Memakai AI LLM dari Pengaturan; ringkasan Bahasa Indonesia untuk pemula.">
            <div className="grid grid-cols-3 gap-1.5">
              {LLM_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setDraft((d) => ({ ...d, llmMode: m.id }))}
                  className={`rounded-sm border px-2 py-1.5 text-left transition cursor-pointer ${
                    draft.llmMode === m.id
                      ? "border-[#b45309] bg-[#f3ebd9] text-[#14221c]"
                      : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309]/60"
                  }`}
                >
                  <div className="text-xs font-bold">{m.label}</div>
                  <div className="text-[10px] text-[#5c584e]">{m.desc}</div>
                </button>
              ))}
            </div>
            {grid(LLM_FIELDS)}
            {flagInput("llmGate.blockOnCaution")}
            {flagInput("llmGate.failClosedPaper")}
          </Card>

          <Card title="Trigger (Sumber Token Baru)">
            {grid(TRIGGER_FIELDS)}
            {flagInput("trigger.heliusWsEnabled")}
            {draft.flags["trigger.heliusWsEnabled"] && (
              <>
                <div className="flex flex-wrap gap-3">
                  {DEX_HELIUS_PROGRAM_IDS.map((pid) => (
                    <label key={pid} className="flex items-center gap-1.5 text-[11px] font-semibold text-[#14221c]">
                      <input
                        type="checkbox"
                        checked={draft.programs.includes(pid)}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            programs: e.target.checked ? [...d.programs, pid] : d.programs.filter((x) => x !== pid),
                          }))
                        }
                        className="accent-[#157347]"
                      />
                      {PROGRAM_LABELS[pid]}
                    </label>
                  ))}
                </div>
                <p className="flex items-start gap-1.5 rounded-sm border border-[#9a5b13]/45 bg-[#fdf5e6] px-2.5 py-2 text-[11px] text-[#854d0e]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  WebSocket memakai kredit Helius Free Tier terus-menerus. Aktifkan hanya bila polling DexScreener terasa
                  terlambat.
                </p>
              </>
            )}
          </Card>
        </div>
      </div>

      {/* Save bar */}
      <div className="sticky bottom-2 z-10 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8]/95 px-4 py-2.5 shadow-sm backdrop-blur-xs">
        <span className="text-[11px] text-[#4a463e]">
          {error
            ? error
            : dirty
              ? `${Object.keys(patch).length} bagian berubah — belum disimpan.`
              : "Semua perubahan tersimpan."}
          {!workerOnline && " Worker offline: perubahan disimpan langsung ke database lokal."}
        </span>
        <div className="flex gap-2">
          <button type="button" onClick={() => reset(config)} disabled={!dirty || busy} className={DEX_BTN.neutral}>
            <Undo2 className="h-3.5 w-3.5" />
            Batalkan
          </button>
          <button type="button" onClick={() => void save()} disabled={!dirty || busy} className={DEX_BTN.primary}>
            {busyKeys.has("update_config") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Simpan Konfigurasi
          </button>
        </div>
      </div>

      {/* Live Full-Auto opt-in */}
      <Card
        title="LIVE Full-Auto (Opsional)"
        note="Default Semi-Auto: setiap pembelian Live menunggu Approve. Full-Auto selalu kembali OFF saat worker restart atau mode berganti."
      >
        {config.liveAutoBuy ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="intaglio-stamp rounded-sm px-2 py-1 text-xs text-[#b91c1c]">FULL-AUTO AKTIF</span>
            {/* Turning Full-Auto off is a safety action: never blocked by another running action. */}
            <button
              type="button"
              onClick={() => void setAutoBuy(false)}
              disabled={!workerOnline || busyKeys.has("set_live_auto_buy")}
              title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
              className={DEX_BTN.neutral}
            >
              {busyKeys.has("set_live_auto_buy") && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Matikan Full-Auto
            </button>
          </div>
        ) : config.mode !== "live" ? (
          <p className="text-[11px] text-[#4a463e]">
            Full-Auto hanya bisa diaktifkan setelah masuk mode LIVE (pilih &quot;LIVE — Uang Asli&quot; di atas).
          </p>
        ) : (
          <div className="space-y-2.5">
            <label className="flex items-start gap-2 text-[11px] font-semibold text-[#14221c]">
              <input
                type="checkbox"
                checked={autoAck}
                onChange={(e) => setAutoAck(e.target.checked)}
                className="mt-0.5 accent-[#b91c1c]"
              />
              Saya paham bot akan membeli token dengan uang asli ({formatSol(config.risk.liveTradeSizeSol)} per trade) tanpa
              konfirmasi, dengan batas rugi harian {formatSol(config.risk.liveMaxDailyLossSol)} (kill-switch), dan token meme bisa
              kehilangan 100% nilainya.
            </label>
            <button
              type="button"
              onClick={() => void setAutoBuy(true)}
              disabled={!autoAck || !workerOnline || busy}
              title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
              className={DEX_BTN.danger}
            >
              {busyKeys.has("set_live_auto_buy") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
              Aktifkan Full-Auto
            </button>
          </div>
        )}
      </Card>
    </div>
  );
}
