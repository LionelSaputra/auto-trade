import type {
  AssetCategory,
  Currency,
  Horizon,
  RegimeZone,
  RiskLevel,
} from "@/lib/types";

export function usdPriceDecimals(price: number): number {
  const abs = Math.abs(price);
  if (!Number.isFinite(abs) || abs === 0 || abs >= 1) return 2;
  if (abs >= 0.01) return 4;
  if (abs >= 0.0001) return 6;
  return 8;
}

export function formatPrice(value: number, currency: Currency): string {
  if (!Number.isFinite(value)) return "-";

  const isNegative = value < 0;
  const abs = Math.abs(value);

  if (currency === "IDR") {
    const rounded = Math.round(abs);
    const formatted = new Intl.NumberFormat("id-ID", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(rounded);
    return `${isNegative && rounded > 0 ? "-" : ""}Rp ${formatted}`;
  }

  const decimals = usdPriceDecimals(abs);
  const factor = 10 ** decimals;
  const rounded = Math.round(abs * factor) / factor;
  const formatted = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(rounded);
  return `${isNegative && rounded > 0 ? "-" : ""}$${formatted}`;
}

export function formatSignedPrice(value: number, currency: Currency): string {
  if (!Number.isFinite(value)) return "-";
  const formatted = formatPrice(value, currency);
  if (value > 0 && !/^(Rp 0|\$0(\.0+)?)$/.test(formatted)) {
    return `+${formatted}`;
  }
  return formatted;
}

export function formatPct(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return "-";
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const sign = safe > 0 ? "+" : "";
  return `${sign}${safe.toFixed(decimals)}%`;
}

export function formatNumber(
  value: number,
  maxDecimals = 2,
  locale = "id-ID"
): string {
  if (!Number.isFinite(value)) return "-";
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  }).format(value);
}

export function formatQuantity(
  quantity: number,
  isIdxStock: boolean,
  lots?: number | null
): string {
  if (!Number.isFinite(quantity)) return "-";
  if (isIdxStock) {
    const computedLots = lots ?? Math.floor(quantity / 100);
    return `${formatNumber(computedLots, 0)} lot (${formatNumber(quantity, 0)} lbr)`;
  }
  const decimals = quantity < 1 ? 6 : quantity < 100 ? 4 : 2;
  return `${formatNumber(quantity, decimals, "en-US")} unit`;
}

export function categoryLabel(category: AssetCategory): string {
  switch (category) {
    case "idx_stock":
      return "Saham IDX";
    case "us_stock":
      return "Saham US";
    case "crypto":
      return "Crypto";
    case "commodity":
      return "Emas / Komoditas";
  }
}

export function horizonLabel(horizon: Horizon): string {
  return horizon === "short_term"
    ? "Jangka Pendek (Swing)"
    : "Jangka Panjang (Invest)";
}

export function riskLabel(risk: RiskLevel): string {
  switch (risk) {
    case "LOW":
      return "Risiko Rendah";
    case "MEDIUM":
      return "Risiko Sedang";
    case "HIGH":
      return "Risiko Tinggi";
  }
}

export function regimeZoneLabel(zone: RegimeZone): string {
  switch (zone) {
    case "RISK_ON":
      return "RISK-ON";
    case "NEUTRAL":
      return "NETRAL";
    case "RISK_OFF":
      return "RISK-OFF";
  }
}

export function formatDateTimeId(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
