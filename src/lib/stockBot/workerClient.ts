import path from "node:path";
import {
  acquireWorkerLock,
  readWorkerLock,
  WORKER_TOKEN_HEADER,
  type WorkerCallResult,
  type WorkerLockHandle,
  type WorkerLockInfo,
} from "../dex/workerClient";

export const DEFAULT_STOCK_WORKER_PORT = 3100;
const DEFAULT_STOCK_WORKER_TIMEOUT_MS = 15_000;

export { WORKER_TOKEN_HEADER, type WorkerCallResult, type WorkerLockHandle, type WorkerLockInfo };

export function getDefaultStockWorkerLockPath(lockPath?: string): string {
  const trimmed = lockPath?.trim();
  return trimmed && trimmed.length > 0
    ? trimmed
    : path.join(process.cwd(), ".litrade.stock-worker.lock");
}

export function resolveConfiguredStockWorkerPort(
  env: Partial<NodeJS.ProcessEnv> = process.env
): number {
  const raw = env.LITRADE_STOCK_WORKER_PORT?.trim();
  if (!raw) {
    return DEFAULT_STOCK_WORKER_PORT;
  }
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return DEFAULT_STOCK_WORKER_PORT;
}

export function readStockWorkerLock(lockPath?: string): WorkerLockInfo | null {
  return readWorkerLock(getDefaultStockWorkerLockPath(lockPath));
}

export function acquireStockWorkerLock(
  lockPath: string | undefined,
  port: number,
  options?: { token?: string; pid?: number }
): WorkerLockHandle {
  return acquireWorkerLock(
    getDefaultStockWorkerLockPath(lockPath),
    port,
    options
  );
}

function resolveStockWorkerEndpoint(options?: {
  lockPath?: string;
  env?: Partial<NodeJS.ProcessEnv>;
}): { port: number; token: string } | null {
  const lock = readStockWorkerLock(options?.lockPath);
  if (lock) {
    return { port: lock.port, token: lock.token };
  }
  const env = options?.env ?? process.env;
  const envToken = env.LITRADE_STOCK_WORKER_TOKEN?.trim() || "";
  if (!envToken) {
    return null;
  }
  return {
    port: resolveConfiguredStockWorkerPort(env),
    token: envToken,
  };
}

export async function callStockWorker<T>(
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
  const endpoint = resolveStockWorkerEndpoint({
    lockPath: init?.lockPath,
    env: init?.env,
  });
  if (!endpoint) {
    return {
      online: false,
      error:
        "Stock Worker belum aktif — jalankan `npm run dev:dex`, `npm run dev:stock`, atau `npm run stock:worker`.",
    };
  }

  const normalizedPath = requestPath.startsWith("/")
    ? requestPath
    : `/${requestPath}`;
  const url = `http://127.0.0.1:${endpoint.port}${normalizedPath}`;
  const timeoutMs =
    typeof init?.timeoutMs === "number" &&
    Number.isFinite(init.timeoutMs) &&
    init.timeoutMs > 0
      ? init.timeoutMs
      : DEFAULT_STOCK_WORKER_TIMEOUT_MS;
  const fetchImpl = init?.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      [WORKER_TOKEN_HEADER]: endpoint.token,
    };
    let bodyStr: string | undefined;
    if (init?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(init.body);
    }

    const res = await fetchImpl(url, {
      method: init?.method ?? (bodyStr !== undefined ? "POST" : "GET"),
      headers,
      body: bodyStr,
      cache: "no-store",
      signal: controller.signal,
    });

    const text = await res.text();
    let data: unknown = null;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    return {
      online: true,
      status: res.status,
      data: data as T,
    };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === "AbortError"
          ? `Timeout menghubungi Stock Worker (${timeoutMs}ms).`
          : err.message
        : "Gagal menghubungi Stock Worker.";
    return { online: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}
