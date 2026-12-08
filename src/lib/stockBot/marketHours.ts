import type { IdxMarketClock, StockBotRunState } from "./types";

const WIB_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Jakarta",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getIdxMarketClock(now: Date = new Date()): IdxMarketClock {
  const parts = WIB_FORMATTER.formatToParts(now);
  let year = "1970";
  let month = "01";
  let day = "01";
  let weekday = "Mon";
  let hourNum = 0;
  let minuteNum = 0;

  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "weekday") weekday = part.value;
    else if (part.type === "hour") hourNum = Number(part.value) % 24;
    else if (part.type === "minute") minuteNum = Number(part.value);
  }

  const dayOfWeek = WEEKDAY_MAP[weekday] ?? 1;
  const wibDateKey = `${year}-${month}-${day}`;
  const wibTimeStr = `${String(hourNum).padStart(2, "0")}:${String(
    minuteNum
  ).padStart(2, "0")} WIB`;
  const minutes = hourNum * 60 + minuteNum;
  const isTradingDay = dayOfWeek >= 1 && dayOfWeek <= 5;

  if (!isTradingDay) {
    return {
      wibDateKey,
      wibTimeStr,
      dayOfWeek,
      isTradingDay: false,
      isMarketOpen: false,
      sessionLabel: "Tutup (Akhir Pekan)",
      activeEntrySlot: null,
      activeSlotKey: null,
    };
  }

  const isFriday = dayOfWeek === 5;
  const session1End = isFriday ? 690 : 720; // 11:30 Fri, 12:00 Mon-Thu
  const session2Start = isFriday ? 840 : 810; // 14:00 Fri, 13:30 Mon-Thu
  const session2End = 960; // 16:00

  let isMarketOpen = false;
  let sessionLabel = "Bursa Tutup";

  if (minutes < 540) {
    sessionLabel = "Pra-Pembukaan BEI";
  } else if (minutes < session1End) {
    isMarketOpen = true;
    sessionLabel = "BEI Sesi I";
  } else if (minutes < session2Start) {
    sessionLabel = "Istirahat Siang BEI";
  } else if (minutes < session2End) {
    isMarketOpen = true;
    sessionLabel = "BEI Sesi II";
  } else {
    sessionLabel = "Pasca-Penutupan BEI";
  }

  let activeEntrySlot: "09:15" | "15:30" | null = null;
  if (minutes >= 555 && minutes < 615) {
    activeEntrySlot = "09:15";
  } else if (minutes >= 930 && minutes <= 955) {
    activeEntrySlot = "15:30";
  }

  return {
    wibDateKey,
    wibTimeStr,
    dayOfWeek,
    isTradingDay: true,
    isMarketOpen,
    sessionLabel,
    activeEntrySlot,
    activeSlotKey: activeEntrySlot ? `${wibDateKey}@${activeEntrySlot}` : null,
  };
}

export function isRunExpired(
  run: Pick<StockBotRunState, "status" | "endsAt">,
  nowMs: number = Date.now()
): boolean {
  if (run.status !== "RUNNING" || !run.endsAt) {
    return false;
  }
  const endMs = Date.parse(run.endsAt);
  if (!Number.isFinite(endMs)) {
    return false;
  }
  return nowMs >= endMs;
}
