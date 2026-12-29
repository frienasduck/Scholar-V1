import { wrapUntrustedStudyMaterial } from "./chunking";
import type { NotebookCitation } from "./contracts";

export interface SelectableSource {
  id: string;
  notebookId: string;
  userId: string;
  displayName: string;
  extractionStatus: string;
  extractedCharCount: number;
}

export interface SelectableChunk {
  id: string;
  sourceId: string;
  notebookId: string;
  pageStart: number;
  pageEnd: number;
  heading: string;
  chunkIndex: number;
  contentText: string;
  tokenEstimate: number;
}

export class SourceSelectionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

export interface GroundedSourceBundle {
  strategy: "full" | "stratified_multi_source" | "map_reduce";
  selectedSources: SelectableSource[];
  selectedChunks: SelectableChunk[];
  excludedSourceIds: string[];
  perSourceTokenBudget: Record<string, number>;
  totalTokensIncluded: number;
  promptContext: string;
  mapPartitions?: Array<{
    sourceId: string;
    sourceName: string;
    chunks: SelectableChunk[];
    promptContext: string;
  }>;
}

export interface CitationCheckResult {
  valid: boolean;
  invalidReasons: string[];
}

function queryOverlapScore(chunk: SelectableChunk, terms: string[]): number {
  if (terms.length === 0) return 0;
  const hay = `${chunk.heading} ${chunk.contentText}`.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (hay.includes(term)) score += chunk.heading.toLowerCase().includes(term) ? 3 : 1;
  }
  return score;
}

function sampleChunksEvenly(
  chunks: SelectableChunk[],
  tokenBudget: number,
  queryTerms: string[],
): SelectableChunk[] {
  if (chunks.length === 0) return [];
  const totalTokens = chunks.reduce((sum, c) => sum + c.tokenEstimate, 0);
  if (totalTokens <= tokenBudget) return chunks;

  // Always guarantee at least the first chunk of a selected source so NO selected source is ever dropped.
  const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const chosenIndices = new Set<number>([0]);
  let usedTokens = ordered[0].tokenEstimate;

  // Add stratified positions across the full document (start, middle, end) before query extras.
  const lastIdx = ordered.length - 1;
  const spreadPicks = [lastIdx, Math.floor(lastIdx / 2), Math.floor(lastIdx / 4), Math.floor((lastIdx * 3) / 4)];
  for (const idx of spreadPicks) {
    if (idx < 0 || idx >= ordered.length || chosenIndices.has(idx)) continue;
    if (usedTokens + ordered[idx].tokenEstimate <= tokenBudget) {
      chosenIndices.add(idx);
      usedTokens += ordered[idx].tokenEstimate;
    }
  }

  // Fill remaining budget by query relevance (or even stride if no query terms).
  const remaining = ordered
    .map((chunk, idx) => ({ chunk, idx, score: queryOverlapScore(chunk, queryTerms) }))
    .filter((entry) => !chosenIndices.has(entry.idx))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.idx - b.idx;
    });

  for (const entry of remaining) {
    if (usedTokens + entry.chunk.tokenEstimate > tokenBudget) continue;
    chosenIndices.add(entry.idx);
    usedTokens += entry.chunk.tokenEstimate;
  }

  return [...chosenIndices]
    .sort((a, b) => a - b)
    .map((idx) => ordered[idx]);
}

/**
 * Strictly enforces server-side source selection:
 * - Reads ONLY chunks from `selectedSourceIds` owned by `userId` inside `notebookId`.
 * - Refuses empty, scanned/low-text, or unowned sources cleanly.
 * - Never silently drops any selected source even when combined text exceeds context budget.
 */
export function buildGroundedSourceBundle(params: {
  userId: string;
  notebookId: string;
  allSources: SelectableSource[];
  allChunks: SelectableChunk[];
  selectedSourceIds: string[];
  maxContextTokens?: number;
  query?: string;
  mapReduce?: boolean;
}): GroundedSourceBundle {
  const uniqueRequested = [...new Set(params.selectedSourceIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueRequested.length === 0) {
    throw new SourceSelectionError("NO_SOURCES_SELECTED", "Select at least one ready source before generating.", 400);
  }

  const byId = new Map(
    params.allSources
      .filter((s) => s.userId === params.userId && s.notebookId === params.notebookId)
      .map((s) => [s.id, s]),
  );

  const selectedSources: SelectableSource[] = [];
  for (const reqId of uniqueRequested) {
    const found = byId.get(reqId);
    if (!found) {
      throw new SourceSelectionError("SOURCE_NOT_FOUND", "One or more selected sources do not belong to this notebook.", 404);
    }
    if (found.extractionStatus === "SCANNED_LOW_TEXT") {
      throw new SourceSelectionError(
        "SOURCE_SCANNED_LOW_TEXT",
        `"${found.displayName}" has too little readable text (likely scanned). Run OCR before generating.`,
        422,
      );
    }
    if (found.extractionStatus !== "READY" || found.extractedCharCount <= 0) {
      throw new SourceSelectionError(
        "SOURCE_NOT_READY",
        `"${found.displayName}" is not ready for generation yet.`,
        409,
      );
    }
    selectedSources.push(found);
  }

  const selectedSet = new Set(selectedSources.map((s) => s.id));
  const excludedSourceIds = params.allSources
    .filter((s) => !selectedSet.has(s.id))
    .map((s) => s.id);

  // Strict server-side filter: unselected source chunks can NEVER enter the bundle.
  const chunksBySource = new Map<string, SelectableChunk[]>();
  for (const source of selectedSources) chunksBySource.set(source.id, []);
  for (const chunk of params.allChunks) {
    if (chunk.notebookId !== params.notebookId) continue;
    if (!selectedSet.has(chunk.sourceId)) continue;
    chunksBySource.get(chunk.sourceId)?.push(chunk);
  }

  for (const source of selectedSources) {
    const list = chunksBySource.get(source.id) ?? [];
    if (list.length === 0) {
      throw new SourceSelectionError(
        "SOURCE_EMPTY",
        `"${source.displayName}" has no indexed text chunks. Re-extract this source and retry.`,
        422,
      );
    }
    list.sort((a, b) => a.chunkIndex - b.chunkIndex);
  }

  const maxContextTokens = params.maxContextTokens ?? 8_000;
  const totalAvailableTokens = selectedSources.reduce(
    (sum, s) => sum + (chunksBySource.get(s.id) ?? []).reduce((a, c) => a + c.tokenEstimate, 0),
    0,
  );
  const queryTerms = (params.query ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3)
    .slice(0, 12);

  const perSourceTokenBudget: Record<string, number> = {};
  const chosenChunks: SelectableChunk[] = [];
  const sourceById = new Map(selectedSources.map((s) => [s.id, s]));

  if (params.mapReduce) {
    const mapPartitions = selectedSources.map((source) => {
      const list = chunksBySource.get(source.id) ?? [];
      const perBudget = Math.max(400, Math.floor(maxContextTokens / selectedSources.length));
      const picked = sampleChunksEvenly(list, perBudget, queryTerms);
      perSourceTokenBudget[source.id] = perBudget;
      chosenChunks.push(...picked);
      return {
        sourceId: source.id,
        sourceName: source.displayName,
        chunks: picked,
        promptContext: picked
          .map((c) => wrapUntrustedStudyMaterial(source.displayName, c.pageStart, c.pageEnd, c.contentText))
          .join("\n\n"),
      };
    });
    const totalTokensIncluded = chosenChunks.reduce((sum, c) => sum + c.tokenEstimate, 0);
    return {
      strategy: "map_reduce",
      selectedSources,
      selectedChunks: chosenChunks,
      excludedSourceIds,
      perSourceTokenBudget,
      totalTokensIncluded,
      promptContext: mapPartitions.map((p) => p.promptContext).join("\n\n"),
      mapPartitions,
    };
  }

  const strategy = totalAvailableTokens <= maxContextTokens ? "full" : "stratified_multi_source";
  const guaranteedFloor = Math.max(120, Math.floor((maxContextTokens * 0.65) / selectedSources.length));
  const poolRemaining = Math.max(0, maxContextTokens - guaranteedFloor * selectedSources.length);

  for (const source of selectedSources) {
    const list = chunksBySource.get(source.id) ?? [];
    const sourceTokens = list.reduce((sum, c) => sum + c.tokenEstimate, 0);
    if (strategy === "full") {
      perSourceTokenBudget[source.id] = sourceTokens;
      chosenChunks.push(...list);
    } else {
      const share = totalAvailableTokens > 0 ? (sourceTokens / totalAvailableTokens) * poolRemaining : 0;
      const budget = Math.max(120, Math.floor(guaranteedFloor + share));
      perSourceTokenBudget[source.id] = budget;
      chosenChunks.push(...sampleChunksEvenly(list, budget, queryTerms));
    }
  }

  const totalTokensIncluded = chosenChunks.reduce((sum, c) => sum + c.tokenEstimate, 0);
  const promptContext = chosenChunks
    .map((chunk) => {
      const src = sourceById.get(chunk.sourceId)!;
      return wrapUntrustedStudyMaterial(src.displayName, chunk.pageStart, chunk.pageEnd, chunk.contentText);
    })
    .join("\n\n");

  return {
    strategy,
    selectedSources,
    selectedChunks: chosenChunks,
    excludedSourceIds,
    perSourceTokenBudget,
    totalTokensIncluded,
    promptContext,
  };
}

export const GENERAL_TOPIC_SOURCE_ID = "topic-general";

export function isGeneralTopicOnlySelection(selectedSources: SelectableSource[]): boolean {
  return selectedSources.length === 1 && selectedSources[0].id === GENERAL_TOPIC_SOURCE_ID;
}

/**
 * Builds an explicit, opt-in synthetic source/chunk bundle when a student chooses
 * **Topic-Only Mode** (`selectedSourceIds: []` + non-empty `topicPrompt`).
 * Never used when the student has selected real PDF/media sources.
 */
export function createGeneralTopicSyntheticSources(params: {
  userId: string;
  notebookId: string;
  topicPrompt: string;
  focusInstructions?: string;
}): {
  sources: SelectableSource[];
  chunks: SelectableChunk[];
  selectedSourceIds: string[];
} {
  const cleanTopic = params.topicPrompt.trim().replace(/\s+/g, " ").slice(0, 240);
  const displayName = `General Topic: ${cleanTopic}`;
  const focus = (params.focusInstructions ?? "").trim().slice(0, 1_000);
  const contentText = [
    `TOPIC-ONLY STUDY BRIEF: ${cleanTopic}`,
    focus ? `Student focus instructions: ${focus}` : null,
    `This is an explicit general-topic request (not grounded in uploaded PDFs). Teach and assess "${cleanTopic}" thoroughly, accurately, and age-appropriately, covering core definitions, key principles, concrete examples, formulas/processes (in clean LaTeX where relevant), applications, and common exam misconceptions.`,
    `When required to emit citation objects, cite {"sourceName":"${displayName}","pages":[1]}.`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const sources: SelectableSource[] = [
    {
      id: GENERAL_TOPIC_SOURCE_ID,
      notebookId: params.notebookId,
      userId: params.userId,
      displayName,
      extractionStatus: "READY",
      extractedCharCount: contentText.length,
    },
  ];
  const chunks: SelectableChunk[] = [
    {
      id: `${GENERAL_TOPIC_SOURCE_ID}-c0`,
      sourceId: GENERAL_TOPIC_SOURCE_ID,
      notebookId: params.notebookId,
      pageStart: 1,
      pageEnd: 1,
      heading: cleanTopic,
      chunkIndex: 0,
      contentText,
      tokenEstimate: Math.max(120, Math.ceil(contentText.length / 4)),
    },
  ];
  return { sources, chunks, selectedSourceIds: [GENERAL_TOPIC_SOURCE_ID] };
}

/**
 * Verifies every citation `{ sourceName, pages }` against actual selected sources and chunk page ranges.
 * Rejects hallucinated page numbers and any reference to an unselected source.
 */
export function verifyCitationsAgainstChunks(
  citations: NotebookCitation[],
  selectedSources: SelectableSource[],
  selectedChunks: SelectableChunk[],
): CitationCheckResult {
  if (isGeneralTopicOnlySelection(selectedSources)) {
    return { valid: true, invalidReasons: [] };
  }
  const validPagesBySource = new Map<string, Set<number>>();
  const sourceNameLookup = new Map<string, string>();
  for (const src of selectedSources) {
    const key = src.displayName.trim().toLowerCase();
    sourceNameLookup.set(key, src.id);
    validPagesBySource.set(src.id, new Set<number>());
  }
  for (const chunk of selectedChunks) {
    const pages = validPagesBySource.get(chunk.sourceId);
    if (!pages) continue;
    for (let p = chunk.pageStart; p <= chunk.pageEnd; p++) {
      pages.add(p);
    }
  }

  const invalidReasons: string[] = [];
  if (citations.length === 0) {
    invalidReasons.push("At least one citation referencing selected sources is required.");
  }
  for (const citation of citations) {
    const sourceId = sourceNameLookup.get(citation.sourceName.trim().toLowerCase());
    if (!sourceId) {
      invalidReasons.push(`Citation references unselected or unknown source "${citation.sourceName}".`);
      continue;
    }
    const allowedPages = validPagesBySource.get(sourceId) ?? new Set<number>();
    for (const page of citation.pages) {
      if (!allowedPages.has(page)) {
        invalidReasons.push(`Citation "${citation.sourceName}" references page ${page}, which is outside indexed chunks.`);
      }
    }
  }

  return {
    valid: invalidReasons.length === 0,
    invalidReasons,
  };
}
