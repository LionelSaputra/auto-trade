function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return new Error(signal.reason);
  }
  const err = new Error("Rate limiter acquire aborted");
  err.name = "AbortError";
  return err;
}

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Rolling-window token bucket rate limiter with FIFO waiter queue and AbortSignal support.
 * Allows immediate bursts up to `maxPerWindow` and guarantees no more than `maxPerWindow`
 * acquisitions within any rolling `windowMs` interval.
 */
export class TokenBucketRateLimiter {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private timestamps: number[] = [];
  private waiters: Waiter[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(maxPerWindow: number, windowMs: number) {
    if (!Number.isFinite(maxPerWindow) || Math.floor(maxPerWindow) < 1) {
      throw new RangeError("maxPerWindow must be a finite integer >= 1");
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError("windowMs must be a finite number > 0");
    }
    this.maxPerWindow = Math.floor(maxPerWindow);
    this.windowMs = windowMs;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private drain(): void {
    this.clearTimer();

    while (this.waiters.length > 0) {
      const now = Date.now();
      this.prune(now);

      if (this.timestamps.length < this.maxPerWindow) {
        const waiter = this.waiters.shift()!;
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        if (waiter.signal?.aborted) {
          waiter.reject(createAbortError(waiter.signal));
          continue;
        }
        this.timestamps.push(now);
        waiter.resolve();
      } else {
        const oldest = this.timestamps[0];
        const waitMs = Math.max(1, oldest + this.windowMs - now);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.drain();
        }, waitMs);
        break;
      }
    }
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    if (this.waiters.length === 0) {
      const now = Date.now();
      this.prune(now);
      if (this.timestamps.length < this.maxPerWindow) {
        this.timestamps.push(now);
        return Promise.resolve();
      }
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
          }
          if (this.waiters.length === 0) {
            this.clearTimer();
          }
          reject(createAbortError(signal));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.waiters.push(waiter);
      if (this.timer === null) {
        this.drain();
      }
    });
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Bounded in-memory TTL cache that expires entries after `ttlMs` and evicts the oldest
 * inserted entries when capacity exceeds `maxEntries`.
 */
export class TtlCache<T> {
  private readonly maxEntries: number;
  private readonly store = new Map<string, CacheEntry<T>>();

  constructor(maxEntries: number) {
    if (!Number.isFinite(maxEntries) || Math.floor(maxEntries) < 1) {
      throw new RangeError("maxEntries must be a finite integer >= 1");
    }
    this.maxEntries = Math.floor(maxEntries);
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) {
        this.store.delete(key);
      }
    }
  }

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, val: T, ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.store.delete(key);
      return;
    }

    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.pruneExpired(now);
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value: val,
      expiresAt: now + ttlMs,
    });
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}
