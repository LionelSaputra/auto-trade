import type { DexSseMessage } from "@/lib/dex/types";
import { getDexWorkerStreamRequest } from "@/lib/dex/workerClient";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// no-transform keeps Next's compression from buffering the event stream.
const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

function offlineStream(message: string): Response {
  const event: DexSseMessage = {
    type: "worker_offline",
    payload: { message },
    timestamp: new Date().toISOString(),
  };
  // EventSource reconnects `retry` ms after this short response ends.
  return new Response(`retry: 10000\ndata: ${JSON.stringify(event)}\n\n`, {
    headers: SSE_HEADERS,
  });
}

export async function GET(request: Request): Promise<Response> {
  const target = getDexWorkerStreamRequest();
  if (!target.online) {
    return offlineStream(target.error);
  }

  const upstreamAbort = new AbortController();
  request.signal.addEventListener("abort", () => upstreamAbort.abort(), {
    once: true,
  });
  try {
    const upstream = await fetch(target.url, {
      headers: target.headers,
      signal: upstreamAbort.signal,
      cache: "no-store",
    });
    if (!upstream.ok || !upstream.body) {
      upstreamAbort.abort();
      return offlineStream(`DEX Worker menolak stream (HTTP ${upstream.status}).`);
    }
    return new Response(upstream.body, { headers: SSE_HEADERS });
  } catch {
    return offlineStream("DEX Worker tidak dapat dihubungi pada 127.0.0.1.");
  }
}
