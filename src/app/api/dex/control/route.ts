import type { NextResponse } from "next/server";
import {
  badRequest,
  type DexOfflineHandler,
  fromOpResult,
  handleDexActionRequest,
} from "@/lib/dex/apiBridge";
import {
  applyDexConfigPatchToDb,
  applyDexPresetToDb,
  parseDexConfigPatch,
  resetPaperWalletInDb,
} from "@/lib/dex/configOps";
import { getLocalDayKey } from "@/lib/dex/riskAndExit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Actions that may wait on Jupiter + Solana confirmation inside the worker.
const LONG_ACTIONS = new Set(["approve_buy", "panic_sell", "retry_sell", "reclaim_rent"]);

// Config-only actions stay available while the worker is offline; trading actions never do.
const OFFLINE_HANDLERS: Record<string, DexOfflineHandler> = {
  update_config: (db, body) => {
    const parsed = parseDexConfigPatch(body.patch);
    if (!parsed.ok) return badRequest(parsed.error);
    const { clampedFields } = applyDexConfigPatchToDb(db, parsed.patch);
    return { status: 200, body: { ok: true, clampedFields } };
  },
  apply_preset: (db, body) => {
    const presetId = body.presetId;
    if (presetId !== "conservative" && presetId !== "balanced" && presetId !== "aggressive") {
      return badRequest('Parameter "presetId" harus "conservative", "balanced", atau "aggressive".');
    }
    return fromOpResult(applyDexPresetToDb(db, presetId));
  },
  reset_paper_wallet: (db, body) => {
    const balance = body.initialBalanceSol;
    if (balance !== undefined && (typeof balance !== "number" || !Number.isFinite(balance))) {
      return badRequest('Parameter "initialBalanceSol" harus berupa angka.');
    }
    const now = new Date();
    return fromOpResult(
      resetPaperWalletInDb(db, {
        todayKey: getLocalDayKey(now),
        nowIso: now.toISOString(),
        initialBalanceSol: balance as number | undefined,
      })
    );
  },
};

export function POST(request: Request): Promise<NextResponse> {
  return handleDexActionRequest(request, {
    workerPath: "/control",
    longActions: LONG_ACTIONS,
    offlineHandlers: OFFLINE_HANDLERS,
  });
}
