import { validateWebhookUrl } from "../aiSettings";
import type { DexResolvedSettings } from "./types";

export const DEX_NOTIFICATION_TIMEOUT_MS = 5_000;

const TELEGRAM_MAX_TEXT_LEN = 4_000;
const DISCORD_MAX_CONTENT_LEN = 1_950;

export type DexNotificationKind =
  | "APPROVAL_NEEDED"
  | "ORDER_EXECUTED"
  | "KILL_SWITCH"
  | "UNSELLABLE"
  | "TEST";

export interface DexNotificationEvent {
  kind: DexNotificationKind;
  title: string;
  lines: string[];
}

export interface DexNotificationResult {
  telegramOk?: boolean;
  discordOk?: boolean;
  error?: string;
}

export interface DexNotificationOptions {
  timeoutMs?: number;
}

const KIND_LABELS: Record<DexNotificationKind, string> = {
  APPROVAL_NEEDED: "APPROVE LIVE",
  ORDER_EXECUTED: "EKSEKUSI DEX",
  KILL_SWITCH: "KILL-SWITCH",
  UNSELLABLE: "PERINGATAN UNSELLABLE",
  TEST: "TES NOTIFIKASI",
};

function sanitizeErrorMessage(message: string, secrets: string[]): string {
  let clean = message;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (!trimmed) continue;
    clean = clean.split(trimmed).join("[REDACTED]");
    const encoded = encodeURIComponent(trimmed);
    if (encoded && encoded !== trimmed) {
      clean = clean.split(encoded).join("[REDACTED]");
    }
  }
  return clean;
}

function formatNotificationText(
  event: DexNotificationEvent,
  maxLength: number
): string {
  const badge = KIND_LABELS[event.kind] ?? event.kind;
  const header = `[LiTrade DEX] [${badge}] ${String(event.title ?? "").trim()}`.trim();
  const bodyLines = Array.isArray(event.lines)
    ? event.lines
        .map((line) => String(line ?? "").trim())
        .filter((line) => line.length > 0)
    : [];

  const combined =
    bodyLines.length > 0 ? `${header}\n${bodyLines.join("\n")}` : header;

  if (combined.length <= maxLength) {
    return combined;
  }
  return `${combined.slice(0, Math.max(1, maxLength - 3))}...`;
}

function resolveTimeoutMs(options?: DexNotificationOptions): number {
  const raw = options?.timeoutMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.min(30_000, Math.max(10, Math.round(raw)));
  }
  return DEX_NOTIFICATION_TIMEOUT_MS;
}

async function sendTelegram(
  token: string,
  chatId: string,
  event: DexNotificationEvent,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<{ ok: boolean; error?: string }> {
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  const text = formatNotificationText(event, TELEGRAM_MAX_TEXT_LEN);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
      cache: "no-store",
      redirect: "error",
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        error: `Telegram gagal mengirim notifikasi (HTTP ${res.status}).`,
      };
    }

    // Telegram returns JSON { ok: boolean }; tolerate empty/non-JSON 200 mocks too
    try {
      const rawBody = (await res.text()).trim();
      if (rawBody.startsWith("{")) {
        const data = JSON.parse(rawBody) as { ok?: unknown };
        if (data && data.ok === false) {
          return {
            ok: false,
            error: "Telegram menolak permintaan pengiriman pesan.",
          };
        }
      }
    } catch {
      // Ignore non-JSON body on 2xx response
    }

    return { ok: true };
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      const sec = Math.max(1, Math.round(timeoutMs / 1000));
      return {
        ok: false,
        error: `Telegram timeout melebihi batas waktu ${sec} detik.`,
      };
    }
    return {
      ok: false,
      error: "Telegram gagal terhubung (kesalahan jaringan).",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function sendDiscord(
  rawWebhookUrl: string,
  event: DexNotificationEvent,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<{ ok: boolean; error?: string }> {
  let validatedUrl: string;
  try {
    validatedUrl = validateWebhookUrl(rawWebhookUrl);
  } catch (err) {
    const detail =
      err instanceof Error && err.message
        ? sanitizeErrorMessage(err.message, [rawWebhookUrl])
        : "URL Discord webhook tidak valid.";
    return {
      ok: false,
      error: `Discord webhook ditolak: ${detail}`,
    };
  }

  const content = formatNotificationText(event, DISCORD_MAX_CONTENT_LEN);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(validatedUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ content }),
      signal: controller.signal,
      cache: "no-store",
      redirect: "error",
    });

    await res.body?.cancel().catch(() => {});

    if (!res.ok) {
      return {
        ok: false,
        error: `Discord webhook gagal mengirim notifikasi (HTTP ${res.status}).`,
      };
    }

    return { ok: true };
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      const sec = Math.max(1, Math.round(timeoutMs / 1000));
      return {
        ok: false,
        error: `Discord webhook timeout melebihi batas waktu ${sec} detik.`,
      };
    }
    return {
      ok: false,
      error: "Discord webhook gagal terhubung (kesalahan jaringan).",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendDexNotification(
  settings: DexResolvedSettings,
  event: DexNotificationEvent,
  fetchImpl: typeof fetch = fetch,
  options?: DexNotificationOptions
): Promise<DexNotificationResult> {
  const tgToken =
    typeof settings?.telegramBotToken === "string"
      ? settings.telegramBotToken.trim()
      : "";
  const tgChatId =
    typeof settings?.telegramChatId === "string"
      ? settings.telegramChatId.trim()
      : "";
  const discordUrl =
    typeof settings?.discordWebhookUrl === "string"
      ? settings.discordWebhookUrl.trim()
      : "";

  const secretsToScrub = [tgToken, discordUrl].filter(Boolean);
  const timeoutMs = resolveTimeoutMs(options);

  try {
    const hasTgPair = Boolean(tgToken && tgChatId);
    const hasPartialTg = Boolean(tgToken || tgChatId) && !hasTgPair;
    const hasDiscord = Boolean(discordUrl);

    if (!hasTgPair && !hasPartialTg && !hasDiscord) {
      return {};
    }

    const errors: string[] = [];
    const result: DexNotificationResult = {};

    const tasks: Array<Promise<void>> = [];

    if (hasTgPair) {
      tasks.push(
        sendTelegram(tgToken, tgChatId, event, fetchImpl, timeoutMs).then(
          (tgRes) => {
            result.telegramOk = tgRes.ok;
            if (!tgRes.ok && tgRes.error) {
              errors.push(tgRes.error);
            }
          }
        )
      );
    } else if (hasPartialTg) {
      result.telegramOk = false;
      errors.push("Telegram memerlukan Bot Token dan Chat ID sekaligus.");
    }

    if (hasDiscord) {
      tasks.push(
        sendDiscord(discordUrl, event, fetchImpl, timeoutMs).then((dcRes) => {
          result.discordOk = dcRes.ok;
          if (!dcRes.ok && dcRes.error) {
            errors.push(dcRes.error);
          }
        })
      );
    }

    await Promise.all(tasks);

    if (errors.length > 0) {
      result.error = sanitizeErrorMessage(errors.join(" | "), secretsToScrub);
    }

    return result;
  } catch {
    return {
      ...(tgToken && tgChatId ? { telegramOk: false } : {}),
      ...(discordUrl ? { discordOk: false } : {}),
      error: "Gagal memproses pengiriman notifikasi DEX.",
    };
  }
}
