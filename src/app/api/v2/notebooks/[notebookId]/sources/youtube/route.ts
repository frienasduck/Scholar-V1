import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import {
  YouTubeTranscriptError,
  extractYouTubeVideoId,
  fetchYouTubeTranscript,
} from "@/lib/notebooks/media-sources";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ notebookId: string }> };

const youtubeRequestSchema = z
  .object({
    url: z.string().trim().min(5).max(500),
  })
  .strict();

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
    raw = await readBoundedJson(request, 8 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read YouTube request.", 400);
  }

  const parsed = youtubeRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "INVALID_URL",
          message: "Enter a valid YouTube video URL.",
          allowManualPaste: true,
        },
      },
      { status: 400, headers: NOTEBOOK_HEADERS },
    );
  }

  const videoId = extractYouTubeVideoId(parsed.data.url);
  if (!videoId) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "INVALID_URL",
          message: "Only standard YouTube video links (youtube.com / youtu.be) are supported.",
          allowManualPaste: true,
        },
      },
      { status: 400, headers: NOTEBOOK_HEADERS },
    );
  }

  try {
    const transcript = await fetchYouTubeTranscript(
      videoId,
      AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
    );
    return NextResponse.json(
      {
        ok: true,
        ...transcript,
      },
      { headers: NOTEBOOK_HEADERS },
    );
  } catch (err) {
    if (err instanceof YouTubeTranscriptError) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            allowManualPaste: err.allowManualPaste,
          },
        },
        { status: err.status, headers: NOTEBOOK_HEADERS },
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "UPSTREAM_ERROR",
          message: "Could not fetch YouTube captions right now. Paste the transcript manually to continue.",
          allowManualPaste: true,
        },
      },
      { status: 502, headers: NOTEBOOK_HEADERS },
    );
  }
}
