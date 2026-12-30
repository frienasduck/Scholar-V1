import { z } from "zod";
import {
  MAX_PDFS_PER_NOTEBOOK,
  notebookCitationSchema,
  type NotebookFamiliarityLevel,
  type NotebookUserGoal,
} from "./contracts";

export const LESSON_CARD_TYPES = [
  "CONCEPT_NARRATIVE",
  "OUTLINE",
  "DIAGNOSTIC",
  "MCQ",
  "FILL_IN_THE_BLANK",
  "CODE_OR_FORMULA",
  "VISUAL_DIAGRAM",
  "SECTION_COMPLETE",
] as const;
export type LessonCardType = (typeof LESSON_CARD_TYPES)[number];

export const LESSON_DIAGRAM_KINDS = [
  "INDEXED_BOX_ARRAY",
  "COMPARISON_SPLIT",
  "FLOW_PIPELINE",
  "LABELED_HIERARCHY",
  "KEY_VALUE_MATRIX",
] as const;
export type LessonDiagramKind = (typeof LESSON_DIAGRAM_KINDS)[number];

export const LESSON_MODULE_STATUSES = [
  "PENDING",
  "GENERATING",
  "READY",
  "FAILED",
] as const;
export type LessonModuleStatus = (typeof LESSON_MODULE_STATUSES)[number];

// Reject URLs inside diagram labels/captions — all visuals must be pure native Compose drawings.
const noUrlString = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !/https?:\/\//i.test(v), "Image URLs are not allowed inside native VISUAL_DIAGRAM specs.");

export const visualDiagramSpecSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("INDEXED_BOX_ARRAY"),
    cells: z.array(noUrlString(40)).min(2).max(12),
    groupLabel: z.string().trim().max(80).default(""),
    highlightIndices: z.array(z.number().int().min(0).max(11)).max(12).default([]),
    showNegativeIndices: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal("COMPARISON_SPLIT"),
    leftTitle: noUrlString(60),
    leftPoints: z.array(noUrlString(220)).min(2).max(5),
    rightTitle: noUrlString(60),
    rightPoints: z.array(noUrlString(220)).min(2).max(5),
  }),
  z.object({
    kind: z.literal("FLOW_PIPELINE"),
    steps: z
      .array(
        z.object({
          label: noUrlString(60),
          detail: z.string().trim().max(160).default(""),
        }),
      )
      .min(3)
      .max(5),
  }),
  z.object({
    kind: z.literal("LABELED_HIERARCHY"),
    rootLabel: noUrlString(60),
    branches: z
      .array(
        z.object({
          label: noUrlString(60),
          children: z.array(noUrlString(60)).max(4).default([]),
        }),
      )
      .min(2)
      .max(5),
  }),
  z.object({
    kind: z.literal("KEY_VALUE_MATRIX"),
    keyHeader: noUrlString(40),
    valueHeader: noUrlString(40),
    rows: z
      .array(
        z.object({
          key: noUrlString(60),
          value: noUrlString(180),
          badge: z.string().trim().max(30).default(""),
        }),
      )
      .min(2)
      .max(6),
  }),
]);

export type VisualDiagramSpec = z.infer<typeof visualDiagramSpecSchema>;

export const lessonDiagnosticOptionSchema = z
  .object({
    value: z.string().trim().min(1).max(40),
    label: z.string().trim().min(1).max(120),
    subtitle: z.string().trim().max(180).default(""),
  })
  .strict();

export const conceptNarrativeCardSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: z.literal("CONCEPT_NARRATIVE"),
  heading: z.string().trim().min(1).max(140),
  body: z.string().trim().min(12).max(1_800),
  citations: z.array(notebookCitationSchema).min(1).max(8),
});

export const outlineCardSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    type: z.literal("OUTLINE"),
    heading: z.string().trim().min(1).max(120).default("What you'll cover"),
    bullets: z.array(z.string().trim().min(2).max(200)).min(2).max(8),
    citations: z.array(notebookCitationSchema).max(8).default([]),
  })
  .strict();

export const diagnosticCardSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    type: z.literal("DIAGNOSTIC"),
    diagnosticKind: z.enum(["GOAL", "FAMILIARITY"]),
    prompt: z.string().trim().min(4).max(200),
    options: z.array(lessonDiagnosticOptionSchema).length(4),
  })
  .strict();

export const mcqCardSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: z.literal("MCQ"),
  question: z.string().trim().min(8).max(1_000),
  options: z.array(z.string().trim().min(1).max(320)).length(4),
  correctIndex: z.preprocess(
    (v) => (typeof v === "string" ? Number.parseInt(v.trim(), 10) : v),
    z.number().int().min(0).max(3),
  ),
  reinforcement: z
    .string()
    .trim()
    .max(320)
    .nullish()
    .transform((v) => (v && v.length > 0 ? v : "Well done!")),
  explanation: z.string().trim().min(4).max(1_200),
  citations: z.array(notebookCitationSchema).min(1).max(8),
});

function ensureCorrectWordInBank<T extends { wordBank: string[]; correctWord: string }>(val: T): T {
  const target = val.correctWord.trim();
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const w of val.wordBank) {
    const clean = w.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(clean);
  }
  if (!seen.has(target.toLowerCase())) {
    if (deduped.length >= 5) {
      deduped[deduped.length - 1] = target;
    } else {
      deduped.push(target);
    }
  }
  return { ...val, correctWord: target, wordBank: deduped.slice(0, 5) };
}

export const fillInTheBlankDraftBaseSchema = z
  .object({
    promptBefore: z.string().trim().min(1).max(400),
    promptAfter: z.string().trim().max(400).nullish().transform((v) => v ?? ""),
    wordBank: z.array(z.string().trim().min(1).max(60)).min(2).max(6),
    correctWord: z.string().trim().min(1).max(60),
    explanation: z.string().trim().min(4).max(800),
    citations: z.array(notebookCitationSchema).min(1).max(8),
  })
  .transform(ensureCorrectWordInBank);

export const fillInTheBlankBodyDraftSchema = z
  .object({
    type: z.literal("FILL_IN_THE_BLANK"),
    promptBefore: z.string().trim().min(1).max(400),
    promptAfter: z.string().trim().max(400).nullish().transform((v) => v ?? ""),
    wordBank: z.array(z.string().trim().min(1).max(60)).min(2).max(6),
    correctWord: z.string().trim().min(1).max(60),
    explanation: z.string().trim().min(4).max(800),
    citations: z.array(notebookCitationSchema).min(1).max(8),
  })
  .transform(ensureCorrectWordInBank);

export const fillInTheBlankCardSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    type: z.literal("FILL_IN_THE_BLANK"),
    promptBefore: z.string().trim().min(1).max(400),
    promptAfter: z.string().trim().max(400).default(""),
    wordBank: z.array(z.string().trim().min(1).max(60)).min(3).max(5),
    correctWord: z.string().trim().min(1).max(60),
    explanation: z.string().trim().min(4).max(800),
    citations: z.array(notebookCitationSchema).min(1).max(8),
  })
  .strict()
  .superRefine((val, ctx) => {
    const matched = val.wordBank.some(
      (w) => w.toLowerCase() === val.correctWord.toLowerCase(),
    );
    if (!matched) {
      ctx.addIssue({
        code: "custom",
        path: ["correctWord"],
        message: "correctWord must appear in wordBank.",
      });
    }
  });

export const codeOrFormulaCardSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: z.literal("CODE_OR_FORMULA"),
  mode: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
    z.enum(["CODE", "FORMULA"]),
  ),
  title: z.string().trim().min(1).max(140),
  language: z.string().trim().max(30).nullish().transform((v) => v ?? ""),
  content: z.string().trim().min(2).max(2_500),
  output: z.string().trim().max(600).nullish().transform((v) => v ?? ""),
  takeaway: z.string().trim().min(4).max(400),
  citations: z.array(notebookCitationSchema).min(1).max(8),
});

export const visualDiagramCardSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: z.literal("VISUAL_DIAGRAM"),
  title: z.string().trim().min(1).max(140),
  caption: z.string().trim().min(4).max(400),
  citations: z.array(notebookCitationSchema).min(1).max(8),
  diagram: visualDiagramSpecSchema,
});

export const sectionCompleteCardSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    type: z.literal("SECTION_COMPLETE"),
    title: z.string().trim().min(1).max(120).default("Section complete"),
    summary: z.string().trim().max(400).default("Great momentum — keep going!"),
    nextModulePreview: z.string().trim().max(200).default(""),
  })
  .strict();

export const lessonCardSchema = z.union([
  conceptNarrativeCardSchema,
  outlineCardSchema,
  diagnosticCardSchema,
  mcqCardSchema,
  fillInTheBlankCardSchema,
  codeOrFormulaCardSchema,
  visualDiagramCardSchema,
  sectionCompleteCardSchema,
]);

export type LessonCard = z.infer<typeof lessonCardSchema>;

export const lessonModuleBlueprintSchema = z.object({
  index: z.number().int().min(1).max(20),
  title: z.string().trim().min(2).max(120),
  summary: z.string().trim().min(4).max(280),
  isCheckpoint: z.boolean().default(false),
  targetSourceNames: z.array(z.string().trim().min(1).max(200)).min(1).max(6),
  targetPages: z.array(z.number().int().min(1).max(2_000)).min(1).max(20),
});

export type LessonModuleBlueprint = z.infer<typeof lessonModuleBlueprintSchema>;

export const lessonBlueprintSchema = z.object({
  title: z.string().trim().min(3).max(140),
  iconKey: z.string().trim().min(1).max(40).default("book"),
  overview: z.string().trim().min(8).max(600),
  modules: z.array(lessonModuleBlueprintSchema).min(3).max(18),
});

export type LessonBlueprint = z.infer<typeof lessonBlueprintSchema>;

export const lessonModuleStateSchema = z
  .object({
    index: z.number().int().min(1).max(20),
    status: z.enum(LESSON_MODULE_STATUSES),
    errorMessage: z.string().max(400).nullable().default(null),
  })
  .strict();

export type LessonModuleState = z.infer<typeof lessonModuleStateSchema>;

export const lessonModuleSchema = z
  .object({
    index: z.number().int().min(1).max(20),
    title: z.string().trim().min(2).max(120),
    summary: z.string().trim().max(280).default(""),
    isCheckpoint: z.boolean().default(false),
    status: z.enum(LESSON_MODULE_STATUSES),
    errorMessage: z.string().max(400).nullable().default(null),
    cards: z.array(lessonCardSchema).default([]),
  })
  .strict();

export type LessonModule = z.infer<typeof lessonModuleSchema>;

export const interactiveLessonArtifactSchema = z
  .object({
    lessonVersion: z.number().int().min(1).default(1),
    title: z.string().trim().min(1).max(160),
    iconKey: z.string().trim().min(1).max(40).default("book"),
    overview: z.string().trim().max(800).default(""),
    sourceIdsUsed: z.array(z.string()).default([]),
    selectedSourceNames: z.array(z.string()).default([]),
    generalTopicNotFromSources: z.boolean().default(false),
    userGoal: z.string().default("LEARN_NEW"),
    familiarityLevel: z.string().default("BRAND_NEW"),
    modules: z.array(lessonModuleSchema).min(1),
    createdAtMs: z.number().int().min(0),
  })
  .strict();

export type InteractiveLessonArtifact = z.infer<typeof interactiveLessonArtifactSchema>;

export const createLessonJobRequestSchema = z
  .object({
    selectedSourceIds: z
      .array(z.string().trim().min(1).max(120))
      .max(MAX_PDFS_PER_NOTEBOOK)
      .default([]),
    topicPrompt: z.string().trim().max(400).optional(),
    focusInstructions: z.string().trim().max(1_500).default(""),
    regenerate: z.boolean().default(false),
  })
  .strict()
  .refine(
    (d) => d.selectedSourceIds.length > 0 || Boolean(d.topicPrompt?.trim()),
    { message: "Select at least 1 source or provide a topic." },
  );

export const stepLessonJobRequestSchema = z
  .object({
    moduleIndex: z.number().int().min(1).max(20).optional(),
    retryModuleIndex: z.number().int().min(1).max(20).optional(),
  })
  .strict();

/**
 * Ensures there is a Checkpoint quiz approximately every 3 to 4 teaching modules
 * across the entire roadmap (works generically for both short 5-module and long 12–16 module PDFs).
 */
export function ensureCheckpointCadence(
  modules: LessonModuleBlueprint[],
): LessonModuleBlueprint[] {
  const result: LessonModuleBlueprint[] = [];
  let sinceLastCheckpoint = 0;

  for (let i = 0; i < modules.length; i++) {
    const m = modules[i];
    if (m.isCheckpoint) {
      result.push({ ...m });
      sinceLastCheckpoint = 0;
      continue;
    }
    result.push({ ...m });
    sinceLastCheckpoint++;
    const hasMore = i < modules.length - 1;
    // Insert a natural checkpoint quiz after every 4 consecutive teaching modules when budget allows
    if (sinceLastCheckpoint >= 4 && hasMore && result.length < 18) {
      const nextIsAlreadyCheckpoint = Boolean(modules[i + 1]?.isCheckpoint);
      if (!nextIsAlreadyCheckpoint) {
        const coveredPages = [...new Set(result.slice(-4).flatMap((r) => r.targetPages))].slice(0, 12);
        const coveredSources = [...new Set(result.slice(-4).flatMap((r) => r.targetSourceNames))].slice(0, 6);
        result.push({
          index: result.length + 1,
          title: `Checkpoint Quiz (${m.title.slice(0, 32).trim()})`,
          summary: "Quick interactive check reinforcing the last few concepts before moving ahead.",
          isCheckpoint: true,
          targetSourceNames: coveredSources.length > 0 ? coveredSources : m.targetSourceNames,
          targetPages: coveredPages.length > 0 ? coveredPages : m.targetPages,
        });
        sinceLastCheckpoint = 0;
      }
    }
  }

  // Fallback for short 4-module blueprints with no checkpoints
  if (result.length >= 4 && !result.some((m) => m.isCheckpoint)) {
    const targetIdx = Math.min(3, result.length - 1);
    result[targetIdx] = {
      ...result[targetIdx],
      isCheckpoint: true,
      title: result[targetIdx].title.toLowerCase().includes("checkpoint")
        ? result[targetIdx].title
        : `Checkpoint: ${result[targetIdx].title}`,
    };
  }

  return result.slice(0, 18).map((m, i) => ({ ...m, index: i + 1 }));
}

/**
 * Explicit pedagogical directives driven by Module 1's diagnostic selections.
 */
export function buildPersonalizationDirectives(
  userGoal: NotebookUserGoal | string,
  familiarityLevel: NotebookFamiliarityLevel | string,
): string {
  const goalRule = (() => {
    switch (userGoal) {
      case "EXAM":
        return "EXAM GOAL: Emphasize crisp scoring keywords, step-marking tips, common exam-trap warnings, and board-style distractors.";
      case "ASSIGNMENT":
        return "ASSIGNMENT GOAL: Provide clear worked derivations, clean notation, and practical problem-solving structure.";
      case "REVISION":
        return "REVISION GOAL: Keep explanations razor-tight with rapid recall triggers and high-yield comparisons.";
      default:
        return "LEARNING GOAL: Build strong intuition step by step with concrete relatable examples.";
    }
  })();

  const familiarityRule = (() => {
    switch (familiarityLevel) {
      case "BRAND_NEW":
        return "BRAND NEW LEARNER: Use everyday analogies, define every term before using it, and provide gentle scaffolding before checks.";
      case "SEEN_SOME":
        return "SEEN SOME: Briefly recap basics, highlight connections between ideas, and escalate smoothly into application questions.";
      case "KNOW_WELL":
        return "KNOWS WELL: Skip trivial hand-holding, focus on nuances, boundary cases, and multi-step reasoning checks.";
      case "EXPERT":
        return "EXPERT / TOUGH MODE: Prioritize challenging edge cases, counter-examples, tricky sign/unit traps, and rigorous proofs.";
      default:
        return "Use clear, well-scaffolded explanations suitable for an attentive student.";
    }
  })();

  return `${goalRule}\n${familiarityRule}`;
}

export function recommendedExamDifficulty(
  userGoal: NotebookUserGoal | string,
  familiarityLevel: NotebookFamiliarityLevel | string,
): "EASY" | "STANDARD" | "TOUGH" | "EXAM_TRAP" {
  if (userGoal === "EXAM" && familiarityLevel === "EXPERT") return "EXAM_TRAP";
  if (familiarityLevel === "EXPERT") return "TOUGH";
  if (familiarityLevel === "KNOW_WELL") return userGoal === "EXAM" ? "EXAM_TRAP" : "TOUGH";
  if (familiarityLevel === "BRAND_NEW") return "EASY";
  return "STANDARD";
}
