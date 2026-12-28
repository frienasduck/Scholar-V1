import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import {
  MAX_PDF_BYTES,
  MAX_PDFS_PER_NOTEBOOK,
  notebookSourceRegisterSchema,
} from "@/lib/notebooks/contracts";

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

  const sources = await db.notebookSource.findMany({
    where: { notebookId: notebook.id, userId: session.user.id, deletedAt: null },
    include: { ingestionJob: true },
    orderBy: { createdAt: "asc" },
  });

  return NextResponse.json(
    {
      ok: true,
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
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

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
    raw = await readBoundedJson(request, 32 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read source registration payload.", 400);
  }

  const parsed = notebookSourceRegisterSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError(
      "INVALID_SOURCE",
      `Source metadata is invalid. PDFs must be <= ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB with a valid content hash.`,
      400,
    );
  }

  const data = parsed.data;
  const normalizedHash = data.contentHash.toLowerCase();

  // Check duplicate by contentHash within this notebook (supports resumable retry!).
  const existingDuplicate = await db.notebookSource.findFirst({
    where: {
      notebookId: notebook.id,
      userId: session.user.id,
      contentHash: normalizedHash,
      deletedAt: null,
    },
    include: { ingestionJob: true },
  });

  if (existingDuplicate) {
    return NextResponse.json(
      {
        ok: true,
        duplicate: true,
        source: {
          id: existingDuplicate.id,
          notebookId: existingDuplicate.notebookId,
          type: existingDuplicate.type,
          displayName: existingDuplicate.displayName,
          fileSizeBytes: existingDuplicate.fileSizeBytes,
          contentHash: existingDuplicate.contentHash,
          pageCount: existingDuplicate.pageCount,
          extractionStatus: existingDuplicate.extractionStatus,
          extractedCharCount: existingDuplicate.extractedCharCount,
          isSelectedForGeneration: existingDuplicate.isSelectedForGeneration,
          summarySnippet: existingDuplicate.summarySnippet,
          updatedAtMs: Number(existingDuplicate.updatedAtMs),
          revision: existingDuplicate.revision,
        },
        job: existingDuplicate.ingestionJob
          ? {
              totalBatches: existingDuplicate.ingestionJob.totalBatches,
              receivedBatches: existingDuplicate.ingestionJob.receivedBatches,
              acknowledgedBatches: existingDuplicate.ingestionJob.acknowledgedBatches,
              receivedChunks: existingDuplicate.ingestionJob.receivedChunks,
              status: existingDuplicate.ingestionJob.status,
            }
          : null,
      },
      { status: 200, headers: NOTEBOOK_HEADERS },
    );
  }

  if (data.type === "PDF") {
    const activePdfCount = await db.notebookSource.count({
      where: {
        notebookId: notebook.id,
        userId: session.user.id,
        type: "PDF",
        deletedAt: null,
      },
    });
    if (activePdfCount >= MAX_PDFS_PER_NOTEBOOK) {
      return notebookJsonError(
        "SOURCE_LIMIT_REACHED",
        `This notebook already has the maximum of ${MAX_PDFS_PER_NOTEBOOK} PDFs. Remove one before adding another.`,
        409,
      );
    }
  }

  const sourceId = data.id ?? `src-${randomUUID()}`;
  const nowMs = BigInt(data.updatedAtMs ?? Date.now());

  const created = await db.$transaction(async (tx) => {
    const source = await tx.notebookSource.create({
      data: {
        id: sourceId,
        notebookId: notebook.id,
        userId: session.user.id,
        type: data.type,
        displayName: data.displayName,
        fileSizeBytes: data.fileSizeBytes,
        contentHash: normalizedHash,
        pageCount: data.pageCount,
        extractionStatus: "UPLOADING",
        extractedCharCount: 0,
        isSelectedForGeneration: data.isSelectedForGeneration,
        summarySnippet: data.summarySnippet,
        updatedAtMs: nowMs,
      },
    });

    const job = await tx.notebookIngestionJob.create({
      data: {
        sourceId: source.id,
        notebookId: notebook.id,
        userId: session.user.id,
        totalBatches: data.totalBatches,
        receivedBatches: 0,
        acknowledgedBatches: [],
        receivedChunks: 0,
        status: "UPLOADING",
      },
    });

    return { source, job };
  });

  return NextResponse.json(
    {
      ok: true,
      duplicate: false,
      source: {
        id: created.source.id,
        notebookId: created.source.notebookId,
        type: created.source.type,
        displayName: created.source.displayName,
        fileSizeBytes: created.source.fileSizeBytes,
        contentHash: created.source.contentHash,
        pageCount: created.source.pageCount,
        extractionStatus: created.source.extractionStatus,
        extractedCharCount: created.source.extractedCharCount,
        isSelectedForGeneration: created.source.isSelectedForGeneration,
        summarySnippet: created.source.summarySnippet,
        updatedAtMs: Number(created.source.updatedAtMs),
        revision: created.source.revision,
      },
      job: {
        totalBatches: created.job.totalBatches,
        receivedBatches: created.job.receivedBatches,
        acknowledgedBatches: created.job.acknowledgedBatches,
        receivedChunks: created.job.receivedChunks,
        status: created.job.status,
      },
    },
    { status: 201, headers: NOTEBOOK_HEADERS },
  );
}
