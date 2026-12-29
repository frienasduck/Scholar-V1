import { estimateTokens } from "./chunking";
import { MIN_CHARS_PER_PAGE_SCANNED } from "./contracts";

export const MAX_AUDIO_SEGMENT_BYTES = 3_600_000; // ~3.43 MB, safely under Vercel's 4.5 MB cap
export const MAX_AUDIO_MULTIPART_BYTES = 4 * 1024 * 1024;
export const AUDIO_SEGMENT_MAX_DURATION_SEC = 480; // 8 minutes per part

export const ALLOWED_AUDIO_MIME_TYPES = new Set([
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/webm",
]);

export const YOUTUBE_CAPTION_METHOD_NOTE =
  "Scholar checks YouTube's public caption tracks directly on the server. Private, uncaptioned, or restricted videos cannot be fetched automatically; when that happens, you can paste the transcript manually.";

export interface TimestampedCue {
  startSec: number;
  endSec: number;
  text: string;
}

export interface TranscriptChunk {
  chunkIndex: number;
  pageStart: number; // 1-based minute index for compatibility with page-based tools
  pageEnd: number;
  heading: string;
  contentText: string;
  tokenEstimate: number;
  startSec: number;
  endSec: number;
}

export type YouTubeErrorCode =
  | "INVALID_URL"
  | "NO_CAPTIONS"
  | "VIDEO_UNAVAILABLE"
  | "TRANSCRIPT_BLOCKED"
  | "UPSTREAM_ERROR";

export class YouTubeTranscriptError extends Error {
  constructor(
    public readonly code: YouTubeErrorCode,
    message: string,
    public readonly status: number,
    public readonly allowManualPaste: boolean = true,
  ) {
    super(message);
    this.name = "YouTubeTranscriptError";
  }
}

export function formatTimestampSec(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${ss}`;
  }
  return `${mins}:${ss}`;
}

export function parseTimestampLabel(label: string): number | null {
  const cleaned = label.trim();
  const match = cleaned.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hrs = match[1] ? Number(match[1]) : 0;
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  if (!Number.isFinite(hrs) || !Number.isFinite(mins) || !Number.isFinite(secs)) return null;
  if (secs >= 60 || (match[1] && mins >= 60)) return null;
  return hrs * 3600 + mins * 60 + secs;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

function normalizeCueText(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function chunkTimestampedCues(
  cues: TimestampedCue[],
  options: { targetWindowSec?: number; maxTokens?: number; sourceLabel?: string } = {},
): TranscriptChunk[] {
  const targetWindowSec = options.targetWindowSec ?? 45;
  const maxTokens = options.maxTokens ?? 520;
  const ordered = cues
    .map((c) => ({
      startSec: Number.isFinite(c.startSec) ? Math.max(0, c.startSec) : 0,
      endSec: Number.isFinite(c.endSec) ? Math.max(c.startSec, c.endSec) : Math.max(0, c.startSec),
      text: c.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((c) => c.text.length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  if (ordered.length === 0) return [];

  const chunks: TranscriptChunk[] = [];
  let windowStart = ordered[0].startSec;
  let windowEnd = ordered[0].endSec;
  let lines: string[] = [];
  let tokenCount = 0;

  const flush = () => {
    if (lines.length === 0) return;
    const contentText = lines.join("\n").trim();
    if (!contentText) {
      lines = [];
      tokenCount = 0;
      return;
    }
    const startLabel = formatTimestampSec(windowStart);
    const endLabel = formatTimestampSec(Math.max(windowStart, windowEnd));
    const heading = options.sourceLabel
      ? `${options.sourceLabel} · [${startLabel}–${endLabel}]`
      : `[${startLabel}–${endLabel}]`;
    const pageStart = Math.max(1, Math.floor(windowStart / 60) + 1);
    const pageEnd = Math.max(pageStart, Math.floor(Math.max(windowStart, windowEnd) / 60) + 1);
    chunks.push({
      chunkIndex: chunks.length,
      pageStart,
      pageEnd,
      heading,
      contentText,
      tokenEstimate: estimateTokens(contentText),
      startSec: windowStart,
      endSec: Math.max(windowStart, windowEnd),
    });
    lines = [];
    tokenCount = 0;
  };

  for (const cue of ordered) {
    const line = `[${formatTimestampSec(cue.startSec)}] ${cue.text}`;
    const lineTokens = estimateTokens(line);
    if (
      lines.length > 0 &&
      (cue.startSec - windowStart >= targetWindowSec || tokenCount + lineTokens > maxTokens)
    ) {
      flush();
      windowStart = cue.startSec;
      windowEnd = cue.endSec;
    }
    if (lines.length === 0) {
      windowStart = cue.startSec;
    }
    windowEnd = Math.max(windowEnd, cue.endSec);
    lines.push(line);
    tokenCount += lineTokens;
  }
  flush();
  return chunks;
}

/**
 * Parses manually pasted YouTube transcripts with optional timestamps (e.g. "0:12 text",
 * "[1:02:15] text", or standalone timestamp lines copied from YouTube's transcript panel).
 * Falls back cleanly to plain-text paragraph chunking if no timestamps are present.
 */
export function parsePastedTranscriptWithTimestamps(rawText: string): {
  cues: TimestampedCue[];
  chunks: TranscriptChunk[];
  hasTimestamps: boolean;
} {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { cues: [], chunks: [], hasTimestamps: false };
  }

  const lines = normalized.split("\n").map((l) => l.trim()).filter(Boolean);
  const inlineRegex = /^[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?(?:\s*[-–:]\s*|\s+)(.+)$/;
  const standaloneRegex = /^[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?$/;

  const cues: TimestampedCue[] = [];
  let pendingSec: number | null = null;
  let timestampHits = 0;

  for (const line of lines) {
    const standalone = line.match(standaloneRegex);
    if (standalone) {
      const sec = parseTimestampLabel(standalone[1]);
      if (sec !== null) {
        pendingSec = sec;
        timestampHits++;
        continue;
      }
    }

    const inline = line.match(inlineRegex);
    if (inline) {
      const sec = parseTimestampLabel(inline[1]);
      if (sec !== null) {
        timestampHits++;
        cues.push({ startSec: sec, endSec: sec + 5, text: inline[2].trim() });
        pendingSec = null;
        continue;
      }
    }

    if (pendingSec !== null) {
      cues.push({ startSec: pendingSec, endSec: pendingSec + 5, text: line });
      pendingSec = null;
    } else if (cues.length > 0 && timestampHits > 0) {
      const last = cues[cues.length - 1];
      last.text = `${last.text} ${line}`.trim();
    } else {
      const idx = cues.length;
      cues.push({ startSec: idx * 15, endSec: (idx + 1) * 15, text: line });
    }
  }

  const hasTimestamps = timestampHits > 0;
  if (!hasTimestamps) {
    // Plain text fallback without inventing fake timestamps
    const chunks: TranscriptChunk[] = [];
    let buffer: string[] = [];
    let tokens = 0;
    const flushPlain = () => {
      const text = buffer.join("\n").trim();
      if (!text) return;
      const part = chunks.length + 1;
      chunks.push({
        chunkIndex: chunks.length,
        pageStart: part,
        pageEnd: part,
        heading: `Transcript · Part ${part}`,
        contentText: text,
        tokenEstimate: estimateTokens(text),
        startSec: 0,
        endSec: 0,
      });
      buffer = [];
      tokens = 0;
    };
    for (const line of lines) {
      const lt = estimateTokens(line);
      if (buffer.length > 0 && tokens + lt > 450) flushPlain();
      buffer.push(line);
      tokens += lt;
    }
    flushPlain();
    return { cues: [], chunks, hasTimestamps: false };
  }

  // Smooth endSec using the next cue's startSec where available
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i + 1].startSec > cues[i].startSec) {
      cues[i].endSec = cues[i + 1].startSec;
    }
  }
  const chunks = chunkTimestampedCues(cues);
  return { cues, chunks, hasTimestamps: true };
}

/**
 * Extracts a validated 11-character YouTube video ID from standard YouTube URLs or raw IDs.
 * Strictly rejects non-YouTube hosts to prevent SSRF.
 */
export function extractYouTubeVideoId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const host = parsed.hostname.toLowerCase();

  let candidate: string | null = null;
  if (host === "youtu.be") {
    const seg = parsed.pathname.split("/").filter(Boolean)[0];
    candidate = seg ?? null;
  } else if (
    host === "youtube.com" ||
    host === "www.youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com" ||
    host === "www.youtube-nocookie.com"
  ) {
    if (parsed.pathname === "/watch") {
      candidate = parsed.searchParams.get("v");
    } else {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0])) {
        candidate = parts[1];
      }
    }
  } else {
    return null;
  }

  return candidate && /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : null;
}

/**
 * Allowlist check for caption download URLs extracted from YouTube player responses.
 */
export function isAllowedYouTubeCaptionHost(urlStr: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "youtube.com" || host.endsWith(".youtube.com")) return true;
  if (host === "googlevideo.com" || host.endsWith(".googlevideo.com")) return true;
  return false;
}

export function parseJson3Captions(rawJson: string): TimestampedCue[] {
  let data: { events?: Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }> };
  try {
    data = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const events = Array.isArray(data?.events) ? data.events : [];
  const cues: TimestampedCue[] = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;
    const joined = ev.segs.map((s) => s.utf8 ?? "").join("");
    const text = normalizeCueText(joined);
    if (!text) continue;
    const startSec = Math.max(0, (ev.tStartMs ?? 0) / 1000);
    const durSec = Math.max(0.5, (ev.dDurationMs ?? 3000) / 1000);
    cues.push({ startSec, endSec: startSec + durSec, text });
  }
  return cues;
}

export function parseXmlCaptions(xml: string): TimestampedCue[] {
  const cues: TimestampedCue[] = [];
  const textTag = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let match: RegExpExecArray | null;
  while ((match = textTag.exec(xml)) !== null) {
    const attrs = match[1];
    const body = normalizeCueText(match[2]);
    if (!body) continue;
    const startMatch = attrs.match(/\bstart="([0-9.]+)"/i);
    const durMatch = attrs.match(/\bdur="([0-9.]+)"/i);
    const startSec = startMatch ? Math.max(0, Number(startMatch[1])) : 0;
    const durSec = durMatch ? Math.max(0.5, Number(durMatch[1])) : 3;
    cues.push({ startSec, endSec: startSec + durSec, text: body });
  }
  if (cues.length > 0) return cues;

  // Timedtext format=srv3 (<p t="ms" d="ms">) fallback
  const pTag = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  while ((match = pTag.exec(xml)) !== null) {
    const attrs = match[1];
    const body = normalizeCueText(match[2]);
    if (!body) continue;
    const tMatch = attrs.match(/\bt="([0-9]+)"/i);
    const dMatch = attrs.match(/\bd="([0-9]+)"/i);
    const startSec = tMatch ? Math.max(0, Number(tMatch[1]) / 1000) : 0;
    const durSec = dMatch ? Math.max(0.5, Number(dMatch[1]) / 1000) : 3;
    cues.push({ startSec, endSec: startSec + durSec, text: body });
  }
  return cues;
}

function extractBalancedJsonObject(source: string, marker: string): Record<string, unknown> | null {
  const idx = source.indexOf(marker);
  if (idx === -1) return null;
  const braceStart = source.indexOf("{", idx + marker.length);
  if (braceStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(braceStart, i + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function isBlockedYouTubeHtml(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    lower.includes("consent.youtube.com") ||
    lower.includes("unusual traffic from your computer network") ||
    lower.includes("g-recaptcha") ||
    lower.includes("/sorry/index")
  );
}

interface CaptionTrackCandidate {
  baseUrl?: string;
  languageCode?: string;
  kind?: string;
  name?: { simpleText?: string };
}

function selectBestCaptionTrack(tracks: CaptionTrackCandidate[]): CaptionTrackCandidate | null {
  if (tracks.length === 0) return null;
  const isEnglish = (t: CaptionTrackCandidate) => (t.languageCode ?? "").toLowerCase().startsWith("en");
  return (
    tracks.find((t) => isEnglish(t) && t.kind !== "asr" && Boolean(t.baseUrl)) ??
    tracks.find((t) => isEnglish(t) && Boolean(t.baseUrl)) ??
    tracks.find((t) => t.kind !== "asr" && Boolean(t.baseUrl)) ??
    tracks.find((t) => Boolean(t.baseUrl)) ??
    null
  );
}

export interface YouTubeTranscriptResult {
  videoId: string;
  title: string;
  languageCode: string;
  isAutoGenerated: boolean;
  durationSec: number;
  extractedCharCount: number;
  cues: TimestampedCue[];
  chunks: TranscriptChunk[];
  methodNote: string;
}

/**
 * Fetches publicly exposed YouTube caption tracks directly without solving or bypassing
 * CAPTCHAs, consent gates, login requirements, or bot challenges.
 */
export async function fetchYouTubeTranscript(
  videoId: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<YouTubeTranscriptResult> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new YouTubeTranscriptError("INVALID_URL", "Provide a valid YouTube video URL or 11-character video ID.", 400, true);
  }

  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`;
  let watchResponse: Response;
  try {
    watchResponse = await fetcher(watchUrl, {
      method: "GET",
      headers: {
        "Accept-Language": "en-US,en;q=0.9",
        "Accept": "text/html,application/xhtml+xml",
      },
      redirect: "follow",
      signal,
    });
  } catch {
    throw new YouTubeTranscriptError(
      "UPSTREAM_ERROR",
      "Could not reach YouTube right now. Paste the transcript manually to continue.",
      502,
      true,
    );
  }

  if (watchResponse.status === 429 || watchResponse.status === 403) {
    throw new YouTubeTranscriptError(
      "TRANSCRIPT_BLOCKED",
      "YouTube temporarily blocked automated caption access from this server. Paste the transcript manually instead.",
      503,
      true,
    );
  }

  if (watchResponse.status === 404) {
    throw new YouTubeTranscriptError(
      "VIDEO_UNAVAILABLE",
      "This YouTube video could not be found. Check the link or paste the transcript manually.",
      422,
      true,
    );
  }

  if (!watchResponse.ok) {
    throw new YouTubeTranscriptError(
      "UPSTREAM_ERROR",
      `YouTube returned status ${watchResponse.status}. Paste the transcript manually instead.`,
      502,
      true,
    );
  }

  if (watchResponse.url && !isAllowedYouTubeCaptionHost(watchResponse.url)) {
    throw new YouTubeTranscriptError(
      "TRANSCRIPT_BLOCKED",
      "YouTube redirected caption access to an unsupported gate. Paste the transcript manually instead.",
      503,
      true,
    );
  }

  const html = await watchResponse.text();
  if (isBlockedYouTubeHtml(html)) {
    throw new YouTubeTranscriptError(
      "TRANSCRIPT_BLOCKED",
      "YouTube requested consent or bot verification for this request. Scholar will not bypass it — please paste the transcript manually.",
      503,
      true,
    );
  }

  const playerResponse = extractBalancedJsonObject(html, "ytInitialPlayerResponse");
  if (!playerResponse) {
    throw new YouTubeTranscriptError(
      "TRANSCRIPT_BLOCKED",
      "YouTube did not expose caption metadata for this video. Paste the transcript manually instead.",
      503,
      true,
    );
  }

  const playability = (playerResponse.playabilityStatus ?? {}) as { status?: string; reason?: string };
  if (playability.status && playability.status !== "OK") {
    if (playability.status === "LOGIN_REQUIRED") {
      throw new YouTubeTranscriptError(
        "TRANSCRIPT_BLOCKED",
        "YouTube requires sign-in or verification for this video. Paste the transcript manually instead.",
        503,
        true,
      );
    }
    throw new YouTubeTranscriptError(
      "VIDEO_UNAVAILABLE",
      playability.reason?.trim() || "This YouTube video is unavailable or private. Paste the transcript manually instead.",
      422,
      true,
    );
  }

  const videoDetails = (playerResponse.videoDetails ?? {}) as { title?: string; lengthSeconds?: string };
  const title = videoDetails.title?.trim() || `YouTube Video (${videoId})`;
  const durationSec = Math.max(0, Number(videoDetails.lengthSeconds ?? 0) || 0);

  const captionsObj = playerResponse.captions as
    | { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrackCandidate[] } }
    | undefined;
  const tracks = captionsObj?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const bestTrack = selectBestCaptionTrack(tracks);

  if (!bestTrack?.baseUrl) {
    throw new YouTubeTranscriptError(
      "NO_CAPTIONS",
      "This YouTube video has no public captions available. Open the video transcript and paste it manually.",
      422,
      true,
    );
  }

  if (!isAllowedYouTubeCaptionHost(bestTrack.baseUrl)) {
    throw new YouTubeTranscriptError(
      "TRANSCRIPT_BLOCKED",
      "YouTube returned an unverified caption host. Paste the transcript manually instead.",
      503,
      true,
    );
  }

  const json3Url = new URL(bestTrack.baseUrl);
  json3Url.searchParams.set("fmt", "json3");

  let cues: TimestampedCue[] = [];
  try {
    const captionResp = await fetcher(json3Url.toString(), {
      method: "GET",
      headers: { "Accept-Language": "en-US,en;q=0.9" },
      signal,
    });
    if (captionResp.status === 429 || captionResp.status === 403) {
      throw new YouTubeTranscriptError(
        "TRANSCRIPT_BLOCKED",
        "YouTube blocked downloading this video's caption track. Paste the transcript manually instead.",
        503,
        true,
      );
    }
    if (captionResp.ok) {
      const body = await captionResp.text();
      cues = parseJson3Captions(body);
      if (cues.length === 0) {
        cues = parseXmlCaptions(body);
      }
    }
  } catch (err) {
    if (err instanceof YouTubeTranscriptError) throw err;
  }

  if (cues.length === 0) {
    try {
      const xmlResp = await fetcher(bestTrack.baseUrl, {
        method: "GET",
        headers: { "Accept-Language": "en-US,en;q=0.9" },
        signal,
      });
      if (xmlResp.ok) {
        cues = parseXmlCaptions(await xmlResp.text());
      }
    } catch {
      // Handled by empty cue check below
    }
  }

  if (cues.length === 0) {
    throw new YouTubeTranscriptError(
      "NO_CAPTIONS",
      "Could not extract readable captions from this YouTube video. Paste the transcript manually to continue.",
      422,
      true,
    );
  }

  const chunks = chunkTimestampedCues(cues);
  const extractedCharCount = cues.reduce((sum, c) => sum + c.text.length, 0);

  return {
    videoId,
    title,
    languageCode: bestTrack.languageCode ?? "en",
    isAutoGenerated: bestTrack.kind === "asr",
    durationSec: durationSec || Math.ceil(cues[cues.length - 1].endSec),
    extractedCharCount,
    cues,
    chunks,
    methodNote: YOUTUBE_CAPTION_METHOD_NOTE,
  };
}

export interface WhisperSegmentInput {
  start?: number;
  end?: number;
  text?: string;
}

/**
 * Shifts Whisper segment timestamps by the part's starting offset (e.g. 0s, 480s, 960s)
 * so multi-part long recordings stay strictly chronological and citable by timestamp.
 */
export function shiftTranscriptionSegments(
  segments: WhisperSegmentInput[] | undefined,
  offsetSeconds: number,
  fallbackText: string,
  fallbackDurationSec: number = 0,
): TimestampedCue[] {
  const safeOffset = Number.isFinite(offsetSeconds) ? Math.max(0, offsetSeconds) : 0;
  const shifted: TimestampedCue[] = [];

  if (Array.isArray(segments)) {
    for (const seg of segments) {
      const text = (seg.text ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const rawStart = Number.isFinite(seg.start) ? Math.max(0, Number(seg.start)) : 0;
      const rawEnd = Number.isFinite(seg.end) ? Math.max(rawStart, Number(seg.end)) : rawStart + 5;
      shifted.push({
        startSec: Number((safeOffset + rawStart).toFixed(2)),
        endSec: Number((safeOffset + rawEnd).toFixed(2)),
        text,
      });
    }
  }

  if (shifted.length > 0) return shifted;

  const trimmedFallback = fallbackText.replace(/\s+/g, " ").trim();
  if (!trimmedFallback) return [];
  const dur = Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0 ? fallbackDurationSec : 10;
  return [
    {
      startSec: Number(safeOffset.toFixed(2)),
      endSec: Number((safeOffset + dur).toFixed(2)),
      text: trimmedFallback,
    },
  ];
}

/**
 * Determines the final `extractionStatus` and error message for a completed chunk batch.
 * Only PDFs enforce the 40 chars/page scanned-PDF heuristic; `BLANK_NOTE`, `YOUTUBE`,
 * and `AUDIO_RECORDING` sources become `READY` whenever they contain non-empty text chunks.
 */
export function resolveFinalChunkBatchStatus(params: {
  sourceType: string;
  effectiveChars: number;
  effectivePageCount: number;
  totalChunks: number;
  scannedLowText?: boolean;
}): { status: "READY" | "SCANNED_LOW_TEXT" | "FAILED"; errorMessage: string | null } {
  const { sourceType, effectiveChars, effectivePageCount, totalChunks, scannedLowText } = params;
  const isPdf = sourceType === "PDF";

  if (effectiveChars === 0 || totalChunks === 0) {
    return isPdf
      ? {
          status: "SCANNED_LOW_TEXT",
          errorMessage: "No readable text was found in this PDF. It appears to be scanned or blank and will not be sent to AI.",
        }
      : {
          status: "FAILED",
          errorMessage: "No readable text was found in this source. Add text or re-try extraction before generating.",
        };
  }

  if (isPdf) {
    const charsPerPage = effectivePageCount > 0 ? effectiveChars / effectivePageCount : effectiveChars;
    if (scannedLowText || charsPerPage < MIN_CHARS_PER_PAGE_SCANNED) {
      return {
        status: "SCANNED_LOW_TEXT",
        errorMessage: `Only ${charsPerPage.toFixed(1)} characters/page were extracted (below ${MIN_CHARS_PER_PAGE_SCANNED}). Run on-device OCR before generating lessons.`,
      };
    }
  }

  return { status: "READY", errorMessage: null };
}
