import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_DEX_WORKER_PORT = 3099;
export const WORKER_TOKEN_HEADER = "x-litrade-worker-token";
const DEFAULT_WORKER_REQUEST_TIMEOUT_MS = 15_000;

export interface WorkerLockInfo {
  pid: number;
  port: number;
  token: string;
  startedAt?: string;
}

export type WorkerCallResult<T> =
  | { online: true; status: number; data: T }
  | { online: false; error: string };

export type WorkerStreamRequestResult =
  | { online: true; url: string; headers: Record<string, string> }
  | { online: false; error: string };

export function getDefaultWorkerLockPath(lockPath?: string): string {
  const trimmed = lockPath?.trim();
  return trimmed && trimmed.length > 0
    ? trimmed
    : path.join(process.cwd(), ".litrade.dex-worker.lock");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export function resolveConfiguredWorkerPort(
  env: Partial<NodeJS.ProcessEnv> = process.env
): number {
  const raw = env.LITRADE_DEX_WORKER_PORT?.trim();
  if (!raw) {
    return DEFAULT_DEX_WORKER_PORT;
  }
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return DEFAULT_DEX_WORKER_PORT;
}

/**
 * Reads `.litrade.dex-worker.lock` if present and valid.
 * Returns `null` when missing, malformed, or referencing a dead PID.
 */
export function readWorkerLock(lockPath?: string): WorkerLockInfo | null {
  const target = getDefaultWorkerLockPath(lockPath);
  if (!fs.existsSync(target)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(target, "utf8");
    const parsed = JSON.parse(raw) as Partial<WorkerLockInfo> | null;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const pid = parsed.pid;
    const port = parsed.port;
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port <= 0 ||
      port > 65535 ||
      token.length === 0
    ) {
      return null;
    }
    if (!isPidAlive(pid)) {
      return null;
    }
    return {
      pid,
      port,
      token,
      ...(typeof parsed.startedAt === "string"
        ? { startedAt: parsed.startedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

const WORKER_TOKEN_RE = /^[0-9a-f]{32,128}$/i;
/** A malformed lock younger than this may be a worker still writing it. */
const FRESH_LOCK_GRACE_MS = 5_000;

export interface WorkerLockHandle {
  token: string;
  lockPath: string;
  release: () => void;
}

function readLockPidForAcquire(target: string): number | "fresh" | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as {
      pid?: unknown;
    } | null;
    const pid = parsed?.pid;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      return pid;
    }
  } catch {
    // fall through to the freshness check below
  }
  try {
    return Date.now() - fs.statSync(target).mtimeMs < FRESH_LOCK_GRACE_MS
      ? "fresh"
      : null;
  } catch {
    return null;
  }
}

/**
 * Single-instance guard: atomically creates `.litrade.dex-worker.lock` (0600)
 * containing `{ pid, port, token, startedAt }`. A lock whose PID is dead is
 * treated as stale and replaced; a live PID (including this process) throws.
 * shortcut: Windows may reuse a dead worker's PID — the error tells the user to
 * delete the lockfile manually; upgrade to a process-name check if that bites.
 */
export function acquireWorkerLock(
  lockPath: string,
  port: number,
  options?: { token?: string; pid?: number }
): WorkerLockHandle {
  const target = getDefaultWorkerLockPath(lockPath);
  const suppliedToken = options?.token?.trim() ?? "";
  const token = WORKER_TOKEN_RE.test(suppliedToken)
    ? suppliedToken.toLowerCase()
    : crypto.randomBytes(32).toString("hex");
  const pid = options?.pid ?? process.pid;
  const payload = JSON.stringify({
    pid,
    port,
    token,
    startedAt: new Date().toISOString(),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd: number;
    try {
      fd = fs.openSync(target, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      const existing = readLockPidForAcquire(target);
      if (existing === "fresh") {
        throw new Error(
          "Worker DEX lain sedang dimulai. Tunggu beberapa detik lalu coba lagi."
        );
      }
      if (existing !== null && isPidAlive(existing)) {
        throw new Error(
          `Worker DEX sudah berjalan (PID ${existing}). Jika Anda yakin tidak ada worker yang berjalan, hapus file .litrade.dex-worker.lock lalu coba lagi.`
        );
      }
      try {
        fs.unlinkSync(target);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
          throw unlinkErr;
        }
      }
      continue;
    }

    try {
      fs.writeSync(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // Best effort (no-op on most Windows filesystems)
    }

    let released = false;
    return {
      token,
      lockPath: target,
      release: () => {
        if (released) return;
        released = true;
        try {
          const current = JSON.parse(fs.readFileSync(target, "utf8")) as {
            token?: unknown;
          } | null;
          if (current?.token === token) {
            fs.unlinkSync(target);
          }
        } catch {
          // Already removed or replaced by another instance
        }
      },
    };
  }

  throw new Error(
    "Gagal membuat lockfile Worker DEX karena berubah saat startup. Coba lagi."
  );
}

function resolveWorkerEndpoint(options?: {
  lockPath?: string;
  env?: Partial<NodeJS.ProcessEnv>;
}): { port: number; token: string } | null {
  const lock = readWorkerLock(options?.lockPath);
  if (lock) {
    return { port: lock.port, token: lock.token };
  }
  const env = options?.env ?? process.env;
  const envToken = env.LITRADE_WORKER_TOKEN?.trim() || "";
  if (!envToken) {
    return null;
  }
  return {
    port: resolveConfiguredWorkerPort(env),
    token: envToken,
  };
}

export function getDexWorkerStreamRequest(options?: {
  lockPath?: string;
  env?: Partial<NodeJS.ProcessEnv>;
}): WorkerStreamRequestResult {
  const endpoint = resolveWorkerEndpoint(options);
  if (!endpoint) {
    return {
      online: false,
      error:
        "DEX Worker belum aktif — jalankan `npm run dev:dex` atau `npm run dex:worker`.",
    };
  }
  return {
    online: true,
    url: `http://127.0.0.1:${endpoint.port}/stream`,
    headers: {
      Accept: "text/event-stream",
      [WORKER_TOKEN_HEADER]: endpoint.token,
    },
  };
}

export async function callDexWorker<T>(
  requestPath: string,
  init?: {
    method?: string;
    body?: unknown;
    timeoutMs?: number;
    lockPath?: string;
    env?: Partial<NodeJS.ProcessEnv>;
    fetchImpl?: typeof fetch;
  }
): Promise<WorkerCallResult<T>> {
  const endpoint = resolveWorkerEndpoint({
    lockPath: init?.lockPath,
    env: init?.env,
  });
  if (!endpoint) {
    return {
      online: false,
      error:
        "DEX Worker belum aktif — jalankan `npm run dev:dex` atau `npm run dex:worker`.",
    };
  }

  const normalizedPath = requestPath.startsWith("/")
    ? requestPath
    : `/${requestPath}`;
  const url = `http://127.0.0.1:${endpoint.port}${normalizedPath}`;
  const method = (init?.method ?? "GET").toUpperCase();
  const timeoutMs =
    typeof init?.timeoutMs === "number" &&
    Number.isFinite(init.timeoutMs) &&
    init.timeoutMs > 0
      ? Math.round(init.timeoutMs)
      : DEFAULT_WORKER_REQUEST_TIMEOUT_MS;
  const fetcher = init?.fetchImpl ?? fetch;

  const headers: Record<string, string> = {
    Accept: "application/json",
    [WORKER_TOKEN_HEADER]: endpoint.token,
  };

  let serializedBody: string | undefined;
  if (init?.body !== undefined && method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(init.body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetcher(url, {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      signal: controller.signal,
      cache: "no-store",
    });

    const text = await res.text();
    let data: T;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = { raw: text } as unknown as T;
      }
    } else {
      data = {} as T;
    }

    return {
      online: true,
      status: res.status,
      data,
    };
  } catch (err) {
    const isAbort =
      controller.signal.aborted ||
      (err instanceof Error && err.name === "AbortError");
    return {
      online: false,
      error: isAbort
        ? `Permintaan ke DEX Worker timeout (${timeoutMs}ms).`
        : "DEX Worker tidak dapat dihubungi pada 127.0.0.1.",
    };
  } finally {
    clearTimeout(timer);
  }
}
