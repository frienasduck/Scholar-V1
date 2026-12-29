import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  enforceNotebookAiLimits,
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { createGeneralTopicSyntheticSources, SourceSelectionError } from "@/lib/notebooks/source-selection";
import {
  buildPaperBlueprint,
  createPaperJobRequestSchema,
  PaperBlueprintError,
} from "@/lib/notebooks/paper-contracts";
import { runStage1ReadSources } from "@/lib/notebooks/paper-pipeline";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ notebookId: string }> };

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

export async function GET(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;
  const { notebookId } = await context.params;
  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  const jobs = await db.notebookPaperJob.findMany({
    where: { notebookId: notebook.id, userId: session.user.id },
    orderBy: { createdAt: "desc" },
    take: 15,
  });

  return NextResponse.json(
    { ok: true, jobs: jobs.map(serializeJob) },
    { headers: NOTEBOOK_HEADERS },
  );
}

/**
 * Starts a staged, resumable 5-stage Question Paper Factory job.
 * Consumes 1 Notebook AI generation credit (configurable 30/day default, zero paywalls).
 */
export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;

  const limitCheck = await enforceNotebookAiLimits(session.user.id);
  if (!limitCheck.ok) return limitCheck.response;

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
    return notebookJsonError("INVALID_JSON", "Could not read paper request.", 400);
  }

  const parsed = createPaperJobRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError(
      "INVALID_PAPER_REQUEST",
      "Select 1 to 10 ready PDFs and valid paper preset/marks settings.",
      400,
    );
  }

  const input = parsed.data;
  const isTopicOnly = input.selectedSourceIds.length === 0 && Boolean(input.topicPrompt?.trim());
  let blueprint;
  try {
    blueprint = buildPaperBlueprint({
      presetId: input.presetId,
      difficulty: input.difficulty,
      totalMarks: input.totalMarks,
      timeMinutes: input.timeMinutes,
      questionTypes: input.questionTypes,
      focusInstructions: input.focusInstructions,
      title: input.title,
      topicPrompt: isTopicOnly ? input.topicPrompt?.trim() : undefined,
    });
  } catch (err) {
    if (err instanceof PaperBlueprintError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("BLUEPRINT_FAILED", "Could not build exam blueprint.", 400);
  }

  // Stage 1 — Hard server boundary over ONLY selectedSourceIds (or explicit topicPrompt when 0 PDFs)
  let allSources;
  let selectedChunks;
  let effectiveSelectedSourceIds: string[];
  if (isTopicOnly) {
    const syn = createGeneralTopicSyntheticSources({
      userId: session.user.id,
      notebookId: notebook.id,
      topicPrompt: input.topicPrompt!.trim(),
      focusInstructions: input.focusInstructions,
    });
    allSources = syn.sources;
    selectedChunks = syn.chunks;
    effectiveSelectedSourceIds = syn.selectedSourceIds;
  } else {
    [allSources, selectedChunks] = await Promise.all([
      db.notebookSource.findMany({
        where: { notebookId: notebook.id, userId: session.user.id, deletedAt: null },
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
          sourceId: { in: input.selectedSourceIds },
        },
        orderBy: [{ sourceId: "asc" }, { chunkIndex: "asc" }],
      }),
    ]);
    effectiveSelectedSourceIds = input.selectedSourceIds;
  }

  let bundle;
  try {
    bundle = runStage1ReadSources({
      userId: session.user.id,
      notebookId: notebook.id,
      allSources,
      allChunks: selectedChunks,
      selectedSourceIds: effectiveSelectedSourceIds,
      query: input.focusInstructions,
    });
  } catch (err) {
    if (err instanceof SourceSelectionError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("SOURCE_SELECTION_FAILED", "Could not validate selected PDFs.", 500);
  }

  const job = await db.notebookPaperJob.create({
    data: {
      notebookId: notebook.id,
      userId: session.user.id,
      status: "ALLOCATING_BLUEPRINT",
      stageIndex: 2,
      totalStages: 5,
      stageLabel: isTopicOnly
        ? `Preparing topic "${input.topicPrompt!.trim()}". Allocating ${blueprint.totalMarks} marks...`
        : `Read ${bundle.selectedSources.length} PDF(s). Allocating ${blueprint.totalMarks} marks across topics...`,
      progressFraction: 0.14,
      configJson: blueprint as unknown as Prisma.InputJsonValue,
      selectedSourceIdsJson: (isTopicOnly ? [] : bundle.selectedSources.map((s) => s.id)) as unknown as Prisma.InputJsonValue,
      draftSectionsJson: [] as unknown as Prisma.InputJsonValue,
      draftQuestionsJson: [] as unknown as Prisma.InputJsonValue,
      markingCursor: 0,
    },
  });

  return NextResponse.json(
    {
      ok: true,
      job: serializeJob(job),
      dailyLimit: limitCheck.dailyLimit,
    },
    { status: 201, headers: NOTEBOOK_HEADERS },
  );
}
