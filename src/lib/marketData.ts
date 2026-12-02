import {
  getResolvedMarketDataSettings,
  SettingsValidationError,
  validateMarketDataProvider,
} from "./aiSettings";
import {
  detectCategory,
  detectCurrency,
  getBenchmarkSymbol,
  isValidSymbol,
} from "./symbols";
import type {
  AssetCategory,
  AssetFundamentals,
  AssetMeta,
  Candle,
  MarketDataProvider,
  MarketDataTestResult,
  NewsItem,
  SearchSuggestion,
  Timeframe,
} from "./types";

export { detectCategory, detectCurrency };

const CACHE_TTL_MS = 60_000;
const META_CACHE_TTL_MS = 5 * 60_000;
const EXTERNAL_FUND_CACHE_TTL_MS = 30 * 60_000;
const META_EMPTY_CACHE_TTL_MS = 60_000;
const CRUMB_TTL_MS = 30 * 60_000;
const V10_BLOCK_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 250;
const YAHOO_TIMEOUT_MS = 15_000;
const YAHOO_SEARCH_TIMEOUT_MS = 5_000;
const YAHOO_SUMMARY_TIMEOUT_MS = 6_000;
const YAHOO_CRUMB_TIMEOUT_MS = 6_000;
const GNEWS_TIMEOUT_MS = 2_500;
const EXTERNAL_PROVIDER_TIMEOUT_MS = 8_000;
const EXTERNAL_TEST_TIMEOUT_MS = 12_000;
const EXTERNAL_COOLDOWN_TTL_MS = 5 * 60_000;
const BINANCE_TIMEOUT_MS = 4_000;
const FALLBACK_USD_IDR = 16_000;
const FOUR_HOURS_SEC = 14_400;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const KNOWN_ASSET_NAMES: Record<string, string> = {
  "BBCA.JK": "Bank Central Asia Tbk",
  "BBRI.JK": "Bank Rakyat Indonesia Tbk",
  "TLKM.JK": "Telkom Indonesia Tbk",
  "BMRI.JK": "Bank Mandiri Tbk",
  "ASII.JK": "Astra International Tbk",
  AAPL: "Apple Inc.",
  NVDA: "NVIDIA Corporation",
  MSFT: "Microsoft Corporation",
  GOOGL: "Alphabet Inc.",
  AMZN: "Amazon.com Inc.",
  SPY: "SPDR S&P 500 ETF Trust",
  "^JKSE": "IHSG (IDX Composite)",
  "^VIX": "CBOE Volatility Index (VIX)",
  "BTC-USD": "Bitcoin",
  "ETH-USD": "Ethereum",
  "SOL-USD": "Solana",
  "BNB-USD": "BNB",
  "GC=F": "Emas Berjangka (Gold Futures)",
  "SI=F": "Perak Berjangka (Silver Futures)",
  "CL=F": "Minyak Mentah WTI",
  GLD: "SPDR Gold Shares ETF",
  SLV: "iShares Silver Trust ETF",
};

export class InvalidSymbolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSymbolError";
  }
}

export class SymbolNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymbolNotFoundError";
  }
}

export class MarketDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketDataError";
  }
}

export interface OhlcvFetchResult {
  candles: Candle[];
  meta: AssetMeta;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface YahooSearchParsed {
  news: NewsItem[];
  sector: string | null;
  industry: string | null;
  exchange: string | null;
}

// shortcut: in-memory Map cache, upgrade to Redis if deployed multi-instance
const ohlcvCache = new Map<string, CacheEntry<OhlcvFetchResult>>();
const newsCache = new Map<string, CacheEntry<NewsItem[]>>();
const fundamentalsCache = new Map<string, CacheEntry<AssetFundamentals>>();
const searchCache = new Map<string, CacheEntry<YahooSearchParsed>>();
const tickerQueryCache = new Map<string, CacheEntry<SearchSuggestion[]>>();
const inFlightOhlcv = new Map<string, Promise<OhlcvFetchResult>>();
const inFlightFundamentals = new Map<string, Promise<AssetFundamentals>>();
const inFlightSearch = new Map<string, Promise<YahooSearchParsed | null>>();
let usdIdrCache: CacheEntry<{ rate: number; isFallback: boolean }> | null = null;
let fundingRateCache: CacheEntry<number | null> | null = null;
const externalCooldownUntil = new Map<MarketDataProvider, number>();
let v10BlockedUntil = 0;
let yahooSession: { cookie: string; crumb: string; expiresAt: number } | null =
  null;
let inFlightCrumb: Promise<{ cookie: string; crumb: string } | null> | null =
  null;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function pruneCacheIfNeeded<T>(cache: Map<string, CacheEntry<T>>): void {
  if (cache.size < MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAt <= now) {
      cache.delete(key);
    }
  }
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
}

export function validateSymbol(raw: string): string {
  if (typeof raw !== "string") {
    throw new InvalidSymbolError(
      "Simbol ticker wajib berupa teks (contoh: BBCA.JK, NVDA, BTC-USD, GC=F)."
    );
  }
  const normalized = raw.trim().toUpperCase();
  if (!isValidSymbol(normalized)) {
    throw new InvalidSymbolError(
      `Format simbol "${raw.trim().slice(0, 30)}" tidak valid. Gunakan 1–15 karakter huruf/angka (contoh: BBCA.JK, NVDA, BTC-USD, GC=F).`
    );
  }
  return normalized;
}

function toEpochSeconds(time: string | number): number | null {
  if (typeof time === "number" && Number.isFinite(time)) {
    return Math.floor(time);
  }
  if (typeof time === "string" && time.trim().length > 0) {
    const parsedMs = Date.parse(time);
    if (Number.isFinite(parsedMs)) {
      return Math.floor(parsedMs / 1000);
    }
  }
  return null;
}

export function resampleCandlesTo4h(hourlyCandles: Candle[]): Candle[] {
  if (!Array.isArray(hourlyCandles) || hourlyCandles.length === 0) {
    return [];
  }

  const normalized: Array<{
    ts: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }> = [];

  for (const c of hourlyCandles) {
    const ts = toEpochSeconds(c.time);
    if (
      ts === null ||
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close) ||
      c.open <= 0 ||
      c.high <= 0 ||
      c.low <= 0 ||
      c.close <= 0
    ) {
      continue;
    }

    const high = Math.max(c.high, c.open, c.close, c.low);
    const low = Math.min(c.low, c.open, c.close, c.high);
    const volume =
      typeof c.volume === "number" && Number.isFinite(c.volume) && c.volume >= 0
        ? c.volume
        : 0;

    normalized.push({
      ts,
      open: c.open,
      high,
      low,
      close: c.close,
      volume,
    });
  }

  if (normalized.length === 0) {
    return [];
  }

  normalized.sort((a, b) => a.ts - b.ts);

  const buckets = new Map<number, Candle>();

  for (const item of normalized) {
    const bucket = Math.floor(item.ts / FOUR_HOURS_SEC) * FOUR_HOURS_SEC;
    const existing = buckets.get(bucket);
    if (!existing) {
      buckets.set(bucket, {
        time: bucket,
        open: item.open,
        high: item.high,
        low: item.low,
        close: item.close,
        volume: item.volume,
      });
    } else {
      existing.high = Math.max(existing.high, item.high);
      existing.low = Math.min(existing.low, item.low);
      existing.close = item.close;
      existing.volume += item.volume;
    }
  }

  return Array.from(buckets.values()).sort(
    (a, b) => (a.time as number) - (b.time as number)
  );
}

function isTimeoutError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  headers?: Record<string, string>,
  redirect?: RequestRedirect
): Promise<Response> {
  // AbortSignal.timeout stays active through downstream res.json()/res.text() body reads
  return fetch(url, {
    method: "GET",
    headers,
    redirect,
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
}

async function getYahooCrumbSession(
  forceRefresh = false
): Promise<{ cookie: string; crumb: string } | null> {
  const now = Date.now();
  if (forceRefresh) {
    yahooSession = null;
  } else if (yahooSession && yahooSession.expiresAt > now) {
    return { cookie: yahooSession.cookie, crumb: yahooSession.crumb };
  }

  if (inFlightCrumb) {
    return inFlightCrumb;
  }

  let promise!: Promise<{ cookie: string; crumb: string } | null>;
  promise = (async (): Promise<{
    cookie: string;
    crumb: string;
  } | null> => {
    try {
      const fcRes = await fetchWithTimeout(
        "https://fc.yahoo.com",
        YAHOO_CRUMB_TIMEOUT_MS,
        { "User-Agent": USER_AGENT },
        "manual"
      );

      const rawCookies: string[] =
        typeof fcRes.headers.getSetCookie === "function"
          ? fcRes.headers.getSetCookie()
          : fcRes.headers.get("set-cookie")
            ? [fcRes.headers.get("set-cookie") as string]
            : [];

      const cookieHeader = rawCookies
        .map((c) => c.split(";")[0]?.trim())
        .filter(Boolean)
        .join("; ");

      if (!cookieHeader) {
        return null;
      }

      const crumbRes = await fetchWithTimeout(
        "https://query1.finance.yahoo.com/v1/test/getcrumb",
        YAHOO_CRUMB_TIMEOUT_MS,
        {
          "User-Agent": USER_AGENT,
          Cookie: cookieHeader,
        }
      );

      if (!crumbRes.ok) {
        return null;
      }

      const crumb = (await crumbRes.text()).trim();
      if (
        !crumb ||
        crumb.length > 64 ||
        crumb.includes("<") ||
        /too many/i.test(crumb)
      ) {
        return null;
      }

      yahooSession = {
        cookie: cookieHeader,
        crumb,
        expiresAt: Date.now() + CRUMB_TTL_MS,
      };
      return { cookie: cookieHeader, crumb };
    } catch {
      return null;
    } finally {
      if (inFlightCrumb === promise) {
        inFlightCrumb = null;
      }
    }
  })();

  inFlightCrumb = promise;
  return promise;
}

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: {
        symbol?: string;
        shortName?: string;
        longName?: string;
        exchangeName?: string;
        fullExchangeName?: string;
        currency?: string;
      };
      timestamp?: Array<number | null>;
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }> | null;
    error?: {
      code?: string;
      description?: string;
    } | null;
  };
}

async function fetchYahooChart(
  sym: string,
  range: string,
  interval: string,
  timeMode: "date" | "timestamp"
): Promise<OhlcvFetchResult> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    sym
  )}?range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}`;

  let res: Response;
  try {
    res = await fetchWithTimeout(url, YAHOO_TIMEOUT_MS, {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    });
  } catch (err) {
    const isAbort = isTimeoutError(err);
    throw new MarketDataError(
      isAbort
        ? `Timeout mengambil data pasar untuk ${sym}. Coba lagi beberapa saat.`
        : `Gagal menghubungi sumber data pasar untuk ${sym}.`
    );
  }

  if (res.status === 404) {
    throw new SymbolNotFoundError(
      `Simbol "${sym}" tidak ditemukan di data pasar. Pastikan kode ticker benar (contoh: BBCA.JK untuk saham IDX).`
    );
  }

  let payload: YahooChartResponse;
  try {
    payload = (await res.json()) as YahooChartResponse;
  } catch {
    throw new MarketDataError(
      `Respons data pasar tidak valid untuk ${sym} (HTTP ${res.status}).`
    );
  }

  if (payload.chart?.error) {
    const code = payload.chart.error.code ?? "";
    const desc = payload.chart.error.description ?? "Simbol tidak ditemukan.";
    if (
      res.status === 400 ||
      res.status === 404 ||
      /not found|no data|delisted/i.test(`${code} ${desc}`)
    ) {
      throw new SymbolNotFoundError(
        `Simbol "${sym}" tidak ditemukan atau tidak memiliki data historis.`
      );
    }
    throw new MarketDataError(`Gagal mengambil data untuk ${sym}: ${desc}`);
  }

  if (!res.ok) {
    throw new MarketDataError(
      `Sumber data pasar mengembalikan status HTTP ${res.status} untuk ${sym}.`
    );
  }

  const result = payload.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0];

  if (!result || !quote || timestamps.length === 0) {
    throw new SymbolNotFoundError(
      `Tidak ada data harga historis untuk simbol "${sym}".`
    );
  }

  const opens = quote.open ?? [];
  const highs = quote.high ?? [];
  const lows = quote.low ?? [];
  const closes = quote.close ?? [];
  const volumes = quote.volume ?? [];

  const deduped = new Map<string | number, Candle>();

  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = timestamps[i];
    const open = opens[i];
    const high = highs[i];
    const low = lows[i];
    const close = closes[i];
    const rawVol = volumes[i];

    if (
      typeof ts !== "number" ||
      !Number.isFinite(ts) ||
      typeof open !== "number" ||
      !Number.isFinite(open) ||
      typeof high !== "number" ||
      !Number.isFinite(high) ||
      typeof low !== "number" ||
      !Number.isFinite(low) ||
      typeof close !== "number" ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      continue;
    }

    const key: string | number =
      timeMode === "date"
        ? new Date(ts * 1000).toISOString().slice(0, 10)
        : Math.floor(ts);
    const normalizedHigh = Math.max(high, open, close, low);
    const normalizedLow = Math.min(low, open, close, high);
    const volume =
      typeof rawVol === "number" && Number.isFinite(rawVol) && rawVol >= 0
        ? rawVol
        : 0;

    deduped.set(key, {
      time: key,
      open,
      high: normalizedHigh,
      low: normalizedLow,
      close,
      volume,
    });
  }

  const candles: Candle[] = Array.from(deduped.entries())
    .sort(([keyA], [keyB]) =>
      timeMode === "date"
        ? String(keyA).localeCompare(String(keyB))
        : Number(keyA) - Number(keyB)
    )
    .map(([, candle]) => candle);

  if (candles.length === 0) {
    throw new SymbolNotFoundError(
      `Data candlestick valid tidak tersedia untuk simbol "${sym}".`
    );
  }

  const yahooMeta = result.meta;
  const currency = detectCurrency(sym);
  const category = detectCategory(sym);
  const name =
    KNOWN_ASSET_NAMES[sym] ??
    yahooMeta?.shortName ??
    yahooMeta?.longName ??
    sym;

  return {
    candles,
    meta: {
      symbol: sym,
      name,
      currency,
      category,
      exchange: yahooMeta?.fullExchangeName ?? yahooMeta?.exchangeName,
    },
  };
}

export async function fetchOhlcv(
  symbol: string,
  range = "1y"
): Promise<OhlcvFetchResult> {
  const sym = validateSymbol(symbol);
  const safeRange = /^([0-9]+(d|mo|y)|ytd|max)$/i.test(range) ? range : "1y";
  const cacheKey = `${sym}::${safeRange}`;
  const now = Date.now();

  const cached = ohlcvCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const pending = inFlightOhlcv.get(cacheKey);
  if (pending) {
    return pending;
  }

  let promise!: Promise<OhlcvFetchResult>;
  promise = (async () => {
    try {
      const data = await fetchYahooChart(sym, safeRange, "1d", "date");
      pruneCacheIfNeeded(ohlcvCache);
      ohlcvCache.set(cacheKey, {
        value: data,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
      return data;
    } finally {
      if (inFlightOhlcv.get(cacheKey) === promise) {
        inFlightOhlcv.delete(cacheKey);
      }
    }
  })();

  inFlightOhlcv.set(cacheKey, promise);
  return promise;
}

export async function fetchChartCandles(
  symbol: string,
  timeframe: Timeframe
): Promise<OhlcvFetchResult> {
  const sym = validateSymbol(symbol);
  const cacheKey = `${sym}::tf::${timeframe}`;
  const now = Date.now();

  const cached = ohlcvCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  let data: OhlcvFetchResult;

  if (timeframe === "1d") {
    data = await fetchOhlcv(sym, "5y");
  } else if (timeframe === "1wk") {
    data = await fetchYahooChart(sym, "5y", "1wk", "date");
  } else if (timeframe === "1h") {
    data = await fetchYahooChart(sym, "1mo", "60m", "timestamp");
  } else {
    // 4h: fetch 2mo of 60m candles and resample into 4h UTC buckets
    const hourly = await fetchYahooChart(sym, "2mo", "60m", "timestamp");
    const resampled = resampleCandlesTo4h(hourly.candles);
    if (resampled.length === 0) {
      throw new SymbolNotFoundError(
        `Data candlestick 4H tidak tersedia untuk simbol "${sym}".`
      );
    }
    data = {
      candles: resampled,
      meta: hourly.meta,
    };
  }

  pruneCacheIfNeeded(ohlcvCache);
  ohlcvCache.set(cacheKey, { value: data, expiresAt: now + CACHE_TTL_MS });

  return data;
}

interface YahooSearchResponse {
  quotes?: Array<{
    symbol?: string;
    sector?: string;
    sectorDisp?: string;
    industry?: string;
    industryDisp?: string;
    exchDisp?: string;
    exchange?: string;
  }>;
  news?: Array<{
    title?: string;
    publisher?: string;
    link?: string;
    providerPublishTime?: number;
  }>;
}

async function fetchYahooSearchCached(
  sym: string
): Promise<YahooSearchParsed | null> {
  const now = Date.now();
  const cached = searchCache.get(sym);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const existingFlight = inFlightSearch.get(sym);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = (async (): Promise<YahooSearchParsed | null> => {
    try {
      const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(
        sym
      )}&newsCount=6&quotesCount=1`;
      const res = await fetchWithTimeout(url, YAHOO_SEARCH_TIMEOUT_MS, {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      });
      if (!res.ok) {
        return null;
      }
      const payload = (await res.json()) as YahooSearchResponse;

      const rawNews = Array.isArray(payload.news) ? payload.news : [];
      const news: NewsItem[] = [];
      for (const item of rawNews) {
        const title = typeof item.title === "string" ? item.title.trim() : "";
        const link = typeof item.link === "string" ? item.link.trim() : "";
        if (!title || !/^https?:\/\//i.test(link)) {
          continue;
        }
        const publisher =
          typeof item.publisher === "string" && item.publisher.trim()
            ? item.publisher.trim()
            : "Yahoo Finance";
        const publishedAt =
          typeof item.providerPublishTime === "number" &&
          Number.isFinite(item.providerPublishTime) &&
          item.providerPublishTime > 0
            ? new Date(item.providerPublishTime * 1000).toISOString()
            : new Date().toISOString();

        news.push({ title, publisher, link, publishedAt });
        if (news.length >= 6) break;
      }

      const quotes = Array.isArray(payload.quotes) ? payload.quotes : [];
      const matchedQuote =
        quotes.find((q) => q.symbol?.toUpperCase() === sym) ?? quotes[0];

      const sector =
        (typeof matchedQuote?.sectorDisp === "string" &&
          matchedQuote.sectorDisp.trim()) ||
        (typeof matchedQuote?.sector === "string" &&
          matchedQuote.sector.trim()) ||
        null;
      const industry =
        (typeof matchedQuote?.industryDisp === "string" &&
          matchedQuote.industryDisp.trim()) ||
        (typeof matchedQuote?.industry === "string" &&
          matchedQuote.industry.trim()) ||
        null;
      const exchange =
        (typeof matchedQuote?.exchDisp === "string" &&
          matchedQuote.exchDisp.trim()) ||
        (typeof matchedQuote?.exchange === "string" &&
          matchedQuote.exchange.trim()) ||
        null;

      const parsed: YahooSearchParsed = {
        news,
        sector,
        industry,
        exchange,
      };

      pruneCacheIfNeeded(searchCache);
      searchCache.set(sym, {
        value: parsed,
        expiresAt: Date.now() + META_CACHE_TTL_MS,
      });
      return parsed;
    } catch {
      return null;
    } finally {
      inFlightSearch.delete(sym);
    }
  })();

  inFlightSearch.set(sym, promise);
  return promise;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseGoogleNewsRss(xml: string, maxItems = 5): NewsItem[] {
  if (typeof xml !== "string" || !xml.trim()) {
    return [];
  }

  const items: NewsItem[] = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const rawTitle =
      block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
    const rawLink =
      block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? "";
    const rawPubDate =
      block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ?? "";
    const rawSource =
      block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/i)?.[1] ?? "";

    let title = decodeXmlEntities(rawTitle);
    const link = decodeXmlEntities(rawLink);
    let publisher = decodeXmlEntities(rawSource);

    if (!title || !/^https?:\/\//i.test(link)) {
      continue;
    }

    const dashIdx = title.lastIndexOf(" - ");
    if (dashIdx > 8) {
      const suffix = title.slice(dashIdx + 3).trim();
      if (suffix && suffix.length <= 60) {
        if (!publisher) {
          publisher = suffix;
        }
        title = title.slice(0, dashIdx).trim();
      }
    }

    if (!publisher) {
      publisher = "Google News";
    }

    const parsedDate = Date.parse(decodeXmlEntities(rawPubDate));
    const publishedAt = Number.isFinite(parsedDate)
      ? new Date(parsedDate).toISOString()
      : new Date().toISOString();

    items.push({ title, publisher, link, publishedAt });
    if (items.length >= maxItems) {
      break;
    }
  }

  return items;
}

async function fetchGoogleNewsFallback(sym: string): Promise<NewsItem[]> {
  try {
    const isIdx = sym.endsWith(".JK");
    const cleanTicker = isIdx ? sym.replace(/\.JK$/i, "") : sym;
    const query = isIdx
      ? `${cleanTicker} saham`
      : `${cleanTicker} stock OR market`;
    const localeParams = isIdx
      ? "hl=id&gl=ID&ceid=ID:id"
      : "hl=en-US&gl=US&ceid=US:en";
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
      query
    )}&${localeParams}`;

    const res = await fetchWithTimeout(url, GNEWS_TIMEOUT_MS, {
      "User-Agent": USER_AGENT,
      Accept: "application/rss+xml, application/xml, text/xml",
    });
    if (!res.ok) {
      return [];
    }
    const xml = await res.text();
    return parseGoogleNewsRss(xml, 5);
  } catch {
    return [];
  }
}

export async function fetchAssetNews(symbol: string): Promise<NewsItem[]> {
  let sym: string;
  try {
    sym = validateSymbol(symbol);
  } catch {
    return [];
  }

  const now = Date.now();
  const cached = newsCache.get(sym);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    const searchData = await fetchYahooSearchCached(sym);
    let items = searchData?.news ?? [];

    if (items.length === 0) {
      items = await fetchGoogleNewsFallback(sym);
    }

    pruneCacheIfNeeded(newsCache);
    newsCache.set(sym, {
      value: items,
      expiresAt:
        Date.now() +
        (items.length > 0 ? META_CACHE_TTL_MS : META_EMPTY_CACHE_TTL_MS),
    });

    return items;
  } catch {
    return [];
  }
}

interface YahooQuoteSummaryResponse {
  quoteSummary?: {
    result?: Array<{
      summaryDetail?: {
        marketCap?: { raw?: number } | number;
        trailingPE?: { raw?: number } | number;
        forwardPE?: { raw?: number } | number;
        dividendYield?: { raw?: number } | number;
        trailingAnnualDividendYield?: { raw?: number } | number;
        payoutRatio?: { raw?: number } | number;
        volume24Hr?: { raw?: number } | number;
        regularMarketVolume?: { raw?: number } | number;
        circulatingSupply?: { raw?: number } | number;
      };
      defaultKeyStatistics?: {
        priceToBook?: { raw?: number } | number;
        forwardPE?: { raw?: number } | number;
      };
      financialData?: {
        returnOnEquity?: { raw?: number } | number;
        revenueGrowth?: { raw?: number } | number;
        earningsGrowth?: { raw?: number } | number;
        profitMargins?: { raw?: number } | number;
        freeCashflow?: { raw?: number } | number;
        debtToEquity?: { raw?: number } | number;
      };
      calendarEvents?: {
        earnings?: {
          earningsDate?: Array<{ raw?: number; fmt?: string } | number>;
        };
      };
      price?: {
        marketCap?: { raw?: number } | number;
        regularMarketVolume?: { raw?: number } | number;
      };
      assetProfile?: {
        sector?: string;
        industry?: string;
        longBusinessSummary?: string;
        description?: string;
      };
    }> | null;
  };
}

function extractYahooNumber(field: unknown): number | null {
  if (typeof field === "number" && Number.isFinite(field)) {
    return field;
  }
  if (field && typeof field === "object" && "raw" in field) {
    const raw = (field as { raw?: unknown }).raw;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw;
    }
  }
  return null;
}

function extractPositiveNumber(field: unknown): number | null {
  const n = extractYahooNumber(field);
  return n !== null && n > 0 ? n : null;
}

function extractRatioAsPct(field: unknown): number | null {
  const n = extractYahooNumber(field);
  if (n === null || Math.abs(n) > 10) {
    return null;
  }
  return round2(n * 100);
}

function trimSummaryText(raw: unknown, maxLen = 700): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3).trim()}...`;
}

async function fetchYahooV10WithCrumb(
  sym: string
): Promise<Response | null> {
  if (Date.now() < v10BlockedUntil) {
    return null;
  }

  let session = await getYahooCrumbSession(false);
  if (!session) {
    return null;
  }

  const buildUrl = (crumb: string) =>
    `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(
      sym
    )}?modules=summaryDetail,defaultKeyStatistics,assetProfile,financialData,calendarEvents,price&crumb=${encodeURIComponent(
      crumb
    )}`;

  let res = await fetchWithTimeout(buildUrl(session.crumb), YAHOO_SUMMARY_TIMEOUT_MS, {
    "User-Agent": USER_AGENT,
    Accept: "application/json",
    Cookie: session.cookie,
  });

  if (res.status === 401 || res.status === 403) {
    yahooSession = null;
    session = await getYahooCrumbSession(true);
    if (!session) {
      v10BlockedUntil = Date.now() + V10_BLOCK_TTL_MS;
      return res;
    }
    res = await fetchWithTimeout(buildUrl(session.crumb), YAHOO_SUMMARY_TIMEOUT_MS, {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      Cookie: session.cookie,
    });
    if (res.status === 401 || res.status === 403) {
      v10BlockedUntil = Date.now() + V10_BLOCK_TTL_MS;
    }
  }

  return res;
}

function computeDaysUntilDate(isoDate: string | null): number | null {
  if (!isoDate) return null;
  const targetMs = Date.parse(isoDate);
  if (!Number.isFinite(targetMs)) return null;
  const diffDays = Math.ceil((targetMs - Date.now()) / (24 * 60 * 60 * 1000));
  if (diffDays < 0 || diffDays > 60) return null;
  return diffDays;
}

async function enrichFundamentalsFromExternalProvider(
  sym: string,
  category: AssetCategory,
  current: AssetFundamentals,
  settingsFilePath?: string
): Promise<AssetFundamentals> {
  const md = getResolvedMarketDataSettings(settingsFilePath);
  if (md.provider === "none" || !md.apiKey) {
    return current;
  }
  if (category !== "idx_stock" && category !== "us_stock") {
    return current;
  }

  const cooldownExpiry = externalCooldownUntil.get(md.provider) ?? 0;
  if (cooldownExpiry > Date.now()) {
    return current;
  }

  const updated = { ...current };
  let filledByExternal = false;
  const externalHeaders = {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };

  try {
    if (md.provider === "fmp") {
      const needProfile =
        updated.marketCap === null ||
        !updated.sector ||
        !updated.businessSummary;
      const needRatios =
        updated.peRatio === null ||
        updated.priceToBook === null ||
        updated.roePct == null ||
        updated.profitMarginPct == null ||
        updated.debtToEquity == null;
      const needEarnings =
        !updated.upcomingEarningsDate && category === "us_stock";

      if (!needProfile && !needRatios && !needEarnings) {
        return current;
      }

      // Quota-safe FMP Free calls (cached 30 min at fundamentalsCache level; called only for missing fields)
      const [profileRes, ratiosRes, earningsRes] = await Promise.allSettled([
        needProfile
          ? fetchWithTimeout(
              `https://financialmodelingprep.com/stable/profile?symbol=${encodeURIComponent(
                sym
              )}&apikey=${encodeURIComponent(md.apiKey)}`,
              EXTERNAL_PROVIDER_TIMEOUT_MS,
              externalHeaders
            )
          : Promise.resolve(null),
        needRatios
          ? fetchWithTimeout(
              `https://financialmodelingprep.com/stable/ratios-ttm?symbol=${encodeURIComponent(
                sym
              )}&apikey=${encodeURIComponent(md.apiKey)}`,
              EXTERNAL_PROVIDER_TIMEOUT_MS,
              externalHeaders
            )
          : Promise.resolve(null),
        needEarnings
          ? fetchWithTimeout(
              `https://financialmodelingprep.com/stable/earnings?symbol=${encodeURIComponent(
                sym
              )}&apikey=${encodeURIComponent(md.apiKey)}`,
              EXTERNAL_PROVIDER_TIMEOUT_MS,
              externalHeaders
            )
          : Promise.resolve(null),
      ]);

      const attemptedResults = [profileRes, ratiosRes, earningsRes].filter(
        (r) => !(r.status === "fulfilled" && r.value === null)
      );
      if (
        attemptedResults.length > 0 &&
        attemptedResults.every((r) => r.status === "rejected")
      ) {
        externalCooldownUntil.set(
          md.provider,
          Date.now() + EXTERNAL_COOLDOWN_TTL_MS
        );
      } else {
        externalCooldownUntil.delete(md.provider);
      }

      if (
        profileRes.status === "fulfilled" &&
        profileRes.value &&
        profileRes.value.ok
      ) {
        const json = (await profileRes.value.json().catch(() => [])) as Array<{
          marketCap?: number;
          mktCap?: number;
          sector?: string;
          industry?: string;
          description?: string;
          pe?: number;
          lastDiv?: number;
          price?: number;
        }>;
        const row = Array.isArray(json) ? json[0] : undefined;
        if (row) {
          const mcap = row.marketCap ?? row.mktCap;
          if (updated.marketCap === null && typeof mcap === "number" && mcap > 0) {
            updated.marketCap = mcap;
            filledByExternal = true;
          }
          if (updated.peRatio === null && typeof row.pe === "number" && row.pe > 0) {
            updated.peRatio = round2(row.pe);
            filledByExternal = true;
          }
          if (
            updated.dividendYieldPct === null &&
            typeof row.lastDiv === "number" &&
            typeof row.price === "number" &&
            row.lastDiv > 0 &&
            row.price > 0
          ) {
            updated.dividendYieldPct = round2((row.lastDiv / row.price) * 100);
            filledByExternal = true;
          }
          if (!updated.sector && typeof row.sector === "string" && row.sector.trim()) {
            updated.sector = row.sector.trim();
            filledByExternal = true;
          }
          if (!updated.industry && typeof row.industry === "string" && row.industry.trim()) {
            updated.industry = row.industry.trim();
            filledByExternal = true;
          }
          if (!updated.businessSummary && typeof row.description === "string") {
            const summary = trimSummaryText(row.description);
            if (summary) {
              updated.businessSummary = summary;
              filledByExternal = true;
            }
          }
        }
      }

      if (
        ratiosRes.status === "fulfilled" &&
        ratiosRes.value &&
        ratiosRes.value.ok
      ) {
        const ratios = (await ratiosRes.value.json().catch(() => [])) as Array<
          Record<string, unknown>
        >;
        const r = Array.isArray(ratios) ? ratios[0] : undefined;
        if (r) {
          const pe = extractPositiveNumber(
            r.priceToEarningsRatioTTM ?? r.peRatioTTM
          );
          if (updated.peRatio === null && pe !== null) {
            updated.peRatio = round2(pe);
            filledByExternal = true;
          }
          const pb = extractPositiveNumber(
            r.priceToBookRatioTTM ?? r.pbRatioTTM
          );
          if (updated.priceToBook === null && pb !== null) {
            updated.priceToBook = round2(pb);
            filledByExternal = true;
          }
          const roe = extractRatioAsPct(r.returnOnEquityTTM);
          if ((updated.roePct === null || updated.roePct === undefined) && roe !== null) {
            updated.roePct = roe;
            filledByExternal = true;
          }
          const margin = extractRatioAsPct(r.netProfitMarginTTM);
          if (
            (updated.profitMarginPct === null || updated.profitMarginPct === undefined) &&
            margin !== null
          ) {
            updated.profitMarginPct = margin;
            filledByExternal = true;
          }
          const dte = extractPositiveNumber(
            r.debtToEquityRatioTTM ?? r.debtEquityRatioTTM
          );
          if (
            (updated.debtToEquity === null || updated.debtToEquity === undefined) &&
            dte !== null
          ) {
            updated.debtToEquity = round2(dte);
            filledByExternal = true;
          }
          const payout = extractRatioAsPct(
            r.dividendPayoutRatioTTM ?? r.payoutRatioTTM
          );
          if (
            (updated.payoutRatioPct === null || updated.payoutRatioPct === undefined) &&
            payout !== null &&
            payout >= 0 &&
            payout <= 300
          ) {
            updated.payoutRatioPct = payout;
            filledByExternal = true;
          }
        }
      }

      if (
        earningsRes.status === "fulfilled" &&
        earningsRes.value &&
        earningsRes.value.ok &&
        !updated.upcomingEarningsDate
      ) {
        const rows = (await earningsRes.value.json().catch(() => [])) as Array<{
          date?: string;
        }>;
        if (Array.isArray(rows)) {
          const nowMs = Date.now();
          const next = rows
            .map((row) => row.date?.trim() ?? "")
            .filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d))
            .map((d) => ({ date: d.slice(0, 10), ms: Date.parse(d) }))
            .filter((x) => Number.isFinite(x.ms) && x.ms >= nowMs - 86_400_000)
            .sort((a, b) => a.ms - b.ms)[0];
          if (next) {
            const days = computeDaysUntilDate(next.date);
            if (days !== null) {
              updated.upcomingEarningsDate = next.date;
              updated.daysToEarnings = days;
              filledByExternal = true;
            }
          }
        }
      }
    } else if (md.provider === "finnhub" && category === "us_stock") {
      const needFinnhub =
        updated.marketCap === null ||
        updated.peRatio === null ||
        updated.priceToBook === null ||
        updated.dividendYieldPct === null ||
        updated.roePct == null ||
        updated.revenueGrowthPct == null;
      if (!needFinnhub) {
        return current;
      }

      const url = `https://finnhub.io/api/v1/stock/metric?symbol=${encodeURIComponent(
        sym
      )}&metric=all&token=${encodeURIComponent(md.apiKey)}`;
      try {
        const res = await fetchWithTimeout(url, EXTERNAL_PROVIDER_TIMEOUT_MS, externalHeaders);
        externalCooldownUntil.delete(md.provider);
        if (res.ok) {
          const json = (await res.json()) as {
            metric?: Record<string, unknown>;
          };
          const m = json.metric;
          if (m) {
            const mcapMillions = extractPositiveNumber(m.marketCapitalization);
            if (updated.marketCap === null && mcapMillions !== null) {
              updated.marketCap = Math.round(mcapMillions * 1e6);
              filledByExternal = true;
            }
            const pe = extractPositiveNumber(m.peTTM);
            if (updated.peRatio === null && pe !== null) {
              updated.peRatio = round2(pe);
              filledByExternal = true;
            }
            const pb =
              extractPositiveNumber(m.pbAnnual) ??
              extractPositiveNumber(m.pbQuarterly);
            if (updated.priceToBook === null && pb !== null) {
              updated.priceToBook = round2(pb);
              filledByExternal = true;
            }
            const div = extractPositiveNumber(m.dividendYieldIndicatedAnnual);
            if (updated.dividendYieldPct === null && div !== null) {
              updated.dividendYieldPct = round2(div);
              filledByExternal = true;
            }
            const roe = extractYahooNumber(m.roeTTM);
            if (updated.roePct === null && roe !== null) {
              updated.roePct = round2(roe);
              filledByExternal = true;
            }
            const revGrowth = extractYahooNumber(m.revenueGrowthTTMYoy);
            if (updated.revenueGrowthPct === null && revGrowth !== null) {
              updated.revenueGrowthPct = round2(revGrowth);
              filledByExternal = true;
            }
          }
        }
      } catch {
        externalCooldownUntil.set(
          md.provider,
          Date.now() + EXTERNAL_COOLDOWN_TTL_MS
        );
      }
    }
  } catch {
    // External market data provider failed silently; keep Yahoo data
  }

  if (filledByExternal) {
    updated.available = true;
    updated.source = md.provider;
  }

  return updated;
}

export async function fetchAssetFundamentals(
  symbol: string,
  fallbackMeta?: Partial<AssetMeta>,
  settingsFilePath?: string
): Promise<AssetFundamentals> {
  const emptyResult: AssetFundamentals = {
    available: false,
    marketCap: null,
    peRatio: null,
    priceToBook: null,
    dividendYieldPct: null,
    sector: null,
    industry: null,
    exchange: null,
    roePct: null,
    revenueGrowthPct: null,
    profitMarginPct: null,
    businessSummary: null,
    volume24h: null,
    circulatingSupply: null,
    source: "chart_only",
  };

  let sym: string;
  try {
    sym = validateSymbol(symbol);
  } catch {
    return emptyResult;
  }

  const md = getResolvedMarketDataSettings(settingsFilePath);
  const cacheKey = `${sym}::${md.provider}`;
  const inFlightKey = `${cacheKey}::${settingsFilePath ?? ""}`;
  const now = Date.now();
  const cached = fundamentalsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    if (!cached.value.exchange && fallbackMeta?.exchange) {
      return {
        ...cached.value,
        exchange: fallbackMeta.exchange,
        available: true,
      };
    }
    return cached.value;
  }

  const pendingFund = inFlightFundamentals.get(inFlightKey);
  if (pendingFund) {
    const shared = await pendingFund;
    if (!shared.exchange && fallbackMeta?.exchange) {
      return {
        ...shared,
        exchange: fallbackMeta.exchange,
        available: true,
      };
    }
    return shared;
  }

  let work!: Promise<AssetFundamentals>;
  work = (async (): Promise<AssetFundamentals> => {
    try {
    const category = detectCategory(sym);

    const [searchResult, summaryRes] = await Promise.allSettled([
      fetchYahooSearchCached(sym),
      fetchYahooV10WithCrumb(sym),
    ]);

    const searchData =
      searchResult.status === "fulfilled" ? searchResult.value : null;

    let marketCap: number | null = null;
    let peRatio: number | null = null;
    let priceToBook: number | null = null;
    let dividendYieldPct: number | null = null;
    let roePct: number | null = null;
    let revenueGrowthPct: number | null = null;
    let epsGrowthPct: number | null = null;
    let profitMarginPct: number | null = null;
    let freeCashflow: number | null = null;
    let payoutRatioPct: number | null = null;
    let debtToEquity: number | null = null;
    let businessSummary: string | null = null;
    let volume24h: number | null = null;
    let circulatingSupply: number | null = null;
    let upcomingEarningsDate: string | null = null;
    let daysToEarnings: number | null = null;
    let profileSector: string | null = null;
    let profileIndustry: string | null = null;
    let hasYahooV10Data = false;

    if (summaryRes.status === "fulfilled" && summaryRes.value?.ok) {
      try {
        const json =
          (await summaryRes.value.json()) as YahooQuoteSummaryResponse;
        const first = json.quoteSummary?.result?.[0];
        if (first) {
          const sd = first.summaryDetail;
          const ks = first.defaultKeyStatistics;
          const fd = first.financialData;
          const ce = first.calendarEvents;
          const pr = first.price;
          const ap = first.assetProfile;

          marketCap =
            extractPositiveNumber(sd?.marketCap) ??
            extractPositiveNumber(pr?.marketCap);

          volume24h =
            extractPositiveNumber(sd?.volume24Hr) ??
            extractPositiveNumber(sd?.regularMarketVolume) ??
            extractPositiveNumber(pr?.regularMarketVolume);

          if (category === "crypto") {
            circulatingSupply = extractPositiveNumber(sd?.circulatingSupply);
            businessSummary = trimSummaryText(
              ap?.description ?? ap?.longBusinessSummary
            );
          } else {
            const rawPe =
              extractPositiveNumber(sd?.trailingPE) ??
              extractPositiveNumber(sd?.forwardPE) ??
              extractPositiveNumber(ks?.forwardPE);
            peRatio = rawPe !== null ? round2(rawPe) : null;

            const rawPb = extractPositiveNumber(ks?.priceToBook);
            priceToBook = rawPb !== null ? round2(rawPb) : null;

            const rawDiv =
              extractPositiveNumber(sd?.dividendYield) ??
              extractPositiveNumber(sd?.trailingAnnualDividendYield);
            if (rawDiv !== null) {
              // Yahoo returns dividendYield as a decimal ratio (e.g., 0.032 for 3.2%)
              dividendYieldPct =
                rawDiv <= 0.5 ? round2(rawDiv * 100) : round2(rawDiv);
            }

            roePct = extractRatioAsPct(fd?.returnOnEquity);
            revenueGrowthPct = extractRatioAsPct(fd?.revenueGrowth);
            epsGrowthPct = extractRatioAsPct(fd?.earningsGrowth);
            profitMarginPct = extractRatioAsPct(fd?.profitMargins);
            freeCashflow = extractYahooNumber(fd?.freeCashflow);
            const rawPayout = extractRatioAsPct(sd?.payoutRatio);
            if (rawPayout !== null && rawPayout >= 0 && rawPayout <= 300) {
              payoutRatioPct = rawPayout;
            }
            const rawDte = extractPositiveNumber(fd?.debtToEquity);
            if (rawDte !== null) {
              // Yahoo always reports debtToEquity as percentage (e.g. 12 -> 0.12x, 120 -> 1.2x)
              debtToEquity = round2(rawDte / 100);
            }

            const rawEarnDates = ce?.earnings?.earningsDate;
            if (Array.isArray(rawEarnDates) && rawEarnDates.length > 0) {
              const firstEarn = rawEarnDates[0];
              const earnSec = extractPositiveNumber(firstEarn);
              if (earnSec !== null) {
                const iso = new Date(earnSec * 1000).toISOString().slice(0, 10);
                const d = computeDaysUntilDate(iso);
                if (d !== null) {
                  upcomingEarningsDate = iso;
                  daysToEarnings = d;
                }
              }
            }

            businessSummary = trimSummaryText(
              ap?.longBusinessSummary ?? ap?.description
            );
          }

          if (typeof ap?.sector === "string" && ap.sector.trim()) {
            profileSector = ap.sector.trim();
          }
          if (typeof ap?.industry === "string" && ap.industry.trim()) {
            profileIndustry = ap.industry.trim();
          }

          hasYahooV10Data = Boolean(
            marketCap !== null ||
              peRatio !== null ||
              priceToBook !== null ||
              dividendYieldPct !== null ||
              roePct !== null ||
              volume24h !== null ||
              businessSummary !== null ||
              profileSector !== null
          );
        }
      } catch {
        // Ignore unparseable v10 responses cleanly
      }
    }

    const cachedChartExchange =
      ohlcvCache.get(`${sym}::5y`)?.value.meta.exchange ??
      ohlcvCache.get(`${sym}::1y`)?.value.meta.exchange ??
      null;

    const sector = profileSector ?? searchData?.sector ?? null;
    const industry = profileIndustry ?? searchData?.industry ?? null;
    const exchange =
      searchData?.exchange ??
      fallbackMeta?.exchange ??
      cachedChartExchange ??
      null;

    const baseAvailable = Boolean(
      marketCap !== null ||
        peRatio !== null ||
        priceToBook !== null ||
        dividendYieldPct !== null ||
        roePct !== null ||
        revenueGrowthPct !== null ||
        volume24h !== null ||
        circulatingSupply !== null ||
        businessSummary !== null ||
        sector !== null ||
        industry !== null ||
        exchange !== null
    );

    let fundamentals: AssetFundamentals = {
      available: baseAvailable,
      marketCap,
      peRatio,
      priceToBook,
      dividendYieldPct,
      sector,
      industry,
      exchange,
      roePct,
      revenueGrowthPct,
      epsGrowthPct,
      profitMarginPct,
      freeCashflow,
      payoutRatioPct,
      debtToEquity,
      businessSummary,
      volume24h,
      circulatingSupply,
      upcomingEarningsDate,
      daysToEarnings,
      source: hasYahooV10Data ? "yahoo" : "chart_only",
    };

    fundamentals = await enrichFundamentalsFromExternalProvider(
      sym,
      category,
      fundamentals,
      settingsFilePath
    );

    const hasRichMetrics = Boolean(
      fundamentals.marketCap !== null ||
        fundamentals.peRatio !== null ||
        fundamentals.priceToBook !== null ||
        fundamentals.roePct !== null ||
        fundamentals.volume24h !== null ||
        fundamentals.businessSummary !== null
    );

    const cacheTtl =
      fundamentals.source === "fmp" || fundamentals.source === "finnhub"
        ? EXTERNAL_FUND_CACHE_TTL_MS
        : hasRichMetrics
          ? META_CACHE_TTL_MS
          : 15_000;

    pruneCacheIfNeeded(fundamentalsCache);
    fundamentalsCache.set(cacheKey, {
      value: fundamentals,
      expiresAt: Date.now() + cacheTtl,
    });

    return fundamentals;
    } catch {
      return emptyResult;
    } finally {
      if (inFlightFundamentals.get(inFlightKey) === work) {
        inFlightFundamentals.delete(inFlightKey);
      }
    }
  })();

  inFlightFundamentals.set(inFlightKey, work);
  return work;
}

export async function searchTickers(query: string): Promise<SearchSuggestion[]> {
  const cleaned = query.trim();
  if (cleaned.length < 1 || cleaned.length > 40) {
    return [];
  }

  const cacheKey = cleaned.toLowerCase();
  const now = Date.now();
  const cached = tickerQueryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(
      cleaned
    )}&quotesCount=8&newsCount=0`;
    const res = await fetchWithTimeout(url, YAHOO_SEARCH_TIMEOUT_MS, {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    });
    if (!res.ok) return [];

    const json = (await res.json()) as {
      quotes?: Array<{
        symbol?: string;
        shortname?: string;
        longname?: string;
        exchDisp?: string;
        exchange?: string;
        quoteType?: string;
      }>;
    };

    const rawQuotes = Array.isArray(json.quotes) ? json.quotes : [];
    const results: SearchSuggestion[] = [];
    const seen = new Set<string>();

    for (const q of rawQuotes) {
      const sym = typeof q.symbol === "string" ? q.symbol.trim().toUpperCase() : "";
      if (!sym || seen.has(sym) || !isValidSymbol(sym)) continue;
      if (
        q.quoteType &&
        !/EQUITY|ETF|CRYPTOCURRENCY|FUTURE|INDEX/i.test(q.quoteType)
      ) {
        continue;
      }
      seen.add(sym);
      const name =
        (typeof q.shortname === "string" && q.shortname.trim()) ||
        (typeof q.longname === "string" && q.longname.trim()) ||
        KNOWN_ASSET_NAMES[sym] ||
        sym;
      const exchange =
        (typeof q.exchDisp === "string" && q.exchDisp.trim()) ||
        (typeof q.exchange === "string" && q.exchange.trim()) ||
        "";
      results.push({
        symbol: sym,
        name,
        exchange,
        category: detectCategory(sym),
      });
      if (results.length >= 7) break;
    }

    pruneCacheIfNeeded(tickerQueryCache);
    tickerQueryCache.set(cacheKey, {
      value: results,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
    return results;
  } catch {
    return [];
  }
}

export async function testMarketDataConnection(
  override?: {
    marketDataProvider?: MarketDataProvider;
    marketDataApiKey?: string;
    clearMarketDataApiKey?: boolean;
  },
  filePath?: string
): Promise<MarketDataTestResult> {
  const saved = getResolvedMarketDataSettings(filePath);
  const provider =
    override?.marketDataProvider !== undefined
      ? validateMarketDataProvider(override.marketDataProvider)
      : saved.provider;

  if (provider === "none") {
    return {
      ok: true,
      provider: "none",
      latencyMs: 0,
      sampleNote: "Mode Yahoo Finance gratis aktif tanpa API key tambahan.",
    };
  }

  const providerChanged =
    saved.provider !== "none" && provider !== saved.provider;
  const hasOverrideKey =
    typeof override?.marketDataApiKey === "string" &&
    override.marketDataApiKey.trim().length > 0;

  let apiKey = "";
  if (override?.clearMarketDataApiKey === true) {
    apiKey = "";
  } else if (hasOverrideKey) {
    apiKey = override!.marketDataApiKey!.trim();
  } else if (providerChanged && saved.apiKey) {
    throw new SettingsValidationError(
      "Masukkan API key secara eksplisit saat mengetes provider Data Pasar yang berbeda."
    );
  } else {
    apiKey = saved.apiKey;
  }

  if (!apiKey) {
    return {
      ok: false,
      provider,
      latencyMs: 0,
      error: `API key ${provider.toUpperCase()} belum diisi.`,
    };
  }

  const startedAt = Date.now();
  const headers = {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  try {
    if (provider === "fmp") {
      const res = await fetchWithTimeout(
        `https://financialmodelingprep.com/stable/profile?symbol=AAPL&apikey=${encodeURIComponent(
          apiKey
        )}`,
        EXTERNAL_TEST_TIMEOUT_MS,
        headers
      );
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          provider,
          latencyMs,
          error: `API key FMP ditolak (HTTP ${res.status}). Pastikan key aktif di dashboard FMP.`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          provider,
          latencyMs,
          error: `FMP mengembalikan status HTTP ${res.status}.`,
        };
      }
      externalCooldownUntil.delete(provider);
      const rows = (await res.json().catch(() => [])) as Array<{
        companyName?: string;
        symbol?: string;
      }>;
      const first = Array.isArray(rows) ? rows[0] : undefined;
      return {
        ok: true,
        provider,
        latencyMs,
        sampleNote: first?.companyName
          ? `Terhubung ke FMP (sample: ${first.companyName} · cache hemat kuota 30 mnt aktif)`
          : "Terhubung ke FMP (cache hemat kuota 30 mnt aktif)",
      };
    }

    const res = await fetchWithTimeout(
      `https://finnhub.io/api/v1/stock/profile2?symbol=AAPL&token=${encodeURIComponent(
        apiKey
      )}`,
      EXTERNAL_TEST_TIMEOUT_MS,
      headers
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        provider,
        latencyMs,
        error: `API key Finnhub ditolak (HTTP ${res.status}).`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        provider,
        latencyMs,
        error: `Finnhub mengembalikan status HTTP ${res.status}.`,
      };
    }
    externalCooldownUntil.delete(provider);
    const obj = (await res.json().catch(() => ({}))) as { name?: string };
    return {
      ok: true,
      provider,
      latencyMs,
      sampleNote: obj.name
        ? `Terhubung ke Finnhub (sample: ${obj.name})`
        : "Terhubung ke Finnhub",
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const isAbort = isTimeoutError(err);
    const errCode =
      err instanceof Error &&
      typeof (err as { cause?: { code?: unknown } }).cause?.code === "string"
        ? (err as { cause: { code: string } }).cause.code
        : "";
    const timeoutSec = Math.round(EXTERNAL_TEST_TIMEOUT_MS / 1000);
    return {
      ok: false,
      provider,
      latencyMs,
      error: isAbort
        ? `Timeout menghubungi ${provider.toUpperCase()} (> ${timeoutSec} detik). Kemungkinan koneksi ke server ${provider.toUpperCase()} sedang lambat atau terblokir jaringan/ISP — tenang, seluruh fitur LiTrade tetap berjalan otomatis memakai Yahoo Finance gratis.`
        : `Gagal terhubung ke ${provider.toUpperCase()}${errCode ? ` (${errCode})` : ""} — seluruh fitur LiTrade tetap berjalan otomatis memakai Yahoo Finance gratis.`,
    };
  }
}

export async function fetchBenchmarkCandles(
  category: AssetCategory,
  symbol: string,
  range = "1y"
): Promise<{ benchmarkSymbol: string; candles: Candle[] | null }> {
  const benchmarkSymbol = getBenchmarkSymbol(category, symbol);
  try {
    const res = await fetchOhlcv(benchmarkSymbol, range);
    return { benchmarkSymbol, candles: res.candles };
  } catch {
    return { benchmarkSymbol, candles: null };
  }
}

export async function fetchUsdIdrRate(): Promise<{
  rate: number;
  isFallback: boolean;
}> {
  const now = Date.now();
  if (usdIdrCache && usdIdrCache.expiresAt > now) {
    return usdIdrCache.value;
  }

  try {
    const { candles } = await fetchOhlcv("USDIDR=X", "5d");
    const latest = candles[candles.length - 1]?.close;
    if (
      typeof latest === "number" &&
      Number.isFinite(latest) &&
      latest > 5_000 &&
      latest < 50_000
    ) {
      const value = { rate: Math.round(latest), isFallback: false };
      usdIdrCache = { value, expiresAt: now + CACHE_TTL_MS };
      return value;
    }
  } catch {
    // Fall back safely below
  }

  const fallback = { rate: FALLBACK_USD_IDR, isFallback: true };
  usdIdrCache = { value: fallback, expiresAt: now + CACHE_TTL_MS };
  return fallback;
}

export async function fetchBtcFundingRate(): Promise<number | null> {
  const now = Date.now();
  if (fundingRateCache && fundingRateCache.expiresAt > now) {
    return fundingRateCache.value;
  }

  try {
    const res = await fetchWithTimeout(
      "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
      BINANCE_TIMEOUT_MS,
      {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      }
    );
    if (!res.ok) {
      fundingRateCache = { value: null, expiresAt: now + CACHE_TTL_MS };
      return null;
    }
    const json = (await res.json()) as { lastFundingRate?: string | number };
    const parsed = Number(json.lastFundingRate);
    const value = Number.isFinite(parsed) ? parsed : null;
    fundingRateCache = { value, expiresAt: now + CACHE_TTL_MS };
    return value;
  } catch {
    fundingRateCache = { value: null, expiresAt: now + CACHE_TTL_MS };
    return null;
  }
}
