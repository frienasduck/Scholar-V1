import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { studyNotebookPatchSchema } from "@/lib/notebooks/contracts";
import { reconcileNotebookEntity } from "@/lib/notebooks/sync";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ notebookId: string }> };

export async function GET(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;
  const { notebookId } = await context.params;

  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  const [sources, artifacts] = await Promise.all([
    db.notebookSource.findMany({
      where: { notebookId: notebook.id, userId: session.user.id, deletedAt: null },
      include: { ingestionJob: true },
      orderBy: { createdAt: "asc" },
    }),
    db.notebookGeneratedArtifact.findMany({
      where: { notebookId: notebook.id, userId: session.user.id, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ]);

  return NextResponse.json(
    {
      ok: true,
      notebook: {
        id: notebook.id,
        folderId: notebook.folderId,
        title: notebook.title,
        iconKey: notebook.iconKey,
        classTag: notebook.classTag,
        userGoal: notebook.userGoal,
        familiarityLevel: notebook.familiarityLevel,
        customFocusPrompt: notebook.customFocusPrompt,
        xpEarned: notebook.xpEarned,
        overallProgress: notebook.overallProgress,
        lastOpenedAtMs: notebook.lastOpenedAt.getTime(),
        createdAtMs: notebook.createdAt.getTime(),
        updatedAtMs: Number(notebook.updatedAtMs),
        revision: notebook.revision,
      },
      sources: sources.map((s) => ({
        id: s.id,
        notebookId: s.notebookId,
        type: s.type,
        displayName: s.displayName,
        fileSizeBytes: s.fileSizeBytes,
        contentHash: s.contentHash,
        pageCount: s.pageCount,
        extractionStatus: s.extractionStatus,
        extractedCharCount: s.extractedCharCount,
        isSelectedForGeneration: s.isSelectedForGeneration,
        summarySnippet: s.summarySnippet,
        errorMessage: s.errorMessage,
        createdAtMs: s.createdAt.getTime(),
        updatedAtMs: Number(s.updatedAtMs),
        revision: s.revision,
        job: s.ingestionJob
          ? {
              totalBatches: s.ingestionJob.totalBatches,
              receivedBatches: s.ingestionJob.receivedBatches,
              acknowledgedBatches: s.ingestionJob.acknowledgedBatches,
              receivedChunks: s.ingestionJob.receivedChunks,
              status: s.ingestionJob.status,
              errorCode: s.ingestionJob.errorCode,
              errorMessage: s.ingestionJob.errorMessage,
            }
          : null,
      })),
      artifacts: artifacts.map((a) => ({
        id: a.id,
        notebookId: a.notebookId,
        type: a.type,
        payload: a.payload,
        sourceIdsUsed: a.sourceIdsUsed,
        citations: a.citationsJson,
        createdAtMs: a.createdAt.getTime(),
        updatedAtMs: Number(a.updatedAtMs),
        revision: a.revision,
      })),
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function PATCH(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { notebookId } = await context.params;

  const existing = await getOwnedNotebook(session.user.id, notebookId);
  if (!existing) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, 32 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read update payload.", 400);
  }

  const parsed = studyNotebookPatchSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_NOTEBOOK_PATCH", "Invalid notebook update fields.", 400);
  }

  const patch = parsed.data;
  if (patch.folderId) {
    const folder = await db.notebookFolder.findFirst({
      where: { id: patch.folderId, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!folder) {
      return notebookJsonError("FOLDER_NOT_FOUND", "Selected folder does not belong to your account.", 404);
    }
  }

  const incomingMs = patch.updatedAtMs ?? Date.now();
  const decision = reconcileNotebookEntity(
    {
      revision: existing.revision,
      updatedAtMs: Number(existing.updatedAtMs),
      deleted: Boolean(existing.deletedAt),
      xpEarned: existing.xpEarned,
      overallProgress: existing.overallProgress,
    },
    {
      revision: patch.baseRevision ?? existing.revision,
      updatedAtMs: incomingMs,
      deleted: false,
      xpEarned: patch.xpEarned,
      overallProgress: patch.overallProgress,
    },
  );

  if (decision.action === "keep_server") {
    return NextResponse.json(
      {
        ok: true,
        conflict: true,
        reason: decision.reason,
        notebook: {
          id: existing.id,
          folderId: existing.folderId,
          title: existing.title,
          iconKey: existing.iconKey,
          classTag: existing.classTag,
          userGoal: existing.userGoal,
          familiarityLevel: existing.familiarityLevel,
          customFocusPrompt: existing.customFocusPrompt,
          xpEarned: existing.xpEarned,
          overallProgress: existing.overallProgress,
          updatedAtMs: Number(existing.updatedAtMs),
          revision: existing.revision,
        },
      },
      { headers: NOTEBOOK_HEADERS },
    );
  }

  const updated = await db.studyNotebook.update({
    where: { id: existing.id },
    data: {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.folderId !== undefined ? { folderId: patch.folderId } : {}),
      ...(patch.iconKey !== undefined ? { iconKey: patch.iconKey } : {}),
      ...(patch.classTag !== undefined ? { classTag: patch.classTag } : {}),
      ...(patch.userGoal !== undefined ? { userGoal: patch.userGoal } : {}),
      ...(patch.familiarityLevel !== undefined ? { familiarityLevel: patch.familiarityLevel } : {}),
      ...(patch.customFocusPrompt !== undefined ? { customFocusPrompt: patch.customFocusPrompt } : {}),
      xpEarned: decision.mergedXp ?? existing.xpEarned,
      overallProgress: decision.mergedProgress ?? existing.overallProgress,
      ...(patch.lastOpenedAtMs !== undefined ? { lastOpenedAt: new Date(patch.lastOpenedAtMs) } : {}),
      updatedAtMs: BigInt(incomingMs),
      revision: { increment: 1 },
    },
  });

  return NextResponse.json(
    {
      ok: true,
      notebook: {
        id: updated.id,
        folderId: updated.folderId,
        title: updated.title,
        iconKey: updated.iconKey,
        classTag: updated.classTag,
        userGoal: updated.userGoal,
        familiarityLevel: updated.familiarityLevel,
        customFocusPrompt: updated.customFocusPrompt,
        xpEarned: updated.xpEarned,
        overallProgress: updated.overallProgress,
        updatedAtMs: Number(updated.updatedAtMs),
        revision: updated.revision,
      },
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function DELETE(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { notebookId } = await context.params;

  const existing = await getOwnedNotebook(session.user.id, notebookId);
  if (!existing) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  await db.studyNotebook.update({
    where: { id: existing.id },
    data: {
      deletedAt: new Date(),
      updatedAtMs: BigInt(Date.now()),
      revision: { increment: 1 },
    },
  });

  return NextResponse.json({ ok: true, deletedId: existing.id }, { headers: NOTEBOOK_HEADERS });
}
