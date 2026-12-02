import type {
  AssetCategory,
  Currency,
  Horizon,
  RegimeMode,
  Timeframe,
} from "./types";

export const SYMBOL_REGEX = /^[A-Z0-9^.=_-]{1,15}$/;

const COMMODITY_SYMBOLS = new Set(["GC=F", "SI=F", "CL=F", "GLD", "SLV"]);

export function isValidSymbol(raw: string): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.trim().toUpperCase();
  return (
    normalized.length > 0 &&
    SYMBOL_REGEX.test(normalized) &&
    !normalized.includes("..")
  );
}

export function detectCurrency(symbol: string): Currency {
  const normalized = symbol.trim().toUpperCase();
  return normalized.endsWith(".JK") ? "IDR" : "USD";
}

export function detectCategory(symbol: string): AssetCategory {
  const normalized = symbol.trim().toUpperCase();
  if (normalized.endsWith(".JK")) {
    return "idx_stock";
  }
  if (normalized.endsWith("-USD") || normalized.endsWith("-USDT")) {
    return "crypto";
  }
  if (COMMODITY_SYMBOLS.has(normalized)) {
    return "commodity";
  }
  return "us_stock";
}

export function parseHorizon(raw: string | null): Horizon | null {
  if (!raw || raw === "short_term") return "short_term";
  if (raw === "long_term") return "long_term";
  return null;
}

export function parseTimeframe(raw: string | null): Timeframe | null {
  if (!raw || raw === "1d") return "1d";
  if (raw === "1h" || raw === "4h" || raw === "1wk") return raw;
  return null;
}

export function parseRegimeMode(raw: string | null): RegimeMode | null {
  if (!raw || raw === "adaptive") return "adaptive";
  if (raw === "strict") return "strict";
  return null;
}

export function getBenchmarkSymbol(
  category: AssetCategory,
  symbol: string
): string {
  if (category === "idx_stock") return "^JKSE";
  if (category === "crypto") {
    return symbol.trim().toUpperCase() === "BTC-USD" ? "SPY" : "BTC-USD";
  }
  return "SPY";
}
