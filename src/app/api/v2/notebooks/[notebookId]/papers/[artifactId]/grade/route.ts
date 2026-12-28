import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  enforceNotebookAiLimits,
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import { NotebookAiReliabilityError } from "@/lib/notebooks/ai-reliability";
import { verifiedQuestionPaperSchema } from "@/lib/notebooks/paper-contracts";
import {
  gradePaperAnswers,
  gradePaperRequestSchema,
  PaperGradingError,
} from "@/lib/notebooks/paper-grading";
import { invokeNotebookServerModel } from "@/lib/notebooks/paper-invoker";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string; artifactId: string }> };

/**
 * Grades submitted exam answers for an owned `QUESTION_PAPER` artifact strictly against each
 * question's markingScheme and keyPoints. Enforces auth, ownership, daily AI limits, hard
 * `[0, question.marks]` clamping, and strict vision capability gating.
 */
export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;

  const limitCheck = await enforceNotebookAiLimits(session.user.id);
  if (!limitCheck.ok) return limitCheck.response;

  const { notebookId, artifactId } = await context.params;
  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  const artifact = await db.notebookGeneratedArtifact.findFirst({
    where: {
      id: artifactId,
      notebookId: notebook.id,
      userId: session.user.id,
      type: "QUESTION_PAPER",
      deletedAt: null,
    },
  });
  if (!artifact) {
    return notebookJsonError("PAPER_NOT_FOUND", "Question paper not found.", 404);
  }

  const parsedPaper = verifiedQuestionPaperSchema.safeParse(artifact.payload);
  if (!parsedPaper.success) {
    return notebookJsonError("PAPER_INVALID", "Stored question paper payload is invalid.", 422);
  }

  let rawBody: unknown;
  try {
    // Up to 4 MB to allow one compressed handwritten JPEG safely under Vercel's 4.5 MB limit.
    rawBody = await readBoundedJson(request, 4 * 1024 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not parse grading request.", 400);
  }

  const parsedReq = gradePaperRequestSchema.safeParse(rawBody);
  if (!parsedReq.success) {
    return notebookJsonError(
      "INVALID_GRADE_REQUEST",
      "Provide valid question numbers and answers to grade.",
      400,
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 50_000);
  try {
    const result = await gradePaperAnswers({
      questions: parsedPaper.data.questions,
      answers: parsedReq.data.answers,
      signal: controller.signal,
      invokeTextModel: invokeNotebookServerModel,
    });
    return NextResponse.json(
      {
        ok: true,
        grades: result.grades,
        visionUsed: result.visionUsed,
        dailyLimit: limitCheck.dailyLimit,
      },
      { headers: NOTEBOOK_HEADERS },
    );
  } catch (err) {
    if (err instanceof PaperGradingError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    if (err instanceof NotebookAiReliabilityError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError(
      "GRADING_FAILED",
      "Could not grade your written answers right now. Your attempt is saved locally — retry shortly.",
      502,
    );
  } finally {
    clearTimeout(timeout);
  }
}
