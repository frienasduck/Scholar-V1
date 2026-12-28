import "server-only";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser } from "@/lib/auth/session";
import { mutationOrigin } from "@/lib/resources/http";
import { enforceRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import {
  getDailyNotebookAiLimit,
  NOTEBOOK_AI_BURST_PER_MIN,
  NOTEBOOK_AI_HOURLY_LIMIT,
} from "./contracts";

export const NOTEBOOK_HEADERS = { "Cache-Control": "private, no-store" };

export function notebookJsonError(code: string, message: string, status: number, retryAfterSeconds?: number) {
  return NextResponse.json(
    { ok: false, error: { code, message } },
    {
      status,
      headers: {
        ...NOTEBOOK_HEADERS,
        ...(retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : {}),
      },
    },
  );
}

/**
 * Class-agnostic session & origin guard for all `/api/v2/notebooks/*` endpoints.
 * Zero paywalls or class restrictions — checks authentication and origin only.
 */
export async function requireNotebookSession(
  request: Request,
  options: { checkOrigin?: boolean } = {},
) {
  if (options.checkOrigin && !mutationOrigin(request)) {
    return {
      ok: false as const,
      response: notebookJsonError("ORIGIN_REJECTED", "Open Scholar Notebooks from Scholar.", 403),
    };
  }
  let user: Awaited<ReturnType<typeof getSessionUser>>;
  try {
    user = await getSessionUser();
  } catch {
    return {
      ok: false as const,
      response: notebookJsonError("SESSION_UNAVAILABLE", "Scholar could not verify your session. Please retry.", 503),
    };
  }
  if (!user) {
    return {
      ok: false as const,
      response: notebookJsonError("AUTH_REQUIRED", "Sign in to access your notebooks.", 401),
    };
  }
  return { ok: true as const, user };
}

/**
 * Per-user rate limits for Notebook AI generation (zero paywalls):
 * - Burst: 10 requests / minute
 * - Hourly: 20 requests / hour
 * - Daily: configurable via NOTEBOOK_DAILY_AI_GENERATIONS (default: 30 / 24h)
 */
export async function enforceNotebookAiLimits(userId: string) {
  const dailyLimit = getDailyNotebookAiLimit();
  try {
    await enforceRateLimit(userId, "notebook-ai-burst", NOTEBOOK_AI_BURST_PER_MIN, 60_000);
    await enforceRateLimit(userId, "notebook-ai-hourly", NOTEBOOK_AI_HOURLY_LIMIT, 60 * 60_000);
    await enforceRateLimit(`notebook-ai-daily:${userId}`, "notebook-ai-daily", dailyLimit, 24 * 60 * 60_000);
    return { ok: true as const, dailyLimit };
  } catch (error) {
    if (error instanceof RateLimitError) {
      return {
        ok: false as const,
        response: notebookJsonError(
          "RATE_LIMITED",
          `Daily or burst Notebook AI limit reached (${dailyLimit} generations per day). Please wait and try again.`,
          429,
          error.retryAfterSeconds,
        ),
      };
    }
    return {
      ok: false as const,
      response: notebookJsonError("ACCESS_CHECK_FAILED", "Could not verify Notebook AI rate limit.", 503),
    };
  }
}

export async function getOwnedNotebook(userId: string, notebookId: string) {
  return db.studyNotebook.findFirst({
    where: { id: notebookId, userId, deletedAt: null },
  });
}

export async function getOwnedSource(userId: string, notebookId: string, sourceId: string) {
  return db.notebookSource.findFirst({
    where: { id: sourceId, notebookId, userId, deletedAt: null },
    include: { ingestionJob: true },
  });
}
