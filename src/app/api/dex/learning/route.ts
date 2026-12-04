import type { NextResponse } from "next/server";
import {
  badRequest,
  type DexOfflineHandler,
  type DexOfflineHandlerResult,
  fromOpResult,
  handleDexActionRequest,
  readIdParam,
} from "@/lib/dex/apiBridge";
import type { DexDatabase } from "@/lib/dex/db";
import {
  applyLearningProposal,
  deleteLesson,
  dismissLearningProposal,
  generateLearningProposal,
  rollbackFilterVersion,
  setLessonEnabled,
} from "@/lib/dex/selfLearning";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const LONG_ACTIONS = new Set(["run_analysis"]);

function withId(
  key: string,
  run: (db: DexDatabase, id: string, body: Record<string, unknown>) => DexOfflineHandlerResult
): DexOfflineHandler {
  return (db, body) => {
    const id = readIdParam(body, key);
    return id
      ? run(db, id, body)
      : badRequest(`Parameter "${key}" wajib berupa teks (maks. 128 karakter).`);
  };
}

// Self-learning only touches SQLite + the LLM, so it all works without the worker.
const OFFLINE_HANDLERS: Record<string, DexOfflineHandler> = {
  run_analysis: async (db, body) => {
    const modeFilter = body.modeFilter ?? "all";
    if (modeFilter !== "paper" && modeFilter !== "live" && modeFilter !== "all") {
      return badRequest('Parameter "modeFilter" harus "paper", "live", atau "all".');
    }
    const res = await generateLearningProposal({ db, modeFilter });
    return res.ok
      ? {
          status: 200,
          body: { ok: true, proposal: res.proposal, smallSampleWarning: res.smallSampleWarning },
        }
      : { status: 409, body: { ok: false, error: res.error } };
  },
  apply_proposal: withId("proposalId", (db, id) => {
    const res = applyLearningProposal(db, id);
    return fromOpResult(res, res.ok ? { versionId: res.versionId } : {});
  }),
  dismiss_proposal: withId("proposalId", (db, id) =>
    fromOpResult(dismissLearningProposal(db, id))
  ),
  rollback_version: withId("versionId", (db, id) =>
    fromOpResult(rollbackFilterVersion(db, id))
  ),
  toggle_lesson: withId("lessonId", (db, id, body) =>
    typeof body.enabled === "boolean"
      ? fromOpResult(setLessonEnabled(db, id, body.enabled))
      : badRequest('Parameter "enabled" wajib bernilai true/false.')
  ),
  delete_lesson: withId("lessonId", (db, id) => fromOpResult(deleteLesson(db, id))),
};

export function POST(request: Request): Promise<NextResponse> {
  return handleDexActionRequest(request, {
    workerPath: "/learning",
    longActions: LONG_ACTIONS,
    offlineHandlers: OFFLINE_HANDLERS,
  });
}
