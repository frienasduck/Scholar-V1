import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";

export const runtime = "nodejs";

type Context = { params: Promise<{ notebookId: string; jobId: string }> };

export async function GET(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;
  const { notebookId, jobId } = await context.params;

  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  const job = await db.notebookLessonJob.findFirst({
    where: { id: jobId, notebookId: notebook.id, userId: session.user.id },
  });
  if (!job) {
    return notebookJsonError("JOB_NOT_FOUND", "Lesson job not found.", 404);
  }

  const artifact = job.artifactId
    ? await db.notebookGeneratedArtifact.findFirst({
        where: { id: job.artifactId, notebookId: notebook.id, userId: session.user.id, deletedAt: null },
      })
    : null;

  return NextResponse.json(
    {
      ok: true,
      job: {
        id: job.id,
        notebookId: job.notebookId,
        status: job.status,
        stageLabel: job.stageLabel,
        progressFraction: job.progressFraction,
        moduleStates: Array.isArray(job.moduleStatesJson) ? job.moduleStatesJson : [],
        artifactId: job.artifactId,
        errorCode: job.errorCode,
        errorMessage: job.errorMessage,
        createdAtMs: job.createdAt.getTime(),
        updatedAtMs: job.updatedAt.getTime(),
      },
      artifact: artifact
        ? {
            id: artifact.id,
            notebookId: artifact.notebookId,
            type: artifact.type,
            payload: artifact.payload,
            sourceIdsUsed: artifact.sourceIdsUsed,
            createdAtMs: artifact.createdAt.getTime(),
            updatedAtMs: Number(artifact.updatedAtMs),
            revision: artifact.revision,
          }
        : null,
    },
    { headers: NOTEBOOK_HEADERS },
  );
}
