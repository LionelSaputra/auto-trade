"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { Loader2, RotateCcw } from "lucide-react";
import type { Candle, Currency, Timeframe } from "@/lib/types";
import { formatNumber, formatPct, formatPrice, usdPriceDecimals } from "@/lib/format";

interface PriceChartProps {
  symbol?: string;
  candles: Candle[];
  currency: Currency;
  timeframe: Timeframe;
  onTimeframeChange: (tf: Timeframe) => void;
  loading?: boolean;
  stopLoss?: number;
  target1?: number;
  target2?: number;
}

const TIMEFRAME_OPTIONS: Array<{ id: Timeframe; label: string; title: string }> = [
  { id: "1h", label: "1H", title: "Grafik Harga 1 Jam" },
  { id: "4h", label: "4H", title: "Grafik Harga 4 Jam" },
  { id: "1d", label: "1D", title: "Grafik Harga Harian" },
  { id: "1wk", label: "1W", title: "Grafik Harga Mingguan" },
];

function toChartTime(t: string | number): Time {
  if (typeof t === "number") {
    return Math.floor(t) as UTCTimestamp;
  }
  return t as Time;
}

function candleSortKey(t: string | number): number {
  if (typeof t === "number") return t;
  const parsed = Date.parse(t);
  return Number.isFinite(parsed) ? parsed / 1000 : 0;
}

function normalizeCandles(raw: Candle[]): Candle[] {
  const byTime = new Map<string, Candle>();
  for (const c of raw) {
    if (!c) continue;
    const validTime =
      (typeof c.time === "number" && Number.isFinite(c.time) && c.time > 0) ||
      (typeof c.time === "string" && c.time.length >= 10);
    if (
      validTime &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close)
    ) {
      const normalizedTime =
        typeof c.time === "number" ? Math.floor(c.time) : c.time;
      byTime.set(String(normalizedTime), {
        ...c,
        time: normalizedTime,
      });
    }
  }
  return Array.from(byTime.values()).sort((a, b) => {
    if (typeof a.time === "number" && typeof b.time === "number") {
      return a.time - b.time;
    }
    if (typeof a.time === "string" && typeof b.time === "string") {
      return a.time.localeCompare(b.time);
    }
    return candleSortKey(a.time) - candleSortKey(b.time);
  });
}

function computeSmaSeries(candles: Candle[], period: number): LineData<Time>[] {
  if (candles.length < period) return [];
  const result: LineData<Time>[] = [];
  let rollingSum = 0;

  for (let i = 0; i < candles.length; i++) {
    rollingSum += candles[i].close;
    if (i >= period) {
      rollingSum -= candles[i - period].close;
    }
    if (i >= period - 1) {
      const avg = rollingSum / period;
      const decimals = usdPriceDecimals(avg);
      result.push({
        time: toChartTime(candles[i].time),
        value: Number(avg.toFixed(Math.max(4, decimals))),
      });
    }
  }
  return result;
}

export default function PriceChart({
  symbol = "Aset",
  candles,
  currency,
  timeframe,
  onTimeframeChange,
  loading = false,
  stopLoss,
  target1,
  target2,
}: PriceChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const sma20SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const sma50SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const sma200SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const slLineRef = useRef<IPriceLine | null>(null);
  const tpLineRef = useRef<IPriceLine | null>(null);
  const tp2LineRef = useRef<IPriceLine | null>(null);

  const [showSma20, setShowSma20] = useState(true);
  const [showSma50, setShowSma50] = useState(true);
  const [showSma200, setShowSma200] = useState(true);
  const [showVolume, setShowVolume] = useState(true);
  const [showLevels, setShowLevels] = useState(true);
  const [hoveredCandle, setHoveredCandle] = useState<Candle | null>(null);

  const overlayPrefsRef = useRef({ showSma20, showSma50, showSma200, showVolume });
  overlayPrefsRef.current = { showSma20, showSma50, showSma200, showVolume };

  const hasLevels =
    (typeof stopLoss === "number" &&
      Number.isFinite(stopLoss) &&
      stopLoss > 0) ||
    (typeof target1 === "number" && Number.isFinite(target1) && target1 > 0) ||
    (typeof target2 === "number" && Number.isFinite(target2) && target2 > 0);

  const sortedCandles = useMemo(() => normalizeCandles(candles), [candles]);
  const candleByTimeKey = useMemo(() => {
    const map = new Map<string, Candle>();
    for (const c of sortedCandles) {
      map.set(String(toChartTime(c.time)), c);
    }
    return map;
  }, [sortedCandles]);
  const sma20Data = useMemo(
    () => computeSmaSeries(sortedCandles, 20),
    [sortedCandles]
  );
  const sma50Data = useMemo(
    () => computeSmaSeries(sortedCandles, 50),
    [sortedCandles]
  );
  const sma200Data = useMemo(
    () => computeSmaSeries(sortedCandles, 200),
    [sortedCandles]
  );
  const volumeData = useMemo<HistogramData<Time>[]>(() => {
    return sortedCandles.map((c) => ({
      time: toChartTime(c.time),
      value: Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0,
      color:
        c.close >= c.open
          ? "rgba(21, 115, 71, 0.28)"
          : "rgba(185, 28, 28, 0.28)",
    }));
  }, [sortedCandles]);

  const hasVolumeData = useMemo(
    () => volumeData.some((v) => v.value > 0),
    [volumeData]
  );

  const activeTfMeta =
    TIMEFRAME_OPTIONS.find((opt) => opt.id === timeframe) ??
    TIMEFRAME_OPTIONS[2];

  // Effect 1: Create chart, series, ResizeObserver, and fitContent when underlying data changes
  useEffect(() => {
    const container = containerRef.current;
    if (!container || sortedCandles.length === 0) return;

    const latestClose = sortedCandles[sortedCandles.length - 1]?.close ?? 100;
    const precision = currency === "IDR" ? 0 : usdPriceDecimals(latestClose);
    const minMove =
      currency === "IDR" ? 1 : Number((10 ** -precision).toFixed(precision));
    const isIntraday = timeframe === "1h" || timeframe === "4h";
    const prefs = overlayPrefsRef.current;
    const initialRenderVolume = prefs.showVolume && hasVolumeData;

    const chart = createChart(container, {
      width: container.clientWidth || 640,
      height: 370,
      layout: {
        background: { type: ColorType.Solid, color: "#fffdf8" },
        textColor: "#5c584e",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "rgba(20, 34, 28, 0.08)" },
        horzLines: { color: "rgba(20, 34, 28, 0.08)" },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "rgba(20, 34, 28, 0.35)",
          labelBackgroundColor: "#12231e",
        },
        horzLine: {
          color: "rgba(20, 34, 28, 0.35)",
          labelBackgroundColor: "#12231e",
        },
      },
      rightPriceScale: {
        borderColor: "#cfc5b0",
        scaleMargins: {
          top: 0.1,
          bottom: initialRenderVolume ? 0.24 : 0.12,
        },
      },
      timeScale: {
        borderColor: "#cfc5b0",
        timeVisible: isIntraday,
        secondsVisible: false,
      },
      localization: {
        locale: currency === "IDR" ? "id-ID" : "en-US",
      },
    });

    const candleSeries = chart.addCandlestickSeries({
      upColor: "#157347",
      downColor: "#b91c1c",
      borderVisible: false,
      wickUpColor: "#157347",
      wickDownColor: "#b91c1c",
      priceFormat: {
        type: "price",
        precision,
        minMove,
      },
    });

    const candleData: CandlestickData<Time>[] = sortedCandles.map((c) => ({
      time: toChartTime(c.time),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    candleSeries.setData(candleData);

    let volumeSeries: ISeriesApi<"Histogram"> | null = null;
    if (hasVolumeData) {
      volumeSeries = chart.addHistogramSeries({
        priceFormat: { type: "volume" },
        priceScaleId: "",
        visible: initialRenderVolume,
      });
      volumeSeries.priceScale().applyOptions({
        scaleMargins: {
          top: 0.8,
          bottom: 0,
        },
      });
      volumeSeries.setData(volumeData);
    }

    let sma20Series: ISeriesApi<"Line"> | null = null;
    if (sma20Data.length > 0) {
      sma20Series = chart.addLineSeries({
        color: "#b45309",
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: true,
        visible: prefs.showSma20,
        priceFormat: {
          type: "price",
          precision,
          minMove,
        },
      });
      sma20Series.setData(sma20Data);
    }

    let sma50Series: ISeriesApi<"Line"> | null = null;
    if (sma50Data.length > 0) {
      sma50Series = chart.addLineSeries({
        color: "#1e3a5f",
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: true,
        visible: prefs.showSma50,
        priceFormat: {
          type: "price",
          precision,
          minMove,
        },
      });
      sma50Series.setData(sma50Data);
    }

    let sma200Series: ISeriesApi<"Line"> | null = null;
    if (sma200Data.length > 0) {
      sma200Series = chart.addLineSeries({
        color: "#12231e",
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: true,
        visible: prefs.showSma200,
        priceFormat: {
          type: "price",
          precision,
          minMove,
        },
      });
      sma200Series.setData(sma200Data);
    }

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    sma20SeriesRef.current = sma20Series;
    sma50SeriesRef.current = sma50Series;
    sma200SeriesRef.current = sma200Series;

    setHoveredCandle(null);
    chart.subscribeCrosshairMove((param) => {
      if (!param.time) {
        setHoveredCandle(null);
        return;
      }
      const match = candleByTimeKey.get(String(param.time));
      setHoveredCandle(match ?? null);
    });

    chart.timeScale().fitContent();

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextWidth = Math.floor(entry.contentRect.width);
      if (nextWidth > 0) {
        chart.applyOptions({ width: nextWidth });
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      slLineRef.current = null;
      tpLineRef.current = null;
      tp2LineRef.current = null;
      sma20SeriesRef.current = null;
      sma50SeriesRef.current = null;
      sma200SeriesRef.current = null;
      volumeSeriesRef.current = null;
      candleSeriesRef.current = null;
      chartRef.current = null;
      chart.remove();
    };
  }, [
    symbol,
    currency,
    timeframe,
    sortedCandles,
    candleByTimeKey,
    sma20Data,
    sma50Data,
    sma200Data,
    volumeData,
    hasVolumeData,
  ]);

  // Effect 2: Toggle overlay visibility & rightPriceScale margin in place (preserve zoom/scroll)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const renderVolume = showVolume && hasVolumeData;
    volumeSeriesRef.current?.applyOptions({ visible: renderVolume });
    sma20SeriesRef.current?.applyOptions({ visible: showSma20 });
    sma50SeriesRef.current?.applyOptions({ visible: showSma50 });
    sma200SeriesRef.current?.applyOptions({ visible: showSma200 });
    chart.applyOptions({
      rightPriceScale: {
        scaleMargins: {
          top: 0.1,
          bottom: renderVolume ? 0.24 : 0.12,
        },
      },
    });
  }, [showSma20, showSma50, showSma200, showVolume, hasVolumeData]);

  // Effect 3: Update SL / TP1 / TP2 price lines cleanly without recreating the chart
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    if (slLineRef.current) {
      candleSeries.removePriceLine(slLineRef.current);
      slLineRef.current = null;
    }
    if (tpLineRef.current) {
      candleSeries.removePriceLine(tpLineRef.current);
      tpLineRef.current = null;
    }
    if (tp2LineRef.current) {
      candleSeries.removePriceLine(tp2LineRef.current);
      tp2LineRef.current = null;
    }

    if (showLevels) {
      if (
        typeof stopLoss === "number" &&
        Number.isFinite(stopLoss) &&
        stopLoss > 0
      ) {
        slLineRef.current = candleSeries.createPriceLine({
          price: stopLoss,
          color: "#b91c1c",
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "SL",
        });
      }
      if (
        typeof target1 === "number" &&
        Number.isFinite(target1) &&
        target1 > 0
      ) {
        tpLineRef.current = candleSeries.createPriceLine({
          price: target1,
          color: "#157347",
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "TP1",
        });
      }
      if (
        typeof target2 === "number" &&
        Number.isFinite(target2) &&
        target2 > 0
      ) {
        tp2LineRef.current = candleSeries.createPriceLine({
          price: target2,
          color: "#0f766e",
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: "TP2",
        });
      }
    }
  }, [
    showLevels,
    stopLoss,
    target1,
    target2,
    sortedCandles,
    symbol,
    currency,
    timeframe,
  ]);

  function handleZoomBars(barCount: number | null) {
    const chart = chartRef.current;
    if (!chart || sortedCandles.length === 0) return;
    if (barCount === null || barCount >= sortedCandles.length) {
      chart.timeScale().fitContent();
      return;
    }
    const to = sortedCandles.length - 1;
    const from = Math.max(0, to - barCount);
    chart.timeScale().setVisibleLogicalRange({ from, to: to + 2 });
  }

  const hudCandle =
    hoveredCandle ??
    (sortedCandles.length > 0
      ? sortedCandles[sortedCandles.length - 1]
      : null);
  const hudChangePct =
    hudCandle && hudCandle.open > 0
      ? ((hudCandle.close - hudCandle.open) / hudCandle.open) * 100
      : 0;

  return (
    <div className="sheet-ledger rounded-sm overflow-hidden">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 rule-double-bottom bg-[#fffdf8]">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-[#14221c]">
              {activeTfMeta.title}
            </h3>
            <span className="rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[11px] font-medium text-[#4a463e] tabular-nums">
              {sortedCandles.length} candle ({activeTfMeta.label})
            </span>
          </div>

          {/* Timeframe Switcher Pills */}
          <div
            role="group"
            aria-label="Pilih Timeframe Grafik"
            className="inline-flex items-center rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-0.5"
          >
            {TIMEFRAME_OPTIONS.map((opt) => {
              const active = timeframe === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onTimeframeChange(opt.id)}
                  disabled={loading && active}
                  className={`rounded-sm px-2.5 py-1 font-mono text-[11px] font-bold transition cursor-pointer ${
                    active
                      ? "bg-[#12231e] text-[#f6f3eb]"
                      : "text-[#4a463e] hover:text-[#14221c]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowVolume((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
              showVolume
                ? "border-[#5c584e] bg-[#f3ebd9] text-[#14221c]"
                : "border-[#e6dfd0] bg-[#fffdf8] text-[#5c584e] hover:text-[#14221c]"
            }`}
          >
            <span className="h-2 w-2 rounded-xs bg-[#5c584e]" />
            Volume
          </button>

          <button
            type="button"
            onClick={() => setShowSma20((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
              showSma20
                ? "border-[#b45309]/55 bg-[#fdf5e6] text-[#854d0e]"
                : "border-[#e6dfd0] bg-[#fffdf8] text-[#5c584e] hover:text-[#14221c]"
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#b45309]" />
            SMA20
          </button>

          <button
            type="button"
            onClick={() => setShowSma50((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
              showSma50
                ? "border-[#1e3a5f]/50 bg-[#eef3f8] text-[#1e3a5f]"
                : "border-[#e6dfd0] bg-[#fffdf8] text-[#5c584e] hover:text-[#14221c]"
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#1e3a5f]" />
            SMA50
          </button>

          <button
            type="button"
            onClick={() => setShowSma200((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
              showSma200
                ? "border-[#12231e]/50 bg-[#ebe5d6] text-[#12231e]"
                : "border-[#e6dfd0] bg-[#fffdf8] text-[#5c584e] hover:text-[#14221c]"
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#12231e]" />
            SMA200
          </button>

          {hasLevels && (
            <button
              type="button"
              onClick={() => setShowLevels((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                showLevels
                  ? "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]"
                  : "border-[#e6dfd0] bg-[#fffdf8] text-[#5c584e] hover:text-[#14221c]"
              }`}
            >
              <span className="h-2 w-2 rounded-full bg-[#157347]" />
              SL / TP
            </button>
          )}

          {timeframe === "1d" && sortedCandles.length > 30 && (
            <div className="hidden md:inline-flex items-center rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] p-0.5 font-mono text-[10px]">
              {[
                { label: "1B", bars: 22 },
                { label: "3B", bars: 65 },
                { label: "6B", bars: 130 },
              ].map((z) => (
                <button
                  key={z.label}
                  type="button"
                  onClick={() => handleZoomBars(z.bars)}
                  className="rounded-xs px-1.5 py-0.5 font-semibold text-[#4a463e] hover:text-[#14221c] hover:bg-[#fffdf8] transition cursor-pointer"
                >
                  {z.label}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => handleZoomBars(null)}
            title="Reset Zoom grafik"
            aria-label="Reset Zoom grafik"
            className="inline-flex items-center gap-1 rounded-sm border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-1 text-[11px] text-[#14221c] hover:bg-[#e2dac6] transition cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Chart canvas + OHLC Crosshair HUD (hairline strip on mobile, unobtrusive overlay on desktop) */}
      <div className="relative bg-[#fffdf8]">
        {hudCandle && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-b border-[#e6dfd0] bg-[#f6f3eb] px-3 py-1.5 font-mono text-[10px] tabular-nums sm:pointer-events-none sm:absolute sm:left-3 sm:top-2 sm:z-10 sm:rounded-sm sm:border sm:border-[#cfc5b0] sm:bg-[#fffdf8]/95 sm:px-2.5 sm:py-1 sm:shadow-xs">
            <span className="font-bold text-[#14221c]">
              {typeof hudCandle.time === "number"
                ? new Date(hudCandle.time * 1000).toLocaleString("id-ID", {
                    day: "2-digit",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                : hudCandle.time}
            </span>
            <span className="text-[#5c584e]">
              O <strong className="text-[#14221c]">{formatPrice(hudCandle.open, currency)}</strong>
            </span>
            <span className="text-[#5c584e]">
              H <strong className="text-[#157347]">{formatPrice(hudCandle.high, currency)}</strong>
            </span>
            <span className="text-[#5c584e]">
              L <strong className="text-[#b91c1c]">{formatPrice(hudCandle.low, currency)}</strong>
            </span>
            <span className="text-[#5c584e]">
              C <strong className="text-[#14221c]">{formatPrice(hudCandle.close, currency)}</strong>
            </span>
            <span
              className={
                hudChangePct >= 0
                  ? "font-bold text-[#157347]"
                  : "font-bold text-[#b91c1c]"
              }
            >
              {formatPct(hudChangePct, 2)}
            </span>
            {hudCandle.volume > 0 && (
              <span className="text-[#5c584e]">
                Vol{" "}
                <strong className="text-[#14221c]">
                  {hudCandle.volume >= 1e6
                    ? `${formatNumber(hudCandle.volume / 1e6, 2, "en-US")}M`
                    : hudCandle.volume >= 1e3
                      ? `${formatNumber(hudCandle.volume / 1e3, 1, "en-US")}K`
                      : formatNumber(hudCandle.volume, 0, "en-US")}
                </strong>
              </span>
            )}
          </div>
        )}
        {sortedCandles.length === 0 ? (
          <div className="flex h-[370px] items-center justify-center text-xs text-[#5c584e]">
            Data candlestick tidak tersedia untuk {symbol} ({activeTfMeta.label}).
          </div>
        ) : (
          <div ref={containerRef} className="w-full h-[370px]" />
        )}

        {loading && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#f6f3eb]/65">
            <div className="inline-flex items-center gap-2 rounded-sm border border-[#cfc5b0] bg-[#fffdf8] px-3.5 py-2 text-xs font-semibold text-[#14221c] shadow-sm">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#b45309]" />
              <span>Memuat grafik {activeTfMeta.label}...</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
