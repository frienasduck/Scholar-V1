import { z } from "zod";

export const MAX_PDFS_PER_NOTEBOOK = 10;
export const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB per PDF
export const MAX_CHUNK_BATCH_BYTES = 3_500_000; // Safely under Vercel's 4.5 MB body limit
export const MIN_CHARS_PER_PAGE_SCANNED = 40;

export const DEFAULT_DAILY_NOTEBOOK_AI_LIMIT = 30;
export const NOTEBOOK_AI_BURST_PER_MIN = 10;
export const NOTEBOOK_AI_HOURLY_LIMIT = 20;

export function getDailyNotebookAiLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.NOTEBOOK_DAILY_AI_GENERATIONS ?? String(DEFAULT_DAILY_NOTEBOOK_AI_LIMIT));
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_DAILY_NOTEBOOK_AI_LIMIT;
  return Math.min(500, Math.floor(raw));
}

export const NOTEBOOK_USER_GOALS = [
  "EXAM",
  "ASSIGNMENT",
  "LEARN_NEW",
  "REVISION",
  "OTHER",
] as const;
export type NotebookUserGoal = (typeof NOTEBOOK_USER_GOALS)[number];

export const NOTEBOOK_FAMILIARITY_LEVELS = [
  "BRAND_NEW",
  "SEEN_SOME",
  "KNOW_WELL",
  "EXPERT",
] as const;
export type NotebookFamiliarityLevel = (typeof NOTEBOOK_FAMILIARITY_LEVELS)[number];

// YOUTUBE intentionally excluded from active API/UI until a permitted transcript pipeline exists.
export const NOTEBOOK_SOURCE_TYPES = [
  "PDF",
  "AUDIO_RECORDING",
  "BLANK_NOTE",
] as const;
export type NotebookSourceType = (typeof NOTEBOOK_SOURCE_TYPES)[number];

export const NOTEBOOK_EXTRACTION_STATUSES = [
  "UPLOADING",
  "EXTRACTING",
  "READY",
  "SCANNED_LOW_TEXT",
  "FAILED",
] as const;
export type NotebookExtractionStatus = (typeof NOTEBOOK_EXTRACTION_STATUSES)[number];

export const NOTEBOOK_ARTIFACT_TYPES = [
  "STUDY_GUIDE",
  "FLASHCARD_DECK",
  "SUMMARY",
  "KEY_TERMS",
  "QUIZ",
  "LESSON_OUTLINE",
  "QUESTION_PAPER",
] as const;
export type NotebookArtifactType = (typeof NOTEBOOK_ARTIFACT_TYPES)[number];

export const notebookFolderCreateSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(80),
    colorToken: z.string().trim().min(1).max(40).default("sapphire"),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
  })
  .strict();

export const notebookFolderPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    colorToken: z.string().trim().min(1).max(40).optional(),
    baseRevision: z.number().int().min(0).optional(),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
  })
  .strict();

export const studyNotebookCreateSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(140),
    folderId: z.string().trim().min(1).max(120).nullable().optional(),
    iconKey: z.string().trim().min(1).max(60).default("book-open-text"),
    classTag: z.string().trim().max(60).nullable().optional(),
    userGoal: z.enum(NOTEBOOK_USER_GOALS).default("LEARN_NEW"),
    familiarityLevel: z.enum(NOTEBOOK_FAMILIARITY_LEVELS).default("BRAND_NEW"),
    customFocusPrompt: z.string().trim().max(2_000).default(""),
    xpEarned: z.number().int().min(0).max(10_000_000).default(0),
    overallProgress: z.number().min(0).max(1).default(0),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
  })
  .strict();

export const studyNotebookPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(140).optional(),
    folderId: z.string().trim().min(1).max(120).nullable().optional(),
    iconKey: z.string().trim().min(1).max(60).optional(),
    classTag: z.string().trim().max(60).nullable().optional(),
    userGoal: z.enum(NOTEBOOK_USER_GOALS).optional(),
    familiarityLevel: z.enum(NOTEBOOK_FAMILIARITY_LEVELS).optional(),
    customFocusPrompt: z.string().trim().max(2_000).optional(),
    xpEarned: z.number().int().min(0).max(10_000_000).optional(),
    overallProgress: z.number().min(0).max(1).optional(),
    lastOpenedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
    baseRevision: z.number().int().min(0).optional(),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
  })
  .strict();

export const notebookSourceRegisterSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    type: z.enum(NOTEBOOK_SOURCE_TYPES).default("PDF"),
    displayName: z.string().trim().min(1).max(200),
    fileSizeBytes: z.number().int().min(0).max(MAX_PDF_BYTES),
    contentHash: z.string().trim().regex(/^[a-fA-F0-9]{16,128}$/),
    pageCount: z.number().int().min(0).max(2_000).default(0),
    totalBatches: z.number().int().min(1).max(200).default(1),
    isSelectedForGeneration: z.boolean().default(true),
    summarySnippet: z.string().trim().max(600).default(""),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
  })
  .strict();

export const notebookSourcePatchSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200).optional(),
    isSelectedForGeneration: z.boolean().optional(),
    summarySnippet: z.string().trim().max(600).optional(),
    baseRevision: z.number().int().min(0).optional(),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000).optional(),
  })
  .strict();

export const notebookChunkInputSchema = z
  .object({
    id: z.string().trim().min(1).max(160).optional(),
    pageStart: z.number().int().min(1).max(2_000),
    pageEnd: z.number().int().min(1).max(2_000),
    heading: z.string().trim().max(240).default(""),
    chunkIndex: z.number().int().min(0).max(50_000),
    contentText: z.string().min(1).max(32_000),
    tokenEstimate: z.number().int().min(1).max(16_000).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.pageEnd < val.pageStart) {
      ctx.addIssue({
        code: "custom",
        path: ["pageEnd"],
        message: "pageEnd must be greater than or equal to pageStart.",
      });
    }
  });

export const notebookChunkBatchSchema = z
  .object({
    batchIndex: z.number().int().min(0).max(200),
    totalBatches: z.number().int().min(1).max(200),
    pageCount: z.number().int().min(0).max(2_000).optional(),
    extractedCharCount: z.number().int().min(0).max(10_000_000).optional(),
    scannedLowText: z.boolean().optional(),
    summarySnippet: z.string().trim().max(600).optional(),
    finalize: z.boolean().default(false),
    chunks: z.array(notebookChunkInputSchema).max(250),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.batchIndex >= val.totalBatches) {
      ctx.addIssue({
        code: "custom",
        path: ["batchIndex"],
        message: "batchIndex must be less than totalBatches.",
      });
    }
  });

export const notebookCitationSchema = z
  .object({
    sourceName: z.string().trim().min(1).max(200),
    pages: z.array(z.number().int().min(1).max(2_000)).min(1).max(25),
  })
  .strict();

export type NotebookCitation = z.infer<typeof notebookCitationSchema>;

export const generatedArtifactItemSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    content: z.string().trim().min(1).max(8_000),
    citations: z.array(notebookCitationSchema).min(1).max(10),
  })
  .strict();

export const generatedArtifactOutputSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    overview: z.string().trim().min(1).max(2_500),
    items: z.array(generatedArtifactItemSchema).min(1).max(40),
    citations: z.array(notebookCitationSchema).min(1).max(30),
  })
  .strict();

export type GeneratedArtifactOutput = z.infer<typeof generatedArtifactOutputSchema>;

export const generalLessonItemSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    content: z.string().trim().min(1).max(8_000),
  })
  .strict();

export const generalLessonOutputSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    overview: z.string().trim().min(1).max(2_500),
    generalTopicNotFromSources: z.literal(true),
    disclaimer: z.string().trim().min(1).max(400),
    items: z.array(generalLessonItemSchema).min(1).max(20),
  })
  .strict();

export type GeneralLessonOutput = z.infer<typeof generalLessonOutputSchema>;

export const notebookGenerateRequestSchema = z
  .object({
    selectedSourceIds: z.array(z.string().trim().min(1).max(120)).max(MAX_PDFS_PER_NOTEBOOK).default([]),
    artifactType: z.enum(NOTEBOOK_ARTIFACT_TYPES).default("STUDY_GUIDE"),
    focusPrompt: z.string().trim().max(2_000).optional(),
    mapReduce: z.boolean().default(false),
    maxContextTokens: z.number().int().min(1_000).max(24_000).optional(),
    generalTopicMode: z.boolean().default(false),
    topicPrompt: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.generalTopicMode) {
      if (val.selectedSourceIds.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["selectedSourceIds"],
          message: "selectedSourceIds must be empty when generalTopicMode is true.",
        });
      }
      if (!val.topicPrompt || val.topicPrompt.trim().length < 2) {
        ctx.addIssue({
          code: "custom",
          path: ["topicPrompt"],
          message: "Provide a topicPrompt of at least 2 characters for a general lesson.",
        });
      }
    } else if (val.selectedSourceIds.length < 1) {
      ctx.addIssue({
        code: "custom",
        path: ["selectedSourceIds"],
        message: "Select at least 1 PDF source unless generalTopicMode is true.",
      });
    }
  });

export const notebookSyncEntityInputSchema = z
  .object({
    entityType: z.enum(["folder", "notebook", "source", "artifact"]),
    id: z.string().trim().min(1).max(120),
    payload: z.record(z.string(), z.unknown()),
    deleted: z.boolean().default(false),
    baseRevision: z.number().int().min(0).optional(),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000),
  })
  .strict();

export const notebookSyncPushSchema = z
  .object({
    sinceMs: z.number().int().min(0).max(9_000_000_000_000).default(0),
    changes: z.array(notebookSyncEntityInputSchema).max(200).default([]),
  })
  .strict();

export type NotebookSyncEntityInput = z.infer<typeof notebookSyncEntityInputSchema>;
