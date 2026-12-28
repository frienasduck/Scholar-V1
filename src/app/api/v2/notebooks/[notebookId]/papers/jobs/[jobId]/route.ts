import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ notebookId: string; jobId: string }> };

export async function GET(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;
  const { notebookId, jobId } = await context.params;
  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  const job = await db.notebookPaperJob.findFirst({
    where: { id: jobId, notebookId: notebook.id, userId: session.user.id },
  });
  if (!job) {
    return notebookJsonError("JOB_NOT_FOUND", "Paper generation job not found.", 404);
  }

  let artifact: Record<string, unknown> | null = null;
  if (job.artifactId) {
    const row = await db.notebookGeneratedArtifact.findFirst({
      where: { id: job.artifactId, notebookId: notebook.id, userId: session.user.id, deletedAt: null },
    });
    if (row) {
      artifact = {
        id: row.id,
        notebookId: row.notebookId,
        type: row.type,
        payload: row.payload,
        sourceIdsUsed: row.sourceIdsUsed,
        createdAtMs: row.createdAt.getTime(),
        updatedAtMs: Number(row.updatedAtMs),
        revision: row.revision,
      };
    }
  }

  return NextResponse.json(
    {
      ok: true,
      job: {
        id: job.id,
        notebookId: job.notebookId,
        status: job.status,
        stageIndex: job.stageIndex,
        totalStages: job.totalStages,
        stageLabel: job.stageLabel,
        progressFraction: job.progressFraction,
        artifactId: job.artifactId,
        errorCode: job.errorCode,
        errorMessage: job.errorMessage,
        createdAtMs: job.createdAt.getTime(),
        updatedAtMs: job.updatedAt.getTime(),
      },
      artifact,
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function DELETE(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { notebookId, jobId } = await context.params;
  const job = await db.notebookPaperJob.findFirst({
    where: { id: jobId, notebookId, userId: session.user.id },
  });
  if (!job) {
    return notebookJsonError("JOB_NOT_FOUND", "Paper generation job not found.", 404);
  }
  if (job.status === "COMPLETED") {
    return NextResponse.json({ ok: true, status: "COMPLETED" }, { headers: NOTEBOOK_HEADERS });
  }
  await db.notebookPaperJob.update({
    where: { id: job.id },
    data: {
      status: "CANCELLED",
      stageLabel: "Generation cancelled.",
    },
  });
  return NextResponse.json({ ok: true, status: "CANCELLED" }, { headers: NOTEBOOK_HEADERS });
}
