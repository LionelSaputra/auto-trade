const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const CROSS_ORIGIN_ERROR =
  "Permintaan lintas-origin ditolak demi keamanan API key lokal.";
const INVALID_CONTENT_TYPE_ERROR =
  "Header Content-Type harus application/json.";

function normalizePort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

function isSameOrEquivalentLocalHost(
  originUrl: URL,
  requestHost: string,
  requestProtocol: string
): boolean {
  if (!requestHost) return false;
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return false;
  }

  const originHost = originUrl.host.toLowerCase();
  const normalizedRequestHost = requestHost.trim().toLowerCase();

  let parsedRequestUrl: URL;
  try {
    parsedRequestUrl = new URL(`${originUrl.protocol}//${normalizedRequestHost}`);
  } catch {
    return false;
  }

  const originHostname = originUrl.hostname.toLowerCase();
  const requestHostname = parsedRequestUrl.hostname.toLowerCase();
  const bothLoopback =
    LOOPBACK_HOSTS.has(originHostname) && LOOPBACK_HOSTS.has(requestHostname);

  if (bothLoopback) {
    return normalizePort(originUrl) === normalizePort(parsedRequestUrl);
  }

  if (originHost !== normalizedRequestHost) {
    return false;
  }

  if (
    (requestProtocol === "http:" || requestProtocol === "https:") &&
    originUrl.protocol !== requestProtocol
  ) {
    return false;
  }

  return true;
}

export function checkSameOriginJsonRequest(
  request: Request
): { ok: true } | { ok: false; status: number; error: string } {
  const origin = request.headers.get("origin");
  if (origin !== null) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return {
        ok: false,
        status: 403,
        error: CROSS_ORIGIN_ERROR,
      };
    }

    let requestHost = request.headers.get("host")?.trim().toLowerCase() ?? "";
    let requestProtocol = "";
    const forwardedProto = request.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === "http" || forwardedProto === "https") {
      requestProtocol = `${forwardedProto}:`;
    }

    if (request.url) {
      try {
        const parsedReq = new URL(request.url);
        if (!requestHost) requestHost = parsedReq.host.toLowerCase();
        if (!requestProtocol) requestProtocol = parsedReq.protocol.toLowerCase();
      } catch {
        // ignore unparseable request.url
      }
    }

    if (!isSameOrEquivalentLocalHost(originUrl, requestHost, requestProtocol)) {
      return {
        ok: false,
        status: 403,
        error: CROSS_ORIGIN_ERROR,
      };
    }
  }

  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const mediaType = contentType.split(";")[0]?.trim() ?? "";
  if (mediaType !== "application/json") {
    return {
      ok: false,
      status: 415,
      error: INVALID_CONTENT_TYPE_ERROR,
    };
  }

  return { ok: true };
}

export async function parseSameOriginJson(
  request: Request,
  options?: { allowEmpty?: boolean; invalidObjectError?: string }
): Promise<
  | { ok: true; data: Record<string, unknown>; empty: boolean }
  | { ok: false; status: number; error: string }
> {
  const guard = checkSameOriginJsonRequest(request);
  if (!guard.ok) return guard;

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Body permintaan harus berupa JSON yang valid.",
    };
  }

  if (!rawText.trim()) {
    if (options?.allowEmpty) {
      return { ok: true, data: {}, empty: true };
    }
    return {
      ok: false,
      status: 400,
      error: "Body permintaan harus berupa JSON yang valid.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: 400,
      error: "Body permintaan harus berupa JSON yang valid.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      error:
        options?.invalidObjectError ??
        "Format permintaan harus berupa objek JSON.",
    };
  }

  return { ok: true, data: parsed as Record<string, unknown>, empty: false };
}
