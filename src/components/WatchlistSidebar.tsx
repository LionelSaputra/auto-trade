"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type {
  AssetCategory,
  SearchSuggestion,
  Signal,
  WatchlistItemSummary,
} from "@/lib/types";
import type { WatchlistEntry } from "@/lib/storage";
import { detectCategory } from "@/lib/symbols";
import { categoryLabel, formatPct, formatPrice } from "@/lib/format";
import { signalBadgeClasses } from "@/lib/uiStyles";

type CategoryFilter = "all" | AssetCategory;

interface WatchlistSidebarProps {
  entries: WatchlistEntry[];
  summaries: Record<string, WatchlistItemSummary>;
  selectedSymbol: string;
  loading: boolean;
  onSelect: (symbol: string) => void;
  onAddSymbol: (rawSymbol: string) => string | null;
  onRemoveSymbol: (symbol: string) => void;
  onResetWatchlist: () => void;
  onRefresh: () => void;
}

const FILTER_OPTIONS: Array<{ id: CategoryFilter; label: string }> = [
  { id: "all", label: "Semua" },
  { id: "idx_stock", label: "Saham IDX" },
  { id: "us_stock", label: "Saham US" },
  { id: "crypto", label: "Crypto" },
  { id: "commodity", label: "Emas" },
];

function compactSignalLabel(label: string, signal: Signal): string {
  const upper = label.toUpperCase();
  if (upper.includes("SELEKTIF")) return "SELEKTIF";
  if (upper.includes("DCA") || upper.includes("BERTAHAP")) return "DCA";
  if (upper.includes("SAFE-HAVEN")) return "SAFE-HV";
  if (signal === "BUY") return "BELI";
  if (signal === "AVOID") return "WASPADA";
  return "TUNGGU";
}

export default function WatchlistSidebar({
  entries,
  summaries,
  selectedSymbol,
  loading,
  onSelect,
  onAddSymbol,
  onRemoveSymbol,
  onResetWatchlist,
  onRefresh,
}: WatchlistSidebarProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CategoryFilter>("all");
  const [inputError, setInputError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<SearchSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [showDropdown, setShowDropdown] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Global keyboard shortcut: Ctrl+K or '/' focuses ticker search
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      } else if (!inInput && e.key === "/") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Debounced live autocomplete search via /api/search
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setSuggestions([]);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(q)}`,
          { signal: controller.signal }
        );
        if (!res.ok) return;
        const body = (await res.json()) as { results?: SearchSuggestion[] };
        if (!controller.signal.aborted) {
          setSuggestions(Array.isArray(body.results) ? body.results : []);
        }
      } catch {
        if (!controller.signal.aborted) {
          setSuggestions([]);
        }
      } finally {
        if (!controller.signal.aborted) {
          setSearching(false);
        }
      }
    }, 250);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toUpperCase();
    return entries.filter((entry) => {
      const sym = entry.symbol.toUpperCase();
      const summary = summaries[sym];
      const category =
        summary?.category ?? entry.category ?? detectCategory(sym);

      if (filter !== "all" && category !== filter) {
        return false;
      }
      if (!q) return true;
      const name = (summary?.name ?? entry.name ?? "").toUpperCase();
      return sym.includes(q) || name.includes(q);
    });
  }, [entries, summaries, filter, query]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const raw = query.trim().toUpperCase();
    if (!raw) return;

    const err = onAddSymbol(raw);
    if (err) {
      setInputError(err);
      return;
    }
    setInputError(null);
    setQuery("");
    setFilter("all");
  }

  return (
    <aside className="sheet-ledger rounded-md flex flex-col overflow-hidden">
      {/* Header */}
      <div className="px-4 pt-3.5 pb-3 border-b-2 border-[#12231e] space-y-3 bg-[#fffdf8]">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-extrabold uppercase tracking-wider text-[#12231e]">
              Daftar Pantau ({entries.length})
            </h2>
            <p className="text-[11px] text-[#5c584e]">
              Klik aset untuk buka analisis
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              title="Muat ulang harga watchlist"
              aria-label="Muat ulang harga watchlist"
              className="rounded border border-[#cfc5b0] bg-[#ebe5d6] p-1.5 text-[#14221c] hover:bg-[#e1d8c3] disabled:opacity-50 transition cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
            <button
              type="button"
              onClick={onResetWatchlist}
              title="Kembalikan watchlist bawaan"
              aria-label="Kembalikan watchlist bawaan"
              className="rounded border border-[#cfc5b0] bg-[#ebe5d6] p-1.5 text-[#14221c] hover:bg-[#e1d8c3] transition cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Search / Add Ticker form with live Autocomplete */}
        <form onSubmit={handleSubmit} className="space-y-1.5 relative">
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[#5c584e]" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onFocus={() => setShowDropdown(true)}
                onBlur={() => setShowDropdown(false)}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setShowDropdown(true);
                  if (inputError) setInputError(null);
                }}
                placeholder="Cari nama / ticker..."
                aria-label="Cari nama perusahaan atau tambah kode ticker"
                className="w-full rounded border border-[#cfc5b0] bg-[#f6f3eb] pl-8 pr-11 py-2 text-xs text-[#14221c] placeholder:text-[#767063] focus:border-[#b45309] focus:bg-[#fffdf8] focus:outline-none"
              />
              <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-[#cfc5b0] bg-[#ebe5d6] px-1 py-0.5 text-[9px] font-mono text-[#5c584e]">
                Ctrl+K
              </span>
            </div>
            <button
              type="submit"
              disabled={!query.trim()}
              title="Tambah ticker ke watchlist dan analisis"
              className="inline-flex items-center gap-1 rounded bg-[#12231e] px-2.5 py-2 text-xs font-bold text-[#f6f3eb] hover:bg-[#1f3b32] disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Tambah</span>
            </button>
          </div>

          {/* Autocomplete Dropdown */}
          {showDropdown &&
            query.trim().length >= 2 &&
            (searching || suggestions.length > 0) && (
              <div className="absolute left-0 right-0 top-[40px] z-30 rounded border border-[#cfc5b0] bg-[#fffdf8] shadow-xl overflow-hidden">
                {searching && suggestions.length === 0 ? (
                  <div className="flex items-center gap-2 px-3 py-2.5 text-[11px] text-[#5c584e]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#b45309]" />
                    <span>Mencari &ldquo;{query.trim()}&rdquo;...</span>
                  </div>
                ) : (
                  <ul className="divide-y divide-[#e6dfd0] max-h-56 overflow-y-auto">
                    {suggestions.map((item) => (
                      <li key={item.symbol}>
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            const err = onAddSymbol(item.symbol);
                            if (err) {
                              setInputError(err);
                            } else {
                              setInputError(null);
                              setQuery("");
                              setSuggestions([]);
                              setShowDropdown(false);
                              setFilter("all");
                            }
                          }}
                          className="w-full px-3 py-2 text-left hover:bg-[#f3ebd9] flex items-center justify-between gap-2 transition cursor-pointer"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-[#14221c]">
                              {item.symbol}
                            </div>
                            <div className="text-[10px] text-[#5c584e] truncate">
                              {item.name}
                            </div>
                          </div>
                          <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-1.5 py-0.5 text-[9px] font-mono text-[#14221c] shrink-0">
                            {item.exchange || categoryLabel(item.category)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

          <p className="text-[11px] text-[#5c584e]">
            Ketik nama (<span className="text-[#14221c]">Mandiri, Tesla</span>)
            atau kode (<span className="text-[#14221c] font-mono">BBCA.JK, BTC-USD</span>)
          </p>
          {inputError && (
            <p className="text-[11px] font-semibold text-[#b91c1c]">
              {inputError}
            </p>
          )}
        </form>

        {/* Category filter pills */}
        <div className="flex flex-wrap gap-1.5">
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFilter(opt.id)}
                className={`rounded px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                  active
                    ? "bg-[#12231e] text-[#f6f3eb] border border-[#12231e]"
                    : "bg-[#f6f3eb] text-[#5c584e] border border-[#cfc5b0] hover:text-[#14221c] hover:bg-[#ebe5d6]"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Watchlist items */}
      <div className="flex-1 overflow-y-auto max-h-[580px] lg:max-h-[calc(100vh-300px)] divide-y divide-[#e6dfd0]">
        {filteredEntries.length === 0 ? (
          <div className="p-6 text-center space-y-2">
            <p className="text-xs text-[#5c584e]">
              Tidak ada ticker yang cocok dengan filter ini.
            </p>
            {query.trim() && (
              <button
                type="button"
                onClick={() => {
                  const err = onAddSymbol(query.trim().toUpperCase());
                  if (err) {
                    setInputError(err);
                  } else {
                    setInputError(null);
                    setQuery("");
                    setFilter("all");
                  }
                }}
                className="inline-flex items-center gap-1 rounded bg-[#12231e] px-3 py-1.5 text-xs font-bold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                Analisis &ldquo;{query.trim().toUpperCase()}&rdquo;
              </button>
            )}
          </div>
        ) : (
          filteredEntries.map((entry) => {
            const sym = entry.symbol.toUpperCase();
            const summary = summaries[sym];
            const isSelected = selectedSymbol.toUpperCase() === sym;
            const category =
              summary?.category ?? entry.category ?? detectCategory(sym);
            const displayName =
              summary?.name ?? entry.name ?? categoryLabel(category);
            const hasLivePrice =
              summary &&
              !summary.error &&
              Number.isFinite(summary.price) &&
              summary.price > 0;
            const changePositive = (summary?.changePct ?? 0) > 0;
            const changeNegative = (summary?.changePct ?? 0) < 0;

            return (
              <div
                key={sym}
                className={`group flex items-center justify-between gap-2 px-3 py-2.5 transition ${
                  isSelected
                    ? "bg-[#f3ebd9]"
                    : "hover:bg-[#f6f3eb]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelect(sym)}
                  className="flex flex-1 min-w-0 items-center justify-between gap-2 text-left cursor-pointer"
                >
                  {/* Left: Symbol + Name */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {isSelected && (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 rounded-full bg-[#b45309] shrink-0"
                        />
                      )}
                      <span
                        className={`text-sm font-bold tracking-tight truncate ${
                          isSelected ? "text-[#12231e]" : "text-[#14221c]"
                        }`}
                      >
                        {sym}
                      </span>
                      <span className="rounded border border-[#e6dfd0] bg-[#f6f3eb] px-1.5 py-0.5 text-[10px] font-medium text-[#5c584e] shrink-0">
                        {category === "idx_stock"
                          ? "IDX"
                          : category === "us_stock"
                          ? "US"
                          : category === "crypto"
                          ? "Crypto"
                          : "Emas"}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#5c584e] truncate mt-0.5">
                      {displayName}
                    </p>
                  </div>

                  {/* Right: Price, 1D %, Signal */}
                  <div className="flex items-center gap-2 shrink-0">
                    <div className="text-right font-mono tabular-nums">
                      {hasLivePrice ? (
                        <>
                          <div className="text-xs font-bold text-[#14221c]">
                            {formatPrice(summary.price, summary.currency)}
                          </div>
                          <div
                            className={`inline-flex items-center justify-end gap-0.5 text-[11px] font-semibold ${
                              changePositive
                                ? "text-[#157347]"
                                : changeNegative
                                ? "text-[#b91c1c]"
                                : "text-[#5c584e]"
                            }`}
                          >
                            {changePositive && (
                              <TrendingUp className="h-3 w-3" />
                            )}
                            {changeNegative && (
                              <TrendingDown className="h-3 w-3" />
                            )}
                            <span>{formatPct(summary.changePct)}</span>
                          </div>
                        </>
                      ) : summary?.error ? (
                        <span className="text-[11px] font-semibold text-[#b91c1c]">
                          Data gagal
                        </span>
                      ) : loading ? (
                        <div className="space-y-1 animate-pulse">
                          <div className="h-3.5 w-16 rounded bg-[#e6dfd0] ml-auto" />
                          <div className="h-3 w-11 rounded bg-[#e6dfd0] ml-auto" />
                        </div>
                      ) : (
                        <span className="text-[11px] text-[#5c584e]">—</span>
                      )}
                    </div>

                    <div className="w-[70px] flex justify-end">
                      {summary && !summary.error ? (
                        <span
                          title={summary.signalLabelId}
                          className={`inline-flex items-center justify-center whitespace-nowrap rounded-sm border px-1.5 py-0.5 text-[10px] font-extrabold tracking-wide ${signalBadgeClasses(
                            summary.signal
                          )}`}
                        >
                          {compactSignalLabel(
                            summary.signalLabelId,
                            summary.signal
                          )}
                        </span>
                      ) : loading ? (
                        <div className="h-5 w-12 rounded bg-[#e6dfd0] animate-pulse" />
                      ) : (
                        <span className="text-[10px] text-[#5c584e]">—</span>
                      )}
                    </div>
                  </div>
                </button>

                {/* Delete button (sibling, never nested inside clickable div) */}
                <button
                  type="button"
                  onClick={() => onRemoveSymbol(sym)}
                  title={`Hapus ${sym} dari watchlist`}
                  aria-label={`Hapus ${sym} dari watchlist`}
                  className="rounded p-1.5 text-[#767063] opacity-70 group-hover:opacity-100 hover:bg-[#fcecec] hover:text-[#b91c1c] transition cursor-pointer shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
