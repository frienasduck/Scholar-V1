import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedSource,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { notebookSourcePatchSchema } from "@/lib/notebooks/contracts";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ notebookId: string; sourceId: string }> };

export async function GET(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;
  const { notebookId, sourceId } = await context.params;

  const source = await getOwnedSource(session.user.id, notebookId, sourceId);
  if (!source) {
    return notebookJsonError("SOURCE_NOT_FOUND", "Source not found.", 404);
  }

  return NextResponse.json(
    {
      ok: true,
      source: {
        id: source.id,
        notebookId: source.notebookId,
        type: source.type,
        displayName: source.displayName,
        fileSizeBytes: source.fileSizeBytes,
        contentHash: source.contentHash,
        pageCount: source.pageCount,
        extractionStatus: source.extractionStatus,
        extractedCharCount: source.extractedCharCount,
        isSelectedForGeneration: source.isSelectedForGeneration,
        summarySnippet: source.summarySnippet,
        errorMessage: source.errorMessage,
        updatedAtMs: Number(source.updatedAtMs),
        revision: source.revision,
      },
      job: source.ingestionJob
        ? {
            totalBatches: source.ingestionJob.totalBatches,
            receivedBatches: source.ingestionJob.receivedBatches,
            acknowledgedBatches: source.ingestionJob.acknowledgedBatches,
            receivedChunks: source.ingestionJob.receivedChunks,
            status: source.ingestionJob.status,
            errorCode: source.ingestionJob.errorCode,
            errorMessage: source.ingestionJob.errorMessage,
          }
        : null,
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function PATCH(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { notebookId, sourceId } = await context.params;

  const source = await getOwnedSource(session.user.id, notebookId, sourceId);
  if (!source) {
    return notebookJsonError("SOURCE_NOT_FOUND", "Source not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, 16 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read source update payload.", 400);
  }

  const parsed = notebookSourcePatchSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_SOURCE_PATCH", "Invalid source update fields.", 400);
  }

  const updated = await db.notebookSource.update({
    where: { id: source.id },
    data: {
      ...(parsed.data.displayName !== undefined ? { displayName: parsed.data.displayName } : {}),
      ...(parsed.data.isSelectedForGeneration !== undefined
        ? { isSelectedForGeneration: parsed.data.isSelectedForGeneration }
        : {}),
      ...(parsed.data.summarySnippet !== undefined ? { summarySnippet: parsed.data.summarySnippet } : {}),
      updatedAtMs: BigInt(parsed.data.updatedAtMs ?? Date.now()),
      revision: { increment: 1 },
    },
  });

  return NextResponse.json(
    {
      ok: true,
      source: {
        id: updated.id,
        notebookId: updated.notebookId,
        displayName: updated.displayName,
        isSelectedForGeneration: updated.isSelectedForGeneration,
        summarySnippet: updated.summarySnippet,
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
  const { notebookId, sourceId } = await context.params;

  const source = await getOwnedSource(session.user.id, notebookId, sourceId);
  if (!source) {
    return notebookJsonError("SOURCE_NOT_FOUND", "Source not found.", 404);
  }

  await db.notebookSource.update({
    where: { id: source.id },
    data: {
      deletedAt: new Date(),
      isSelectedForGeneration: false,
      updatedAtMs: BigInt(Date.now()),
      revision: { increment: 1 },
    },
  });

  return NextResponse.json({ ok: true, deletedId: source.id }, { headers: NOTEBOOK_HEADERS });
}
