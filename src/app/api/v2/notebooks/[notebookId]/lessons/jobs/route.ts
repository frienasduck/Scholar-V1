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
import { AIProviderError } from "@/lib/ai/errors";
import { NotebookAiReliabilityError } from "@/lib/notebooks/ai-reliability";
import { createGeneralTopicSyntheticSources, SourceSelectionError } from "@/lib/notebooks/source-selection";
import { invokeNotebookServerModel } from "@/lib/notebooks/paper-invoker";
import {
  createLessonJobRequestSchema,
  type InteractiveLessonArtifact,
  type LessonModule,
  type LessonModuleState,
} from "@/lib/notebooks/lesson-contracts";
import { runFastBlueprintAndModule1 } from "@/lib/notebooks/lesson-pipeline";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string }> };

function serializeLessonJob(job: {
  id: string;
  notebookId: string;
  status: string;
  stageLabel: string;
  progressFraction: number;
  moduleStatesJson: unknown;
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
    stageLabel: job.stageLabel,
    progressFraction: job.progressFraction,
    moduleStates: Array.isArray(job.moduleStatesJson) ? job.moduleStatesJson : [],
    artifactId: job.artifactId,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    createdAtMs: job.createdAt.getTime(),
    updatedAtMs: job.updatedAt.getTime(),
  };
}

/**
 * Starts a resumable Interactive Micro-Lesson job:
 * 1. Generates a fast blueprint (5–6 modules with a Checkpoint quiz every 3–4 modules).
 * 2. Generates **Module 1 (Getting Started)** immediately so the student can start playing right away.
 * 3. Persists remaining modules as `PENDING` inside `NotebookLessonJob` for background/retry stepping.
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
    return notebookJsonError("INVALID_JSON", "Could not read lesson request.", 400);
  }

  const parsed = createLessonJobRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError(
      "INVALID_LESSON_REQUEST",
      "Select 1 to 10 ready PDFs to generate an interactive lesson.",
      400,
    );
  }

  const input = parsed.data;
  const isTopicOnly = input.selectedSourceIds.length === 0 && Boolean(input.topicPrompt?.trim());
  const focusPrompt = input.focusInstructions || notebook.customFocusPrompt;

  let allSources;
  let selectedChunks;
  let effectiveSelectedSourceIds: string[];
  if (isTopicOnly) {
    const syn = createGeneralTopicSyntheticSources({
      userId: session.user.id,
      notebookId: notebook.id,
      topicPrompt: input.topicPrompt!.trim(),
      focusInstructions: focusPrompt,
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

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(52_000)]);
  try {
    const existingCount = await db.notebookGeneratedArtifact.count({
      where: { notebookId: notebook.id, userId: session.user.id, type: "INTERACTIVE_LESSON", deletedAt: null },
    });
    const lessonVersion = input.regenerate ? existingCount + 1 : Math.max(1, existingCount + 1);

    const { blueprint, module1, selectedSources } = await runFastBlueprintAndModule1({
      userId: session.user.id,
      notebookId: notebook.id,
      allSources,
      allChunks: selectedChunks,
      selectedSourceIds: effectiveSelectedSourceIds,
      focusInstructions: focusPrompt,
      invokeModel: invokeNotebookServerModel,
      signal,
    });

    const modules: LessonModule[] = blueprint.modules.map((bp, idx) =>
      idx === 0
        ? module1
        : {
            index: bp.index,
            title: bp.title,
            summary: bp.summary,
            isCheckpoint: bp.isCheckpoint,
            status: "PENDING",
            errorMessage: null,
            cards: [],
          },
    );

    const moduleStates: LessonModuleState[] = modules.map((m) => ({
      index: m.index,
      status: m.status,
      errorMessage: null,
    }));

    const nowMs = Date.now();
    const storedBlueprint = isTopicOnly
      ? { ...blueprint, topicPrompt: input.topicPrompt!.trim() }
      : blueprint;
    const payload: InteractiveLessonArtifact = {
      lessonVersion,
      title: blueprint.title,
      iconKey: blueprint.iconKey,
      overview: blueprint.overview,
      sourceIdsUsed: isTopicOnly ? [] : selectedSources.map((s) => s.id),
      selectedSourceNames: selectedSources.map((s) => s.displayName),
      generalTopicNotFromSources: isTopicOnly,
      userGoal: notebook.userGoal,
      familiarityLevel: notebook.familiarityLevel,
      modules,
      createdAtMs: nowMs,
    };

    const artifact = await db.notebookGeneratedArtifact.create({
      data: {
        notebookId: notebook.id,
        userId: session.user.id,
        type: "INTERACTIVE_LESSON",
        payload: payload as unknown as Prisma.InputJsonValue,
        sourceIdsUsed: payload.sourceIdsUsed,
        citationsJson: [] as unknown as Prisma.InputJsonValue,
        updatedAtMs: BigInt(nowMs),
      },
    });

    const readyCount = modules.filter((m) => m.status === "READY").length;
    const job = await db.notebookLessonJob.create({
      data: {
        notebookId: notebook.id,
        userId: session.user.id,
        status: readyCount >= modules.length ? "COMPLETED" : "READY_PARTIAL",
        stageLabel: `Module 1 ready! Writing remaining ${modules.length - readyCount} module(s)...`,
        progressFraction: readyCount / Math.max(1, modules.length),
        selectedSourceIdsJson: payload.sourceIdsUsed as unknown as Prisma.InputJsonValue,
        blueprintJson: storedBlueprint as unknown as Prisma.InputJsonValue,
        modulesJson: modules as unknown as Prisma.InputJsonValue,
        moduleStatesJson: moduleStates as unknown as Prisma.InputJsonValue,
        artifactId: artifact.id,
      },
    });

    return NextResponse.json(
      {
        ok: true,
        job: serializeLessonJob(job),
        artifact: {
          id: artifact.id,
          notebookId: artifact.notebookId,
          type: artifact.type,
          payload: artifact.payload,
          sourceIdsUsed: artifact.sourceIdsUsed,
          createdAtMs: artifact.createdAt.getTime(),
          updatedAtMs: Number(artifact.updatedAtMs),
          revision: artifact.revision,
        },
        dailyLimit: limitCheck.dailyLimit,
      },
      { status: 201, headers: NOTEBOOK_HEADERS },
    );
  } catch (err) {
    if (err instanceof SourceSelectionError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    if (err instanceof NotebookAiReliabilityError) {
      console.warn("[Notebooks lesson reliability error]", { code: err.code, details: err.details?.slice(0, 6) });
      return notebookJsonError(err.code, err.message, err.status);
    }
    if (err instanceof AIProviderError) {
      return notebookJsonError(err.code, err.message, err.status, err.retryAfterSeconds);
    }
    console.warn("[Notebooks lesson blueprint error]", err instanceof Error ? err.message : String(err));
    return notebookJsonError("LESSON_BLUEPRINT_FAILED", "Could not generate lesson blueprint. Please retry.", 502);
  }
}
