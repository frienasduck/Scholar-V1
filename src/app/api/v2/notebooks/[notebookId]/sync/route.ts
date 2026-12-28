import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { notebookSyncPushSchema } from "@/lib/notebooks/contracts";
import { reconcileNotebookEntity } from "@/lib/notebooks/sync";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ notebookId: string }> };

export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { notebookId } = await context.params;

  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, 2 * 1024 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read sync payload.", 400);
  }

  const parsed = notebookSyncPushSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_SYNC_PAYLOAD", "Invalid notebook sync payload.", 400);
  }

  const applied: Array<{ entityType: string; id: string; revision: number; updatedAtMs: number }> = [];
  const conflicts: Array<{ entityType: string; id: string; reason: string; serverRevision: number }> = [];

  for (const change of parsed.data.changes) {
    if (change.entityType === "notebook" && change.id === notebook.id) {
      const current = await db.studyNotebook.findFirst({ where: { id: notebook.id, userId: session.user.id } });
      if (!current) continue;
      const decision = reconcileNotebookEntity(
        {
          revision: current.revision,
          updatedAtMs: Number(current.updatedAtMs),
          deleted: Boolean(current.deletedAt),
          xpEarned: current.xpEarned,
          overallProgress: current.overallProgress,
        },
        {
          revision: change.baseRevision ?? current.revision,
          updatedAtMs: change.updatedAtMs,
          deleted: change.deleted,
          xpEarned: typeof change.payload.xpEarned === "number" ? Math.max(0, Math.floor(change.payload.xpEarned)) : undefined,
          overallProgress: typeof change.payload.overallProgress === "number"
            ? Math.min(1, Math.max(0, change.payload.overallProgress))
            : undefined,
        },
      );
      if (decision.action === "keep_server") {
        conflicts.push({ entityType: "notebook", id: current.id, reason: decision.reason, serverRevision: current.revision });
      } else {
        const updated = await db.studyNotebook.update({
          where: { id: current.id },
          data: {
            ...(typeof change.payload.title === "string" ? { title: change.payload.title.trim().slice(0, 140) } : {}),
            ...(typeof change.payload.customFocusPrompt === "string"
              ? { customFocusPrompt: change.payload.customFocusPrompt.slice(0, 2_000) }
              : {}),
            xpEarned: decision.mergedXp ?? current.xpEarned,
            overallProgress: decision.mergedProgress ?? current.overallProgress,
            deletedAt: change.deleted ? new Date(change.updatedAtMs) : null,
            updatedAtMs: BigInt(change.updatedAtMs),
            revision: { increment: 1 },
          },
        });
        applied.push({ entityType: "notebook", id: updated.id, revision: updated.revision, updatedAtMs: Number(updated.updatedAtMs) });
      }
    } else if (change.entityType === "source") {
      const current = await db.notebookSource.findFirst({
        where: { id: change.id, notebookId: notebook.id, userId: session.user.id },
      });
      if (!current) continue;
      const decision = reconcileNotebookEntity(
        {
          revision: current.revision,
          updatedAtMs: Number(current.updatedAtMs),
          deleted: Boolean(current.deletedAt),
        },
        {
          revision: change.baseRevision ?? current.revision,
          updatedAtMs: change.updatedAtMs,
          deleted: change.deleted,
        },
      );
      if (decision.action === "keep_server") {
        conflicts.push({ entityType: "source", id: current.id, reason: decision.reason, serverRevision: current.revision });
      } else {
        const updated = await db.notebookSource.update({
          where: { id: current.id },
          data: {
            ...(typeof change.payload.displayName === "string"
              ? { displayName: change.payload.displayName.trim().slice(0, 200) }
              : {}),
            ...(typeof change.payload.isSelectedForGeneration === "boolean"
              ? { isSelectedForGeneration: change.payload.isSelectedForGeneration }
              : {}),
            deletedAt: change.deleted ? new Date(change.updatedAtMs) : null,
            updatedAtMs: BigInt(change.updatedAtMs),
            revision: { increment: 1 },
          },
        });
        applied.push({ entityType: "source", id: updated.id, revision: updated.revision, updatedAtMs: Number(updated.updatedAtMs) });
      }
    }
  }

  const sinceBig = BigInt(parsed.data.sinceMs);
  const [sources, artifacts] = await Promise.all([
    db.notebookSource.findMany({
      where: { notebookId: notebook.id, userId: session.user.id, updatedAtMs: { gt: sinceBig } },
      orderBy: { updatedAtMs: "asc" },
    }),
    db.notebookGeneratedArtifact.findMany({
      where: { notebookId: notebook.id, userId: session.user.id, updatedAtMs: { gt: sinceBig } },
      orderBy: { updatedAtMs: "asc" },
    }),
  ]);

  return NextResponse.json(
    {
      ok: true,
      serverTimeMs: Date.now(),
      applied,
      conflicts,
      delta: {
        sources: sources.map((s) => ({
          id: s.id,
          displayName: s.displayName,
          isSelectedForGeneration: s.isSelectedForGeneration,
          extractionStatus: s.extractionStatus,
          deleted: Boolean(s.deletedAt),
          revision: s.revision,
          updatedAtMs: Number(s.updatedAtMs),
        })),
        artifacts: artifacts.map((a) => ({
          id: a.id,
          type: a.type,
          payload: a.payload,
          sourceIdsUsed: a.sourceIdsUsed,
          citations: a.citationsJson,
          deleted: Boolean(a.deletedAt),
          revision: a.revision,
          updatedAtMs: Number(a.updatedAtMs),
        })),
      },
    },
    { headers: NOTEBOOK_HEADERS },
  );
}
