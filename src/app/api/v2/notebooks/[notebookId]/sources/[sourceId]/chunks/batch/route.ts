import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedSource,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { estimateTokens } from "@/lib/notebooks/chunking";
import {
  MAX_CHUNK_BATCH_BYTES,
  MIN_CHARS_PER_PAGE_SCANNED,
  notebookChunkBatchSchema,
} from "@/lib/notebooks/contracts";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string; sourceId: string }> };

/**
 * Resumable, idempotent chunk batch ingestion endpoint (strictly <= 3.5 MB, safely below Vercel's 4.5 MB cap).
 * PDFs remain strictly on-device; only exact page-numbered text chunks reach the server.
 */
export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { notebookId, sourceId } = await context.params;

  const source = await getOwnedSource(session.user.id, notebookId, sourceId);
  if (!source) {
    return notebookJsonError("SOURCE_NOT_FOUND", "Source not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, MAX_CHUNK_BATCH_BYTES);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(
        err.code,
        `Chunk batch exceeds the ${Math.round(MAX_CHUNK_BATCH_BYTES / 100_000) / 10} MB safe upload limit.`,
        err.status,
      );
    }
    return notebookJsonError("INVALID_JSON", "Could not read chunk batch payload.", 400);
  }

  const parsed = notebookChunkBatchSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_CHUNK_BATCH", "Chunk batch payload failed validation.", 400);
  }

  const batch = parsed.data;
  const existingAck = Array.isArray(source.ingestionJob?.acknowledgedBatches)
    ? (source.ingestionJob!.acknowledgedBatches as number[]).filter((n) => Number.isInteger(n))
    : [];
  const ackSet = new Set<number>(existingAck);
  ackSet.add(batch.batchIndex);
  const nextAck = [...ackSet].sort((a, b) => a - b);

  const result = await db.$transaction(async (tx) => {
    for (const chunk of batch.chunks) {
      const tokenEstimate = chunk.tokenEstimate ?? estimateTokens(chunk.contentText);
      await tx.notebookSourceChunk.upsert({
        where: {
          sourceId_chunkIndex: {
            sourceId: source.id,
            chunkIndex: chunk.chunkIndex,
          },
        },
        create: {
          ...(chunk.id ? { id: chunk.id } : {}),
          sourceId: source.id,
          notebookId: source.notebookId,
          userId: session.user.id,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          heading: chunk.heading,
          chunkIndex: chunk.chunkIndex,
          contentText: chunk.contentText,
          tokenEstimate,
        },
        update: {
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          heading: chunk.heading,
          contentText: chunk.contentText,
          tokenEstimate,
        },
      });
    }

    const totalChunks = await tx.notebookSourceChunk.count({
      where: { sourceId: source.id, userId: session.user.id },
    });

    const effectivePageCount = batch.pageCount ?? source.pageCount;
    const effectiveChars: number =
      batch.extractedCharCount ??
      (await tx.notebookSourceChunk
        .findMany({
          where: { sourceId: source.id, userId: session.user.id },
          select: { contentText: true },
        })
        .then((rows) => rows.reduce((sum: number, r) => sum + r.contentText.replace(/\s+/g, "").length, 0)));

    const isFinal = batch.finalize || nextAck.length >= batch.totalBatches;
    let nextStatus = "UPLOADING";
    let errorMessage: string | null = null;

    if (isFinal) {
      const charsPerPage = effectivePageCount > 0 ? effectiveChars / effectivePageCount : effectiveChars;
      if (effectiveChars === 0 || totalChunks === 0) {
        nextStatus = "SCANNED_LOW_TEXT";
        errorMessage = "No readable text was found in this PDF. It appears to be scanned or blank and will not be sent to AI.";
      } else if (batch.scannedLowText || charsPerPage < MIN_CHARS_PER_PAGE_SCANNED) {
        nextStatus = "SCANNED_LOW_TEXT";
        errorMessage = `Only ${charsPerPage.toFixed(1)} characters/page were extracted (below ${MIN_CHARS_PER_PAGE_SCANNED}). Run on-device OCR before generating lessons.`;
      } else {
        nextStatus = "READY";
      }
    }

    const updatedSource = await tx.notebookSource.update({
      where: { id: source.id },
      data: {
        pageCount: effectivePageCount,
        extractedCharCount: effectiveChars,
        extractionStatus: nextStatus,
        errorMessage,
        ...(batch.summarySnippet ? { summarySnippet: batch.summarySnippet } : {}),
        updatedAtMs: BigInt(Date.now()),
        revision: { increment: 1 },
      },
    });

    const updatedJob = await tx.notebookIngestionJob.upsert({
      where: { sourceId: source.id },
      create: {
        sourceId: source.id,
        notebookId: source.notebookId,
        userId: session.user.id,
        totalBatches: batch.totalBatches,
        receivedBatches: nextAck.length,
        acknowledgedBatches: nextAck,
        receivedChunks: totalChunks,
        status: nextStatus,
        errorMessage,
      },
      update: {
        totalBatches: batch.totalBatches,
        receivedBatches: nextAck.length,
        acknowledgedBatches: nextAck,
        receivedChunks: totalChunks,
        status: nextStatus,
        errorMessage,
      },
    });

    return { updatedSource, updatedJob };
  });

  return NextResponse.json(
    {
      ok: true,
      source: {
        id: result.updatedSource.id,
        extractionStatus: result.updatedSource.extractionStatus,
        extractedCharCount: result.updatedSource.extractedCharCount,
        pageCount: result.updatedSource.pageCount,
        errorMessage: result.updatedSource.errorMessage,
        revision: result.updatedSource.revision,
      },
      job: {
        totalBatches: result.updatedJob.totalBatches,
        receivedBatches: result.updatedJob.receivedBatches,
        acknowledgedBatches: result.updatedJob.acknowledgedBatches,
        receivedChunks: result.updatedJob.receivedChunks,
        status: result.updatedJob.status,
      },
    },
    { headers: NOTEBOOK_HEADERS },
  );
}
