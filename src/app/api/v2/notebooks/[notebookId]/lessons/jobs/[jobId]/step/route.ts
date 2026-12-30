import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { NotebookAiReliabilityError } from "@/lib/notebooks/ai-reliability";
import { invokeNotebookServerModel } from "@/lib/notebooks/paper-invoker";
import { createGeneralTopicSyntheticSources } from "@/lib/notebooks/source-selection";
import {
  stepLessonJobRequestSchema,
  type InteractiveLessonArtifact,
  type LessonBlueprint,
  type LessonModule,
  type LessonModuleState,
} from "@/lib/notebooks/lesson-contracts";
import { runGenerateSingleModule } from "@/lib/notebooks/lesson-pipeline";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string; jobId: string }> };

function serializeJob(job: {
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
 * Generates ONE pending (or explicitly retried failed) module inside an existing lesson job.
 * Reads the notebook's LATEST `userGoal` & `familiarityLevel` so Module 1's diagnostic answers
 * dynamically adapt every subsequent module!
 */
export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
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

  let bodyRaw: unknown = {};
  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      bodyRaw = JSON.parse(text);
    }
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Invalid module step request.", 400);
  }
  const parsedBody = stepLessonJobRequestSchema.safeParse(bodyRaw);
  const reqOpts = parsedBody.success ? parsedBody.data : {};

  const blueprint = job.blueprintJson as unknown as LessonBlueprint | null;
  if (!blueprint || !Array.isArray(blueprint.modules) || blueprint.modules.length === 0) {
    return notebookJsonError("BLUEPRINT_MISSING", "Lesson blueprint is missing.", 422);
  }

  const modules: LessonModule[] = Array.isArray(job.modulesJson)
    ? (job.modulesJson as unknown as LessonModule[])
    : [];
  const moduleStates: LessonModuleState[] = Array.isArray(job.moduleStatesJson)
    ? (job.moduleStatesJson as unknown as LessonModuleState[])
    : modules.map((m) => ({ index: m.index, status: m.status, errorMessage: m.errorMessage ?? null }));

  const targetIndex =
    reqOpts.retryModuleIndex ??
    reqOpts.moduleIndex ??
    modules.find((m) => m.status === "PENDING")?.index;

  if (!targetIndex) {
    const readyCount = modules.filter((m) => m.status === "READY").length;
    const finalized = await db.notebookLessonJob.update({
      where: { id: job.id },
      data: {
        status: readyCount >= modules.length ? "COMPLETED" : "READY_PARTIAL",
        stageLabel: readyCount >= modules.length ? "All modules ready!" : `${readyCount}/${modules.length} modules ready.`,
        progressFraction: readyCount / Math.max(1, modules.length),
      },
    });
    const artifact = job.artifactId
      ? await db.notebookGeneratedArtifact.findFirst({ where: { id: job.artifactId, userId: session.user.id } })
      : null;
    return NextResponse.json(
      {
        ok: true,
        job: serializeJob(finalized),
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

  const modBp = blueprint.modules.find((m) => m.index === targetIndex);
  if (!modBp) {
    return notebookJsonError("MODULE_NOT_FOUND", `Module ${targetIndex} not found in blueprint.`, 404);
  }

  const selectedSourceIds = Array.isArray(job.selectedSourceIdsJson)
    ? (job.selectedSourceIdsJson as string[]).filter((s) => typeof s === "string")
    : [];

  let selectedSources;
  let selectedChunks;
  let effectiveSelectedSourceIds = selectedSourceIds;
  if (selectedSourceIds.length === 0) {
    const bpWithTopic = blueprint as LessonBlueprint & { topicPrompt?: string };
    const topicPrompt = bpWithTopic.topicPrompt?.trim() || notebook.title;
    const syn = createGeneralTopicSyntheticSources({
      userId: session.user.id,
      notebookId: notebook.id,
      topicPrompt,
      focusInstructions: notebook.customFocusPrompt,
    });
    selectedSources = syn.sources;
    selectedChunks = syn.chunks;
    effectiveSelectedSourceIds = syn.selectedSourceIds;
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

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(52_000)]);
  try {
    const generated = await runGenerateSingleModule({
      blueprint,
      moduleBlueprint: modBp,
      userId: session.user.id,
      notebookId: notebook.id,
      allSources: selectedSources,
      allChunks: selectedChunks,
      selectedSourceIds: effectiveSelectedSourceIds,
      userGoal: notebook.userGoal,
      familiarityLevel: notebook.familiarityLevel,
      customFocusPrompt: notebook.customFocusPrompt,
      invokeModel: invokeNotebookServerModel,
      signal,
    });

    const nextModules = modules.map((m) => (m.index === targetIndex ? generated : m));
    const nextStates: LessonModuleState[] = moduleStates.map((s) =>
      s.index === targetIndex ? { index: targetIndex, status: "READY", errorMessage: null } : s,
    );
    const readyCount = nextModules.filter((m) => m.status === "READY").length;
    const allDone = readyCount >= nextModules.length;
    const nowMs = Date.now();

    let updatedArtifact: Awaited<ReturnType<typeof db.notebookGeneratedArtifact.update>> | null = null;
    if (job.artifactId) {
      const existingArt = await db.notebookGeneratedArtifact.findFirst({
        where: { id: job.artifactId, userId: session.user.id, deletedAt: null },
      });
      if (existingArt) {
        const currentPayload = existingArt.payload as unknown as InteractiveLessonArtifact;
        const mergedPayload: InteractiveLessonArtifact = {
          ...currentPayload,
          userGoal: notebook.userGoal,
          familiarityLevel: notebook.familiarityLevel,
          modules: nextModules,
        };
        updatedArtifact = await db.notebookGeneratedArtifact.update({
          where: { id: existingArt.id },
          data: {
            payload: mergedPayload as unknown as Prisma.InputJsonValue,
            updatedAtMs: BigInt(nowMs),
            revision: { increment: 1 },
          },
        });
      }
    }

    const updatedJob = await db.notebookLessonJob.update({
      where: { id: job.id },
      data: {
        status: allDone ? "COMPLETED" : "READY_PARTIAL",
        stageLabel: allDone
          ? "All modules ready for offline study!"
          : `Module ${targetIndex} ready (${readyCount}/${nextModules.length})...`,
        progressFraction: readyCount / Math.max(1, nextModules.length),
        modulesJson: nextModules as unknown as Prisma.InputJsonValue,
        moduleStatesJson: nextStates as unknown as Prisma.InputJsonValue,
        errorCode: null,
        errorMessage: null,
      },
    });

    return NextResponse.json(
      {
        ok: true,
        job: serializeJob(updatedJob),
        artifact: updatedArtifact
          ? {
              id: updatedArtifact.id,
              notebookId: updatedArtifact.notebookId,
              type: updatedArtifact.type,
              payload: updatedArtifact.payload,
              sourceIdsUsed: updatedArtifact.sourceIdsUsed,
              createdAtMs: updatedArtifact.createdAt.getTime(),
              updatedAtMs: Number(updatedArtifact.updatedAtMs),
              revision: updatedArtifact.revision,
            }
          : null,
      },
      { headers: NOTEBOOK_HEADERS },
    );
  } catch (err) {
    // Isolate failure to ONLY this module so all other READY modules keep working & this one can be retried alone!
    const errMsg = err instanceof Error ? err.message.slice(0, 320) : "Module generation failed. Tap Retry.";
    console.warn("[Notebooks lesson module error]", {
      jobId: job.id,
      moduleIndex: targetIndex,
      code: err instanceof NotebookAiReliabilityError ? err.code : "MODULE_FAILED",
      details: err instanceof NotebookAiReliabilityError ? err.details?.slice(0, 8) : undefined,
      message: errMsg,
    });
    const nextModules = modules.map((m) =>
      m.index === targetIndex ? { ...m, status: "FAILED" as const, errorMessage: errMsg } : m,
    );
    const nextStates: LessonModuleState[] = moduleStates.map((s) =>
      s.index === targetIndex ? { index: targetIndex, status: "FAILED", errorMessage: errMsg } : s,
    );
    const readyCount = nextModules.filter((m) => m.status === "READY").length;
    const updatedJob = await db.notebookLessonJob.update({
      where: { id: job.id },
      data: {
        status: "READY_PARTIAL",
        stageLabel: `Module ${targetIndex} paused — tap Retry module anytime.`,
        progressFraction: readyCount / Math.max(1, nextModules.length),
        modulesJson: nextModules as unknown as Prisma.InputJsonValue,
        moduleStatesJson: nextStates as unknown as Prisma.InputJsonValue,
      },
    });
    const artifact = job.artifactId
      ? await db.notebookGeneratedArtifact.findFirst({ where: { id: job.artifactId, userId: session.user.id } })
      : null;
    if (artifact) {
      const currentPayload = artifact.payload as unknown as InteractiveLessonArtifact;
      await db.notebookGeneratedArtifact.update({
        where: { id: artifact.id },
        data: {
          payload: { ...currentPayload, modules: nextModules } as unknown as Prisma.InputJsonValue,
          updatedAtMs: BigInt(Date.now()),
          revision: { increment: 1 },
        },
      });
    }
    return NextResponse.json(
      { ok: false, job: serializeJob(updatedJob), error: { code: "MODULE_FAILED", message: errMsg } },
      { status: 502, headers: NOTEBOOK_HEADERS },
    );
  }
}
