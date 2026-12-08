import crypto from "node:crypto";
import http from "node:http";
import { WORKER_TOKEN_HEADER } from "../lib/stockBot/workerClient";
import type { StockBotControlRequest } from "../lib/stockBot/types";
import type { StockAutoTestEngine } from "./engine";

const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isValidLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  const bare = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : host.split(":")[0];
  return LOOPBACK_HOSTS.has(bare);
}

function isAuthorized(
  req: http.IncomingMessage,
  expectedToken: string
): boolean {
  const raw = req.headers[WORKER_TOKEN_HEADER];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(
  req: http.IncomingMessage
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        resolve({ ok: false, status: 413, error: "Payload terlalu besar." });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({ ok: true, data: {} });
        return;
      }
      try {
        resolve({ ok: true, data: JSON.parse(raw) });
      } catch {
        resolve({ ok: false, status: 400, error: "JSON tidak valid." });
      }
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, error: "Gagal membaca body request." });
    });
  });
}

export function createStockWorkerServer(options: {
  engine: StockAutoTestEngine;
  token: string;
}): http.Server {
  const { engine, token } = options;

  return http.createServer(async (req, res) => {
    try {
      if (!isValidLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { error: "Host header tidak diizinkan." });
        return;
      }

      if (!isAuthorized(req, token)) {
        sendJson(res, 401, { error: "Unauthorized worker token." });
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          uptimeSec: Math.floor(process.uptime()),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/snapshot") {
        sendJson(res, 200, engine.getSnapshot());
        return;
      }

      if (method === "POST" && url.pathname === "/control") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error });
          return;
        }
        const body = (parsed.data ?? {}) as Partial<StockBotControlRequest>;
        const action = body.action;

        if (action === "start") {
          const result = await engine.startRun(body.config);
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }
        if (action === "stop") {
          const result = await engine.stopRun();
          sendJson(res, 200, result);
          return;
        }
        if (action === "scan_now") {
          const result = await engine.scanNow();
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }
        if (action === "close_all") {
          const result = await engine.closeAllPositions();
          sendJson(res, 200, result);
          return;
        }
        if (action === "close_position") {
          if (
            typeof body.positionId !== "string" ||
            body.positionId.trim().length === 0
          ) {
            sendJson(res, 400, { error: "positionId wajib diisi." });
            return;
          }
          const result = await engine.closeSinglePosition(
            body.positionId.trim()
          );
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }
        if (action === "update_config") {
          const result = await engine.updateConfig(body.config);
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }
        if (action === "reset") {
          const result = await engine.resetRun();
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 400, {
          error: `Aksi tidak dikenal: ${String(action ?? "")}`,
        });
        return;
      }

      sendJson(res, 404, { error: "Endpoint tidak ditemukan." });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal worker error.";
      sendJson(res, 500, { error: msg });
    }
  });
}
