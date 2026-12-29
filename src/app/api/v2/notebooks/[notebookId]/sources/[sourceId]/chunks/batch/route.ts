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
  notebookChunkBatchSchema,
} from "@/lib/notebooks/contracts";
import { resolveFinalChunkBatchStatus } from "@/lib/notebooks/media-sources";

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

  let result;
  try {
    result = await db.$transaction(
      async (tx) => {
        const chunkIndices = batch.chunks.map((c) => c.chunkIndex);
        if (chunkIndices.length > 0) {
          await tx.notebookSourceChunk.deleteMany({
            where: {
              sourceId: source.id,
              userId: session.user.id,
              chunkIndex: { in: chunkIndices },
            },
          });
        }
        if (batch.chunks.length > 0) {
          await tx.notebookSourceChunk.createMany({
            data: batch.chunks.map((chunk) => ({
              ...(chunk.id ? { id: chunk.id } : {}),
              sourceId: source.id,
              notebookId: source.notebookId,
              userId: session.user.id,
              pageStart: chunk.pageStart,
              pageEnd: chunk.pageEnd,
              heading: chunk.heading,
              chunkIndex: chunk.chunkIndex,
              contentText: chunk.contentText,
              tokenEstimate: chunk.tokenEstimate ?? estimateTokens(chunk.contentText),
            })),
            skipDuplicates: true,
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
          const resolved = resolveFinalChunkBatchStatus({
            sourceType: source.type,
            effectiveChars,
            effectivePageCount,
            totalChunks,
            scannedLowText: batch.scannedLowText,
          });
          nextStatus = resolved.status;
          errorMessage = resolved.errorMessage;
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
      },
      { maxWait: 10_000, timeout: 25_000 },
    );
  } catch (err) {
    console.error("[Notebooks chunk batch error]", err instanceof Error ? err.message : String(err));
    return notebookJsonError("CHUNK_BATCH_FAILED", "Could not save extracted PDF chunks. Please retry.", 500);
  }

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
