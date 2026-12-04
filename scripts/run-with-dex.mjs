// `npm run dev:dex` / `npm run start:dex`: runs Next.js and the DEX worker together.
// Both children share one random IPC token. Stopping sends the worker a graceful
// IPC shutdown (on Windows child.kill() is an abrupt TerminateProcess).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "start") {
  console.error("Pemakaian: node scripts/run-with-dex.mjs <dev|start>");
  process.exit(1);
}

const FORCE_KILL_MS = 10_000;
const isWindows = process.platform === "win32";
const env = {
  ...process.env,
  LITRADE_WORKER_TOKEN: crypto.randomBytes(32).toString("hex"),
};

const worker = spawn(
  process.execPath,
  [
    "--use-system-ca",
    "--env-file-if-exists=.env.local",
    "./node_modules/tsx/dist/cli.mjs",
    "src/dex-worker/index.ts",
  ],
  { env, stdio: ["ignore", "inherit", "inherit", "ipc"] }
);
// Loopback only: the DEX API routes can move real funds in Live mode.
const next = spawn(
  process.execPath,
  ["--use-system-ca", "./node_modules/next/dist/bin/next", mode, "-H", "127.0.0.1"],
  { env, stdio: "inherit" }
);

let stopping = false;
let exitCode = 0;
const isRunning = (child) => child.exitCode === null && child.signalCode === null;

function forceKill(child) {
  if (!isRunning(child) || !child.pid) return;
  if (isWindows) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGKILL");
  }
}

function stopAll(code, signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  exitCode = code;
  if (isRunning(worker) && worker.connected) {
    worker.send({ type: "shutdown" });
  }
  // On Windows a console Ctrl+C / Ctrl+Break already reaches Next directly.
  if (!isWindows && isRunning(next)) {
    next.kill(signal);
  }
  setTimeout(() => {
    forceKill(worker);
    forceKill(next);
  }, FORCE_KILL_MS).unref();
}

function exitWhenBothStopped() {
  if (!isRunning(worker) && !isRunning(next)) {
    process.exit(exitCode);
  }
}

worker.on("exit", (code, signal) => {
  if (!stopping) {
    console.warn(
      `[dex] DEX Worker berhenti (${signal ?? `kode ${code}`}). Next.js tetap berjalan; jalankan ulang dengan \`npm run dex:worker\` di terminal lain.`
    );
  }
  exitWhenBothStopped();
});

next.on("exit", (code) => {
  stopAll(code ?? 1);
  exitWhenBothStopped();
});

for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
  process.on(signal, () => stopAll(0, signal));
}

console.log(`[dex] Menjalankan Next.js (${mode}) di 127.0.0.1 + DEX Worker...`);
