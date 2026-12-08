"use client";

import { Fragment, useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ExternalLink,
  Loader2,
  ShieldCheck,
  Timer,
  XCircle,
} from "lucide-react";
import { formatNumber } from "@/lib/format";
import type {
  DexFilterConfig,
  DexLlmVerdict,
  DexPairSnapshot,
  DexSafetyReport,
  DexScanSource,
  DexScanStage,
} from "@/lib/dex/types";
import {
  DEX_BTN,
  DEX_STAGE_LABELS,
  type DexSubTabProps,
  formatSol,
  formatTokenAmount,
  shortAddress,
  solscanUrl,
  WORKER_REQUIRED_TITLE,
} from "./dexClient";

const STAGES = Object.keys(DEX_STAGE_LABELS) as DexScanStage[];

const STAGE_CLASSES: Record<DexScanStage, string> = {
  FILTER_REJECTED: "border-[#cfc5b0] bg-[#ebe5d6] text-[#4a463e]",
  SAFETY_REJECTED: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
  LLM_REJECTED: "border-[#9a5b13] bg-[#fdf5e6] text-[#854d0e]",
  PENDING_APPROVAL: "border-[#b45309] bg-[#fdf5e6] text-[#854d0e]",
  EXECUTED: "border-[#157347] bg-[#e7f5ee] text-[#0f5b38]",
  SKIPPED_RISK: "border-[#9a5b13] bg-[#fdf5e6] text-[#854d0e]",
};

const SOURCE_LABELS: Record<DexScanSource, string> = {
  dexscreener_profile: "DexScreener Profil",
  dexscreener_boost: "DexScreener Boost",
  helius_ws: "Helius WS",
};

const VERDICT_CLASSES: Record<DexLlmVerdict["verdict"], string> = {
  PASS: "border-[#157347] bg-[#e7f5ee] text-[#0f5b38]",
  CAUTION: "border-[#9a5b13] bg-[#fdf5e6] text-[#854d0e]",
  REJECT: "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]",
};

function usd(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `$${formatNumber(value, value >= 1 ? 0 : 6)}` : "-";
}

function pct(value: number | null | undefined, decimals = 1): string {
  return typeof value === "number" && Number.isFinite(value) ? `${formatNumber(value, decimals)}%` : "n/a";
}

function tokenAgeLabel(m: DexPairSnapshot, nowMs: number): string {
  if (!m.pairCreatedAtMs) return "-";
  const minutes = Math.max(0, Math.floor((nowMs - m.pairCreatedAtMs) / 60_000));
  return minutes < 120 ? `${minutes} mnt` : `${formatNumber(minutes / 60, 1)} jam`;
}

interface SafetyCheck {
  label: string;
  ok: boolean | null;
  detail?: string;
}

/** Display-only checklist; the worker's fail-closed safety gate is the real decision. */
function safetyChecks(s: DexSafetyReport, f: DexFilterConfig): SafetyCheck[] {
  const h = s.helius;
  const m = s.mobula;
  const under = (v: number | null | undefined, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? v <= max : null;
  return [
    { label: "Mint authority dicabut", ok: h ? h.mintAuthority === null : null },
    { label: "Freeze authority dicabut", ok: h ? h.freezeAuthority === null : null },
    {
      label: "Token-2022 aman",
      ok: h ? !h.hasPermanentDelegate && !h.hasTransferHook && !h.isNonTransferable : null,
      detail: h?.isToken2022 ? "Token-2022" : "SPL",
    },
    { label: "Transfer fee", ok: under(h?.transferFeePct, f.maxTransferFeePct), detail: pct(h?.transferFeePct) },
    { label: "Top-10 holder (ex-LP)", ok: under(h?.top10ExLpPct, f.maxTop10HolderPct), detail: pct(h?.top10ExLpPct) },
    { label: "Round-trip jual-balik", ok: under(s.roundTripLossPct, f.maxRoundTripLossPct), detail: pct(s.roundTripLossPct, 2) },
    { label: "Price impact beli", ok: under(s.buyPriceImpactPct, f.maxPriceImpactPct), detail: pct(s.buyPriceImpactPct, 2) },
    {
      label: "Honeypot (Mobula)",
      ok: m?.available && m.isHoneypot !== null ? !m.isHoneypot : null,
      detail: m?.available ? undefined : "tidak tersedia",
    },
  ];
}

function CheckBadge({ check }: { check: SafetyCheck }) {
  const Icon = check.ok === null ? CircleHelp : check.ok ? CheckCircle2 : XCircle;
  const tone =
    check.ok === null
      ? "border-[#cfc5b0] bg-[#ebe5d6] text-[#4a463e]"
      : check.ok
        ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
        : "border-[#b91c1c]/50 bg-[#fcecec] text-[#991b1b]";
  return (
    <span className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[10px] font-semibold ${tone}`}>
      <Icon className="h-3 w-3" />
      {check.label}
      {check.detail && <span className="font-mono tabular-nums">{check.detail}</span>}
    </span>
  );
}

function LlmBlock({ llm }: { llm: DexLlmVerdict | null }) {
  if (!llm) {
    return <p className="text-[11px] text-[#5c584e]">LLM Gate tidak dipakai untuk token ini.</p>;
  }
  return (
    <div className="space-y-1 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`rounded-sm border px-1.5 py-0.5 text-[10px] font-bold ${VERDICT_CLASSES[llm.verdict]}`}>
          LLM {llm.verdict} · {llm.confidence}%
        </span>
        {llm.riskFlags.map((flag) => (
          <span key={flag} className="rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-1.5 py-0.5 text-[10px] text-[#4a463e]">
            {flag}
          </span>
        ))}
      </div>
      <p className="leading-relaxed text-[#14221c]">{llm.summaryId}</p>
    </div>
  );
}

export default function DexLiveFeedTab({ snapshot, workerOnline, busyKeys, runControl }: DexSubTabProps) {
  const [now, setNow] = useState(() => Date.now());
  const [stageFilter, setStageFilter] = useState<DexScanStage | "ALL">("ALL");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const effectiveNow = Math.max(now, Date.parse(snapshot.updatedAt) || 0);
  const hasRawPending = snapshot.pendingApprovals.some((a) => a.status === "PENDING");
  const pending = snapshot.pendingApprovals.filter(
    (a) => a.status === "PENDING" && Date.parse(a.expiresAt) > effectiveNow
  );

  // Countdown ticks only while approvals are waiting; refresh immediately when approvals arrive.
  useEffect(() => {
    if (!hasRawPending) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasRawPending, snapshot.pendingApprovals.length]);

  const { config } = snapshot;
  const events = snapshot.recentScanEvents;
  const visibleEvents = stageFilter === "ALL" ? events : events.filter((e) => e.stage === stageFilter);

  return (
    <div className="space-y-4">
      {/* Approval queue */}
      <section className="sheet-ledger rounded-sm">
        <header className="flex flex-wrap items-center justify-between gap-2 rule-double-bottom px-4 py-3">
          <h3 className="text-sm font-bold text-[#14221c]">Antrean Approve (Semi-Auto Live)</h3>
          <span className="text-[11px] text-[#5c584e]">
            Kedaluwarsa otomatis setelah {config.risk.approvalTtlSec} detik · dibatalkan jika harga bergeser &gt;
            {formatNumber(config.risk.maxApproveDriftPct, 1)}%
          </span>
        </header>
        {pending.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-[#5c584e]">
            Belum ada token yang menunggu persetujuan.
            {config.mode === "live" && config.liveAutoBuy && " (LIVE Full-Auto aktif — pembelian tidak menunggu Approve.)"}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-3 p-4 xl:grid-cols-2">
            {pending.map((a) => {
              const secondsLeft = Math.max(0, Math.ceil((Date.parse(a.expiresAt) - effectiveNow) / 1_000));
              const ttl = Math.max(1, config.risk.approvalTtlSec);
              const m = a.metrics;
              const mob = a.safety.mobula;
              const buyRatio = m.buys5m + m.sells5m > 0 ? (m.buys5m / (m.buys5m + m.sells5m)) * 100 : null;
              const approveKey = `approve_buy:${a.id}`;
              const rejectKey = `reject_buy:${a.id}`;
              // Locks only this approval; the server's PENDING->APPROVING claim prevents a double buy.
              const approvalBusy = busyKeys.has(approveKey) || busyKeys.has(rejectKey);
              return (
                <article key={a.id} className="rounded-sm border-2 border-[#b45309] bg-[#fffdf8] p-3 space-y-2.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-bold text-[#14221c]">
                        {a.symbol} <span className="text-xs font-normal text-[#5c584e]">{a.name}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#5c584e]">
                        <a
                          href={solscanUrl("token", a.mint)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-0.5 font-mono text-[#9a5b13] hover:underline"
                        >
                          {shortAddress(a.mint)} <ExternalLink className="h-3 w-3" />
                        </a>
                        {m.url && /^https?:\/\//i.test(m.url) && (
                          <a href={m.url} target="_blank" rel="noopener noreferrer" className="text-[#9a5b13] hover:underline">
                            DexScreener
                          </a>
                        )}
                      </div>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 rounded-sm border px-2 py-1 text-xs font-bold font-mono tabular-nums ${
                        secondsLeft <= 15
                          ? "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]"
                          : "border-[#b45309] bg-[#fdf5e6] text-[#854d0e]"
                      }`}
                    >
                      <Timer className="h-3.5 w-3.5" /> {secondsLeft}s
                    </span>
                  </div>
                  <div className="h-1 overflow-hidden rounded-sm bg-[#ebe5d6]">
                    <div className="h-full bg-[#b45309] transition-all" style={{ width: `${Math.min(100, (secondsLeft / ttl) * 100)}%` }} />
                  </div>

                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] sm:grid-cols-3">
                    {[
                      ["Ukuran beli", formatSol(a.tradeSizeSol)],
                      ["Estimasi token", formatTokenAmount(a.quote.outAmount, a.safety.helius?.decimals ?? 0)],
                      ["Likuiditas", usd(m.liquidityUsd)],
                      ["Market cap", usd(m.marketCapUsd)],
                      ["Volume 5m", usd(m.volume5mUsd)],
                      ["Buy ratio 5m", pct(buyRatio, 0)],
                      ["Umur pair", tokenAgeLabel(m, effectiveNow)],
                      ["Naik 1j", pct(m.priceChange1hPct)],
                      ["Holder", mob?.holdersCount != null ? formatNumber(mob.holdersCount, 0) : "-"],
                    ].map(([label, value]) => (
                      <div key={label} className="flex justify-between gap-1">
                        <dt className="text-[#5c584e]">{label}</dt>
                        <dd className="font-mono tabular-nums font-semibold text-[#14221c]">{value}</dd>
                      </div>
                    ))}
                  </dl>

                  <div className="space-y-1">
                    <div className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[#5c584e]">
                      <ShieldCheck className="h-3.5 w-3.5 text-[#157347]" /> Core Safety
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {safetyChecks(a.safety, config.filter).map((c) => (
                        <CheckBadge key={c.label} check={c} />
                      ))}
                    </div>
                  </div>

                  <p className="text-[11px] text-[#4a463e]">
                    Mobula:{" "}
                    {mob?.available
                      ? `dev ${pct(mob.devHoldingsPct)} · bundler ${pct(mob.bundlersHoldingsPct)} · sniper ${pct(
                          mob.snipersHoldingsPct
                        )} · insider ${pct(mob.insidersHoldingsPct)} · LP terkunci ${pct(mob.lpLockedPct)}`
                      : `tidak tersedia${mob?.reason ? ` (${mob.reason})` : ""}`}
                  </p>

                  <LlmBlock llm={a.llm} />

                  {a.safety.warnings.length > 0 && (
                    <ul className="list-disc pl-4 text-[11px] text-[#854d0e]">
                      {a.safety.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  )}

                  <div className="flex flex-wrap justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void runControl("reject_buy", { approvalId: a.id }, rejectKey)}
                      disabled={!workerOnline || approvalBusy}
                      title={workerOnline ? undefined : WORKER_REQUIRED_TITLE}
                      className={DEX_BTN.dangerSoft}
                    >
                      {busyKeys.has(rejectKey) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Tolak
                    </button>
                    <button
                      type="button"
                      onClick={() => void runControl("approve_buy", { approvalId: a.id }, approveKey)}
                      disabled={!workerOnline || approvalBusy || secondsLeft === 0}
                      title={workerOnline ? "Beli dengan uang asli dari burner wallet." : WORKER_REQUIRED_TITLE}
                      className={DEX_BTN.primary}
                    >
                      {busyKeys.has(approveKey) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Approve Beli {formatSol(a.tradeSizeSol)}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Pipeline event table */}
      <section className="sheet-ledger rounded-sm">
        <header className="space-y-2 rule-double-bottom px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-[#14221c]">Pipeline Real-Time</h3>
            <span className="text-[11px] font-mono text-[#5c584e]">Trigger → Filter → Safety → LLM → Eksekusi</span>
          </div>
          <div className="flex flex-wrap gap-1">
            {(["ALL", ...STAGES] as const).map((stage) => {
              const count = stage === "ALL" ? events.length : events.filter((e) => e.stage === stage).length;
              return (
                <button
                  key={stage}
                  type="button"
                  onClick={() => setStageFilter(stage)}
                  className={`rounded-sm border px-2 py-0.5 text-[11px] font-semibold transition cursor-pointer ${
                    stageFilter === stage
                      ? "border-[#12231e] bg-[#12231e] text-[#f6f3eb]"
                      : "border-[#cfc5b0] bg-[#fffdf8] text-[#4a463e] hover:border-[#b45309]"
                  }`}
                >
                  {stage === "ALL" ? "Semua" : DEX_STAGE_LABELS[stage]} ({count})
                </button>
              );
            })}
          </div>
        </header>
        {visibleEvents.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-[#5c584e]">
            {snapshot.scannerRunning ? "Menunggu token baru dari trigger..." : "Scanner berhenti. Tekan Start Scanner untuk mulai mencari token."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-[11px]">
              <thead className="bg-[#ebe5d6] text-[10px] uppercase tracking-wider text-[#5c584e]">
                <tr>
                  <th className="w-6 px-2 py-2" />
                  <th className="px-2 py-2">Waktu</th>
                  <th className="px-2 py-2">Token</th>
                  <th className="px-2 py-2">Sumber</th>
                  <th className="px-2 py-2">Tahap</th>
                  <th className="px-2 py-2">Mode</th>
                  <th className="px-2 py-2">Alasan</th>
                </tr>
              </thead>
              <tbody>
                {visibleEvents.map((e) => {
                  const open = expandedId === e.id;
                  return (
                    <Fragment key={e.id}>
                      <tr
                        onClick={() => setExpandedId(open ? null : e.id)}
                        className="cursor-pointer border-t border-[#e5dcc8] hover:bg-[#f3ebd9]"
                      >
                        <td className="px-2 py-1.5 text-[#5c584e]">
                          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                        </td>
                        <td className="px-2 py-1.5 font-mono tabular-nums text-[#4a463e]">
                          {new Date(e.createdAt).toLocaleTimeString("id-ID")}
                        </td>
                        <td className="px-2 py-1.5">
                          <span className="font-bold text-[#14221c]">{e.symbol || "?"}</span>{" "}
                          <span className="font-mono text-[#5c584e]">{shortAddress(e.mint)}</span>
                        </td>
                        <td className="px-2 py-1.5 text-[#4a463e]">{SOURCE_LABELS[e.source] ?? e.source}</td>
                        <td className="px-2 py-1.5">
                          <span className={`rounded-sm border px-1.5 py-0.5 text-[10px] font-bold ${STAGE_CLASSES[e.stage]}`}>
                            {DEX_STAGE_LABELS[e.stage]}
                          </span>
                        </td>
                        <td className="px-2 py-1.5 font-semibold uppercase text-[#4a463e]">{e.mode}</td>
                        <td className="max-w-[360px] truncate px-2 py-1.5 text-[#4a463e]">{e.reasons[0] ?? "-"}</td>
                      </tr>
                      {open && (
                        <tr className="border-t border-[#e5dcc8] bg-[#fbf8f1]">
                          <td />
                          <td colSpan={6} className="space-y-2 px-2 py-2.5">
                            {e.reasons.length > 0 && (
                              <ul className="list-disc space-y-0.5 pl-4 text-[#14221c]">
                                {e.reasons.map((r, i) => (
                                  <li key={i}>{r}</li>
                                ))}
                              </ul>
                            )}
                            {e.safety && (
                              <div className="flex flex-wrap gap-1">
                                {safetyChecks(e.safety, config.filter).map((c) => (
                                  <CheckBadge key={c.label} check={c} />
                                ))}
                              </div>
                            )}
                            {e.metrics && (
                              <p className="font-mono tabular-nums text-[#4a463e]">
                                Likuiditas {usd(e.metrics.liquidityUsd)} · MCap {usd(e.metrics.marketCapUsd)} · Vol 5m{" "}
                                {usd(e.metrics.volume5mUsd)} · Umur {tokenAgeLabel(e.metrics, Date.parse(e.createdAt))}
                              </p>
                            )}
                            {e.llm && <LlmBlock llm={e.llm} />}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
