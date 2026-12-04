import crypto from "node:crypto";
import http from "node:http";
import { parseDexConfigPatch } from "../lib/dex/configOps";
import type { DexMode, DexSseMessage } from "../lib/dex/types";
import { WORKER_TOKEN_HEADER } from "../lib/dex/workerClient";
import type { DexBotEngine } from "./engine";

/**
 * Loopback-only, token-authenticated HTTP + SSE bridge between Next.js
 * (/api/dex/*) and the DEX worker engine. Bound to 127.0.0.1 by index.ts.
 */

export interface DexWorkerServerOptions {
  engine: DexBotEngine;
  token: string;
  heartbeatMs?: number;
  maxBodyBytes?: number;
  startedAt?: string;
}

type ActionResult = { ok: boolean; error?: string } & Record<string, unknown>;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ROUTE_METHODS: Record<string, "GET" | "POST"> = {
  "/health": "GET",
  "/snapshot": "GET",
  "/stream": "GET",
  "/control": "POST",
  "/learning": "POST",
};
const INTERNAL_ERROR = "Kesalahan internal DEX Worker.";
const MAX_ID_LENGTH = 128;
/** Drop SSE clients that stop reading instead of buffering without bound. */
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function tokenMatches(expected: Buffer, provided: unknown): boolean {
  if (typeof provided !== "string") return false;
  const given = Buffer.from(provided, "utf8");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function hostIsLoopback(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${hostHeader}`).hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown>> {
  const mediaType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new HttpError(415, "Header Content-Type harus application/json.");
  }
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "Payload terlalu besar.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) {
      throw new HttpError(413, "Payload terlalu besar.");
    }
    chunks.push(buf);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body permintaan harus berupa JSON yang valid.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Format permintaan harus berupa objek JSON.");
  }
  return parsed as Record<string, unknown>;
}

function requireId(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim() || value.length > MAX_ID_LENGTH) {
    throw new HttpError(400, `Parameter "${key}" wajib berupa teks (maks. ${MAX_ID_LENGTH} karakter).`);
  }
  return value.trim();
}

function requireBoolean(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];
  if (typeof value !== "boolean") {
    throw new HttpError(400, `Parameter "${key}" wajib bernilai true/false.`);
  }
  return value;
}

function optionalMode(body: Record<string, unknown>): DexMode | undefined {
  const mode = body.mode;
  if (mode === undefined) return undefined;
  if (mode !== "paper" && mode !== "live") {
    throw new HttpError(400, 'Parameter "mode" harus "paper" atau "live".');
  }
  return mode;
}

async function runControl(
  engine: DexBotEngine,
  body: Record<string, unknown>
): Promise<ActionResult> {
  switch (body.action) {
    case "start":
      engine.startScanner();
      return { ok: true };
    case "stop":
      engine.stopScanner();
      return { ok: true };
    case "set_mode": {
      const mode = optionalMode(body);
      if (!mode) {
        throw new HttpError(400, 'Parameter "mode" wajib diisi ("paper" atau "live").');
      }
      if (mode === "live" && body.acknowledgeRisk !== true) {
        throw new HttpError(400, "Konfirmasi risiko (acknowledgeRisk) wajib untuk beralih ke mode LIVE — uang asli.");
      }
      return { ...engine.setMode(mode) };
    }
    case "set_live_auto_buy": {
      const enabled = requireBoolean(body, "enabled");
      if (enabled && body.acknowledgeRisk !== true) {
        throw new HttpError(400, "Konfirmasi risiko (acknowledgeRisk) wajib untuk mengaktifkan Live Full-Auto.");
      }
      return { ...engine.setLiveAutoBuy(enabled) };
    }
    case "update_config": {
      const parsed = parseDexConfigPatch(body.patch);
      if (!parsed.ok) throw new HttpError(400, parsed.error);
      return { ...engine.updateConfig(parsed.patch) };
    }
    case "apply_preset": {
      const presetId = body.presetId;
      if (presetId !== "conservative" && presetId !== "balanced" && presetId !== "aggressive") {
        throw new HttpError(400, 'Parameter "presetId" harus "conservative", "balanced", atau "aggressive".');
      }
      return { ...engine.applyPreset(presetId) };
    }
    case "reset_kill_switch":
      return { ...engine.resetKillSwitch(optionalMode(body)) };
    case "reset_paper_wallet": {
      const balance = body.initialBalanceSol;
      if (balance !== undefined && (typeof balance !== "number" || !Number.isFinite(balance))) {
        throw new HttpError(400, 'Parameter "initialBalanceSol" harus berupa angka.');
      }
      return { ...engine.resetPaperWallet(balance as number | undefined) };
    }
    case "approve_buy":
      return { ...(await engine.approvePendingBuy(requireId(body, "approvalId"))) };
    case "reject_buy":
      return { ...engine.rejectPendingBuy(requireId(body, "approvalId")) };
    case "panic_sell":
      return { ...(await engine.panicSellPosition(requireId(body, "positionId"))) };
    case "retry_sell":
      return { ...(await engine.retryFailedSell(requireId(body, "positionId"))) };
    case "write_off_rug":
      return { ...engine.writeOffRugPosition(requireId(body, "positionId")) };
    case "reclaim_rent":
      return { ...(await engine.reclaimEmptyAtas()) };
    default:
      throw new HttpError(400, "Aksi kontrol DEX tidak dikenal.");
  }
}

async function runLearning(
  engine: DexBotEngine,
  body: Record<string, unknown>
): Promise<ActionResult> {
  switch (body.action) {
    case "run_analysis": {
      const modeFilter = body.modeFilter ?? "all";
      if (modeFilter !== "paper" && modeFilter !== "live" && modeFilter !== "all") {
        throw new HttpError(400, 'Parameter "modeFilter" harus "paper", "live", atau "all".');
      }
      return { ...(await engine.runLearningAnalysis(modeFilter)) };
    }
    case "apply_proposal":
      return { ...engine.applyLearningProposal(requireId(body, "proposalId")) };
    case "dismiss_proposal":
      return { ...engine.dismissLearningProposal(requireId(body, "proposalId")) };
    case "rollback_version":
      return { ...engine.rollbackFilterVersion(requireId(body, "versionId")) };
    case "toggle_lesson": {
      const lessonId = requireId(body, "lessonId");
      return { ...engine.toggleLesson(lessonId, requireBoolean(body, "enabled")) };
    }
    case "delete_lesson":
      return { ...engine.deleteLesson(requireId(body, "lessonId")) };
    default:
      throw new HttpError(400, "Aksi AI Self-Learning tidak dikenal.");
  }
}

function openSseStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  engine: DexBotEngine,
  heartbeatMs: number
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  let closed = false;
  const write = (msg: DexSseMessage) => {
    if (closed || res.writableEnded) return;
    if (res.writableLength > MAX_SSE_BUFFER_BYTES) {
      res.destroy();
      return;
    }
    res.write(`data: ${JSON.stringify(msg)}\n\n`);
  };

  write({ type: "snapshot", payload: engine.getSnapshot(), timestamp: new Date().toISOString() });
  const unsubscribe = engine.subscribeSse(write);
  const timer = setInterval(() => {
    write({
      type: "heartbeat",
      payload: {
        scannerRunning: engine.isScannerRunning(),
        positionMonitorActive: engine.isPositionMonitorActive(),
      },
      timestamp: new Date().toISOString(),
    });
  }, heartbeatMs);
  timer.unref?.();

  const cleanup = () => {
    closed = true;
    clearInterval(timer);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

export function createDexWorkerServer(options: DexWorkerServerOptions): http.Server {
  const expectedToken = Buffer.from(options.token, "utf8");
  if (expectedToken.length < 32) {
    throw new Error("Token IPC DEX Worker terlalu pendek.");
  }
  const { engine } = options;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  const startedAt = options.startedAt ?? new Date().toISOString();

  const sendResult = (res: http.ServerResponse, result: ActionResult) => {
    const snapshot = engine.getSnapshot();
    if (result.ok) {
      sendJson(res, 200, { ...result, ok: true, snapshot });
    } else {
      sendJson(res, 409, {
        ...result,
        ok: false,
        error: result.error || "Aksi DEX Worker gagal.",
        snapshot,
      });
    }
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (!hostIsLoopback(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "Host tidak diizinkan." });
      return;
    }
    if (!tokenMatches(expectedToken, req.headers[WORKER_TOKEN_HEADER])) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const allowed = ROUTE_METHODS[pathname];
    if (!allowed) {
      sendJson(res, 404, { ok: false, error: "Endpoint DEX Worker tidak ditemukan." });
      return;
    }
    if (req.method !== allowed) {
      sendJson(res, 405, { ok: false, error: "Metode HTTP tidak diizinkan." }, { Allow: allowed });
      return;
    }

    try {
      switch (pathname) {
        case "/health":
          sendJson(res, 200, {
            ok: true,
            pid: process.pid,
            startedAt,
            scannerRunning: engine.isScannerRunning(),
            positionMonitorActive: engine.isPositionMonitorActive(),
          });
          return;
        case "/snapshot":
          sendJson(res, 200, engine.getSnapshot());
          return;
        case "/stream":
          openSseStream(req, res, engine, heartbeatMs);
          return;
        case "/control":
          sendResult(res, await runControl(engine, await readJsonBody(req, maxBodyBytes)));
          return;
        case "/learning":
          sendResult(res, await runLearning(engine, await readJsonBody(req, maxBodyBytes)));
          return;
      }
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(
          res,
          err.status,
          { ok: false, error: err.message },
          err.status === 413 ? { Connection: "close" } : {}
        );
        return;
      }
      console.error(
        `[dex-worker] ${req.method} ${pathname} gagal: ${err instanceof Error ? err.message : String(err)}`
      );
      sendJson(res, 500, { ok: false, error: INTERNAL_ERROR });
    }
  };

  return http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: INTERNAL_ERROR });
      } else {
        res.destroy();
      }
    });
  });
}
