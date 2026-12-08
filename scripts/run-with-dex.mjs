// `npm run dev:dex` / `npm run start:dex`: runs Next.js + DEX worker + Stock IDX worker.
// Pass `--stock-only` (`npm run dev:stock` / `npm run start:stock`) to run Next.js + Stock IDX worker only.
// Each worker gets its own random IPC token. Stopping sends each worker a graceful
// IPC shutdown (on Windows child.kill() is an abrupt TerminateProcess).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";

const mode = process.argv[2];
const stockOnly = process.argv.slice(3).includes("--stock-only");
if (mode !== "dev" && mode !== "start") {
  console.error(
    "Pemakaian: node scripts/run-with-dex.mjs <dev|start> [--stock-only]"
  );
  process.exit(1);
}

const FORCE_KILL_MS = 10_000;
const isWindows = process.platform === "win32";
const env = {
  ...process.env,
  LITRADE_WORKER_TOKEN: crypto.randomBytes(32).toString("hex"),
  LITRADE_STOCK_WORKER_TOKEN: crypto.randomBytes(32).toString("hex"),
};

function spawnWorker(entryPath) {
  return spawn(
    process.execPath,
    [
      "--use-system-ca",
      "--env-file-if-exists=.env.local",
      "./node_modules/tsx/dist/cli.mjs",
      entryPath,
    ],
    { env, stdio: ["ignore", "inherit", "inherit", "ipc"] }
  );
}

const workers = [];
if (!stockOnly) {
  workers.push({
    label: "DEX Worker",
    restartHint: "npm run dex:worker",
    child: spawnWorker("src/dex-worker/index.ts"),
  });
}
workers.push({
  label: "Stock IDX Worker",
  restartHint: "npm run stock:worker",
  child: spawnWorker("src/stock-worker/index.ts"),
});

// Loopback only: local worker routes stay bound to 127.0.0.1.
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
  for (const w of workers) {
    if (isRunning(w.child) && w.child.connected) {
      w.child.send({ type: "shutdown" });
    }
  }
  // On Windows a console Ctrl+C / Ctrl+Break already reaches Next directly.
  if (!isWindows && isRunning(next)) {
    next.kill(signal);
  }
  setTimeout(() => {
    for (const w of workers) {
      forceKill(w.child);
    }
    forceKill(next);
  }, FORCE_KILL_MS).unref();
}

function exitWhenAllStopped() {
  if (!isRunning(next) && workers.every((w) => !isRunning(w.child))) {
    process.exit(exitCode);
  }
}

for (const w of workers) {
  w.child.on("exit", (code, signal) => {
    if (!stopping) {
      console.warn(
        `[runner] ${w.label} berhenti (${signal ?? `kode ${code}`}). Next.js tetap berjalan; jalankan ulang dengan \`${w.restartHint}\` di terminal lain.`
      );
    }
    exitWhenAllStopped();
  });
}

next.on("exit", (code) => {
  stopAll(code ?? 1);
  exitWhenAllStopped();
});

for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
  process.on(signal, () => stopAll(0, signal));
}

const workerNames = workers.map((w) => w.label).join(" + ");
console.log(
  `[runner] Menjalankan Next.js (${mode}) di 127.0.0.1 + ${workerNames}...`
);
