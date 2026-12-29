import { describe, expect, test } from "bun:test";
import { NOTEBOOK_SOURCE_TYPES } from "../src/lib/notebooks/contracts";
import {
  YouTubeTranscriptError,
  chunkTimestampedCues,
  extractYouTubeVideoId,
  fetchYouTubeTranscript,
  formatTimestampSec,
  isAllowedYouTubeCaptionHost,
  parseJson3Captions,
  parsePastedTranscriptWithTimestamps,
  parseXmlCaptions,
  resolveFinalChunkBatchStatus,
  shiftTranscriptionSegments,
} from "../src/lib/notebooks/media-sources";
import { buildGroundedSourceBundle } from "../src/lib/notebooks/source-selection";

function makeWatchHtml(playerResponse: Record<string, unknown>): string {
  return `<!doctype html><html><script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script></html>`;
}

describe("PDF-to-Teach Milestone 9 — YouTube, Audio Recording & Blank Note Sources", () => {
  test("NOTEBOOK_SOURCE_TYPES includes PDF, YOUTUBE, AUDIO_RECORDING, and BLANK_NOTE", () => {
    expect([...NOTEBOOK_SOURCE_TYPES]).toEqual(["PDF", "YOUTUBE", "AUDIO_RECORDING", "BLANK_NOTE"]);
  });

  test("extractYouTubeVideoId accepts valid YouTube forms and rejects non-YouTube hosts (SSRF)", () => {
    expect(extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(extractYouTubeVideoId("https://m.youtube.com/watch?v=abcDEF_1234&t=42s")).toBe("abcDEF_1234");
    expect(extractYouTubeVideoId("https://youtu.be/xyz987-ABCD?si=test")).toBe("xyz987-ABCD");
    expect(extractYouTubeVideoId("https://www.youtube.com/shorts/12345678901")).toBe("12345678901");
    expect(extractYouTubeVideoId("https://www.youtube.com/embed/AbCdEfGhIjK")).toBe("AbCdEfGhIjK");
    expect(extractYouTubeVideoId("AbCdEfGhIjK")).toBe("AbCdEfGhIjK");

    expect(extractYouTubeVideoId("https://evil.example.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(extractYouTubeVideoId("http://169.254.169.254/latest/meta-data/")).toBeNull();
    expect(extractYouTubeVideoId("javascript:alert(1)")).toBeNull();
    expect(extractYouTubeVideoId("https://www.youtube.com/watch?v=short")).toBeNull();
  });

  test("isAllowedYouTubeCaptionHost enforces HTTPS and allowlisted Google/YouTube domains", () => {
    expect(isAllowedYouTubeCaptionHost("https://www.youtube.com/api/timedtext?v=abc")).toBe(true);
    expect(isAllowedYouTubeCaptionHost("https://manifest.googlevideo.com/caption")).toBe(true);
    expect(isAllowedYouTubeCaptionHost("http://www.youtube.com/api/timedtext")).toBe(false);
    expect(isAllowedYouTubeCaptionHost("https://127.0.0.1/caption")).toBe(false);
    expect(isAllowedYouTubeCaptionHost("https://youtube.com.evil.test/caption")).toBe(false);
  });

  test("parses JSON3 and XML caption formats with entity decoding and timestamp chunking", () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: "Welcome to " }, { utf8: "Newton&apos;s Laws." }] },
        { tStartMs: 48000, dDurationMs: 5000, segs: [{ utf8: "Force equals mass &amp; acceleration." }] },
      ],
    });
    const cues = parseJson3Captions(json3);
    expect(cues.length).toBe(2);
    expect(cues[0].text).toBe("Welcome to Newton's Laws.");
    expect(cues[1].startSec).toBe(48);

    const xml = `<transcript><text start="12.5" dur="4.2">Ohm&apos;s law &lt;V = IR&gt;</text></transcript>`;
    const xmlCues = parseXmlCaptions(xml);
    expect(xmlCues).toEqual([{ startSec: 12.5, endSec: 16.7, text: "Ohm's law <V = IR>" }]);

    const chunks = chunkTimestampedCues(cues, { targetWindowSec: 40 });
    expect(chunks.length).toBe(2);
    expect(chunks[0].heading).toContain("[0:00");
    expect(chunks[1].heading).toContain("[0:48");
    expect(chunks[0].contentText).toContain("[0:00] Welcome to Newton's Laws.");
  });

  test("fetchYouTubeTranscript succeeds with mock caption track and handles NO_CAPTIONS / BLOCKED / UNAVAILABLE", async () => {
    const okFetcher = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("/watch?")) {
        return new Response(
          makeWatchHtml({
            playabilityStatus: { status: "OK" },
            videoDetails: { title: "Cell Biology Intro", lengthSeconds: "125" },
            captions: {
              playerCaptionsTracklistRenderer: {
                captionTracks: [
                  {
                    baseUrl: "https://www.youtube.com/api/timedtext?v=AbCdEfGhIjK&lang=en",
                    languageCode: "en",
                    kind: "asr",
                  },
                ],
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          events: [
            { tStartMs: 2000, dDurationMs: 5000, segs: [{ utf8: "Mitochondria generate ATP." }] },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const okResult = await fetchYouTubeTranscript("AbCdEfGhIjK", new AbortController().signal, okFetcher);
    expect(okResult.title).toBe("Cell Biology Intro");
    expect(okResult.isAutoGenerated).toBe(true);
    expect(okResult.cues.length).toBe(1);
    expect(okResult.chunks[0].contentText).toContain("[0:02]");

    // NO_CAPTIONS
    const noCapFetcher = (async () =>
      new Response(
        makeWatchHtml({
          playabilityStatus: { status: "OK" },
          videoDetails: { title: "Silent Demo" },
          captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      fetchYouTubeTranscript("AbCdEfGhIjK", new AbortController().signal, noCapFetcher),
    ).rejects.toMatchObject({ code: "NO_CAPTIONS", status: 422, allowManualPaste: true });

    // TRANSCRIPT_BLOCKED (429 / consent / CAPTCHA)
    const blockedFetcher = (async () =>
      new Response("Our systems have detected unusual traffic from your computer network g-recaptcha", {
        status: 200,
      })) as unknown as typeof fetch;
    await expect(
      fetchYouTubeTranscript("AbCdEfGhIjK", new AbortController().signal, blockedFetcher),
    ).rejects.toMatchObject({ code: "TRANSCRIPT_BLOCKED", status: 503, allowManualPaste: true });

    const rateLimitedFetcher = (async () => new Response("Too many requests", { status: 429 })) as unknown as typeof fetch;
    await expect(
      fetchYouTubeTranscript("AbCdEfGhIjK", new AbortController().signal, rateLimitedFetcher),
    ).rejects.toBeInstanceOf(YouTubeTranscriptError);

    // VIDEO_UNAVAILABLE
    const unavailableFetcher = (async () =>
      new Response(
        makeWatchHtml({
          playabilityStatus: { status: "ERROR", reason: "Video unavailable" },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      fetchYouTubeTranscript("AbCdEfGhIjK", new AbortController().signal, unavailableFetcher),
    ).rejects.toMatchObject({ code: "VIDEO_UNAVAILABLE", status: 422, allowManualPaste: true });
  });

  test("parsePastedTranscriptWithTimestamps handles timestamped and plain-text transcripts", () => {
    const pasted = [
      "0:12 Welcome to thermodynamics.",
      "[1:05] First law states energy is conserved.",
      "1:02:15 Summary of entropy changes.",
    ].join("\n");
    const parsed = parsePastedTranscriptWithTimestamps(pasted);
    expect(parsed.hasTimestamps).toBe(true);
    expect(parsed.cues.map((c) => c.startSec)).toEqual([12, 65, 3735]);
    expect(parsed.chunks.some((c) => c.heading.includes("1:02:15"))).toBe(true);

    const plain = parsePastedTranscriptWithTimestamps(
      "Photosynthesis converts light energy into chemical energy inside chloroplasts.",
    );
    expect(plain.hasTimestamps).toBe(false);
    expect(plain.chunks.length).toBe(1);
    expect(plain.chunks[0].heading).toBe("Transcript · Part 1");
  });

  test("shiftTranscriptionSegments keeps multi-part 20-min audio recording strictly chronological", () => {
    const part1 = shiftTranscriptionSegments(
      [{ start: 0, end: 18, text: "Opening definition of momentum." }],
      0,
      "",
    );
    const part2 = shiftTranscriptionSegments(
      [{ start: 4, end: 22, text: "Conservation of linear momentum example." }],
      480,
      "",
    );
    const part3 = shiftTranscriptionSegments(
      [{ start: 10, end: 30, text: "Final impulse derivation recap." }],
      960,
      "",
    );

    const combined = chunkTimestampedCues([...part1, ...part2, ...part3]);
    expect(formatTimestampSec(part2[0].startSec)).toBe("8:04");
    expect(formatTimestampSec(part3[0].startSec)).toBe("16:10");
    expect(combined.length).toBe(3);
    expect(combined[0].startSec).toBe(0);
    expect(combined[1].startSec).toBe(484);
    expect(combined[2].startSec).toBe(970);
  });

  test("buildGroundedSourceBundle works uniformly across YOUTUBE, AUDIO_RECORDING, and BLANK_NOTE", () => {
    const userId = "u1";
    const nbId = "nb1";
    const allSources = [
      { id: "yt1", notebookId: nbId, userId, displayName: "Cell Lecture (YouTube)", extractionStatus: "READY", extractedCharCount: 220 },
      { id: "aud1", notebookId: nbId, userId, displayName: "Class Recording 1", extractionStatus: "READY", extractedCharCount: 180 },
      { id: "note1", notebookId: nbId, userId, displayName: "Revision Note", extractionStatus: "READY", extractedCharCount: 140 },
    ];
    const allChunks = [
      { id: "c1", sourceId: "yt1", notebookId: nbId, pageStart: 1, pageEnd: 1, heading: "[0:12–0:45]", chunkIndex: 0, contentText: "[0:12] YOUTUBE_CELL_FACT osmosis moves water.", tokenEstimate: 20 },
      { id: "c2", sourceId: "aud1", notebookId: nbId, pageStart: 9, pageEnd: 9, heading: "Part 2 · [8:04–8:40]", chunkIndex: 0, contentText: "[8:04] AUDIO_MOMENTUM_FACT p = mv.", tokenEstimate: 20 },
      { id: "c3", sourceId: "note1", notebookId: nbId, pageStart: 1, pageEnd: 1, heading: "Blank Note · Part 1", chunkIndex: 0, contentText: "BLANK_NOTE_FORMULA E = mc^2.", tokenEstimate: 15 },
    ];

    const bundle = buildGroundedSourceBundle({
      userId,
      notebookId: nbId,
      allSources,
      allChunks,
      selectedSourceIds: ["yt1", "aud1", "note1"],
    });
    expect(bundle.selectedSources.length).toBe(3);
    expect(bundle.promptContext).toContain("YOUTUBE_CELL_FACT");
    expect(bundle.promptContext).toContain("AUDIO_MOMENTUM_FACT");
    expect(bundle.promptContext).toContain("BLANK_NOTE_FORMULA");
  });

  test("resolveFinalChunkBatchStatus skips scanned-PDF heuristic for non-PDF sources", () => {
    expect(
      resolveFinalChunkBatchStatus({
        sourceType: "BLANK_NOTE",
        effectiveChars: 25,
        effectivePageCount: 1,
        totalChunks: 1,
      }),
    ).toEqual({ status: "READY", errorMessage: null });

    expect(
      resolveFinalChunkBatchStatus({
        sourceType: "AUDIO_RECORDING",
        effectiveChars: 150,
        effectivePageCount: 5, // 30 chars/min (< 40)
        totalChunks: 3,
      }),
    ).toEqual({ status: "READY", errorMessage: null });

    expect(
      resolveFinalChunkBatchStatus({
        sourceType: "YOUTUBE",
        effectiveChars: 0,
        effectivePageCount: 1,
        totalChunks: 0,
      }).status,
    ).toBe("FAILED");

    expect(
      resolveFinalChunkBatchStatus({
        sourceType: "PDF",
        effectiveChars: 25,
        effectivePageCount: 1,
        totalChunks: 1,
      }).status,
    ).toBe("SCANNED_LOW_TEXT");
  });
});
