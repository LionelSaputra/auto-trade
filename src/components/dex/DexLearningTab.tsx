"use client";

import { useState } from "react";
import { AlertTriangle, BrainCircuit, Check, History, Loader2, Trash2, Undo2, X } from "lucide-react";
import { formatDateTimeId, formatNumber } from "@/lib/format";
import type { DexLearningBucketStat, DexLearningStatsReport } from "@/lib/dex/selfLearning";
import type { DexClosedTrade, DexFilterConfig, DexFilterVersion } from "@/lib/dex/types";
import { DEX_BTN, type DexSubTabProps, formatSignedSol, pnlTextClass } from "./dexClient";

// Mirrors MIN_LEARNING_LOGICAL_TRADES / SMALL_SAMPLE_WARNING_THRESHOLD in src/lib/dex/selfLearning.ts
// (that module is server-only, so the values are repeated here; the server enforces the minimum).
const MIN_TRADES = 10;
const SMALL_SAMPLE = 20;
const MAX_ENABLED_LESSONS = 10;

type ModeFilter = "paper" | "live" | "all";

const SOURCE_LABELS: Record<DexFilterVersion["source"], string> = {
  preset: "Preset",
  manual: "Manual",
  ai_proposal: "Usulan AI",
  rollback: "Rollback",
};

const BUCKET_GROUPS: { key: keyof DexLearningStatsReport; label: string }[] = [
  { key: "byExitReason", label: "Alasan exit" },
  { key: "byLiquidityUsd", label: "Likuiditas (USD)" },
  { key: "byTokenAgeMinutes", label: "Umur token" },
  { key: "byBuyRatio5m", label: "Buy ratio 5m" },
  { key: "byTop10HolderPct", label: "Top-10 holder" },
  { key: "byLlmVerdict", label: "Verdict LLM" },
];

function logicalTrades(trades: DexClosedTrade[], mode: ModeFilter) {
  const byPosition = new Map<string, number>();
  for (const t of trades) {
    if (mode !== "all" && t.mode !== mode) continue;
    byPosition.set(t.positionId, (byPosition.get(t.positionId) ?? 0) + t.realizedPnlSol);
  }
  const totals = [...byPosition.values()];
  const wins = totals.filter((v) => v > 0).length;
  return {
    count: totals.length,
    winRatePct: totals.length > 0 ? (wins / totals.length) * 100 : 0,
    netPnlSol: totals.reduce((s, v) => s + v, 0),
  };
}

function isStatsReport(value: unknown): value is DexLearningStatsReport {
  return Boolean(value && typeof value === "object" && Array.isArray((value as DexLearningStatsReport).byExitReason));
}

function BucketTable({ label, rows }: { label: string; rows: DexLearningBucketStat[] }) {
  return (
    <div className="space-y-1">
      <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">{label}</div>
      <table className="w-full text-left text-[11px]">
        <thead className="text-[10px] text-[#5c584e]">
          <tr>
            <th className="py-0.5 pr-2 font-semibold">Bucket</th>
            <th className="py-0.5 pr-2 text-right font-semibold">Trade</th>
            <th className="py-0.5 pr-2 text-right font-semibold">Win</th>
            <th className="py-0.5 text-right font-semibold">PnL</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.bucket} className="border-t border-[#e5dcc8]">
              <td className="py-0.5 pr-2 text-[#14221c]">{r.bucket}</td>
              <td className="py-0.5 pr-2 text-right font-mono tabular-nums">{r.trades}</td>
              <td className="py-0.5 pr-2 text-right font-mono tabular-nums">{formatNumber(r.winRatePct, 0)}%</td>
              <td className={`py-0.5 text-right font-mono tabular-nums ${pnlTextClass(r.totalPnlSol)}`}>
                {formatSignedSol(r.totalPnlSol)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function DexLearningTab({ snapshot, busyKeys, runLearning, notify }: DexSubTabProps) {
  const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
  const busy = busyKeys.size > 0;
  const { config, learningProposals, filterVersions, lessons } = snapshot;
  const summary = logicalTrades(snapshot.closedTrades, modeFilter);
  const pending = learningProposals.filter((p) => p.status === "PENDING");
  const latestStats = learningProposals.map((p): unknown => p.stats).find(isStatsReport) ?? null;
  const enabledLessons = lessons.filter((l) => l.enabled).length;

  async function analyze() {
    const res = await runLearning("run_analysis", { modeFilter }, "run_analysis");
    if (res.ok) {
      notify(
        res.smallSampleWarning ? "warn" : "ok",
        res.smallSampleWarning
          ? `Usulan dibuat, tetapi sampel masih kecil (< ${SMALL_SAMPLE} trade) — anggap sebagai petunjuk awal.`
          : "Analisis selesai. Tinjau usulan di bawah sebelum diterapkan."
      );
    }
  }

  return (
    <div className="space-y-4">
      <section className="sheet-ledger rounded-sm">
        <header className="flex flex-wrap items-center justify-between gap-2 rule-double-bottom px-4 py-3">
          <h3 className="flex items-center gap-1.5 text-sm font-bold text-[#14221c]">
            <BrainCircuit className="h-4 w-4 text-[#b45309]" /> AI Self-Learning (Terpandu)
          </h3>
          <div className="inline-flex gap-1 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-0.5">
            {(["all", "paper", "live"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setModeFilter(m)}
                className={`rounded-sm px-2 py-0.5 text-[11px] font-bold transition cursor-pointer ${
                  modeFilter === m ? "bg-[#12231e] text-[#f6f3eb]" : "text-[#4a463e] hover:text-[#14221c]"
                }`}
              >
                {m === "all" ? "Semua" : m === "paper" ? "Paper" : "Live"}
              </button>
            ))}
          </div>
        </header>
        <div className="space-y-3 p-4">
          <dl className="grid grid-cols-3 gap-3 text-[11px]">
            {[
              ["Trade tertutup (logis)", formatNumber(summary.count, 0), ""],
              ["Win rate", summary.count > 0 ? `${formatNumber(summary.winRatePct, 1)}%` : "-", ""],
              ["PnL bersih", formatSignedSol(summary.netPnlSol), pnlTextClass(summary.netPnlSol)],
            ].map(([label, value, cls]) => (
              <div key={label} className="sheet-tint rounded-sm px-2.5 py-2">
                <dt className="text-[10px] uppercase tracking-wider text-[#5c584e]">{label}</dt>
                <dd className={`font-mono text-sm font-bold tabular-nums ${cls || "text-[#14221c]"}`}>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-[10px] text-[#5c584e]">
            Ringkasan di atas dari 200 slice trade terakhir (Paper + Live) di snapshot; analisis server memakai seluruh jurnal.
          </p>
          <p className="text-[11px] leading-relaxed text-[#4a463e]">
            AI membaca statistik SQL dari jurnal (bukan menebak), lalu mengusulkan perubahan filter yang tetap dibatasi
            batas keras. Tidak ada yang berubah sampai Anda menekan <strong>Terapkan</strong>, dan setiap versi bisa di-rollback.
          </p>
          {summary.count >= MIN_TRADES && summary.count < SMALL_SAMPLE && (
            <p className="flex items-start gap-1.5 rounded-sm border border-[#9a5b13]/45 bg-[#fdf5e6] px-2.5 py-2 text-[11px] text-[#854d0e]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              Sampel masih kecil ({summary.count} trade). Hasil analisis bisa menyesatkan; idealnya ≥ {SMALL_SAMPLE} trade.
            </p>
          )}
          <button
            type="button"
            onClick={() => void analyze()}
            disabled={busy}
            title={summary.count < MIN_TRADES ? `Butuh minimal ${MIN_TRADES} trade tertutup; server menghitung seluruh jurnal.` : undefined}
            className={DEX_BTN.primary}
          >
            {busyKeys.has("run_analysis") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <BrainCircuit className="h-3.5 w-3.5" />}
            Analisis &amp; Usulkan Perbaikan
            {summary.count < MIN_TRADES && ` (${summary.count}/${MIN_TRADES})`}
          </button>
        </div>
      </section>

      {pending.map((p) => {
        const diffKeys = Object.keys(p.proposedFilterDiff) as (keyof DexFilterConfig)[];
        return (
          <section key={p.id} className="rounded-sm border-2 border-[#b45309] bg-[#fffdf8]">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e5dcc8] px-4 py-2.5">
              <h3 className="text-sm font-bold text-[#14221c]">Usulan Perbaikan</h3>
              <span className="text-[11px] text-[#5c584e]">
                {formatDateTimeId(p.createdAt)} · {p.sampleSize} trade · data {p.modeFilter}
              </span>
            </header>
            <div className="space-y-3 p-4">
              <p className="text-xs leading-relaxed text-[#14221c]">{p.diagnosisId}</p>
              {diffKeys.length > 0 ? (
                <table className="w-full text-left text-[11px]">
                  <thead className="bg-[#ebe5d6] text-[10px] uppercase tracking-wider text-[#5c584e]">
                    <tr>
                      <th className="px-2 py-1.5">Filter</th>
                      <th className="px-2 py-1.5 text-right">Sekarang</th>
                      <th className="px-2 py-1.5 text-right">Usulan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diffKeys.map((key) => (
                      <tr key={key} className="border-t border-[#e5dcc8]">
                        <td className="px-2 py-1 font-mono text-[#14221c]">
                          {key}
                          {p.clampedFields?.includes(key) && (
                            <span className="ml-1 text-[9px] font-bold text-[#9a5b13]">(dibatasi)</span>
                          )}
                        </td>
                        <td className="px-2 py-1 text-right font-mono tabular-nums text-[#5c584e]">
                          {formatNumber(config.filter[key], 4)}
                        </td>
                        <td className="px-2 py-1 text-right font-mono font-bold tabular-nums text-[#14221c]">
                          {formatNumber(p.proposedFilterDiff[key] ?? Number.NaN, 4)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-[11px] text-[#5c584e]">Tidak ada perubahan filter yang diusulkan.</p>
              )}
              {p.proposedLessons.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">Pelajaran baru (Lesson Memory)</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[#14221c]">
                    {p.proposedLessons.map((l) => (
                      <li key={l}>{l}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void runLearning("dismiss_proposal", { proposalId: p.id }, `dismiss_proposal:${p.id}`)}
                  disabled={busy}
                  className={DEX_BTN.dangerSoft}
                >
                  {busyKeys.has(`dismiss_proposal:${p.id}`) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                  Tolak
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await runLearning("apply_proposal", { proposalId: p.id }, `apply_proposal:${p.id}`);
                    if (res.ok) notify("ok", "Usulan diterapkan sebagai versi filter baru (bisa di-rollback).");
                  }}
                  disabled={busy}
                  className={DEX_BTN.primary}
                >
                  {busyKeys.has(`apply_proposal:${p.id}`) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  Terapkan
                </button>
              </div>
            </div>
          </section>
        );
      })}

      {latestStats && (
        <section className="sheet-ledger rounded-sm">
          <header className="rule-double-bottom px-4 py-2.5">
            <h3 className="text-sm font-bold text-[#14221c]">Breakdown Statistik (analisis terakhir)</h3>
            <p className="text-[11px] text-[#5c584e]">
              {latestStats.logicalTrades} trade · win {formatNumber(latestStats.winRatePct, 1)}% · profit factor{" "}
              {latestStats.profitFactor === null ? "-" : formatNumber(latestStats.profitFactor, 2)} · MAE rata-rata{" "}
              {formatNumber(latestStats.avgMaePct, 1)}% · MFE rata-rata {formatNumber(latestStats.avgMfePct, 1)}%
            </p>
          </header>
          <div className="grid grid-cols-1 gap-4 p-4 md:grid-cols-2 xl:grid-cols-3">
            {BUCKET_GROUPS.map(({ key, label }) => {
              const rows = latestStats[key];
              return Array.isArray(rows) && rows.length > 0 ? (
                <BucketTable key={key} label={label} rows={rows as DexLearningBucketStat[]} />
              ) : null;
            })}
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <section className="sheet-ledger rounded-sm">
          <header className="flex items-center gap-1.5 rule-double-bottom px-4 py-2.5">
            <History className="h-4 w-4 text-[#b45309]" />
            <h3 className="text-sm font-bold text-[#14221c]">Riwayat Versi Filter</h3>
          </header>
          {filterVersions.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-[#5c584e]">Belum ada versi tersimpan.</p>
          ) : (
            <ul className="divide-y divide-[#e5dcc8]">
              {filterVersions.map((v, i) => (
                <li key={v.id} className="flex items-start justify-between gap-2 px-4 py-2 text-[11px]">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-[#14221c]">{v.label}</span>
                      <span className="rounded-sm border border-[#cfc5b0] px-1 text-[9px] font-bold text-[#4a463e]">
                        {SOURCE_LABELS[v.source]}
                      </span>
                      {i === 0 && <span className="text-[9px] font-bold text-[#157347]">AKTIF</span>}
                    </div>
                    <div className="text-[10px] text-[#5c584e]">{formatDateTimeId(v.createdAt)}</div>
                    {v.note && <p className="text-[10px] text-[#4a463e]">{v.note}</p>}
                  </div>
                  {i > 0 && (
                    <button
                      type="button"
                      onClick={async () => {
                        if (!window.confirm(`Kembalikan filter & exit ke versi "${v.label}"?`)) return;
                        const res = await runLearning("rollback_version", { versionId: v.id }, `rollback_version:${v.id}`);
                        if (res.ok) notify("ok", `Filter dikembalikan ke versi "${v.label}".`);
                      }}
                      disabled={busy}
                      className={`${DEX_BTN.neutral} shrink-0 px-2 py-1 text-[10px]`}
                    >
                      {busyKeys.has(`rollback_version:${v.id}`) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
                      Rollback
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="sheet-ledger rounded-sm">
          <header className="rule-double-bottom px-4 py-2.5">
            <h3 className="text-sm font-bold text-[#14221c]">Lesson Memory</h3>
            <p className="text-[11px] text-[#5c584e]">
              Aturan aktif dikirim ke LLM Gate sebagai konteks ({enabledLessons}/{MAX_ENABLED_LESSONS} aktif).
            </p>
          </header>
          {lessons.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-[#5c584e]">Belum ada pelajaran tersimpan.</p>
          ) : (
            <ul className="divide-y divide-[#e5dcc8]">
              {lessons.map((l) => (
                <li key={l.id} className="flex items-start justify-between gap-2 px-4 py-2 text-[11px]">
                  <label className="flex items-start gap-2 text-[#14221c]">
                    <input
                      type="checkbox"
                      checked={l.enabled}
                      disabled={busy}
                      onChange={(e) =>
                        void runLearning("toggle_lesson", { lessonId: l.id, enabled: e.target.checked }, `toggle_lesson:${l.id}`)
                      }
                      className="mt-0.5 accent-[#157347]"
                    />
                    <span className={l.enabled ? undefined : "text-[#5c584e] line-through"}>{l.ruleText}</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm("Hapus pelajaran ini permanen?")) {
                        void runLearning("delete_lesson", { lessonId: l.id }, `delete_lesson:${l.id}`);
                      }
                    }}
                    disabled={busy}
                    aria-label="Hapus pelajaran"
                    className="shrink-0 rounded-sm p-1 text-[#991b1b] hover:bg-[#fcecec] disabled:opacity-50 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
