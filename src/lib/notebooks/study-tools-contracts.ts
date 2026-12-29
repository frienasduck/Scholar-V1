import { z } from "zod";
import {
  MAX_PDFS_PER_NOTEBOOK,
  notebookCitationSchema,
  type NotebookCitation,
} from "./contracts";
import { visualDiagramSpecSchema } from "./lesson-contracts";

export const FLASHCARD_COUNT_PRESETS = [10, 20, 30, 50] as const;
export type FlashcardCountPreset = (typeof FLASHCARD_COUNT_PRESETS)[number];

export const QUIZ_DIFFICULTY_LABELS = [
  "EASY",
  "STANDARD",
  "TOUGH",
  "EXAM_TRAP",
] as const;
export type QuizDifficultyLabel = (typeof QUIZ_DIFFICULTY_LABELS)[number];

// Reject URLs inside diagram/table text — all visuals must be pure native Compose drawings.
const noUrlString = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !/https?:\/\//i.test(v), "Image URLs are not allowed inside native diagrams or tables.");

// -------------------- STUDY NOTES --------------------

export const studyNoteDefinitionDraftSchema = z
  .object({
    term: z.string().trim().min(1).max(120),
    definition: z.string().trim().min(6).max(800),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const studyNoteDefinitionSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    term: z.string().trim().min(1).max(120),
    definition: z.string().trim().min(6).max(800),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const studyNoteFormulaOrSyntaxDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(140),
    expression: z.string().trim().min(1).max(600),
    explanation: z.string().trim().min(4).max(600),
    kind: z.enum(["FORMULA", "SYNTAX"]).default("FORMULA"),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const studyNoteFormulaOrSyntaxSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(140),
    expression: z.string().trim().min(1).max(600),
    explanation: z.string().trim().min(4).max(600),
    kind: z.enum(["FORMULA", "SYNTAX"]).default("FORMULA"),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

function refineDiagramOrTable(
  val: {
    kind: "TABLE" | "DIAGRAM";
    headers: string[];
    rows: string[][];
    diagram?: z.infer<typeof visualDiagramSpecSchema>;
  },
  ctx: z.RefinementCtx,
) {
  if (val.kind === "TABLE") {
    if (val.headers.length < 2) {
      ctx.addIssue({
        code: "custom",
        path: ["headers"],
        message: "TABLE items require at least 2 column headers.",
      });
    }
    if (val.rows.length < 1) {
      ctx.addIssue({
        code: "custom",
        path: ["rows"],
        message: "TABLE items require at least 1 row.",
      });
    }
  } else if (!val.diagram) {
    ctx.addIssue({
      code: "custom",
      path: ["diagram"],
      message: "DIAGRAM items require a valid native visual diagram spec.",
    });
  }
}

export const studyNoteDiagramOrTableDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(140),
    caption: z.string().trim().min(2).max(320),
    kind: z.enum(["TABLE", "DIAGRAM"]),
    headers: z.array(noUrlString(60)).max(6).default([]),
    rows: z.array(z.array(noUrlString(200)).min(1).max(6)).max(10).default([]),
    diagram: visualDiagramSpecSchema.optional(),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict()
  .superRefine(refineDiagramOrTable);

export const studyNoteDiagramOrTableSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(140),
    caption: z.string().trim().min(2).max(320),
    kind: z.enum(["TABLE", "DIAGRAM"]),
    headers: z.array(noUrlString(60)).max(6).default([]),
    rows: z.array(z.array(noUrlString(200)).min(1).max(6)).max(10).default([]),
    diagram: visualDiagramSpecSchema.optional(),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict()
  .superRefine(refineDiagramOrTable);

export const studyNoteExamTrapDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(140),
    mistake: z.string().trim().min(4).max(400),
    correction: z.string().trim().min(4).max(500),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const studyNoteExamTrapSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(140),
    mistake: z.string().trim().min(4).max(400),
    correction: z.string().trim().min(4).max(500),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const studyNotesDraftSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    summary: z.string().trim().min(20).max(2_400),
    keyDefinitions: z.array(studyNoteDefinitionDraftSchema).min(2).max(12),
    formulaCheatSheet: z.array(studyNoteFormulaOrSyntaxDraftSchema).max(12).default([]),
    diagramsAndTables: z.array(studyNoteDiagramOrTableDraftSchema).max(6).default([]),
    examTraps: z.array(studyNoteExamTrapDraftSchema).min(1).max(8),
  })
  .strict();

export const studyNotesArtifactSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    summary: z.string().trim().min(20).max(2_400),
    keyDefinitions: z.array(studyNoteDefinitionSchema).min(2).max(12),
    formulaCheatSheet: z.array(studyNoteFormulaOrSyntaxSchema).max(12).default([]),
    diagramsAndTables: z.array(studyNoteDiagramOrTableSchema).max(6).default([]),
    examTraps: z.array(studyNoteExamTrapSchema).min(1).max(8),
    citations: z.array(notebookCitationSchema).default([]),
    sourceIdsUsed: z.array(z.string()).default([]),
    selectedSourceNames: z.array(z.string()).default([]),
    createdAtMs: z.number().int().min(0),
  })
  .strict();

export type StudyNotesArtifact = z.infer<typeof studyNotesArtifactSchema>;

export const notesGenerateRequestSchema = z
  .object({
    selectedSourceIds: z.array(z.string().trim().min(1).max(120)).max(MAX_PDFS_PER_NOTEBOOK).default([]),
    topicPrompt: z.string().trim().max(400).optional(),
    focusInstructions: z.string().trim().max(1_500).default(""),
  })
  .strict()
  .refine(
    (d) => d.selectedSourceIds.length > 0 || Boolean(d.topicPrompt?.trim()),
    { message: "Select at least 1 source or provide a topic." },
  );

// -------------------- QUIZ TOPICS & QUESTIONS --------------------

export const quizTopicDraftSchema = z
  .object({
    title: z.string().trim().min(2).max(120),
    description: z.string().trim().min(4).max(280),
    targetSourceNames: z.array(z.string().trim().min(1).max(200)).min(1).max(6),
    targetPages: z.array(z.number().int().min(1).max(2_000)).min(1).max(12),
  })
  .strict();

export const quizTopicItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    title: z.string().trim().min(2).max(120),
    description: z.string().trim().min(4).max(280),
    targetSourceNames: z.array(z.string().trim().min(1).max(200)).min(1).max(6),
    targetPages: z.array(z.number().int().min(1).max(2_000)).min(1).max(12),
  })
  .strict();

export const quizTopicsDraftSchema = z
  .object({
    welcomeSummary: z.string().trim().min(10).max(600),
    topics: z.array(quizTopicDraftSchema).min(4).max(8),
  })
  .strict();

export const quizTopicsArtifactSchema = z
  .object({
    welcomeSummary: z.string().trim().min(10).max(600),
    topics: z.array(quizTopicItemSchema).min(4).max(8),
    familiarityLevel: z.string().default("BRAND_NEW"),
    sourceIdsUsed: z.array(z.string()).default([]),
    selectedSourceNames: z.array(z.string()).default([]),
    createdAtMs: z.number().int().min(0),
  })
  .strict();

export type QuizTopicsArtifact = z.infer<typeof quizTopicsArtifactSchema>;

export const quizQuestionDraftSchema = z
  .object({
    question: z.string().trim().min(8).max(1_000),
    options: z.array(z.string().trim().min(1).max(320)).length(4),
    correctIndex: z.number().int().min(0).max(3),
    explanation: z.string().trim().min(6).max(1_200),
    difficultyLabel: z.enum(QUIZ_DIFFICULTY_LABELS).default("STANDARD"),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const quizQuestionSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    topicId: z.string().trim().min(1).max(80),
    topicTitle: z.string().trim().min(1).max(140),
    question: z.string().trim().min(8).max(1_000),
    options: z.array(z.string().trim().min(1).max(320)).length(4),
    correctIndex: z.number().int().min(0).max(3),
    explanation: z.string().trim().min(6).max(1_200),
    difficultyLabel: z.enum(QUIZ_DIFFICULTY_LABELS).default("STANDARD"),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const quizSetDraftSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    questions: z.array(quizQuestionDraftSchema).min(4).max(15),
  })
  .strict();

export const quizSetArtifactSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    topicId: z.string().trim().min(1).max(80),
    topicTitle: z.string().trim().min(1).max(140),
    familiarityLevel: z.string().default("BRAND_NEW"),
    questions: z.array(quizQuestionSchema).min(4).max(15),
    citations: z.array(notebookCitationSchema).default([]),
    sourceIdsUsed: z.array(z.string()).default([]),
    selectedSourceNames: z.array(z.string()).default([]),
    createdAtMs: z.number().int().min(0),
  })
  .strict();

export type QuizSetArtifact = z.infer<typeof quizSetArtifactSchema>;

export const quizGenerateRequestSchema = z
  .object({
    selectedSourceIds: z.array(z.string().trim().min(1).max(120)).max(MAX_PDFS_PER_NOTEBOOK).default([]),
    topicPrompt: z.string().trim().max(400).optional(),
    mode: z.enum(["TOPICS", "QUESTIONS"]),
    topicId: z.string().trim().max(80).optional(),
    topicTitle: z.string().trim().max(140).optional(),
    questionCount: z.number().int().min(5).max(15).default(8),
    focusInstructions: z.string().trim().max(1_500).default(""),
  })
  .strict()
  .refine(
    (d) => d.selectedSourceIds.length > 0 || Boolean(d.topicPrompt?.trim()),
    { message: "Select at least 1 source or provide a topic." },
  );

// -------------------- FLASHCARDS --------------------

export const flashcardDraftSchema = z
  .object({
    front: z.string().trim().min(3).max(400),
    back: z.string().trim().min(2).max(1_000),
    hint: z.string().trim().max(240).default(""),
    tag: z.string().trim().max(60).default(""),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const flashcardItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    front: z.string().trim().min(3).max(400),
    back: z.string().trim().min(2).max(1_000),
    hint: z.string().trim().max(240).default(""),
    tag: z.string().trim().max(60).default(""),
    citations: z.array(notebookCitationSchema).min(1).max(6),
  })
  .strict();

export const flashcardBatchDraftSchema = z
  .object({
    title: z.string().trim().max(160).optional(),
    cards: z.array(flashcardDraftSchema).min(1).max(30),
    materialExhausted: z.boolean().default(false),
    exhaustionReason: z.string().trim().max(320).default(""),
  })
  .strict();

export const flashcardDeckArtifactSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    requestedCount: z.number().int().min(1).max(50),
    actualCount: z.number().int().min(0).max(50),
    insufficientMaterialReason: z.string().max(500).nullable().default(null),
    cards: z.array(flashcardItemSchema).max(50),
    citations: z.array(notebookCitationSchema).default([]),
    sourceIdsUsed: z.array(z.string()).default([]),
    selectedSourceNames: z.array(z.string()).default([]),
    createdAtMs: z.number().int().min(0),
  })
  .strict();

export type FlashcardDeckArtifact = z.infer<typeof flashcardDeckArtifactSchema>;

export const flashcardsGenerateRequestSchema = z
  .object({
    selectedSourceIds: z.array(z.string().trim().min(1).max(120)).max(MAX_PDFS_PER_NOTEBOOK).default([]),
    topicPrompt: z.string().trim().max(400).optional(),
    requestedCount: z
      .union([z.literal(10), z.literal(20), z.literal(30), z.literal(50)])
      .default(20),
    specialInstructions: z.string().trim().max(1_000).default(""),
  })
  .strict()
  .refine(
    (d) => d.selectedSourceIds.length > 0 || Boolean(d.topicPrompt?.trim()),
    { message: "Select at least 1 source or provide a topic." },
  );

// -------------------- PURE HELPERS --------------------

function normalizeCardText(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter((t) => t.length >= 1));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const item of a) {
    if (b.has(item)) overlap += 1;
  }
  const union = a.size + b.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

/**
 * Deduplicates flashcards by normalized exact front text OR high Jaccard token overlap
 * (>= 0.85 when both fronts have at least 4 tokens).
 */
export function deduplicateFlashcards<T extends { front: string }>(cards: T[]): T[] {
  const unique: T[] = [];
  const seenNormalized = new Set<string>();
  const seenTokens: Array<Set<string>> = [];

  for (const card of cards) {
    const norm = normalizeCardText(card.front);
    if (!norm || seenNormalized.has(norm)) continue;
    const tokens = tokenSet(norm);
    let isNearDuplicate = false;
    if (tokens.size >= 4) {
      for (const existing of seenTokens) {
        if (existing.size >= 4 && jaccardSimilarity(tokens, existing) >= 0.85) {
          isNearDuplicate = true;
          break;
        }
      }
    }
    if (isNearDuplicate) continue;
    seenNormalized.add(norm);
    seenTokens.push(tokens);
    unique.push(card);
  }
  return unique;
}

export function planFlashcardBatches(requestedCount: FlashcardCountPreset): number[] {
  switch (requestedCount) {
    case 10:
      return [10];
    case 20:
      return [20];
    case 30:
      return [15, 15];
    case 50:
      return [20, 20, 10];
  }
}

export function mergeUniqueCitations(citations: NotebookCitation[]): NotebookCitation[] {
  const map = new Map<string, { sourceName: string; pages: Set<number> }>();
  for (const c of citations) {
    const key = c.sourceName.toLowerCase();
    const existing = map.get(key);
    if (existing) {
      for (const p of c.pages) existing.pages.add(p);
    } else {
      map.set(key, { sourceName: c.sourceName, pages: new Set(c.pages) });
    }
  }
  return Array.from(map.values()).map((entry) => ({
    sourceName: entry.sourceName,
    pages: Array.from(entry.pages).sort((a, b) => a - b),
  }));
}
