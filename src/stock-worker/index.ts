import type http from "node:http";
import { StockDatabase } from "../lib/stockBot/db";
import {
  acquireStockWorkerLock,
  resolveConfiguredStockWorkerPort,
  type WorkerLockHandle,
} from "../lib/stockBot/workerClient";
import { StockAutoTestEngine } from "./engine";
import { createStockWorkerServer } from "./ipcServer";

const FORCE_EXIT_MS = 10_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const port = resolveConfiguredStockWorkerPort(process.env);
  const envToken = process.env.LITRADE_STOCK_WORKER_TOKEN?.trim();

  let lock: WorkerLockHandle;
  try {
    lock = acquireStockWorkerLock(undefined, port, {
      token: envToken || undefined,
    });
  } catch (err) {
    console.error(`[stock-worker] ${errorMessage(err)}`);
    process.exitCode = 1;
    return;
  }
  process.on("exit", () => lock.release());

  let db: StockDatabase | null = null;
  let engine: StockAutoTestEngine | null = null;
  let server: http.Server | null = null;
  let shuttingDown = false;

  const cleanup = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[stock-worker] Mematikan worker (${reason})...`);
    const forceTimer = setTimeout(() => {
      console.error(
        "[stock-worker] Shutdown melewati batas waktu, keluar paksa."
      );
      lock.release();
      process.exit(exitCode || 1);
    }, FORCE_EXIT_MS);
    forceTimer.unref();

    try {
      if (server) {
        server.close();
        server.closeAllConnections();
      }
      if (engine) {
        await engine.shutdown();
      }
      if (db) {
        db.close();
      }
    } catch (err) {
      console.error(
        `[stock-worker] Gagal mematikan engine dengan bersih: ${errorMessage(err)}`
      );
    } finally {
      lock.release();
      clearTimeout(forceTimer);
      process.exit(exitCode);
    }
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.on(signal, () => void cleanup(signal, 0));
  }
  process.on("message", (msg: unknown) => {
    if (
      msg &&
      typeof msg === "object" &&
      (msg as { type?: unknown }).type === "shutdown"
    ) {
      void cleanup("IPC shutdown", 0);
    }
  });
  if (process.send) {
    process.on("disconnect", () => void cleanup("IPC disconnect", 0));
  }
  process.on("uncaughtException", (err) => {
    console.error(`[stock-worker] Error tak tertangani: ${errorMessage(err)}`);
    void cleanup("uncaughtException", 1);
  });
  // Keep monitoring open positions: log stray rejected promises without crashing.
  process.on("unhandledRejection", (reason) => {
    console.error(
      `[stock-worker] Promise ditolak tanpa handler: ${errorMessage(reason)}`
    );
  });

  try {
    db = new StockDatabase();
    engine = new StockAutoTestEngine(db);
    server = createStockWorkerServer({ engine, token: lock.token });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(port, "127.0.0.1", () => {
        server!.off("error", reject);
        resolve();
      });
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      console.error(`[stock-worker] Server IPC error: ${errorMessage(err)}`);
      void cleanup("server IPC error", 1);
    });

    engine.start();
    console.log(
      `[stock-worker] Siap di http://127.0.0.1:${port} (PID ${process.pid}, DB ${db.dbPath})`
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    console.error(
      code === "EADDRINUSE"
        ? `[stock-worker] Port ${port} sudah dipakai proses lain. Ubah LITRADE_STOCK_WORKER_PORT di .env.local.`
        : `[stock-worker] Gagal startup: ${errorMessage(err)}`
    );
    await cleanup("startup gagal", 1);
  }
}

void main();
