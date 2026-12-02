"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  GitCompare,
  Loader2,
  Newspaper,
  RefreshCw,
  Settings,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import type {
  AiAnalystOpinion,
  AiOpinionResponse,
  AiPlaybookId,
  CatalystSentiment,
  LlmStatusResponse,
  RegimeMode,
  RecommendationResult,
} from "@/lib/types";
import { PLAYBOOK_OPTIONS } from "@/lib/tradingSkills";
import { formatDateTimeId } from "@/lib/format";
import { signalBadgeClasses } from "@/lib/uiStyles";

interface AiAnalystPanelProps {
  recommendation: RecommendationResult;
  regimeMode: RegimeMode;
  llmStatus: LlmStatusResponse | null;
  onOpenSettings: () => void;
  opinionsByKey?: Record<string, AiAnalystOpinion>;
  onOpinionLoaded?: (key: string, opinion: AiAnalystOpinion) => void;
}

function sentimentBadge(sentiment: CatalystSentiment): {
  label: string;
  classes: string;
} {
  switch (sentiment) {
    case "POSITIF":
      return {
        label: "Sentimen Berita: Positif",
        classes: "border-[#157347]/45 bg-[#e7f5ee] text-[#0f5b38]",
      };
    case "NEGATIF":
      return {
        label: "Sentimen Berita: Negatif",
        classes: "border-[#b91c1c]/45 bg-[#fcecec] text-[#991b1b]",
      };
    case "TIDAK_ADA_BERITA":
      return {
        label: "Berita: Belum Ada Rilis",
        classes: "border-[#cfc5b0] bg-[#ebe5d6] text-[#4a463e]",
      };
    default:
      return {
        label: "Sentimen Berita: Netral",
        classes: "border-[#cfc5b0] bg-[#fffdf8] text-[#14221c]",
      };
  }
}

export default function AiAnalystPanel({
  recommendation,
  regimeMode,
  llmStatus,
  onOpenSettings,
  opinionsByKey: liftedOpinions,
  onOpinionLoaded,
}: AiAnalystPanelProps) {
  const [playbook, setPlaybook] = useState<AiPlaybookId>("auto");
  const key = `${recommendation.symbol.toUpperCase()}::${recommendation.horizon}::${regimeMode}::${playbook}`;
  const [localOpinions, setLocalOpinions] = useState<
    Record<string, AiAnalystOpinion>
  >({});
  const opinionsByKey = liftedOpinions ?? localOpinions;
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [needsConfig, setNeedsConfig] = useState<boolean>(false);
  const [timedOut, setTimedOut] = useState<boolean>(false);
  const [bumpingTimeout, setBumpingTimeout] = useState<boolean>(false);
  const abortRef = useRef<AbortController | null>(null);

  const opinion = opinionsByKey[key] ?? null;
  const isLoading = loadingKey === key;
  const isConfigured = Boolean(llmStatus?.configured);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setErrorMsg(null);
    setNeedsConfig(false);
    setTimedOut(false);
  }, [key]);

  async function runOpinion() {
    if (isLoading) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqKey = key;
    setLoadingKey(reqKey);
    setErrorMsg(null);
    setNeedsConfig(false);
    setTimedOut(false);

    try {
      const res = await fetch("/api/ai/opinion", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: recommendation.symbol,
          horizon: recommendation.horizon,
          regimeMode,
          playbook,
        }),
        signal: controller.signal,
      });

      const body = (await res.json().catch(() => ({}))) as Partial<
        AiOpinionResponse & { error?: string }
      >;

      if (controller.signal.aborted) return;

      if (!res.ok || !body.ok || !body.opinion) {
        setNeedsConfig(Boolean(body.needsConfig));
        setTimedOut(Boolean(body.timedOut));
        setErrorMsg(
          body.error ?? `Gagal menghasilkan Opini AI Analis (HTTP ${res.status}).`
        );
        return;
      }

      if (onOpinionLoaded) {
        onOpinionLoaded(reqKey, body.opinion);
      } else {
        setLocalOpinions((prev) => ({
          ...prev,
          [reqKey]: body.opinion!,
        }));
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "Gagal menghubungi server untuk Opini AI Analis."
      );
    } finally {
      setLoadingKey((curr) => (curr === reqKey ? null : curr));
    }
  }

  async function handleBumpTimeoutAndRetry() {
    if (bumpingTimeout || isLoading) return;
    setBumpingTimeout(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeoutMs: 60_000 }),
      });
      if (!res.ok) {
        onOpenSettings();
        return;
      }
      setBumpingTimeout(false);
      await runOpinion();
    } catch {
      onOpenSettings();
    } finally {
      setBumpingTimeout(false);
    }
  }

  return (
    <section className="sheet-ledger rounded-sm p-5 space-y-4">
      {/* Header + Action Button */}
      <div className="flex flex-wrap items-start justify-between gap-3 rule-double-bottom pb-3.5">
        <div className="flex items-start gap-2.5">
          <div className="rounded-sm bg-[#ebe5d6] border border-[#cfc5b0] p-2 text-[#12231e] shrink-0">
            <Sparkles className="h-4.5 w-4.5 text-[#b45309]" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#14221c]">
                Opini AI Analis (Second Opinion Independen)
              </h3>
              <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#14221c]">
                {isConfigured
                  ? `Model: ${llmStatus?.model}`
                  : "On-Demand · Hemat Kuota"}
              </span>
            </div>
            <p className="text-xs text-[#5c584e] mt-0.5">
              AI membaca fundamental, berita terbaru, mini backtest &amp; teknikal{" "}
              {recommendation.symbol} secara independen — boleh berbeda pendapat
              dari mesin kuantitatif.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 ml-auto">
          <select
            aria-label="Playbook Skill Resmi"
            value={playbook}
            onChange={(e) => setPlaybook(e.target.value as AiPlaybookId)}
            disabled={isLoading}
            className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-2 text-xs font-medium text-[#14221c] focus:border-[#b45309] focus:outline-none cursor-pointer"
          >
            {PLAYBOOK_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                Playbook: {opt.label}
              </option>
            ))}
          </select>

          {!isConfigured ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 rounded-sm border border-[#12231e] bg-[#12231e] px-3.5 py-2 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Atur AI LLM</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void runOpinion()}
              disabled={isLoading}
              className="inline-flex items-center gap-1.5 rounded-sm bg-[#12231e] border border-[#12231e] px-3.5 py-2 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] disabled:opacity-60 transition cursor-pointer"
            >
              {isLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : opinion ? (
                <RefreshCw className="h-3.5 w-3.5" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[#f5d08c]" />
              )}
              <span>
                {isLoading
                  ? "Menganalisis..."
                  : opinion
                    ? "Analisis Ulang AI"
                    : "Jalankan Analisis AI"}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Comparison Strip: Quant vs AI */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-[#4a463e]">Kuantitatif:</span>
          <span
            className={`rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${signalBadgeClasses(
              recommendation.signal
            )}`}
          >
            {recommendation.signalLabelId} ({recommendation.confidence}%)
          </span>

          <span className="text-[#5c584e] font-semibold">vs</span>

          <span className="font-semibold text-[#4a463e]">AI Analis:</span>
          {opinion ? (
            <span
              className={`rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${signalBadgeClasses(
                opinion.verdict
              )}`}
            >
              {opinion.verdictLabelId} ({opinion.confidence}%)
            </span>
          ) : (
            <span className="rounded border border-[#cfc5b0] bg-[#fffdf8] px-2 py-0.5 text-[11px] font-medium text-[#5c584e]">
              Belum dijalankan
            </span>
          )}
        </div>

        {opinion && (
          <span
            className={`inline-flex items-center gap-1 rounded border px-2.5 py-0.5 text-[11px] font-bold ${
              opinion.agreesWithQuant
                ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                : "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]"
            }`}
          >
            {opinion.agreesWithQuant ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>Sepakat · Konviksi Tinggi</span>
              </>
            ) : (
              <>
                <GitCompare className="h-3.5 w-3.5" />
                <span>Beda Pendapat · Perlu Cek Rinci</span>
              </>
            )}
          </span>
        )}
      </div>

      {/* Error / Config / Timeout Notice */}
      {errorMsg && (
        <div className="rounded-sm border border-[#9a5b13]/50 bg-[#fdf5e6] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-[#854d0e]">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {timedOut && (
              <button
                type="button"
                disabled={bumpingTimeout || isLoading}
                onClick={() => void handleBumpTimeoutAndRetry()}
                className="rounded-sm border border-[#12231e] bg-[#12231e] px-3 py-1 text-[11px] font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] disabled:opacity-50 transition cursor-pointer"
              >
                {bumpingTimeout
                  ? "Menyimpan..."
                  : "Naikkan Timeout → 60 dtk & Coba Lagi"}
              </button>
            )}
            {(needsConfig || timedOut) && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="rounded-sm border border-[#9a5b13]/50 bg-[#fffdf8] px-3 py-1 text-[11px] font-semibold text-[#854d0e] hover:bg-[#f3ebd9] transition cursor-pointer"
              >
                Buka Pengaturan AI
              </button>
            )}
          </div>
        </div>
      )}

      {/* Idle Prompt or Opinion Details */}
      {!opinion ? (
        <div className="rounded-sm border border-dashed border-[#cfc5b0] bg-[#f6f3eb] px-4 py-4 text-xs text-[#5c584e] leading-relaxed">
          {isConfigured
            ? `Klik "Jalankan Analisis AI" untuk mendapatkan pandangan kualitatif independen (Bull Case vs Bear Case, pembacaan fundamental & sentimen berita) untuk ${recommendation.symbol} tanpa memperlambat perpindahan watchlist.`
            : `Hubungkan API Key atau Ollama lokal di menu Pengaturan AI jika ingin mengaktifkan Opini AI Analis independen. Analisis Kuantitatif di atas tetap berjalan penuh secara real-time.`}
        </div>
      ) : (
        <div className="space-y-4">
          {/* Analyst Summary + Catalyst Sentiment */}
          <div className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-bold text-[#12231e]">
                  Kesimpulan AI Analis
                </span>
                {opinion.playbookLabel && (
                  <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-1.5 py-0.5 text-[10px] font-semibold text-[#14221c]">
                    {opinion.playbookLabel}
                  </span>
                )}
                {opinion.officialSkills?.map((sk) => (
                  <span
                    key={sk}
                    className="rounded border border-[#cfc5b0] bg-[#f6f3eb] px-1.5 py-0.5 font-mono text-[10px] text-[#4a463e]"
                  >
                    {sk}
                  </span>
                ))}
              </div>
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-bold ${
                  sentimentBadge(opinion.catalystSentiment).classes
                }`}
              >
                <Newspaper className="h-3 w-3" />
                <span>{sentimentBadge(opinion.catalystSentiment).label}</span>
              </span>
            </div>
            <p className="text-sm leading-relaxed text-[#14221c]">
              {opinion.summary}
            </p>
            <p className="text-[11px] text-[#5c584e]">
              <strong className="text-[#14221c]">Katalis &amp; Berita:</strong>{" "}
              {opinion.catalystNote}
            </p>
          </div>

          {/* Bull vs Bear Case */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div className="rounded-sm border border-[#157347]/40 bg-[#e7f5ee]/65 p-3.5 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#0f5b38]">
                <ThumbsUp className="h-3.5 w-3.5" />
                <span>Bull Case (Alasan Optimis)</span>
              </div>
              {opinion.bullCase.length === 0 ? (
                <p className="text-xs text-[#4a463e]">
                  Tidak ada katalis optimis dominan saat ini.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {opinion.bullCase.map((pt, idx) => (
                    <li
                      key={idx}
                      className="flex items-start gap-2 text-xs text-[#14221c] leading-relaxed"
                    >
                      <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#157347] shrink-0" />
                      <span>{pt}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-sm border border-[#b91c1c]/40 bg-[#fcecec]/70 p-3.5 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#991b1b]">
                <ThumbsDown className="h-3.5 w-3.5" />
                <span>Bear Case (Risiko Utama)</span>
              </div>
              {opinion.bearCase.length === 0 ? (
                <p className="text-xs text-[#4a463e]">
                  Tetap disiplin stop-loss dan jaga batas risiko modal.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {opinion.bearCase.map((pt, idx) => (
                    <li
                      key={idx}
                      className="flex items-start gap-2 text-xs text-[#14221c] leading-relaxed"
                    >
                      <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#b91c1c] shrink-0" />
                      <span>{pt}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* Tactical Action Plan */}
          <div className="rounded-sm border border-[#cfc5b0] bg-[#f3ebd9] px-4 py-3 flex flex-wrap items-start justify-between gap-2 text-xs">
            <div className="flex items-start gap-2 text-[#14221c] leading-relaxed">
              <Compass className="h-4 w-4 text-[#b45309] shrink-0 mt-0.5" />
              <div>
                <strong className="text-[#12231e]">Rencana Aksi Pemula:</strong>{" "}
                {opinion.actionPlan}
              </div>
            </div>
            <span className="font-mono text-[10px] text-[#5c584e] ml-auto">
              {opinion.model} · {formatDateTimeId(opinion.generatedAt)}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
