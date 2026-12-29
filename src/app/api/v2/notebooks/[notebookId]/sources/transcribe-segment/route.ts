import { NextRequest, NextResponse } from "next/server";
import { AIRequestBodyError, readBoundedMultipartForm } from "@/lib/ai/request";
import {
  enforceNotebookAiLimits,
  getOwnedNotebook,
  NOTEBOOK_HEADERS,
  notebookJsonError,
  requireNotebookSession,
} from "@/lib/notebooks/auth";
import {
  ALLOWED_AUDIO_MIME_TYPES,
  MAX_AUDIO_MULTIPART_BYTES,
  MAX_AUDIO_SEGMENT_BYTES,
  chunkTimestampedCues,
  shiftTranscriptionSegments,
  type WhisperSegmentInput,
} from "@/lib/notebooks/media-sources";

export const runtime = "nodejs";
export const maxDuration = 60;

type Context = { params: Promise<{ notebookId: string }> };

const ALLOWED_AUDIO_EXTENSIONS = [".m4a", ".mp4", ".aac", ".webm", ".ogg", ".wav", ".mp3"];

function isAllowedAudioFile(file: File): boolean {
  const mime = (file.type ?? "").split(";")[0].trim().toLowerCase();
  if (ALLOWED_AUDIO_MIME_TYPES.has(mime)) return true;
  if (!mime || mime === "application/octet-stream") {
    const lowerName = (file.name ?? "").toLowerCase();
    return ALLOWED_AUDIO_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
  }
  return false;
}

export async function POST(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;

  const { notebookId } = await context.params;
  const notebook = await getOwnedNotebook(session.user.id, notebookId);
  if (!notebook) {
    return notebookJsonError("NOTEBOOK_NOT_FOUND", "Notebook not found.", 404);
  }

  const limit = await enforceNotebookAiLimits(session.user.id);
  if (!limit.ok) return limit.response;

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (!groqKey) {
    return notebookJsonError(
      "STT_NOT_CONFIGURED",
      "Audio transcription is not configured on this server.",
      503,
    );
  }

  let data: FormData;
  try {
    data = await readBoundedMultipartForm(request, MAX_AUDIO_MULTIPART_BYTES);
  } catch (err) {
    if (err instanceof AIRequestBodyError) {
      return notebookJsonError("PAYLOAD_TOO_LARGE", err.message, err.status);
    }
    return notebookJsonError("INVALID_MULTIPART", "Could not read audio upload.", 400);
  }

  const audio = data.get("audio");
  if (!(audio instanceof File) || audio.size === 0 || audio.size > MAX_AUDIO_SEGMENT_BYTES || !isAllowedAudioFile(audio)) {
    return notebookJsonError(
      "INVALID_AUDIO",
      `Provide a supported audio segment smaller than ${(MAX_AUDIO_SEGMENT_BYTES / 1_000_000).toFixed(1)} MB.`,
      400,
    );
  }

  const rawOffset = Number(data.get("offsetSeconds") ?? 0);
  const offsetSeconds = Number.isFinite(rawOffset) && rawOffset >= 0 && rawOffset <= 86_400 ? rawOffset : 0;
  const rawIndex = Number(data.get("segmentIndex") ?? 0);
  const segmentIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex <= 200 ? rawIndex : 0;

  const form = new FormData();
  form.set("file", audio, audio.name || `segment-${segmentIndex}.m4a`);
  form.set("model", process.env.GROQ_STT_MODEL?.trim() || "whisper-large-v3-turbo");
  form.set("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");

  try {
    const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${groqKey}` },
      body: form,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(50_000)]),
    });

    if (!response.ok) {
      return notebookJsonError(
        response.status === 429 ? "RATE_LIMITED" : "TRANSCRIPTION_FAILED",
        response.status === 429
          ? "Transcription service is busy. Your audio is saved locally — please retry shortly."
          : "Could not transcribe this audio segment. Your recording is safely saved on your device.",
        response.status === 429 ? 429 : 502,
      );
    }

    const result = (await response.json()) as {
      text?: string;
      duration?: number;
      segments?: WhisperSegmentInput[];
    };

    const durationSec = Number.isFinite(result.duration) ? Math.max(0, Number(result.duration)) : 0;
    const cues = shiftTranscriptionSegments(
      result.segments,
      offsetSeconds,
      result.text ?? "",
      durationSec,
    );

    if (cues.length === 0) {
      return notebookJsonError(
        "NO_SPEECH_DETECTED",
        "No clear speech was detected in this audio segment.",
        422,
      );
    }

    const chunks = chunkTimestampedCues(cues, { sourceLabel: `Part ${segmentIndex + 1}` });
    return NextResponse.json(
      {
        ok: true,
        segmentIndex,
        offsetSeconds,
        durationSec,
        text: cues.map((c) => c.text).join(" "),
        cues,
        chunks,
      },
      { headers: NOTEBOOK_HEADERS },
    );
  } catch (err) {
    const aborted =
      request.signal.aborted ||
      (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    return notebookJsonError(
      aborted ? "TRANSCRIPTION_TIMEOUT" : "NETWORK_ERROR",
      aborted
        ? "Transcription timed out. Your audio is safely saved locally — retry to resume."
        : "Lost connection during transcription. Your audio is saved locally — retry to resume.",
      aborted ? 504 : 502,
    );
  }
}
