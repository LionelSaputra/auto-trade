import type http from "node:http";
import {
  acquireWorkerLock,
  getDefaultWorkerLockPath,
  resolveConfiguredWorkerPort,
  type WorkerLockHandle,
} from "../lib/dex/workerClient";
import { DexBotEngine } from "./engine";
import { createDexWorkerServer } from "./ipcServer";

/**
 * DEX worker entry point (`npm run dex:worker`, or spawned by scripts/run-with-dex.mjs).
 * Runs main() on import — tests must import engine.ts / ipcServer.ts instead.
 */

const FORCE_EXIT_MS = 10_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const port = resolveConfiguredWorkerPort();

  let lock: WorkerLockHandle;
  try {
    lock = acquireWorkerLock(getDefaultWorkerLockPath(), port, {
      token: process.env.LITRADE_WORKER_TOKEN,
    });
  } catch (err) {
    console.error(`[dex-worker] ${errorMessage(err)}`);
    process.exitCode = 1;
    return;
  }
  process.on("exit", () => lock.release());

  let engine: DexBotEngine | null = null;
  let server: http.Server | null = null;
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[dex-worker] Mematikan worker (${reason})...`);
    const forceTimer = setTimeout(() => {
      console.error("[dex-worker] Shutdown melewati batas waktu, keluar paksa.");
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
    } catch (err) {
      console.error(`[dex-worker] Gagal mematikan engine dengan bersih: ${errorMessage(err)}`);
    } finally {
      lock.release();
      clearTimeout(forceTimer);
      process.exit(exitCode);
    }
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.on(signal, () => void shutdown(signal, 0));
  }
  // Graceful stop requested by scripts/run-with-dex.mjs over the IPC channel
  // (on Windows child.kill() would be an abrupt TerminateProcess).
  process.on("message", (msg: unknown) => {
    if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "shutdown") {
      void shutdown("permintaan launcher", 0);
    }
  });
  // Launcher died without asking (window closed / killed): do not linger as an orphan.
  if (process.send) {
    process.on("disconnect", () => void shutdown("launcher terputus", 0));
  }
  process.on("uncaughtException", (err) => {
    console.error(`[dex-worker] Error tak tertangani: ${errorMessage(err)}`);
    void shutdown("uncaughtException", 1);
  });
  // Keep protecting open positions: a stray rejected promise is logged, not fatal.
  process.on("unhandledRejection", (reason) => {
    console.error(`[dex-worker] Promise ditolak tanpa handler: ${errorMessage(reason)}`);
  });

  engine = new DexBotEngine();
  try {
    await engine.boot();
  } catch (err) {
    console.error(`[dex-worker] Boot engine gagal: ${errorMessage(err)}`);
    await shutdown("boot gagal", 1);
    return;
  }

  server = createDexWorkerServer({ engine, token: lock.token });
  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(
      err.code === "EADDRINUSE"
        ? `[dex-worker] Port ${port} sudah dipakai proses lain. Ubah LITRADE_DEX_WORKER_PORT di .env.local.`
        : `[dex-worker] Server IPC gagal: ${errorMessage(err)}`
    );
    void shutdown("server IPC gagal", 1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(
      `[dex-worker] ONLINE di http://127.0.0.1:${port} (PID ${process.pid}) · Scanner: STOPPED · PositionMonitor: AKTIF`
    );
  });
}

void main();
