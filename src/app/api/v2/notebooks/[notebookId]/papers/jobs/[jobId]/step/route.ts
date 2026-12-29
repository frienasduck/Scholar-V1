import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { NotebookAiReliabilityError } from "@/lib/notebooks/ai-reliability";
import { invokeNotebookServerModel } from "@/lib/notebooks/paper-invoker";
import { createGeneralTopicSyntheticSources } from "@/lib/notebooks/source-selection";
import type {
  DraftedQuestionStem,
  PaperBlueprint,
  PaperQuestion,
  SlotAllocation,
} from "@/lib/notebooks/paper-contracts";
import {
  buildDraftBatches,
  runStage2AllocateBlueprint,
  runStage3DraftSectionBatch,
  runStage4WriteMarkingSchemesBatch,
  runStage5VerifyAndRegenerate,
} from "@/lib/notebooks/paper-pipeline";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string; jobId: string }> };

function serializeJob(job: {
  id: string;
  notebookId: string;
  status: string;
  stageIndex: number;
  totalStages: number;
  stageLabel: string;
  progressFraction: number;
  artifactId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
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
  };
}

/**
 * Advances a staged Question Paper Factory job by ONE bounded stage (< 55 s),
 * persisting intermediate state in Postgres so large 40/80-mark papers never time out
 * on Vercel serverless functions.
 */
export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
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

  // Idempotent terminal states
  if (job.status === "COMPLETED" && job.artifactId) {
    const row = await db.notebookGeneratedArtifact.findFirst({
      where: { id: job.artifactId, notebookId: notebook.id, userId: session.user.id, deletedAt: null },
    });
    return NextResponse.json(
      {
        ok: true,
        job: serializeJob(job),
        artifact: row
          ? {
              id: row.id,
              notebookId: row.notebookId,
              type: row.type,
              payload: row.payload,
              sourceIdsUsed: row.sourceIdsUsed,
              createdAtMs: row.createdAt.getTime(),
              updatedAtMs: Number(row.updatedAtMs),
              revision: row.revision,
            }
          : null,
      },
      { headers: NOTEBOOK_HEADERS },
    );
  }
  if (job.status === "CANCELLED" || job.status === "FAILED") {
    return NextResponse.json({ ok: true, job: serializeJob(job), artifact: null }, { headers: NOTEBOOK_HEADERS });
  }

  const blueprint = job.configJson as unknown as PaperBlueprint;
  const selectedSourceIds = Array.isArray(job.selectedSourceIdsJson)
    ? (job.selectedSourceIdsJson as string[]).filter((s) => typeof s === "string")
    : [];

  let selectedSources;
  let selectedChunks;
  if (selectedSourceIds.length === 0) {
    const topicPrompt = blueprint.topicPrompt?.trim() || notebook.title;
    const syn = createGeneralTopicSyntheticSources({
      userId: session.user.id,
      notebookId: notebook.id,
      topicPrompt,
      focusInstructions: blueprint.focusInstructions,
    });
    selectedSources = syn.sources;
    selectedChunks = syn.chunks;
  } else {
    [selectedSources, selectedChunks] = await Promise.all([
      db.notebookSource.findMany({
        where: {
          notebookId: notebook.id,
          userId: session.user.id,
          id: { in: selectedSourceIds },
          deletedAt: null,
        },
        select: {
          id: true,
          notebookId: true,
          userId: true,
          displayName: true,
          extractionStatus: true,
          extractedCharCount: true,
        },
      }),
      db.notebookSourceChunk.findMany({
        where: {
          notebookId: notebook.id,
          userId: session.user.id,
          sourceId: { in: selectedSourceIds },
        },
        orderBy: [{ sourceId: "asc" }, { chunkIndex: "asc" }],
      }),
    ]);
  }

  if (selectedSources.length === 0 || selectedChunks.length === 0) {
    const failed = await db.notebookPaperJob.update({
      where: { id: job.id },
      data: {
        status: "FAILED",
        errorCode: "SOURCE_MISSING",
        errorMessage: "Selected PDFs or indexed chunks are no longer available.",
        stageLabel: "Selected PDFs unavailable.",
      },
    });
    return NextResponse.json({ ok: false, job: serializeJob(failed) }, { status: 422, headers: NOTEBOOK_HEADERS });
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(52_000)]);

  try {
    // Stage 2: Allocate marks across topics & every selected PDF
    if (job.status === "ALLOCATING_BLUEPRINT") {
      const allocations = await runStage2AllocateBlueprint({
        blueprint,
        selectedSources,
        allChunks: selectedChunks,
        signal,
        invokeModel: invokeNotebookServerModel,
      });
      const draftBatches = buildDraftBatches(blueprint, allocations);
      const nextBatch = draftBatches[0];
      const updated = await db.notebookPaperJob.update({
        where: { id: job.id },
        data: {
          status: "DRAFTING_SECTIONS",
          stageIndex: 3,
          stageLabel: nextBatch
            ? `Drafting ${nextBatch.sectionTitle} (${nextBatch.slots.length} Qs)...`
            : "Preparing question drafting...",
          progressFraction: 0.24,
          blueprintJson: allocations as unknown as Prisma.InputJsonValue,
          draftSectionsJson: [] as unknown as Prisma.InputJsonValue,
        },
      });
      return NextResponse.json({ ok: true, job: serializeJob(updated), artifact: null }, { headers: NOTEBOOK_HEADERS });
    }

    // Stage 3: Draft questions section by section (bounded batches <= 10 Qs)
    if (job.status === "DRAFTING_SECTIONS") {
      const allocations = (job.blueprintJson as unknown as SlotAllocation[]) ?? [];
      const draftBatches = buildDraftBatches(blueprint, allocations);
      const doneKeys = Array.isArray(job.draftSectionsJson) ? (job.draftSectionsJson as string[]) : [];
      const currentDrafts = Array.isArray(job.draftQuestionsJson)
        ? (job.draftQuestionsJson as unknown as DraftedQuestionStem[])
        : [];

      const nextBatch = draftBatches.find((b) => !doneKeys.includes(b.key));
      if (!nextBatch) {
        const updated = await db.notebookPaperJob.update({
          where: { id: job.id },
          data: {
            status: "WRITING_MARKING_SCHEMES",
            stageIndex: 4,
            markingCursor: 0,
            stageLabel: `Writing model answers & marking schemes (0/${currentDrafts.length})...`,
            progressFraction: 0.56,
          },
        });
        return NextResponse.json({ ok: true, job: serializeJob(updated), artifact: null }, { headers: NOTEBOOK_HEADERS });
      }

      const batchResult = await runStage3DraftSectionBatch({
        blueprint,
        batch: nextBatch,
        selectedSources,
        allChunks: selectedChunks,
        existingStems: currentDrafts.map((d) => d.questionText),
        signal,
        invokeModel: invokeNotebookServerModel,
      });

      const mergedDrafts = [...currentDrafts, ...batchResult].sort((a, b) => a.questionNumber - b.questionNumber);
      const nextDoneKeys = [...doneKeys, nextBatch.key];
      const upcomingBatch = draftBatches.find((b) => !nextDoneKeys.includes(b.key));
      const draftFraction = nextDoneKeys.length / Math.max(1, draftBatches.length);

      const updated = await db.notebookPaperJob.update({
        where: { id: job.id },
        data: {
          draftSectionsJson: nextDoneKeys as unknown as Prisma.InputJsonValue,
          draftQuestionsJson: mergedDrafts as unknown as Prisma.InputJsonValue,
          status: upcomingBatch ? "DRAFTING_SECTIONS" : "WRITING_MARKING_SCHEMES",
          stageIndex: upcomingBatch ? 3 : 4,
          markingCursor: upcomingBatch ? job.markingCursor : 0,
          stageLabel: upcomingBatch
            ? `Drafting ${upcomingBatch.sectionTitle} (${upcomingBatch.slots.length} Qs)...`
            : `Writing model answers & marking schemes (0/${mergedDrafts.length})...`,
          progressFraction: upcomingBatch ? 0.24 + draftFraction * 0.32 : 0.56,
        },
      });
      return NextResponse.json({ ok: true, job: serializeJob(updated), artifact: null }, { headers: NOTEBOOK_HEADERS });
    }

    // Stage 4: Write marking schemes & model answers (batches <= 3 Qs so long/case-study repairs stay under 8k TPM)
    if (job.status === "WRITING_MARKING_SCHEMES") {
      const allItems = (job.draftQuestionsJson as unknown as Array<DraftedQuestionStem | PaperQuestion>) ?? [];
      const cursor = Math.max(0, job.markingCursor);
      const batchSize = 3;
      const slice = allItems.slice(cursor, cursor + batchSize) as DraftedQuestionStem[];

      if (slice.length === 0) {
        const updated = await db.notebookPaperJob.update({
          where: { id: job.id },
          data: {
            status: "VERIFYING",
            stageIndex: 5,
            stageLabel: "Running independent verification & re-solving numericals...",
            progressFraction: 0.82,
          },
        });
        return NextResponse.json({ ok: true, job: serializeJob(updated), artifact: null }, { headers: NOTEBOOK_HEADERS });
      }

      const completedSlice = await runStage4WriteMarkingSchemesBatch({
        draftBatch: slice,
        selectedSources,
        allChunks: selectedChunks,
        signal,
        invokeModel: invokeNotebookServerModel,
      });

      const byNum = new Map(completedSlice.map((q) => [q.questionNumber, q]));
      const merged = allItems.map((it) => byNum.get(it.questionNumber) ?? it);
      const nextCursor = cursor + slice.length;
      const done = nextCursor >= allItems.length;
      const markFraction = nextCursor / Math.max(1, allItems.length);

      const updated = await db.notebookPaperJob.update({
        where: { id: job.id },
        data: {
          draftQuestionsJson: merged as unknown as Prisma.InputJsonValue,
          markingCursor: nextCursor,
          status: done ? "VERIFYING" : "WRITING_MARKING_SCHEMES",
          stageIndex: done ? 5 : 4,
          stageLabel: done
            ? "Running independent verification & re-solving numericals..."
            : `Writing model answers & marking schemes (${nextCursor}/${allItems.length})...`,
          progressFraction: done ? 0.82 : 0.56 + markFraction * 0.24,
        },
      });
      return NextResponse.json({ ok: true, job: serializeJob(updated), artifact: null }, { headers: NOTEBOOK_HEADERS });
    }

    // Stage 5: Independent verifier pass + targeted regeneration of failing questions only
    if (job.status === "VERIFYING") {
      const questions = (job.draftQuestionsJson as unknown as PaperQuestion[]) ?? [];
      const finalPaper = await runStage5VerifyAndRegenerate({
        blueprint,
        questions,
        selectedSources,
        allChunks: selectedChunks,
        signal,
        invokeModel: invokeNotebookServerModel,
      });

      const uniqueCitations = finalPaper.questions.flatMap((q) => q.citations);
      const artifactRow = await db.notebookGeneratedArtifact.create({
        data: {
          notebookId: notebook.id,
          userId: session.user.id,
          type: "QUESTION_PAPER",
          payload: finalPaper as unknown as Prisma.InputJsonValue,
          sourceIdsUsed: selectedSourceIds.length === 0 ? [] : selectedSources.map((s) => s.id),
          citationsJson: uniqueCitations as unknown as Prisma.InputJsonValue,
          updatedAtMs: BigInt(Date.now()),
        },
      });

      const updated = await db.notebookPaperJob.update({
        where: { id: job.id },
        data: {
          status: "COMPLETED",
          stageIndex: 5,
          stageLabel: finalPaper.verificationSummary.passed
            ? `Verified · ${finalPaper.totalMarks}/${finalPaper.totalMarks} marks ready`
            : `Completed with review note · ${finalPaper.totalMarks} marks`,
          progressFraction: 1,
          verifierReportJson: finalPaper.verificationSummary as unknown as Prisma.InputJsonValue,
          artifactId: artifactRow.id,
        },
      });

      return NextResponse.json(
        {
          ok: true,
          job: serializeJob(updated),
          artifact: {
            id: artifactRow.id,
            notebookId: artifactRow.notebookId,
            type: artifactRow.type,
            payload: artifactRow.payload,
            sourceIdsUsed: artifactRow.sourceIdsUsed,
            createdAtMs: artifactRow.createdAt.getTime(),
            updatedAtMs: Number(artifactRow.updatedAtMs),
            revision: artifactRow.revision,
          },
        },
        { headers: NOTEBOOK_HEADERS },
      );
    }

    return NextResponse.json({ ok: true, job: serializeJob(job), artifact: null }, { headers: NOTEBOOK_HEADERS });
  } catch (err) {
    const code = err instanceof NotebookAiReliabilityError ? err.code : "PAPER_STAGE_FAILED";
    const msg =
      err instanceof NotebookAiReliabilityError
        ? err.message
        : "Generation paused due to an unexpected error. Your progress is saved — tap Retry.";
    console.error("[papers/step] stage failed", {
      jobId: job.id,
      status: job.status,
      stageIndex: job.stageIndex,
      code,
      details: err instanceof NotebookAiReliabilityError ? err.details : undefined,
    });
    const failed = await db.notebookPaperJob.update({
      where: { id: job.id },
      data: {
        status: "FAILED",
        errorCode: code,
        errorMessage: msg,
        stageLabel: msg,
      },
    });
    return NextResponse.json(
      { ok: false, error: { code, message: msg }, job: serializeJob(failed) },
      { status: err instanceof NotebookAiReliabilityError ? err.status : 502, headers: NOTEBOOK_HEADERS },
    );
  }
}
