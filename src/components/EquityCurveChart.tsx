"use client";

import { useEffect, useMemo, useRef } from "react";
import {
  ColorType,
  CrosshairMode,
  createChart,
  type AreaData,
  type UTCTimestamp,
} from "lightweight-charts";
import { TrendingDown, TrendingUp } from "lucide-react";
import type { ClosedTrade } from "@/lib/types";
import { formatPct, formatPrice } from "@/lib/format";

interface EquityCurveChartProps {
  closedTrades: ClosedTrade[];
  initialEquityIdr: number;
  currentEquityIdr: number;
  usdIdrRate: number;
}

export default function EquityCurveChart({
  closedTrades,
  initialEquityIdr,
  currentEquityIdr,
  usdIdrRate,
}: EquityCurveChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  const safeRate =
    Number.isFinite(usdIdrRate) && usdIdrRate > 0 ? usdIdrRate : 16_000;

  const { points, maxDrawdownPct, totalReturnPct } = useMemo(() => {
    const sorted = [...closedTrades].sort(
      (a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt)
    );

    const firstClosedSec =
      sorted.length > 0 && Number.isFinite(Date.parse(sorted[0].closedAt))
        ? Math.floor(Date.parse(sorted[0].closedAt) / 1000)
        : Math.floor(Date.now() / 1000);

    const startTime = (firstClosedSec - 3600) as UTCTimestamp;
    const series: AreaData<UTCTimestamp>[] = [
      { time: startTime, value: Math.round(initialEquityIdr) },
    ];

    let runningEquity = initialEquityIdr;
    let peak = initialEquityIdr;
    let maxDd = 0;
    let lastTs = Number(startTime);

    for (const trade of sorted) {
      const pnlIdr =
        trade.currency === "USD"
          ? trade.realizedPnl * safeRate
          : trade.realizedPnl;
      runningEquity = Math.max(0, runningEquity + pnlIdr);

      const parsedSec = Math.floor(Date.parse(trade.closedAt) / 1000);
      const rawSec = Number.isFinite(parsedSec) ? parsedSec : lastTs + 60;
      const nextTs = rawSec <= lastTs ? lastTs + 60 : rawSec;
      lastTs = nextTs;

      series.push({
        time: nextTs as UTCTimestamp,
        value: Math.round(runningEquity),
      });

      if (runningEquity > peak) peak = runningEquity;
      if (peak > 0) {
        const dd = ((peak - runningEquity) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
      }
    }

    // Final point reflects current live equity (including unrealized P&L)
    const nowSec = Math.floor(Date.now() / 1000);
    const finalTs = (nowSec <= lastTs ? lastTs + 60 : nowSec) as UTCTimestamp;
    const finalEquity = Math.round(Math.max(0, currentEquityIdr));
    series.push({ time: finalTs, value: finalEquity });

    if (finalEquity > peak) peak = finalEquity;
    if (peak > 0) {
      const dd = ((peak - finalEquity) / peak) * 100;
      if (dd > maxDd) maxDd = dd;
    }

    const retPct =
      initialEquityIdr > 0
        ? ((finalEquity - initialEquityIdr) / initialEquityIdr) * 100
        : 0;

    return {
      points: series,
      maxDrawdownPct: maxDd,
      totalReturnPct: retPct,
    };
  }, [closedTrades, initialEquityIdr, currentEquityIdr, safeRate]);

  const isPositive = totalReturnPct >= 0;

  useEffect(() => {
    const el = containerRef.current;
    if (!el || points.length === 0) return;

    const chart = createChart(el, {
      width: el.clientWidth,
      height: 190,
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
        vertLine: { labelBackgroundColor: "#12231e" },
        horzLine: { labelBackgroundColor: "#12231e" },
      },
      rightPriceScale: {
        borderColor: "#cfc5b0",
      },
      timeScale: {
        borderColor: "#cfc5b0",
        timeVisible: true,
        secondsVisible: false,
      },
      localization: {
        priceFormatter: (v: number) => `Rp ${(v / 1_000_000).toFixed(1)} jt`,
      },
    });

    const area = chart.addAreaSeries({
      lineColor: isPositive ? "#157347" : "#b91c1c",
      topColor: isPositive
        ? "rgba(21, 115, 71, 0.24)"
        : "rgba(185, 28, 28, 0.22)",
      bottomColor: isPositive
        ? "rgba(21, 115, 71, 0.02)"
        : "rgba(185, 28, 28, 0.02)",
      lineWidth: 2,
    });

    area.setData(points);
    chart.timeScale().fitContent();

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) {
        chart.applyOptions({ width: Math.floor(rect.width) });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.remove();
    };
  }, [points, isPositive]);

  return (
    <section className="sheet-ledger rounded-sm overflow-hidden">
      <div className="px-5 py-3.5 rule-double-bottom bg-[#fffdf8] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {isPositive ? (
            <TrendingUp className="h-4 w-4 text-[#157347]" />
          ) : (
            <TrendingDown className="h-4 w-4 text-[#b91c1c]" />
          )}
          <h3 className="text-sm font-bold text-[#14221c]">
            Kurva Ekuitas Virtual (Equity Curve)
          </h3>
          <span className="rounded border border-[#cfc5b0] bg-[#ebe5d6] px-2 py-0.5 font-mono text-[10px] font-medium text-[#4a463e] tabular-nums">
            {closedTrades.length} trade selesai + posisi aktif
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums">
          <span className="text-[#5c584e]">
            Return:{" "}
            <strong
              className={isPositive ? "text-[#157347]" : "text-[#b91c1c]"}
            >
              {formatPct(totalReturnPct, 2)}
            </strong>
          </span>
          <span className="text-[#5c584e]">
            Max Drawdown:{" "}
            <strong
              className={
                maxDrawdownPct >= 10
                  ? "text-[#b91c1c]"
                  : maxDrawdownPct >= 5
                  ? "text-[#854d0e]"
                  : "text-[#14221c]"
              }
            >
              -{maxDrawdownPct.toFixed(2)}%
            </strong>
          </span>
          <span className="text-[#5c584e]">
            Modal Awal:{" "}
            <strong className="text-[#14221c]">
              {formatPrice(initialEquityIdr, "IDR")}
            </strong>
          </span>
        </div>
      </div>

      <div className="p-3 bg-[#fffdf8]">
        <div ref={containerRef} className="w-full h-[190px]" />
      </div>
    </section>
  );
}
