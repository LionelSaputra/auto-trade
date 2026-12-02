import type { RegimeZone, RiskLevel, Signal } from "@/lib/types";

export function signalBadgeClasses(signal: Signal): string {
  switch (signal) {
    case "BUY":
      return "border-[#157347] bg-[#e7f5ee] text-[#0f5b38]";
    case "HOLD":
      return "border-[#9a5b13] bg-[#fdf5e6] text-[#854d0e]";
    case "AVOID":
      return "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]";
  }
}

export function signalBarClasses(signal: Signal): string {
  switch (signal) {
    case "BUY":
      return "bg-[#157347]";
    case "HOLD":
      return "bg-[#b45309]";
    case "AVOID":
      return "bg-[#b91c1c]";
  }
}

export function regimeBadgeClasses(zone: RegimeZone): string {
  switch (zone) {
    case "RISK_ON":
      return "border-[#157347] bg-[#e7f5ee] text-[#0f5b38]";
    case "NEUTRAL":
      return "border-[#9a5b13] bg-[#fdf5e6] text-[#854d0e]";
    case "RISK_OFF":
      return "border-[#b91c1c] bg-[#fcecec] text-[#991b1b]";
  }
}

export function regimeHeaderBadgeClasses(zone: RegimeZone): string {
  switch (zone) {
    case "RISK_ON":
      return "border-[#34d399]/60 bg-[#157347]/25 text-[#bbf7d0]";
    case "NEUTRAL":
      return "border-[#f59e0b]/60 bg-[#b45309]/25 text-[#fde68a]";
    case "RISK_OFF":
      return "border-[#f87171]/60 bg-[#b91c1c]/30 text-[#fecaca]";
  }
}

export function riskBadgeClasses(risk: RiskLevel): string {
  switch (risk) {
    case "LOW":
      return "border-[#157347]/50 bg-[#e7f5ee] text-[#0f5b38]";
    case "MEDIUM":
      return "border-[#9a5b13]/50 bg-[#fdf5e6] text-[#854d0e]";
    case "HIGH":
      return "border-[#b91c1c]/50 bg-[#fcecec] text-[#991b1b]";
  }
}
