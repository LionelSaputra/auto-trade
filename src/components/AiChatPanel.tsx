"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronUp,
  Cpu,
  Loader2,
  MessageSquare,
  Send,
  Sparkles,
  Trash2,
  User,
} from "lucide-react";
import type {
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AssetFundamentals,
  LlmStatusResponse,
  NewsItem,
  RecommendationResult,
} from "@/lib/types";

export interface ChatEntry extends AiChatMessage {
  id: string;
  aiMode?: "anthropic_llm" | "rule_based";
  model?: string;
}

interface AiChatPanelProps {
  recommendation: RecommendationResult;
  fundamentals?: AssetFundamentals | null;
  news?: NewsItem[];
  openPositionsCount: number;
  llmStatus: LlmStatusResponse | null;
  onOpenSettings?: () => void;
  historyBySymbol?: Record<string, ChatEntry[]>;
  onUpdateHistory?: React.Dispatch<
    React.SetStateAction<Record<string, ChatEntry[]>>
  >;
}

const QUICK_PROMPTS = [
  "Jelaskan sinyal ini sederhana",
  "Apa risiko terbesar saat ini?",
  "Cocok untuk cicil (DCA)?",
  "Cek sesuai Minervini VCP & Kanchi Value",
  "Apakah hasil stress-test backtest layak?",
] as const;

export default function AiChatPanel({
  recommendation,
  fundamentals,
  news = [],
  openPositionsCount,
  llmStatus,
  onOpenSettings,
  historyBySymbol: liftedHistory,
  onUpdateHistory,
}: AiChatPanelProps) {
  const symbolKey = recommendation.symbol.toUpperCase();
  const [collapsed, setCollapsed] = useState(false);
  const [localHistory, setLocalHistory] = useState<
    Record<string, ChatEntry[]>
  >({});
  const historyBySymbol = liftedHistory ?? localHistory;
  const setHistoryBySymbol = onUpdateHistory ?? setLocalHistory;
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatTimedOut, setChatTimedOut] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const messages = historyBySymbol[symbolKey] ?? [];

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Clear error banner when switching active symbol
  useEffect(() => {
    setChatError(null);
    setChatTimedOut(false);
  }, [symbolKey]);

  // Auto-scroll to latest message
  useEffect(() => {
    if (!collapsed && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, sending, collapsed]);

  async function sendQuestion(rawText: string) {
    const trimmed = rawText.trim();
    if (!trimmed || sending) return;
    if (trimmed.length > 1000) {
      setChatError("Pertanyaan terlalu panjang (maksimal 1.000 karakter).");
      return;
    }

    const activeSymbol = symbolKey;
    const priorHistory: AiChatMessage[] = (
      historyBySymbol[activeSymbol] ?? []
    )
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content }));

    const userMsg: ChatEntry = {
      id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      content: trimmed,
    };

    setCollapsed(false);
    setChatError(null);
    setInput("");
    setSending(true);
    setHistoryBySymbol((prev) => ({
      ...prev,
      [activeSymbol]: [...(prev[activeSymbol] ?? []), userMsg],
    }));

    const payload: AiChatRequest = {
      message: trimmed,
      history: priorHistory,
      context: {
        symbol: recommendation.symbol,
        name: recommendation.meta.name,
        currency: recommendation.meta.currency,
        horizon: recommendation.horizon,
        signal: recommendation.signal,
        signalLabelId: recommendation.signalLabelId,
        price: recommendation.indicators.price,
        rsi14: recommendation.indicators.rsi14,
        stopLoss: recommendation.levels.stopLoss,
        target1: recommendation.levels.target1,
        regimeZone: recommendation.regimeUsed.zone,
        regimeScore: recommendation.regimeUsed.score,
        summary: recommendation.summary,
        fundamentals: fundamentals ?? undefined,
        newsTitles: news.slice(0, 5).map((n) => n.title),
        openPositionsCount,
        skillSignals: recommendation.skillSignals,
        backtestSummary: recommendation.backtest
          ? `${recommendation.backtest.totalTrades} trade, WR ${recommendation.backtest.winRatePct}%, PF ${recommendation.backtest.profitFactor}x, Exp ${recommendation.backtest.expectancyPct}%, Stress-Test ${recommendation.backtest.survivesStressTest ? "LOLOS" : "RENTAN"}`
          : undefined,
      },
    };

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch("/api/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const body = (await res.json().catch(() => ({}))) as Partial<
        AiChatResponse & { error?: string }
      >;

      if (controller.signal.aborted) return;

      if (!res.ok) {
        throw new Error(
          body.error ?? `Gagal menghubungi asisten AI (HTTP ${res.status}).`
        );
      }

      if (body.error) {
        setChatError(body.error);
        setChatTimedOut(Boolean(body.timedOut));
      } else {
        setChatTimedOut(false);
      }

      if (body.reply) {
        const assistantMsg: ChatEntry = {
          id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role: "assistant",
          content: body.reply,
          aiMode: body.aiMode,
          model: body.model,
        };
        setHistoryBySymbol((prev) => ({
          ...prev,
          [activeSymbol]: [...(prev[activeSymbol] ?? []), assistantMsg],
        }));
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setChatError(
        err instanceof Error
          ? err.message
          : "Terjadi kendala saat mengirim pertanyaan ke AI."
      );
    } finally {
      if (!controller.signal.aborted) {
        setSending(false);
      }
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void sendQuestion(input);
  }

  function handleClear() {
    abortRef.current?.abort();
    abortRef.current = null;
    setSending(false);
    setHistoryBySymbol((prev) => {
      const next = { ...prev };
      delete next[symbolKey];
      return next;
    });
    setChatError(null);
  }

  const isLlmConfigured = Boolean(llmStatus?.configured);

  return (
    <section className="sheet-ledger rounded-sm overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 rule-double-bottom bg-[#fffdf8]">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="rounded-sm bg-[#ebe5d6] border border-[#cfc5b0] p-2 text-[#12231e] shrink-0">
            <MessageSquare className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#14221c]">
                Tanya AI tentang {recommendation.symbol}
              </h3>
              {isLlmConfigured ? (
                <span
                  title={`AI LLM aktif melalui ${llmStatus?.baseUrlHost ?? "endpoint AI"}`}
                  className="inline-flex items-center gap-1 rounded border border-[#157347]/45 bg-[#e7f5ee] px-2 py-0.5 font-mono text-[10px] font-bold text-[#0f5b38]"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>AI LLM Aktif ({llmStatus?.model})</span>
                </span>
              ) : onOpenSettings ? (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title="Buka Pengaturan AI untuk mengaktifkan AI LLM penuh"
                  className="inline-flex items-center gap-1 rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 text-[10px] font-semibold text-[#14221c] hover:border-[#b45309] transition cursor-pointer"
                >
                  <Cpu className="h-3 w-3 text-[#b45309]" />
                  <span>Mode Kuantitatif Lokal</span>
                </button>
              ) : (
                <span
                  title="Atur melalui Pengaturan AI untuk mengaktifkan AI LLM penuh"
                  className="inline-flex items-center gap-1 rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 text-[10px] font-semibold text-[#14221c]"
                >
                  <Cpu className="h-3 w-3 text-[#b45309]" />
                  <span>Mode Kuantitatif Lokal</span>
                </span>
              )}
            </div>
            <p className="text-[11px] text-[#5c584e] truncate">
              Jawaban berbasis data teknikal, Regime Gate, fundamental, dan berita{" "}
              {recommendation.symbol}.
              {!isLlmConfigured && (
                <span className="text-[#5c584e]">
                  {" "}
                  · Aktifkan LLM penuh di{" "}
                  {onOpenSettings ? (
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="font-bold text-[#9a5b13] hover:text-[#b45309] underline underline-offset-2 transition cursor-pointer"
                    >
                      Pengaturan AI
                    </button>
                  ) : (
                    <span className="font-semibold text-[#14221c]">
                      Pengaturan AI
                    </span>
                  )}
                  .
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 ml-auto">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              title="Bersihkan percakapan aset ini"
              className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-2.5 py-1.5 text-[11px] font-medium text-[#5c584e] hover:text-[#991b1b] hover:border-[#b91c1c]/40 transition cursor-pointer"
            >
              <Trash2 className="h-3 w-3" />
              <span className="hidden sm:inline">Bersihkan</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-2.5 py-1.5 text-xs font-semibold text-[#14221c] hover:bg-[#e2dac6] transition cursor-pointer"
          >
            <span>{collapsed ? "Buka Chat" : "Sembunyikan"}</span>
            {collapsed ? (
              <ChevronDown className="h-3.5 w-3.5 text-[#4a463e]" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5 text-[#4a463e]" />
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="p-4 sm:p-5 space-y-3.5">
          {/* Quick Beginner Prompt Chips */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-[#5c584e]">
              Pertanyaan cepat:
            </span>
            {QUICK_PROMPTS.map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={sending}
                onClick={() => void sendQuestion(chip)}
                className="rounded-full border border-[#cfc5b0] bg-[#ebe5d6] px-3 py-1 text-[11px] font-semibold text-[#14221c] hover:bg-[#f3ebd9] hover:border-[#b45309] disabled:opacity-50 transition cursor-pointer"
              >
                {chip}
              </button>
            ))}
          </div>

          {/* Error Banner */}
          {chatError && (
            <div className="rounded-sm border border-[#9a5b13]/50 bg-[#fdf5e6] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs text-[#854d0e]">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-[#b45309] shrink-0 mt-0.5" />
                <span>{chatError}</span>
              </div>
              {chatTimedOut && (
                <button
                  type="button"
                  onClick={async () => {
                    await fetch("/api/settings", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ timeoutMs: 60_000 }),
                    }).catch(() => {});
                    setChatError("Timeout dinaikkan ke 60 detik. Silakan kirim ulang pertanyaan Anda.");
                    setChatTimedOut(false);
                  }}
                  className="rounded-sm border border-[#12231e] bg-[#12231e] px-2.5 py-1 text-[11px] font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] transition cursor-pointer"
                >
                  Naikkan Timeout → 60 dtk
                </button>
              )}
            </div>
          )}

          {/* Conversation Feed */}
          {messages.length > 0 ? (
            <div
              ref={scrollRef}
              className="max-h-[300px] overflow-y-auto space-y-3 rounded-sm border border-[#cfc5b0] bg-[#f6f3eb] p-3.5"
            >
              {messages.map((msg) => {
                const isUser = msg.role === "user";
                return (
                  <div
                    key={msg.id}
                    className={`flex items-start gap-2.5 ${
                      isUser ? "justify-end" : "justify-start"
                    }`}
                  >
                    {!isUser && (
                      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-[#ebe5d6] border border-[#cfc5b0] text-[#12231e] mt-0.5">
                        <Bot className="h-3.5 w-3.5" />
                      </div>
                    )}

                    <div
                      className={`max-w-[85%] rounded-sm px-3.5 py-2.5 text-xs leading-relaxed ${
                        isUser
                          ? "bg-[#12231e] border border-[#12231e] text-[#f6f3eb]"
                          : "bg-[#fffdf8] border border-[#cfc5b0] text-[#14221c]"
                      }`}
                    >
                      <div className="whitespace-pre-line">{msg.content}</div>
                      {!isUser && msg.aiMode && (
                        <div className="mt-1.5 font-mono text-[10px] text-[#5c584e]">
                          {msg.aiMode === "anthropic_llm"
                            ? `AI LLM${msg.model ? ` · ${msg.model}` : ""}`
                            : "Mode Kuantitatif Lokal"}
                        </div>
                      )}
                    </div>

                    {isUser && (
                      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-[#12231e] text-[#f6f3eb] mt-0.5">
                        <User className="h-3.5 w-3.5" />
                      </div>
                    )}
                  </div>
                );
              })}

              {sending && (
                <div className="flex items-center gap-2 text-xs text-[#4a463e]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#b45309]" />
                  <span>Menyusun analisis untuk {recommendation.symbol}...</span>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-sm border border-dashed border-[#cfc5b0] bg-[#f6f3eb] px-4 py-3 text-xs text-[#5c584e]">
              Klik salah satu pertanyaan cepat di atas atau ketik pertanyaan
              Anda tentang sinyal{" "}
              <strong className="text-[#14221c]">{recommendation.symbol}</strong>{" "}
              (misalnya arti RSI, strategi cicil beli, atau batas stop-loss).
            </div>
          )}

          {/* Input Form */}
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <input
              type="text"
              value={input}
              maxLength={1000}
              disabled={sending}
              onChange={(e) => setInput(e.target.value)}
              placeholder={`Tanya tentang ${recommendation.symbol} (contoh: Kenapa sinyal ${recommendation.signalLabelId}?)`}
              aria-label={`Tanya AI tentang ${recommendation.symbol}`}
              className="flex-1 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3.5 py-2.5 text-xs text-[#14221c] placeholder:text-[#5c584e] focus:border-[#b45309] focus:outline-none focus:ring-1 focus:ring-[#b45309]/30 disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="inline-flex items-center gap-1.5 rounded-sm bg-[#12231e] px-4 py-2.5 text-xs font-semibold text-[#f6f3eb] hover:bg-[#1f3b32] disabled:bg-[#ebe5d6] disabled:text-[#5c584e] disabled:cursor-not-allowed transition cursor-pointer shrink-0"
            >
              {sending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>Kirim</span>
            </button>
          </form>
        </div>
      )}
    </section>
  );
}
