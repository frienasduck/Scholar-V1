import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import { generateScholarGroqText } from "@/lib/ai/scholar-groq";
import { streamLamSmartRoutedText } from "@/lib/live-tutor/providers";
import {
  enforceNotebookAiLimits,
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { NotebookAiReliabilityError } from "@/lib/notebooks/ai-reliability";
import { createGeneralTopicSyntheticSources, SourceSelectionError } from "@/lib/notebooks/source-selection";
import { quizGenerateRequestSchema } from "@/lib/notebooks/study-tools-contracts";
import {
  runGenerateQuizQuestions,
  runGenerateQuizTopics,
} from "@/lib/notebooks/study-tools-pipeline";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string }> };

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
    raw = await readBoundedJson(request, 64 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read quiz request.", 400);
  }

  const parsed = quizGenerateRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_QUIZ_REQUEST", "Select 1 to 10 PDF sources and a valid quiz mode.", 400);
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
    allSources = await db.notebookSource.findMany({
      where: { notebookId: notebook.id, userId: session.user.id, deletedAt: null },
      select: {
        id: true,
        notebookId: true,
        userId: true,
        displayName: true,
        extractionStatus: true,
        extractedCharCount: true,
      },
    });
    // Hard server-side filter: load chunks ONLY for selectedSourceIds.
    selectedChunks = await db.notebookSourceChunk.findMany({
      where: {
        notebookId: notebook.id,
        userId: session.user.id,
        sourceId: { in: input.selectedSourceIds },
      },
      orderBy: [{ sourceId: "asc" }, { chunkIndex: "asc" }],
    });
    effectiveSelectedSourceIds = input.selectedSourceIds;
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(55_000)]);
  const invokeModel = async (
    candidate: { provider: string; model: string },
    msgs: Array<{ role: "system" | "user" | "assistant"; content: string }>,
    sig: AbortSignal,
  ) => {
    if (candidate.provider === "groq") {
      return generateScholarGroqText({
        messages: msgs,
        model: candidate.model,
        temperature: 0.3,
        maxTokens: 6_500,
        jsonObject: true,
        signal: sig,
        singleAttempt: true,
      });
    }
    let collected = "";
    await streamLamSmartRoutedText({
      routingMode: "think",
      prompt: "",
      assistantMode: "study-studio",
      requestedProvider: candidate.provider,
      requestedModel: candidate.model,
      platformPremium: false,
      messages: msgs,
      temperature: 0.3,
      maxTokens: 6_500,
      signal: sig,
      onDelta: (delta) => {
        collected += delta;
      },
    });
    return collected;
  };

  try {
    if (input.mode === "TOPICS") {
      const result = await runGenerateQuizTopics({
        userId: session.user.id,
        notebookId: notebook.id,
        notebookTitle: notebook.title,
        allSources,
        allChunks: selectedChunks,
        selectedSourceIds: effectiveSelectedSourceIds,
        userGoal: notebook.userGoal,
        familiarityLevel: notebook.familiarityLevel,
        focusInstructions: focusPrompt,
        invokeModel,
        signal,
      });
      if (isTopicOnly) {
        result.artifact.sourceIdsUsed = [];
      }

      const artifact = await db.notebookGeneratedArtifact.create({
        data: {
          notebookId: notebook.id,
          userId: session.user.id,
          type: "QUIZ_TOPICS",
          payload: result.artifact as unknown as Prisma.InputJsonValue,
          sourceIdsUsed: result.artifact.sourceIdsUsed,
          citationsJson: [] as unknown as Prisma.InputJsonValue,
          updatedAtMs: BigInt(Date.now()),
        },
      });

      return NextResponse.json(
        {
          ok: true,
          artifact: {
            id: artifact.id,
            notebookId: artifact.notebookId,
            type: artifact.type,
            payload: artifact.payload,
            sourceIdsUsed: artifact.sourceIdsUsed,
            citations: artifact.citationsJson,
            createdAtMs: artifact.createdAt.getTime(),
            updatedAtMs: Number(artifact.updatedAtMs),
            revision: artifact.revision,
          },
          meta: {
            strategy: "quiz_topics",
            provider: result.provider,
            model: result.model,
            repairAttempted: result.repairAttempted,
            fallbackUsed: result.fallbackUsed,
            dailyLimit: limitCheck.dailyLimit,
          },
        },
        { status: 201, headers: NOTEBOOK_HEADERS },
      );
    }

    const result = await runGenerateQuizQuestions({
      userId: session.user.id,
      notebookId: notebook.id,
      notebookTitle: notebook.title,
      allSources,
      allChunks: selectedChunks,
      selectedSourceIds: effectiveSelectedSourceIds,
      topicId: input.topicId,
      topicTitle: input.topicTitle,
      questionCount: input.questionCount,
      userGoal: notebook.userGoal,
      familiarityLevel: notebook.familiarityLevel,
      focusInstructions: focusPrompt,
      invokeModel,
      signal,
    });
    if (isTopicOnly) {
      result.artifact.sourceIdsUsed = [];
    }

    const artifact = await db.notebookGeneratedArtifact.create({
      data: {
        notebookId: notebook.id,
        userId: session.user.id,
        type: "QUIZ_SET",
        payload: result.artifact as unknown as Prisma.InputJsonValue,
        sourceIdsUsed: result.artifact.sourceIdsUsed,
        citationsJson: result.artifact.citations as unknown as Prisma.InputJsonValue,
        updatedAtMs: BigInt(Date.now()),
      },
    });

    return NextResponse.json(
      {
        ok: true,
        artifact: {
          id: artifact.id,
          notebookId: artifact.notebookId,
          type: artifact.type,
          payload: artifact.payload,
          sourceIdsUsed: artifact.sourceIdsUsed,
          citations: artifact.citationsJson,
          createdAtMs: artifact.createdAt.getTime(),
          updatedAtMs: Number(artifact.updatedAtMs),
          revision: artifact.revision,
        },
        meta: {
          strategy: "quiz_questions",
          provider: result.provider,
          model: result.model,
          repairAttempted: result.repairAttempted,
          fallbackUsed: result.fallbackUsed,
          dailyLimit: limitCheck.dailyLimit,
        },
      },
      { status: 201, headers: NOTEBOOK_HEADERS },
    );
  } catch (err) {
    if (err instanceof SourceSelectionError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    if (err instanceof NotebookAiReliabilityError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("QUIZ_GENERATION_FAILED", "Could not generate quiz. Please retry.", 502);
  }
}
