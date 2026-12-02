"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Compass,
  Filter,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import {
  SCREENER_UNIVERSES,
  type AssetCategory,
  type Horizon,
  type RegimeMode,
  type ScreenerApiResponse,
  type ScreenerItem,
  type ScreenerUniverseId,
  type Signal,
} from "@/lib/types";
import {
  formatDateTimeId,
  formatNumber,
  formatPct,
  formatPrice,
  horizonLabel,
  regimeZoneLabel,
  riskLabel,
} from "@/lib/format";
import {
  riskBadgeClasses,
  signalBadgeClasses,
  signalBarClasses,
} from "@/lib/uiStyles";

interface ScreenerPanelProps {
  horizon: Horizon;
  regimeMode: RegimeMode;
  onSelectAsset: (symbol: string) => void;
}

type CategoryFilter = "all" | AssetCategory;
type SignalFilter = "all" | Signal;
type StrategyPreset = "all" | "buy_only" | "rs_leader" | "minervini" | "oversold";
type SortField = "default" | "changePct" | "rsi14" | "change10dPct" | "rs20" | "confidence";

const STRATEGY_PRESETS: Array<{ id: StrategyPreset; label: string }> = [
  { id: "all", label: "Semua Strategi" },
  { id: "buy_only", label: "Sinyal BELI" },
  { id: "rs_leader", label: "RS Leader (>= +3%)" },
  { id: "minervini", label: "Minervini Stage 2" },
  { id: "oversold", label: "Oversold (RSI < 35)" },
];

const CATEGORY_FILTERS: Array<{ id: CategoryFilter; label: string }> = [
  { id: "all", label: "Semua" },
  { id: "idx_stock", label: "Saham IDX" },
  { id: "us_stock", label: "Saham US" },
  { id: "crypto", label: "Crypto" },
  { id: "commodity", label: "Emas" },
];

const SIGNAL_FILTERS: Array<{ id: SignalFilter; label: string }> = [
  { id: "all", label: "Semua" },
  { id: "BUY", label: "BELI" },
  { id: "HOLD", label: "TUNGGU" },
  { id: "AVOID", label: "WASPADA" },
];

function shortCategoryBadge(category: AssetCategory): string {
  switch (category) {
    case "idx_stock":
      return "Saham IDX";
    case "us_stock":
      return "Saham US";
    case "crypto":
      return "Crypto";
    case "commodity":
      return "Emas";
  }
}

function rsiToneClass(rsi: number | null): string {
  if (rsi === null) return "text-[#5c584e]";
  if (rsi > 72) return "text-[#b91c1c] font-bold";
  if (rsi < 30) return "text-[#1e3a5f] font-bold";
  if (rsi >= 50) return "text-[#157347] font-semibold";
  return "text-[#14221c]";
}

export default function ScreenerPanel({
  horizon,
  regimeMode,
  onSelectAsset,
}: ScreenerPanelProps) {
  const [data, setData] = useState<ScreenerApiResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [signalFilter, setSignalFilter] = useState<SignalFilter>("all");
  const [strategyPreset, setStrategyPreset] = useState<StrategyPreset>("all");
  const [universe, setUniverse] = useState<ScreenerUniverseId>("featured");
  const [sortField, setSortField] = useState<SortField>("default");
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");

  function handleSort(field: SortField) {
    if (sortField === field) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSortField(field);
      setSortDir("desc");
    }
  }

  function renderSortIcon(field: SortField) {
    if (sortField !== field) {
      return <ArrowUpDown className="h-3 w-3 opacity-45" />;
    }
    return sortDir === "desc" ? (
      <ArrowDown className="h-3 w-3 text-[#b45309]" />
    ) : (
      <ArrowUp className="h-3 w-3 text-[#b45309]" />
    );
  }

  const fetchScreener = useCallback(
    async (
      activeHorizon: Horizon,
      activeRegimeMode: RegimeMode,
      activeUniverse: ScreenerUniverseId,
      abortSignal?: AbortSignal
    ) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/screener?horizon=${encodeURIComponent(
            activeHorizon
          )}&regimeMode=${encodeURIComponent(
            activeRegimeMode
          )}&universe=${encodeURIComponent(activeUniverse)}`,
          { cache: "no-store", signal: abortSignal }
        );
        const body = (await res.json().catch(() => ({}))) as Partial<
          ScreenerApiResponse & { error?: string }
        >;
        if (!res.ok || !Array.isArray(body.items)) {
          throw new Error(
            body.error ?? `Gagal memuat hasil screener (HTTP ${res.status}).`
          );
        }
        if (!abortSignal?.aborted) {
          setData(body as ScreenerApiResponse);
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setError(
          err instanceof Error
            ? err.message
            : "Terjadi kendala saat memindai peluang pasar."
        );
      } finally {
        if (!abortSignal?.aborted) {
          setLoading(false);
        }
      }
    },
    []
  );

  const [refreshKey, setRefreshKey] = useState<number>(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchScreener(horizon, regimeMode, universe, controller.signal);
    return () => controller.abort();
  }, [horizon, regimeMode, universe, refreshKey, fetchScreener]);

  const counts = useMemo(() => {
    const items = data?.items ?? [];
    return {
      total: items.length,
      buy: items.filter((i) => i.signal === "BUY" && !i.error).length,
      hold: items.filter((i) => i.signal === "HOLD" && !i.error).length,
      avoid: items.filter((i) => i.signal === "AVOID" && !i.error).length,
    };
  }, [data]);

  const filteredItems = useMemo(() => {
    const items = data?.items ?? [];
    const filtered = items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        return false;
      }
      if (signalFilter !== "all" && (item.error || item.signal !== signalFilter)) {
        return false;
      }
      if (strategyPreset === "buy_only" && (item.error || item.signal !== "BUY")) {
        return false;
      }
      if (
        strategyPreset === "rs_leader" &&
        (item.relativeStrength20dPct === null ||
          item.relativeStrength20dPct === undefined ||
          item.relativeStrength20dPct < 3)
      ) {
        return false;
      }
      if (
        strategyPreset === "minervini" &&
        item.vcpStatus !== "PASS" &&
        item.vcpStatus !== "WATCH"
      ) {
        return false;
      }
      if (
        strategyPreset === "oversold" &&
        (item.rsi14 === null || item.rsi14 >= 35)
      ) {
        return false;
      }
      return true;
    });

    if (sortField === "default") {
      return filtered;
    }

    const mult = sortDir === "desc" ? -1 : 1;
    const getVal = (item: ScreenerItem): number | null => {
      if (item.error) return null;
      switch (sortField) {
        case "changePct":
          return Number.isFinite(item.changePct) ? item.changePct : null;
        case "rsi14":
          return item.rsi14 ?? null;
        case "change10dPct":
          return item.change10dPct ?? null;
        case "rs20":
          return item.relativeStrength20dPct ?? null;
        case "confidence":
          return item.score ?? item.confidence;
        default:
          return 0;
      }
    };

    return [...filtered].sort((a, b) => {
      const va = getVal(a);
      const vb = getVal(b);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      return (va - vb) * mult;
    });
  }, [data, categoryFilter, signalFilter, strategyPreset, sortField, sortDir]);

  function renderRow(item: ScreenerItem, rankIdx: number) {
    const hasPrice =
      !item.error && Number.isFinite(item.price) && item.price > 0;
    const changePos = item.changePct > 0;
    const changeNeg = item.changePct < 0;
    const mom = item.change10dPct;
    const displayScore = Math.max(
      0,
      Math.min(100, Math.round(item.score ?? item.confidence))
    );

    return (
      <tr
        key={item.symbol}
        onClick={() => onSelectAsset(item.symbol)}
        className="group hover:bg-[#f3ebd9] transition cursor-pointer align-middle"
      >
        {/* Rank */}
        <td className="py-3.5 px-3.5 text-center font-mono text-xs font-bold text-[#5c584e] tabular-nums">
          #{rankIdx + 1}
        </td>

        {/* Aset */}
        <td className="py-3.5 px-3.5 whitespace-nowrap">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectAsset(item.symbol);
            }}
            className="text-left group/btn cursor-pointer focus:outline-none"
          >
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-sm font-extrabold text-[#14221c] group-hover:text-[#9a5b13] group-focus-visible/btn:underline transition">
                {item.symbol}
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[#5c584e] group-hover:text-[#9a5b13] transition" />
            </div>
            <div className="text-[11px] text-[#5c584e] max-w-[170px] truncate">
              {item.name}
            </div>
          </button>
        </td>

        {/* Kategori */}
        <td className="py-3.5 px-3.5 whitespace-nowrap">
          <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 text-[10px] font-semibold text-[#14221c]">
            {shortCategoryBadge(item.category)}
          </span>
        </td>

        {/* Harga & 1D% */}
        <td className="py-3.5 px-3.5 text-right whitespace-nowrap font-mono tabular-nums">
          {hasPrice ? (
            <>
              <div className="text-xs font-bold text-[#14221c]">
                {formatPrice(item.price, item.currency)}
              </div>
              <div
                className={`mt-0.5 inline-flex items-center justify-end gap-0.5 text-[11px] font-semibold ${
                  changePos
                    ? "text-[#157347]"
                    : changeNeg
                    ? "text-[#b91c1c]"
                    : "text-[#5c584e]"
                }`}
              >
                {changePos && <TrendingUp className="h-3 w-3" />}
                {changeNeg && <TrendingDown className="h-3 w-3" />}
                <span>{formatPct(item.changePct)}</span>
              </div>
            </>
          ) : (
            <span className="text-[11px] font-semibold text-[#991b1b]">
              Data gagal
            </span>
          )}
        </td>

        {/* RSI(14) */}
        <td className="py-3.5 px-3.5 text-right whitespace-nowrap font-mono text-xs tabular-nums">
          <span className={rsiToneClass(item.rsi14)}>
            {item.rsi14 !== null
              ? formatNumber(item.rsi14, 1, "en-US")
              : "—"}
          </span>
        </td>

        {/* Momentum 10H */}
        <td className="py-3.5 px-3.5 text-right whitespace-nowrap font-mono text-xs font-semibold tabular-nums">
          {mom !== null ? (
            <span
              className={
                mom > 0
                  ? "text-[#157347]"
                  : mom < 0
                  ? "text-[#b91c1c]"
                  : "text-[#5c584e]"
              }
            >
              {formatPct(mom, 1)}
            </span>
          ) : (
            <span className="text-[#5c584e]">—</span>
          )}
        </td>

        {/* RS 20H vs Indeks */}
        <td className="py-3.5 px-3.5 text-right whitespace-nowrap font-mono text-xs font-semibold tabular-nums">
          {item.relativeStrength20dPct !== null &&
          item.relativeStrength20dPct !== undefined ? (
            <span
              className={
                item.relativeStrength20dPct >= 2
                  ? "text-[#157347] font-bold"
                  : item.relativeStrength20dPct <= -3
                  ? "text-[#b91c1c]"
                  : "text-[#14221c]"
              }
            >
              {formatPct(item.relativeStrength20dPct, 1)}
            </span>
          ) : (
            <span className="text-[#5c584e]">—</span>
          )}
        </td>

        {/* Risiko */}
        <td className="py-3.5 px-3.5 whitespace-nowrap">
          <span
            className={`inline-flex rounded border px-2 py-0.5 text-[10px] font-bold ${riskBadgeClasses(
              item.riskLevel
            )}`}
          >
            {riskLabel(item.riskLevel).replace("Risiko ", "")}
          </span>
        </td>

        {/* Sinyal & Setup */}
        <td className="py-3.5 px-3.5 whitespace-nowrap">
          <div className="flex flex-col items-start gap-1">
            <span
              className={`intaglio-stamp inline-flex items-center rounded px-2 py-0.5 text-[11px] font-bold tracking-wide ${signalBadgeClasses(
                item.signal
              )}`}
            >
              {item.signalLabelId}
            </span>
            {item.setupLabel && (
              <span className="text-[10px] font-medium text-[#5c584e]">
                {item.setupLabel}
              </span>
            )}
            {item.regimeDowngraded && (
              <span
                title="Sinyal BELI diturunkan otomatis oleh Regime Gate karena pasar RISK-OFF"
                className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-[#991b1b]"
              >
                <ShieldAlert className="h-3 w-3" />
                Regime Gate
              </span>
            )}
          </div>
        </td>

        {/* Skor */}
        <td
          className="py-3.5 px-3.5 whitespace-nowrap font-mono tabular-nums"
          title={`Skor kuantitatif 0–100 (Keyakinan sinyal: ${Math.round(item.confidence)}%)`}
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-[#14221c] w-8 text-right">
              {item.error ? "—" : displayScore}
            </span>
            <div className="h-1.5 w-14 overflow-hidden rounded-full bg-[#ebe5d6] border border-[#cfc5b0]">
              <div
                className={`h-full rounded-full ${signalBarClasses(item.signal)}`}
                style={{ width: `${item.error ? 0 : displayScore}%` }}
              />
            </div>
          </div>
        </td>

        {/* Ringkasan Singkat */}
        <td className="py-3.5 px-3.5 min-w-[220px] max-w-xs">
          <p className="text-[11px] leading-snug text-[#4a463e] line-clamp-2">
            {item.error ? `Error: ${item.error}` : item.summary}
          </p>
        </td>
      </tr>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="rounded-sm bg-[#12231e] border border-[#12231e] p-2.5 text-[#f6f3eb]">
            <Compass className="h-5 w-5 text-[#f5d08c]" />
          </div>
          <div>
            <h2 className="text-lg font-extrabold text-[#14221c]">
              Screener Peluang Pasar
            </h2>
            <p className="text-xs text-[#5c584e]">
              Peringkat otomatis {SCREENER_UNIVERSES[universe].label} ({horizonLabel(horizon)}) —
              klik kolom untuk mengurutkan atau klik baris untuk analisis lengkap.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {data?.updatedAt && (
            <span className="font-mono text-[11px] text-[#5c584e]">
              Diperbarui {formatDateTimeId(data.updatedAt)}
            </span>
          )}
          <button
            type="button"
            onClick={() => setRefreshKey((k) => k + 1)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3.5 py-2 text-xs font-semibold text-[#14221c] hover:bg-[#ebe5d6] disabled:opacity-50 transition cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            />
            <span>Pindai Ulang</span>
          </button>
        </div>
      </div>

      {/* Filters + Universe + Strategy Presets + Quick Stats Card */}
      <div className="sheet-ledger rounded-sm p-4 space-y-3.5">
        {/* Universe Selector */}
        <div className="flex flex-wrap items-center gap-1.5 pb-2.5 border-b border-[#e6dfd0]">
          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#12231e] mr-1">
            <Compass className="h-3.5 w-3.5 text-[#b45309]" />
            Pasar / Universe:
          </span>
          {(Object.keys(SCREENER_UNIVERSES) as ScreenerUniverseId[]).map((id) => {
            const active = universe === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setUniverse(id);
                  setCategoryFilter("all");
                }}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition cursor-pointer border ${
                  active
                    ? "bg-[#12231e] text-[#f6f3eb] border-[#12231e]"
                    : "bg-[#ebe5d6] text-[#4a463e] border-[#cfc5b0] hover:text-[#14221c] hover:bg-[#e2dac6]"
                }`}
              >
                {SCREENER_UNIVERSES[id].label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Category Filter */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#4a463e] mr-1">
              <Filter className="h-3.5 w-3.5" />
              Kategori:
            </span>
            {CATEGORY_FILTERS.map((opt) => {
              const active = categoryFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCategoryFilter(opt.id)}
                  className={`rounded-full px-3 py-1 text-xs font-semibold transition cursor-pointer border ${
                    active
                      ? "bg-[#12231e] text-[#f6f3eb] border-[#12231e]"
                      : "bg-[#fffdf8] text-[#4a463e] border-[#cfc5b0] hover:text-[#14221c] hover:bg-[#ebe5d6]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* Signal Filter */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-[#4a463e] mr-1">
              Sinyal:
            </span>
            {SIGNAL_FILTERS.map((opt) => {
              const active = signalFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSignalFilter(opt.id)}
                  className={`rounded-full px-3 py-1 text-xs font-bold transition cursor-pointer border ${
                    active
                      ? opt.id === "BUY"
                        ? "bg-[#e7f5ee] text-[#0f5b38] border-[#157347]"
                        : opt.id === "HOLD"
                        ? "bg-[#fdf5e6] text-[#854d0e] border-[#9a5b13]"
                        : opt.id === "AVOID"
                        ? "bg-[#fcecec] text-[#991b1b] border-[#b91c1c]"
                        : "bg-[#12231e] text-[#f6f3eb] border-[#12231e]"
                      : "bg-[#fffdf8] text-[#4a463e] border-[#cfc5b0] hover:text-[#14221c] hover:bg-[#ebe5d6]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Strategy Presets (Single Clean Row) */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2.5 border-t border-[#e6dfd0]">
          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#9a5b13] mr-1">
            <Sparkles className="h-3.5 w-3.5" />
            Preset Pro:
          </span>
          {STRATEGY_PRESETS.map((preset) => {
            const active = strategyPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => setStrategyPreset(preset.id)}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition cursor-pointer border ${
                  active
                    ? "bg-[#9a5b13] text-[#fffdf8] border-[#9a5b13]"
                    : "bg-[#fffdf8] text-[#4a463e] border-[#cfc5b0] hover:text-[#14221c] hover:bg-[#ebe5d6]"
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        {/* Distribution Summary Strip */}
        {data && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#e6dfd0] text-[11px] text-[#5c584e]">
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
              <span className="font-sans">
                Menampilkan{" "}
                <strong className="font-mono text-[#14221c]">
                  {filteredItems.length}
                </strong>{" "}
                dari {counts.total} aset
              </span>
              <span className="text-[#0f5b38] font-bold">
                BELI: {counts.buy}
              </span>
              <span className="text-[#854d0e] font-bold">
                TUNGGU: {counts.hold}
              </span>
              <span className="text-[#991b1b] font-bold">
                WASPADA: {counts.avoid}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5">
                Regime Saham:{" "}
                <strong className="text-[#14221c]">
                  {regimeZoneLabel(data.equityRegime.zone)}
                </strong>
              </span>
              <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5">
                Regime Crypto:{" "}
                <strong className="text-[#14221c]">
                  {regimeZoneLabel(data.cryptoRegime.zone)}
                </strong>
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Table / Loading / Error */}
      <section className="sheet-ledger rounded-sm overflow-hidden">
        {error ? (
          <div className="p-6 flex flex-wrap items-center justify-between gap-4 bg-[#fcecec]">
            <div className="flex items-start gap-3">
              <AlertCircle className="h-5 w-5 text-[#991b1b] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-[#991b1b]">
                  Gagal Memindai Screener Peluang
                </h3>
                <p className="text-xs text-[#7f1d1d]">{error}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRefreshKey((k) => k + 1)}
              className="inline-flex items-center gap-1.5 rounded-sm border border-[#12231e] bg-[#12231e] px-3.5 py-2 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Coba Lagi</span>
            </button>
          </div>
        ) : loading && !data ? (
          <div className="p-10 flex flex-col items-center justify-center gap-3 text-center">
            <Loader2 className="h-6 w-6 animate-spin text-[#b45309]" />
            <div className="space-y-1">
              <p className="text-sm font-bold text-[#14221c]">
                Memindai {SCREENER_UNIVERSES[universe].assets.length} aset (
                {SCREENER_UNIVERSES[universe].label})...
              </p>
              <p className="text-xs text-[#5c584e]">
                Menghitung RSI, tren SMA, volatilitas, dan menerapkan Regime
                Gate secara paralel.
              </p>
            </div>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-semibold text-[#14221c]">
              Tidak ada aset yang cocok dengan filter atau preset strategi saat
              ini.
            </p>
            <button
              type="button"
              onClick={() => {
                setCategoryFilter("all");
                setSignalFilter("all");
                setStrategyPreset("all");
                setSortField("default");
              }}
              className="rounded-sm border border-[#12231e] bg-[#12231e] px-3 py-1.5 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
            >
              Reset Filter
            </button>
          </div>
        ) : (
          <div className="relative overflow-x-auto">
            {loading && (
              <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-center bg-[#f6f3eb]/85 py-2 text-xs font-semibold text-[#14221c] border-b border-[#cfc5b0]">
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5 text-[#b45309]" />
                Memperbarui hasil screener...
              </div>
            )}
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="rule-double-bottom bg-[#ebe5d6] text-[11px] font-bold text-[#14221c]">
                  <th className="py-3 px-3.5 font-bold text-center">Rank</th>
                  <th className="py-3 px-3.5 font-bold">Aset</th>
                  <th className="py-3 px-3.5 font-bold">Kategori</th>
                  <th className="py-3 px-3.5 font-bold text-right">
                    <button
                      type="button"
                      onClick={() => handleSort("changePct")}
                      className="inline-flex items-center gap-1 hover:text-[#9a5b13] cursor-pointer"
                    >
                      <span>Harga &amp; 1D%</span>
                      {renderSortIcon("changePct")}
                    </button>
                  </th>
                  <th className="py-3 px-3.5 font-bold text-right">
                    <button
                      type="button"
                      onClick={() => handleSort("rsi14")}
                      className="inline-flex items-center gap-1 hover:text-[#9a5b13] cursor-pointer"
                    >
                      <span>RSI(14)</span>
                      {renderSortIcon("rsi14")}
                    </button>
                  </th>
                  <th className="py-3 px-3.5 font-bold text-right">
                    <button
                      type="button"
                      onClick={() => handleSort("change10dPct")}
                      className="inline-flex items-center gap-1 hover:text-[#9a5b13] cursor-pointer"
                    >
                      <span>Mom 10H</span>
                      {renderSortIcon("change10dPct")}
                    </button>
                  </th>
                  <th className="py-3 px-3.5 font-bold text-right">
                    <button
                      type="button"
                      onClick={() => handleSort("rs20")}
                      className="inline-flex items-center gap-1 hover:text-[#9a5b13] cursor-pointer"
                    >
                      <span>RS 20H</span>
                      {renderSortIcon("rs20")}
                    </button>
                  </th>
                  <th className="py-3 px-3.5 font-bold">Risiko</th>
                  <th className="py-3 px-3.5 font-bold">Sinyal &amp; Setup</th>
                  <th className="py-3 px-3.5 font-bold">
                    <button
                      type="button"
                      onClick={() => handleSort("confidence")}
                      className="inline-flex items-center gap-1 hover:text-[#9a5b13] cursor-pointer"
                    >
                      <span>Skor</span>
                      {renderSortIcon("confidence")}
                    </button>
                  </th>
                  <th className="py-3 px-3.5 font-bold">Ringkasan Singkat</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e6dfd0]">
                {filteredItems.map((item, idx) => renderRow(item, idx))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
