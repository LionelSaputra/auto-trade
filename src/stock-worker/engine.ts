import { generateAiAnalystOpinion } from "../lib/aiNarrator";
import { getResolvedDexSettings } from "../lib/aiSettings";
import {
  sendDexNotification,
  type DexNotificationEvent,
  type DexNotificationResult,
} from "../lib/dex/notifier";
import type { DexResolvedSettings } from "../lib/dex/types";
import { evaluateCircuitBreaker, evaluatePreTradeGate } from "../lib/discipline";
import {
  fetchAssetFundamentals,
  fetchAssetNews,
  fetchOhlcv,
  type OhlcvFetchResult,
} from "../lib/marketData";
import { calculatePositionSize } from "../lib/positionSizer";
import { generateRecommendation, snapToIdxTick } from "../lib/recommendation";
import { getEquityRegime } from "../lib/regime";
import { StockDatabase, parseStockBotConfigPatch } from "../lib/stockBot/db";
import { getIdxMarketClock, isRunExpired } from "../lib/stockBot/marketHours";
import type {
  StockBotConfigPatch,
  StockBotSnapshot,
} from "../lib/stockBot/types";
import {
  SCREENER_UNIVERSES,
  type AiOpinionResponse,
  type AssetFundamentals,
  type DefaultWatchlistItem,
  type NewsItem,
  type RecommendationResult,
  type RegimeSummary,
  type Signal,
} from "../lib/types";

const HEARTBEAT_MS = 60_000;

export interface StockEngineDeps {
  now: () => Date;
  fetchOhlcv: (symbol: string, range?: string) => Promise<OhlcvFetchResult>;
  fetchFundamentals: (symbol: string) => Promise<AssetFundamentals>;
  fetchNews: (symbol: string) => Promise<NewsItem[]>;
  getEquityRegime: () => Promise<RegimeSummary>;
  generateRecommendation: typeof generateRecommendation;
  generateAiAnalystOpinion: (input: {
    rec: RecommendationResult;
    fundamentals: AssetFundamentals;
    news: NewsItem[];
    playbook?: "auto";
  }) => Promise<AiOpinionResponse>;
  getNotificationSettings: () => DexResolvedSettings;
  sendNotification: (
    settings: DexResolvedSettings,
    event: DexNotificationEvent
  ) => Promise<DexNotificationResult>;
  universe: DefaultWatchlistItem[];
  throttleMs: number;
  heartbeatMs: number;
  log: (msg: string) => void;
}

function emptyFundamentals(): AssetFundamentals {
  return {
    available: false,
    marketCap: null,
    peRatio: null,
    priceToBook: null,
    dividendYieldPct: null,
    sector: null,
    industry: null,
    exchange: null,
  };
}

function formatIdr(value: number): string {
  return `Rp${Math.round(value).toLocaleString("id-ID")}`;
}

function formatSignedPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "N/A";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StockAutoTestEngine {
  private readonly db: StockDatabase;
  private readonly deps: StockEngineDeps;
  private readonly startedAtMs = Date.now();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(db: StockDatabase, partialDeps?: Partial<StockEngineDeps>) {
    this.db = db;
    this.deps = {
      now: partialDeps?.now ?? (() => new Date()),
      fetchOhlcv: partialDeps?.fetchOhlcv ?? fetchOhlcv,
      fetchFundamentals:
        partialDeps?.fetchFundamentals ?? fetchAssetFundamentals,
      fetchNews: partialDeps?.fetchNews ?? fetchAssetNews,
      getEquityRegime: partialDeps?.getEquityRegime ?? getEquityRegime,
      generateRecommendation:
        partialDeps?.generateRecommendation ?? generateRecommendation,
      generateAiAnalystOpinion:
        partialDeps?.generateAiAnalystOpinion ??
        ((input) => generateAiAnalystOpinion(input)),
      getNotificationSettings:
        partialDeps?.getNotificationSettings ?? (() => getResolvedDexSettings()),
      sendNotification:
        partialDeps?.sendNotification ??
        ((settings, event) => sendDexNotification(settings, event)),
      universe: partialDeps?.universe ?? SCREENER_UNIVERSES.idx_lq45.assets,
      throttleMs: partialDeps?.throttleMs ?? 250,
      heartbeatMs: partialDeps?.heartbeatMs ?? HEARTBEAT_MS,
      log: partialDeps?.log ?? ((msg) => console.log(`[stock-worker] ${msg}`)),
    };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  start(): void {
    if (this.heartbeatTimer) return;
    this.stopped = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped) return;
      void this.tick();
    }, this.deps.heartbeatMs);
    this.deps.log(
      `Engine aktif (heartbeat ${Math.round(this.deps.heartbeatMs / 1000)}s, universe ${this.deps.universe.length} saham IDX).`
    );
    void this.tick();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    await this.queue;
  }

  getSnapshot(): StockBotSnapshot {
    return this.db.buildSnapshot({
      workerOnline: true,
      workerPid: process.pid,
      workerUptimeSec: Math.max(
        0,
        Math.floor((Date.now() - this.startedAtMs) / 1000)
      ),
      now: this.deps.now(),
    });
  }

  private async notify(event: DexNotificationEvent): Promise<void> {
    try {
      const settings = this.deps.getNotificationSettings();
      if (!settings.telegramBotToken && !settings.discordWebhookUrl) {
        return;
      }
      await this.deps.sendNotification(settings, {
        ...event,
        appTag: "LiTrade IDX",
      });
    } catch (err) {
      this.deps.log(
        `Gagal kirim notifikasi: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async fetchBenchmarkPrice(): Promise<number | null> {
    try {
      const res = await this.deps.fetchOhlcv("^JKSE", "5d");
      const last = res.candles[res.candles.length - 1];
      return last && Number.isFinite(last.close) && last.close > 0
        ? last.close
        : null;
    } catch {
      return null;
    }
  }

  async tick(): Promise<StockBotSnapshot> {
    return this.enqueue(async () => {
      await this.tickInternal();
      return this.getSnapshot();
    });
  }

  private async tickInternal(): Promise<void> {
    const now = this.deps.now();
    const run = this.db.getRunState();
    if (run.status !== "RUNNING") {
      return;
    }

    if (isRunExpired(run, now.getTime())) {
      await this.finalizeExpiredRunInternal(now);
      return;
    }

    const clock = getIdxMarketClock(now);
    if (!clock.isMarketOpen) {
      return;
    }

    const cfg = this.db.getConfig();
    const monitorMs = cfg.monitorIntervalMin * 60_000;
    const lastMonMs = run.lastMonitorAt ? Date.parse(run.lastMonitorAt) : 0;
    if (!Number.isFinite(lastMonMs) || now.getTime() - lastMonMs >= monitorMs) {
      await this.monitorOpenPositionsInternal(now);
    }

    const refreshedRun = this.db.getRunState();
    if (
      refreshedRun.status === "RUNNING" &&
      clock.activeSlotKey &&
      refreshedRun.lastEntrySlotKey !== clock.activeSlotKey
    ) {
      await this.runSignalScanInternal(clock.activeSlotKey, {
        isManual: false,
        now,
      });
    }
  }

  async startRun(
    configPatch?: StockBotConfigPatch
  ): Promise<{ ok: true; snapshot: StockBotSnapshot } | { ok: false; error: string }> {
    return this.enqueue(async () => {
      if (this.db.getRunState().status === "RUNNING") {
        return {
          ok: false,
          error:
            "Uji sedang berjalan. Hentikan uji terlebih dahulu sebelum memulai sesi baru.",
        };
      }
      if (configPatch) {
        const parsed = parseStockBotConfigPatch(configPatch);
        if (!parsed.ok) return parsed;
        this.db.updateConfig(parsed.patch);
      }
      const now = this.deps.now();
      const benchPrice = await this.fetchBenchmarkPrice();
      const run = this.db.startNewRun({
        benchmarkStartPrice: benchPrice,
        now,
      });
      this.deps.log(
        `Mulai uji baru ${run.id} (modal ${formatIdr(run.initialCashIdr)}, sampai ${run.endsAt}).`
      );
      return { ok: true, snapshot: this.getSnapshot() };
    });
  }

  async stopRun(): Promise<{ ok: true; snapshot: StockBotSnapshot }> {
    return this.enqueue(async () => {
      const nowIso = this.deps.now().toISOString();
      const run = this.db.getRunState();
      if (run.status === "RUNNING") {
        this.db.markRunFinished("STOPPED", nowIso);
        this.db.recordEquityPoint({ ts: nowIso });
        this.deps.log(`Uji ${run.id} dihentikan oleh pengguna.`);
      }
      return { ok: true, snapshot: this.getSnapshot() };
    });
  }

  async updateConfig(
    rawPatch: unknown
  ): Promise<{ ok: true; snapshot: StockBotSnapshot } | { ok: false; error: string }> {
    return this.enqueue(async () => {
      const parsed = parseStockBotConfigPatch(rawPatch);
      if (!parsed.ok) return parsed;
      this.db.updateConfig(parsed.patch);
      return { ok: true, snapshot: this.getSnapshot() };
    });
  }

  async resetRun(): Promise<{ ok: true; snapshot: StockBotSnapshot }> {
    return this.enqueue(async () => {
      this.db.resetRun();
      this.deps.log("Data uji Auto-Test IDX direset ke IDLE.");
      return { ok: true, snapshot: this.getSnapshot() };
    });
  }

  async scanNow(): Promise<
    { ok: true; snapshot: StockBotSnapshot } | { ok: false; error: string }
  > {
    return this.enqueue(async () => {
      const now = this.deps.now();
      const run = this.db.getRunState();
      if (run.status !== "RUNNING") {
        return {
          ok: false,
          error: "Uji belum berjalan. Klik 'Mulai Uji' terlebih dahulu.",
        };
      }
      if (isRunExpired(run, now.getTime())) {
        await this.finalizeExpiredRunInternal(now);
        return { ok: true, snapshot: this.getSnapshot() };
      }
      const clock = getIdxMarketClock(now);
      const slotKey = `manual@${clock.wibDateKey}_${clock.wibTimeStr.slice(0, 5)}`;
      await this.runSignalScanInternal(slotKey, { isManual: true, now });
      return { ok: true, snapshot: this.getSnapshot() };
    });
  }

  async closeAllPositions(
    exitReason = "Tutup Semua (Manual)"
  ): Promise<{ ok: true; closedCount: number; snapshot: StockBotSnapshot }> {
    return this.enqueue(async () => {
      const now = this.deps.now();
      const closedCount = await this.closeAllOpenPositionsInternal(
        exitReason,
        now
      );
      this.db.recordEquityPoint({ ts: now.toISOString() });
      await this.syncCircuitBreakerState(now);
      return { ok: true, closedCount, snapshot: this.getSnapshot() };
    });
  }

  async closeSinglePosition(
    positionId: string
  ): Promise<{ ok: true; snapshot: StockBotSnapshot } | { ok: false; error: string }> {
    return this.enqueue(async () => {
      const positions = this.db.listPositions();
      const target = positions.find((p) => p.id === positionId);
      if (!target) {
        return { ok: false, error: "Posisi terbuka tidak ditemukan." };
      }
      const now = this.deps.now();
      const nowIso = now.toISOString();
      let exitPrice = target.currentPrice;
      try {
        const res = await this.deps.fetchOhlcv(target.symbol, "5d");
        const last = res.candles[res.candles.length - 1];
        if (last && Number.isFinite(last.close) && last.close > 0) {
          exitPrice = last.close;
        }
      } catch {
        // Fallback to last marked price
      }

      const closed = this.db.recordClosePosition({
        positionId: target.id,
        exitPrice,
        exitReason: "Tutup Manual",
        closedAt: nowIso,
      });
      if (!closed.ok) return closed;

      this.db.recordEquityPoint({ ts: nowIso });
      await this.notify({
        kind: "ORDER_EXECUTED",
        badgeLabel: "EXIT IDX",
        title: `${closed.trade.symbol} — Tutup Manual`,
        lines: [
          `Harga Keluar: ${formatIdr(closed.trade.exitPrice)} (${closed.trade.lots ?? 0} lot)`,
          `Net P&L: ${formatIdr(closed.trade.realizedPnl)} (${formatSignedPct(closed.trade.realizedPnlPct)})`,
        ],
      });
      await this.syncCircuitBreakerState(now);
      return { ok: true, snapshot: this.getSnapshot() };
    });
  }

  private async closeAllOpenPositionsInternal(
    exitReason: string,
    now: Date
  ): Promise<number> {
    const positions = this.db.listPositions();
    const nowIso = now.toISOString();
    let closedCount = 0;

    for (const pos of positions) {
      let exitPrice = pos.currentPrice;
      try {
        const res = await this.deps.fetchOhlcv(pos.symbol, "5d");
        const last = res.candles[res.candles.length - 1];
        if (last && Number.isFinite(last.close) && last.close > 0) {
          exitPrice = last.close;
        }
      } catch {
        // Fallback to last known mark
      }

      const closed = this.db.recordClosePosition({
        positionId: pos.id,
        exitPrice,
        exitReason,
        closedAt: nowIso,
      });
      if (closed.ok) {
        closedCount += 1;
        await this.notify({
          kind: "ORDER_EXECUTED",
          badgeLabel: "EXIT IDX",
          title: `${closed.trade.symbol} — ${exitReason}`,
          lines: [
            `Entry ${formatIdr(closed.trade.entryPrice)} -> Exit ${formatIdr(closed.trade.exitPrice)} (${closed.trade.lots ?? 0} lot)`,
            `Net P&L: ${formatIdr(closed.trade.realizedPnl)} (${formatSignedPct(closed.trade.realizedPnlPct)})`,
          ],
        });
      }
      await sleep(this.deps.throttleMs);
    }

    return closedCount;
  }

  private async finalizeExpiredRunInternal(now: Date): Promise<void> {
    const nowIso = now.toISOString();
    const benchPrice = await this.fetchBenchmarkPrice();
    if (benchPrice !== null) {
      const run = this.db.getRunState();
      this.db.updateRunFields({
        benchmarkStartPrice: run.benchmarkStartPrice ?? benchPrice,
        benchmarkLastPrice: benchPrice,
      });
    }

    await this.closeAllOpenPositionsInternal("Durasi Uji Selesai", now);
    this.db.markRunFinished("COMPLETED", nowIso);
    this.db.recordEquityPoint({ ts: nowIso, benchmarkPrice: benchPrice });

    const snap = this.getSnapshot();
    const s = snap.summary;
    this.deps.log(
      `Uji ${snap.run.id} selesai. Return ${formatSignedPct(s.totalReturnPct)} vs IHSG ${formatSignedPct(s.benchmarkReturnPct)}.`
    );

    await this.notify({
      kind: "ORDER_EXECUTED",
      badgeLabel: "REKAP UJI IDX",
      title: `Auto-Test IDX Selesai (${snap.run.id ?? "-"})`,
      lines: [
        `Ekuitas Akhir: ${formatIdr(s.totalEquityIdr)} (Return ${formatSignedPct(s.totalReturnPct)})`,
        `Benchmark IHSG (^JKSE): ${formatSignedPct(s.benchmarkReturnPct)} | Alpha: ${formatSignedPct(s.alphaPct)}`,
        `Transaksi: ${s.digest.totalTrades} | Win Rate: ${s.digest.winRatePct.toFixed(1)}% | Profit Factor: ${s.digest.profitFactor.toFixed(2)}`,
        `Max Drawdown: ${s.maxDrawdownPct.toFixed(2)}% | Total Fee BEI: ${formatIdr(s.totalFeesIdr)}`,
      ],
    });
  }

  private async syncCircuitBreakerState(now: Date): Promise<void> {
    const run = this.db.getRunState();
    const closed = this.db.listClosedTrades();
    const cb = evaluateCircuitBreaker(closed, run.initialCashIdr, 1, now);
    if (cb.state !== run.lastCircuitBreakerState) {
      this.db.updateRunFields({ lastCircuitBreakerState: cb.state });
      if (cb.state === "COOLDOWN" || cb.state === "BLOCKED") {
        await this.notify({
          kind: "KILL_SWITCH",
          badgeLabel: "CIRCUIT BREAKER",
          title: `Auto-Test IDX — ${cb.state}`,
          lines: [
            cb.reason,
            `Streak rugi: ${cb.consecutiveLosses} | P&L 7h: ${formatSignedPct(cb.weeklyPnlPct)}`,
            "Entry baru dijeda otomatis; posisi terbuka tetap dipantau SL/TP.",
          ],
        });
      }
    }
  }

  private async monitorOpenPositionsInternal(now: Date): Promise<void> {
    const nowIso = now.toISOString();
    const benchPrice = await this.fetchBenchmarkPrice();
    const run = this.db.getRunState();
    if (benchPrice !== null) {
      this.db.updateRunFields({
        benchmarkStartPrice: run.benchmarkStartPrice ?? benchPrice,
        benchmarkLastPrice: benchPrice,
      });
    }

    const positions = this.db.listPositions();
    for (const pos of positions) {
      try {
        const res = await this.deps.fetchOhlcv(pos.symbol, "5d");
        const last = res.candles[res.candles.length - 1];
        if (!last || !Number.isFinite(last.close) || last.close <= 0) {
          continue;
        }
        const price = last.close;
        this.db.updatePositionMark(pos.id, price, nowIso);

        let exitReason: string | null = null;
        if (price <= pos.stopLoss) {
          exitReason = "Stop Loss";
        } else if (price >= pos.target) {
          exitReason = "Target Tercapai";
        }

        if (exitReason) {
          const closed = this.db.recordClosePosition({
            positionId: pos.id,
            exitPrice: price,
            exitReason,
            closedAt: nowIso,
          });
          if (closed.ok) {
            this.deps.log(
              `EXIT ${closed.trade.symbol} (${exitReason}) @ ${formatIdr(price)}, P&L ${formatSignedPct(closed.trade.realizedPnlPct)}.`
            );
            await this.notify({
              kind: "ORDER_EXECUTED",
              badgeLabel: "EXIT IDX",
              title: `${closed.trade.symbol} — ${exitReason}`,
              lines: [
                `Entry ${formatIdr(closed.trade.entryPrice)} -> Exit ${formatIdr(closed.trade.exitPrice)} (${closed.trade.lots ?? 0} lot)`,
                `Net P&L: ${formatIdr(closed.trade.realizedPnl)} (${formatSignedPct(closed.trade.realizedPnlPct)})`,
              ],
            });
          }
        }
      } catch (err) {
        this.deps.log(
          `Monitor ${pos.symbol} gagal: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      await sleep(this.deps.throttleMs);
    }

    this.db.updateRunFields({ lastMonitorAt: nowIso });
    this.db.recordEquityPoint({ ts: nowIso, benchmarkPrice: benchPrice });
    await this.syncCircuitBreakerState(now);
  }

  private async runSignalScanInternal(
    slotKey: string,
    options: { isManual: boolean; now: Date }
  ): Promise<void> {
    const { isManual, now } = options;
    const nowIso = now.toISOString();
    const cfg = this.db.getConfig();

    try {
      const [regimeRes, jkseRes] = await Promise.allSettled([
        this.deps.getEquityRegime(),
        this.deps.fetchOhlcv("^JKSE", "1y"),
      ]);

      const equityRegime: RegimeSummary =
        regimeRes.status === "fulfilled"
          ? regimeRes.value
          : {
              market: "equity",
              score: 50,
              zone: "NEUTRAL",
              maxExposurePct: 50,
              postureLabel: "Netral (Fallback)",
              summary: "Regime fallback netral saat feed gagal diambil.",
              components: [],
              updatedAt: nowIso,
            };

      const jkseCandles =
        jkseRes.status === "fulfilled" ? jkseRes.value.candles : undefined;
      const benchLast =
        jkseCandles && jkseCandles.length > 0
          ? jkseCandles[jkseCandles.length - 1].close
          : null;

      const currentRun = this.db.getRunState();
      this.db.updateRunFields({
        benchmarkStartPrice: currentRun.benchmarkStartPrice ?? benchLast,
        benchmarkLastPrice: benchLast ?? currentRun.benchmarkLastPrice,
        lastRegimeZone: equityRegime.zone,
        lastRegimeScore: equityRegime.score,
      });

      // Step A: Re-evaluate open positions for SL/TP or structural AVOID exit
      const openPositions = this.db.listPositions();
      for (const pos of openPositions) {
        try {
          const data = await this.deps.fetchOhlcv(pos.symbol, "1y");
          if (data.candles.length < 30) continue;
          const rec = this.deps.generateRecommendation(
            pos.symbol,
            data.meta,
            data.candles,
            "short_term",
            equityRegime,
            undefined,
            {
              regimeMode: cfg.regimeMode,
              benchmarkCandles: jkseCandles,
              benchmarkSymbol: "^JKSE",
            }
          );
          const price = rec.indicators.price;
          this.db.updatePositionMark(pos.id, price, nowIso);

          let exitReason: string | null = null;
          if (price <= pos.stopLoss) {
            exitReason = "Stop Loss";
          } else if (price >= pos.target) {
            exitReason = "Target Tercapai";
          } else if (rec.signal === "AVOID") {
            exitReason = "Sinyal Exit (WASPADA)";
          }

          if (exitReason) {
            const closed = this.db.recordClosePosition({
              positionId: pos.id,
              exitPrice: price,
              exitReason,
              closedAt: nowIso,
            });
            if (closed.ok) {
              if (exitReason === "Sinyal Exit (WASPADA)") {
                this.db.appendScanEvent({
                  ts: nowIso,
                  slotKey,
                  symbol: pos.symbol,
                  name: pos.name,
                  price,
                  quantSignal: rec.signal,
                  quantScore: rec.score ?? null,
                  aiVerdict: null,
                  aiAgrees: null,
                  outcome: "CLOSED_AVOID",
                  reason: `Sinyal harian berubah menjadi WASPADA (skor ${rec.score ?? "-"}). Posisi ditutup penuh.`,
                });
              }
              await this.notify({
                kind: "ORDER_EXECUTED",
                badgeLabel: "EXIT IDX",
                title: `${closed.trade.symbol} — ${exitReason}`,
                lines: [
                  `Entry ${formatIdr(closed.trade.entryPrice)} -> Exit ${formatIdr(closed.trade.exitPrice)} (${closed.trade.lots ?? 0} lot)`,
                  `Net P&L: ${formatIdr(closed.trade.realizedPnl)} (${formatSignedPct(closed.trade.realizedPnlPct)})`,
                ],
              });
            }
          }
        } catch (err) {
          this.deps.log(
            `Evaluasi posisi ${pos.symbol} gagal: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        await sleep(this.deps.throttleMs);
      }

      // Step B: Circuit breaker gate before new entries
      await this.syncCircuitBreakerState(now);
      const latestRun = this.db.getRunState();
      const closedTrades = this.db.listClosedTrades();
      const cb = evaluateCircuitBreaker(
        closedTrades,
        latestRun.initialCashIdr,
        1,
        now
      );

      if (!cb.allowNewEntries) {
        this.db.appendScanEvent({
          ts: nowIso,
          slotKey,
          symbol: "PORTFOLIO",
          name: "Circuit Breaker",
          price: 0,
          quantSignal: null,
          quantScore: null,
          aiVerdict: null,
          aiAgrees: null,
          outcome: "SKIPPED_CIRCUIT_BREAKER",
          reason: cb.reason,
        });
        this.db.updateRunFields({
          lastScanAt: nowIso,
          lastMonitorAt: nowIso,
          lastError: null,
          ...(isManual ? {} : { lastEntrySlotKey: slotKey }),
        });
        this.db.recordEquityPoint({ ts: nowIso, benchmarkPrice: benchLast });
        return;
      }

      // Step C: Scan IDX Blue-Chip universe for BUY entries
      let loggedMaxPositions = false;
      for (const item of this.deps.universe) {
        const currentPositions = this.db.listPositions();
        if (currentPositions.some((p) => p.symbol === item.symbol)) {
          this.db.appendScanEvent({
            ts: nowIso,
            slotKey,
            symbol: item.symbol,
            name: item.name,
            price: 0,
            quantSignal: null,
            quantScore: null,
            aiVerdict: null,
            aiAgrees: null,
            outcome: "SKIPPED_OWNED",
            reason: "Sudah memiliki posisi terbuka untuk emiten ini.",
          });
          continue;
        }

        if (currentPositions.length >= cfg.maxPositions) {
          if (!loggedMaxPositions) {
            loggedMaxPositions = true;
            this.db.appendScanEvent({
              ts: nowIso,
              slotKey,
              symbol: "PORTFOLIO",
              name: "Batas Posisi",
              price: 0,
              quantSignal: null,
              quantScore: null,
              aiVerdict: null,
              aiAgrees: null,
              outcome: "SKIPPED_MAX_POSITIONS",
              reason: `Slot posisi penuh (${currentPositions.length}/${cfg.maxPositions}). Scan entry baru dihentikan.`,
            });
          }
          break;
        }

        try {
          const data = await this.deps.fetchOhlcv(item.symbol, "1y");
          if (data.candles.length < 30) {
            this.db.appendScanEvent({
              ts: nowIso,
              slotKey,
              symbol: item.symbol,
              name: item.name,
              price: 0,
              quantSignal: null,
              quantScore: null,
              aiVerdict: null,
              aiAgrees: null,
              outcome: "ERROR",
              reason: "Data candle historis kurang dari 30 hari.",
            });
            await sleep(this.deps.throttleMs);
            continue;
          }

          const rec = this.deps.generateRecommendation(
            item.symbol,
            data.meta,
            data.candles,
            "short_term",
            equityRegime,
            undefined,
            {
              regimeMode: cfg.regimeMode,
              benchmarkCandles: jkseCandles,
              benchmarkSymbol: "^JKSE",
            }
          );

          const price = rec.indicators.price;
          const quantScore = rec.score ?? null;
          if (rec.signal !== "BUY") {
            this.db.appendScanEvent({
              ts: nowIso,
              slotKey,
              symbol: item.symbol,
              name: data.meta.name || item.name,
              price,
              quantSignal: rec.signal,
              quantScore,
              aiVerdict: null,
              aiAgrees: null,
              outcome: "SKIPPED_SIGNAL",
              reason: `Sinyal kuantitatif ${rec.signalLabelId} (skor ${quantScore ?? "-"}/100).`,
            });
            await sleep(this.deps.throttleMs);
            continue;
          }

          let aiVerdict: Signal | null = null;
          let aiAgrees: boolean | null = null;
          let aiSummary = "";

          if (cfg.requireAiAgreement) {
            const [fundRes, newsRes] = await Promise.allSettled([
              this.deps.fetchFundamentals(item.symbol),
              this.deps.fetchNews(item.symbol),
            ]);
            const fundamentals =
              fundRes.status === "fulfilled"
                ? fundRes.value
                : emptyFundamentals();
            const news = newsRes.status === "fulfilled" ? newsRes.value : [];

            let aiRes: AiOpinionResponse;
            try {
              aiRes = await this.deps.generateAiAnalystOpinion({
                rec,
                fundamentals,
                news,
                playbook: "auto",
              });
            } catch (err) {
              aiRes = {
                ok: false,
                quantSignal: rec.signal,
                quantSignalLabelId: rec.signalLabelId,
                error:
                  err instanceof Error ? err.message : "Error memanggil AI.",
              };
            }

            if (!aiRes.ok || !aiRes.opinion) {
              this.db.appendScanEvent({
                ts: nowIso,
                slotKey,
                symbol: item.symbol,
                name: data.meta.name || item.name,
                price,
                quantSignal: rec.signal,
                quantScore,
                aiVerdict: null,
                aiAgrees: null,
                outcome: "SKIPPED_AI_ERROR",
                reason: `Fail-closed AI: ${aiRes.error ?? "AI tidak memberikan opini valid."}`,
              });
              await sleep(this.deps.throttleMs);
              continue;
            }

            aiVerdict = aiRes.opinion.verdict;
            aiAgrees = aiRes.opinion.agreesWithQuant;
            aiSummary = aiRes.opinion.summary || "";

            if (aiVerdict !== "BUY" || aiAgrees !== true) {
              this.db.appendScanEvent({
                ts: nowIso,
                slotKey,
                symbol: item.symbol,
                name: data.meta.name || item.name,
                price,
                quantSignal: rec.signal,
                quantScore,
                aiVerdict,
                aiAgrees,
                outcome: "SKIPPED_AI_DISAGREE",
                reason: `AI tidak sepakat (${aiVerdict}): ${aiSummary.slice(0, 160)}`,
              });
              await sleep(this.deps.throttleMs);
              continue;
            }
          }

          // Sizing & Pre-Trade Gate
          const runNow = this.db.getRunState();
          const entryPrice = snapToIdxTick(price, "round");
          const stopLoss = snapToIdxTick(rec.levels.stopLoss, "floor");
          let target = snapToIdxTick(rec.levels.target1, "ceil");
          if (target <= entryPrice) {
            target = snapToIdxTick(entryPrice * 1.05, "ceil");
          }
          const effectiveRiskPct =
            rec.suggestedRiskPct === 0.5
              ? Math.min(cfg.riskPct, 0.5)
              : cfg.riskPct;
          const existingExposureValue = currentPositions.reduce(
            (sum, p) => sum + p.currentPrice * p.quantity,
            0
          );
          const totalEquity = runNow.cashIdr + existingExposureValue;

          const sizing = calculatePositionSize({
            capital: runNow.cashIdr,
            riskPercent: effectiveRiskPct,
            entryPrice,
            stopLossPrice: stopLoss,
            currency: "IDR",
            isIdxStock: true,
            maxExposurePct: equityRegime.maxExposurePct,
            existingExposureValue,
            totalEquity,
          });

          if (
            !sizing.valid ||
            sizing.lots === null ||
            sizing.lots < 1 ||
            sizing.quantity < 100
          ) {
            this.db.appendScanEvent({
              ts: nowIso,
              slotKey,
              symbol: item.symbol,
              name: data.meta.name || item.name,
              price: entryPrice,
              quantSignal: rec.signal,
              quantScore,
              aiVerdict,
              aiAgrees,
              outcome: "SKIPPED_LOT_SIZE",
              reason:
                sizing.error ||
                sizing.warnings[0] ||
                "Modal/risiko tidak mencukupi minimal 1 lot (100 lembar) IDX.",
            });
            await sleep(this.deps.throttleMs);
            continue;
          }

          const setupLabel = rec.setupLabel ?? rec.setupType ?? "Short-Term Setup";
          const thesis = [
            `Auto-Test IDX [${setupLabel}]`,
            `Quant BUY (${quantScore ?? "-"}/100, risk ${effectiveRiskPct}%)`,
            aiSummary ? `AI: ${aiSummary.slice(0, 120)}` : null,
          ]
            .filter(Boolean)
            .join(" | ");

          const gate = evaluatePreTradeGate({
            hasValidStopLoss: stopLoss > 0 && stopLoss < entryPrice,
            thesis,
            riskPercent: effectiveRiskPct,
            exceedsRegimeCeiling: sizing.exceedsRegimeCeiling,
            regimeZone: equityRegime.zone,
            circuitBreaker: cb,
          });

          if (gate.blocked || sizing.exceedsRegimeCeiling || !gate.passed) {
            const failedLabels = gate.checks
              .filter((c) => !c.passed)
              .map((c) => c.detail)
              .join(" ");
            this.db.appendScanEvent({
              ts: nowIso,
              slotKey,
              symbol: item.symbol,
              name: data.meta.name || item.name,
              price: entryPrice,
              quantSignal: rec.signal,
              quantScore,
              aiVerdict,
              aiAgrees,
              outcome: "SKIPPED_GATE",
              reason: failedLabels || gate.summary,
            });
            await sleep(this.deps.throttleMs);
            continue;
          }

          const buyRes = this.db.recordBuyPosition({
            symbol: item.symbol,
            name: data.meta.name || item.name,
            entryPrice,
            quantity: sizing.quantity,
            lots: sizing.lots,
            stopLoss,
            target,
            thesis,
            regimeAtEntry: equityRegime.zone,
            aiVerdict,
            quantScore,
            setupLabel,
            openedAt: nowIso,
          });

          if (!buyRes.ok) {
            this.db.appendScanEvent({
              ts: nowIso,
              slotKey,
              symbol: item.symbol,
              name: data.meta.name || item.name,
              price: entryPrice,
              quantSignal: rec.signal,
              quantScore,
              aiVerdict,
              aiAgrees,
              outcome: "SKIPPED_LOT_SIZE",
              reason: buyRes.error,
            });
            await sleep(this.deps.throttleMs);
            continue;
          }

          this.db.appendScanEvent({
            ts: nowIso,
            slotKey,
            symbol: item.symbol,
            name: buyRes.position.name,
            price: entryPrice,
            quantSignal: rec.signal,
            quantScore,
            aiVerdict,
            aiAgrees,
            outcome: "BOUGHT",
            reason: `Beli ${sizing.lots} lot (${sizing.quantity} lbr) @ ${formatIdr(entryPrice)} | SL ${formatIdr(stopLoss)} | TP ${formatIdr(target)}.`,
          });

          this.deps.log(
            `ENTRY ${buyRes.position.symbol} ${sizing.lots} lot @ ${formatIdr(entryPrice)} (SL ${formatIdr(stopLoss)}, TP ${formatIdr(target)}).`
          );

          await this.notify({
            kind: "ORDER_EXECUTED",
            badgeLabel: "ENTRY IDX",
            title: `Beli ${buyRes.position.symbol} (${sizing.lots} lot)`,
            lines: [
              `Harga: ${formatIdr(entryPrice)} | Nilai: ${formatIdr(entryPrice * sizing.quantity)}`,
              `SL: ${formatIdr(stopLoss)} | Target: ${formatIdr(target)}`,
              `Quant: ${quantScore ?? "-"}/100 | AI: ${aiVerdict ?? "OFF"} | Regime: ${equityRegime.zone}`,
            ],
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.db.appendScanEvent({
            ts: nowIso,
            slotKey,
            symbol: item.symbol,
            name: item.name,
            price: 0,
            quantSignal: null,
            quantScore: null,
            aiVerdict: null,
            aiAgrees: null,
            outcome: "ERROR",
            reason: `Gagal memproses ${item.symbol}: ${msg.slice(0, 160)}`,
          });
        }

        await sleep(this.deps.throttleMs);
      }

      this.db.updateRunFields({
        lastScanAt: nowIso,
        lastMonitorAt: nowIso,
        lastError: null,
        ...(isManual ? {} : { lastEntrySlotKey: slotKey }),
      });
      this.db.recordEquityPoint({ ts: nowIso, benchmarkPrice: benchLast });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.updateRunFields({ lastError: msg.slice(0, 300) });
      this.deps.log(`Scan gagal: ${msg}`);
    }
  }
}
