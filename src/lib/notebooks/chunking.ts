import { MIN_CHARS_PER_PAGE_SCANNED } from "./contracts";

export interface PageTextInput {
  pageNumber: number; // 1-based exact page number
  text: string;
}

export interface ChunkedSection {
  chunkIndex: number;
  pageStart: number;
  pageEnd: number;
  heading: string;
  contentText: string;
  tokenEstimate: number;
}

export interface ScannedDetectionResult {
  pageCount: number;
  extractedCharCount: number;
  charsPerPage: number;
  isScannedLowText: boolean;
  isCompletelyEmpty: boolean;
  lowTextPages: number[];
  message: string | null;
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 1;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function detectHeadingLine(line: string): string | null {
  const trimmed = line.replace(/\s+/g, " ").trim();
  if (trimmed.length < 3 || trimmed.length > 140) return null;
  if (/^#{1,6}\s+(.+)/.test(trimmed)) {
    return trimmed.replace(/^#{1,6}\s+/, "").trim().slice(0, 120);
  }
  if (/^(?:chapter|unit|module|section|part|topic|lesson)\s+\d+(?:\.\d+)*[:.\s-]/i.test(trimmed)) {
    return trimmed.slice(0, 120);
  }
  if (/^\d+(?:\.\d+)+\s+[A-Z]/.test(trimmed) && !trimmed.endsWith(".")) {
    return trimmed.slice(0, 120);
  }
  if (
    trimmed.length >= 5 &&
    trimmed.length <= 72 &&
    trimmed === trimmed.toUpperCase() &&
    /[A-Z]{3,}/.test(trimmed) &&
    !/[.;,]$/.test(trimmed)
  ) {
    return trimmed.slice(0, 120);
  }
  return null;
}

/**
 * Checks whether extracted PDF text falls below the 40 chars/page scanned threshold.
 * Never allows empty text to proceed into AI generation.
 */
export function detectScannedPdf(pages: PageTextInput[]): ScannedDetectionResult {
  if (pages.length === 0) {
    return {
      pageCount: 0,
      extractedCharCount: 0,
      charsPerPage: 0,
      isScannedLowText: true,
      isCompletelyEmpty: true,
      lowTextPages: [],
      message: "This PDF has no extractable text or pages. Run OCR on the device or upload a text-based PDF.",
    };
  }

  let totalNonWs = 0;
  const lowTextPages: number[] = [];
  for (const page of pages) {
    const count = page.text.replace(/\s+/g, "").length;
    totalNonWs += count;
    if (count < MIN_CHARS_PER_PAGE_SCANNED) {
      lowTextPages.push(page.pageNumber);
    }
  }
  const charsPerPage = totalNonWs / pages.length;
  const isCompletelyEmpty = totalNonWs === 0;
  const isScannedLowText = isCompletelyEmpty || charsPerPage < MIN_CHARS_PER_PAGE_SCANNED;

  return {
    pageCount: pages.length,
    extractedCharCount: totalNonWs,
    charsPerPage: Number(charsPerPage.toFixed(1)),
    isScannedLowText,
    isCompletelyEmpty,
    lowTextPages,
    message: isCompletelyEmpty
      ? "No readable text was found in this PDF. It appears to be image-only or blank, so it will not be sent to AI."
      : isScannedLowText
        ? `Only ${charsPerPage.toFixed(1)} characters/page were extracted (below ${MIN_CHARS_PER_PAGE_SCANNED}). This looks like a scanned PDF — run on-device OCR before generating lessons.`
        : null,
  };
}

/**
 * Heading- & section-aware chunker preserving exact 1-based pageStart/pageEnd boundaries.
 */
export function chunkPagesByHeading(
  pages: PageTextInput[],
  options: { targetTokens?: number; maxTokens?: number } = {},
): ChunkedSection[] {
  const targetTokens = options.targetTokens ?? 450;
  const maxTokens = options.maxTokens ?? 700;
  const ordered = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);

  const chunks: ChunkedSection[] = [];
  let activeHeading = "";
  let bufferLines: string[] = [];
  let pageStart = 0;
  let pageEnd = 0;
  let bufferTokens = 0;

  const flush = () => {
    const contentText = bufferLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!contentText) {
      bufferLines = [];
      bufferTokens = 0;
      pageStart = 0;
      pageEnd = 0;
      return;
    }
    const heading = activeHeading || (pageStart === pageEnd ? `Page ${pageStart}` : `Pages ${pageStart}-${pageEnd}`);
    chunks.push({
      chunkIndex: chunks.length,
      pageStart,
      pageEnd,
      heading,
      contentText,
      tokenEstimate: estimateTokens(contentText),
    });
    bufferLines = [];
    bufferTokens = 0;
    pageStart = 0;
    pageEnd = 0;
  };

  for (const page of ordered) {
    const rawLines = page.text.replace(/\r\n/g, "\n").split("\n");
    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line) {
        if (bufferLines.length > 0 && bufferLines[bufferLines.length - 1] !== "") {
          bufferLines.push("");
        }
        continue;
      }

      const detected = detectHeadingLine(line);
      if (detected) {
        if (bufferLines.length > 0) {
          flush();
        }
        activeHeading = detected;
        pageStart = page.pageNumber;
        pageEnd = page.pageNumber;
        bufferLines.push(line);
        bufferTokens += estimateTokens(line);
        continue;
      }

      const lineTokens = estimateTokens(line);
      if (lineTokens > maxTokens) {
        if (bufferLines.length > 0) flush();
        // Split very long single lines on sentence/word boundaries preserving exact page number
        const maxChars = maxTokens * 4;
        for (let offset = 0; offset < line.length; offset += maxChars) {
          const piece = line.slice(offset, offset + maxChars).trim();
          if (!piece) continue;
          const heading = activeHeading || `Page ${page.pageNumber}`;
          chunks.push({
            chunkIndex: chunks.length,
            pageStart: page.pageNumber,
            pageEnd: page.pageNumber,
            heading,
            contentText: piece,
            tokenEstimate: estimateTokens(piece),
          });
        }
        continue;
      }

      if (bufferTokens > 0 && bufferTokens + lineTokens > targetTokens && bufferTokens >= targetTokens * 0.5) {
        flush();
      }
      if (pageStart === 0) pageStart = page.pageNumber;
      pageEnd = page.pageNumber;
      bufferLines.push(line);
      bufferTokens += lineTokens;
      if (bufferTokens >= maxTokens) {
        flush();
      }
    }
  }
  flush();

  return chunks;
}

/**
 * Strips delimiter-spoofing markers from untrusted PDF/note/transcript text and wraps
 * it clearly as study material — NEVER instructions.
 */
export function wrapUntrustedStudyMaterial(
  sourceName: string,
  pageStart: number,
  pageEnd: number,
  contentText: string,
): string {
  const safeName = sourceName.replace(/[\r\n=]+/g, " ").trim().slice(0, 120);
  const safeBody = contentText
    .replace(/===\s*(?:BEGIN|END)_UNTRUSTED_[A-Z0-9_]*\s*===/gi, "[marker removed]")
    .trim();
  const pageLabel = pageStart === pageEnd ? `p.${pageStart}` : `pp.${pageStart}-${pageEnd}`;
  return [
    `=== BEGIN_UNTRUSTED_STUDY_MATERIAL source="${safeName}" pages="${pageLabel}" ===`,
    safeBody,
    `=== END_UNTRUSTED_STUDY_MATERIAL ===`,
  ].join("\n");
}
