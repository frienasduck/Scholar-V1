import { z } from "zod";
import { MAX_PDFS_PER_NOTEBOOK, notebookCitationSchema } from "./contracts";

export const PAPER_PRESET_IDS = [
  "QUICK_20",
  "UNIT_40",
  "FULL_80",
  "CUSTOM",
] as const;
export type PaperPresetId = (typeof PAPER_PRESET_IDS)[number];

export const PAPER_DIFFICULTIES = [
  "EASY",
  "STANDARD",
  "TOUGH",
  "EXAM_TRAP",
] as const;
export type PaperDifficulty = (typeof PAPER_DIFFICULTIES)[number];

export const PAPER_QUESTION_TYPES = [
  "MCQ",
  "ASSERTION_REASON",
  "SHORT_ANSWER",
  "LONG_ANSWER",
  "CASE_STUDY",
  "NUMERICAL",
] as const;
export type PaperQuestionType = (typeof PAPER_QUESTION_TYPES)[number];

export const PAPER_SECTIONS = ["A", "B", "C", "D", "E"] as const;
export type PaperSectionId = (typeof PAPER_SECTIONS)[number];

export class PaperBlueprintError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

export interface PaperSectionBlueprint {
  section: PaperSectionId;
  title: string;
  marksPerQuestion: number;
  questionCount: number;
  allowedTypes: PaperQuestionType[];
  mcqCount: number;
  arCount: number;
  numericalTarget: number;
}

export interface PaperBlueprint {
  presetId: PaperPresetId;
  title: string;
  totalMarks: number;
  timeMinutes: number;
  difficulty: PaperDifficulty;
  focusInstructions: string;
  questionTypes: PaperQuestionType[];
  sections: PaperSectionBlueprint[];
  totalQuestions: number;
  topicPrompt?: string;
}

export const PAPER_PRESET_SPECS: Record<
  Exclude<PaperPresetId, "CUSTOM">,
  {
    label: string;
    totalMarks: number;
    timeMinutes: number;
    sections: Array<{
      section: PaperSectionId;
      title: string;
      marksPerQuestion: number;
      questionCount: number;
      allowedTypes: PaperQuestionType[];
      mcqCount?: number;
      arCount?: number;
      numericalTarget?: number;
    }>;
  }
> = {
  QUICK_20: {
    label: "Quick Chapter Test",
    totalMarks: 20,
    timeMinutes: 30,
    sections: [
      {
        section: "A",
        title: "Section A — Objective (MCQ & Assertion-Reason)",
        marksPerQuestion: 1,
        questionCount: 6,
        allowedTypes: ["MCQ", "ASSERTION_REASON"],
        mcqCount: 5,
        arCount: 1,
      },
      {
        section: "B",
        title: "Section B — Short Answer I",
        marksPerQuestion: 2,
        questionCount: 2,
        allowedTypes: ["SHORT_ANSWER", "NUMERICAL"],
        numericalTarget: 1,
      },
      {
        section: "C",
        title: "Section C — Short Answer II",
        marksPerQuestion: 3,
        questionCount: 2,
        allowedTypes: ["SHORT_ANSWER", "NUMERICAL"],
        numericalTarget: 1,
      },
      {
        section: "E",
        title: "Section E — Case Study",
        marksPerQuestion: 4,
        questionCount: 1,
        allowedTypes: ["CASE_STUDY"],
      },
    ],
  },
  UNIT_40: {
    label: "Unit Exam",
    totalMarks: 40,
    timeMinutes: 60,
    sections: [
      {
        section: "A",
        title: "Section A — Objective (MCQ & Assertion-Reason)",
        marksPerQuestion: 1,
        questionCount: 10,
        allowedTypes: ["MCQ", "ASSERTION_REASON"],
        mcqCount: 8,
        arCount: 2,
      },
      {
        section: "B",
        title: "Section B — Short Answer I",
        marksPerQuestion: 2,
        questionCount: 4,
        allowedTypes: ["SHORT_ANSWER", "NUMERICAL"],
        numericalTarget: 1,
      },
      {
        section: "C",
        title: "Section C — Short Answer II",
        marksPerQuestion: 3,
        questionCount: 3,
        allowedTypes: ["SHORT_ANSWER", "NUMERICAL"],
        numericalTarget: 1,
      },
      {
        section: "D",
        title: "Section D — Long Answer",
        marksPerQuestion: 5,
        questionCount: 1,
        allowedTypes: ["LONG_ANSWER", "NUMERICAL"],
        numericalTarget: 0,
      },
      {
        section: "E",
        title: "Section E — Case Study",
        marksPerQuestion: 4,
        questionCount: 2,
        allowedTypes: ["CASE_STUDY"],
      },
    ],
  },
  FULL_80: {
    label: "Full Board / Semester",
    totalMarks: 80,
    timeMinutes: 180,
    sections: [
      {
        section: "A",
        title: "Section A — Objective (MCQ & Assertion-Reason)",
        marksPerQuestion: 1,
        questionCount: 20,
        allowedTypes: ["MCQ", "ASSERTION_REASON"],
        mcqCount: 16,
        arCount: 4,
      },
      {
        section: "B",
        title: "Section B — Short Answer I",
        marksPerQuestion: 2,
        questionCount: 6,
        allowedTypes: ["SHORT_ANSWER", "NUMERICAL"],
        numericalTarget: 2,
      },
      {
        section: "C",
        title: "Section C — Short Answer II",
        marksPerQuestion: 3,
        questionCount: 7,
        allowedTypes: ["SHORT_ANSWER", "NUMERICAL"],
        numericalTarget: 2,
      },
      {
        section: "D",
        title: "Section D — Long Answer",
        marksPerQuestion: 5,
        questionCount: 3,
        allowedTypes: ["LONG_ANSWER", "NUMERICAL"],
        numericalTarget: 1,
      },
      {
        section: "E",
        title: "Section E — Case Study",
        marksPerQuestion: 4,
        questionCount: 3,
        allowedTypes: ["CASE_STUDY"],
      },
    ],
  },
};

export const createPaperJobRequestSchema = z
  .object({
    selectedSourceIds: z
      .array(z.string().trim().min(1).max(120))
      .max(MAX_PDFS_PER_NOTEBOOK)
      .default([]),
    topicPrompt: z.string().trim().max(400).optional(),
    presetId: z.enum(PAPER_PRESET_IDS).default("QUICK_20"),
    difficulty: z.enum(PAPER_DIFFICULTIES).default("STANDARD"),
    totalMarks: z.number().int().min(10).max(100).optional(),
    timeMinutes: z.number().int().min(10).max(240).optional(),
    questionTypes: z.array(z.enum(PAPER_QUESTION_TYPES)).min(1).max(6).optional(),
    focusInstructions: z.string().trim().max(1_500).default(""),
    title: z.string().trim().max(160).optional(),
  })
  .strict()
  .refine(
    (d) => d.selectedSourceIds.length > 0 || Boolean(d.topicPrompt?.trim()),
    { message: "Select at least 1 source or provide a topic." },
  );

export type CreatePaperJobRequest = z.infer<typeof createPaperJobRequestSchema>;

export const paperMarkingStepSchema = z
  .object({
    step: z.string().trim().min(1).max(600),
    marks: z.number().min(0.25).max(10),
  })
  .strict();

export const paperQuestionSchema = z
  .object({
    questionNumber: z.number().int().min(1).max(120),
    section: z.enum(PAPER_SECTIONS),
    type: z.enum(PAPER_QUESTION_TYPES),
    marks: z.number().int().min(1).max(10),
    questionText: z.string().trim().min(8).max(4_000),
    options: z.array(z.string().trim().min(1).max(600)).max(4).default([]),
    correctOption: z.enum(["A", "B", "C", "D"]).nullable().default(null),
    modelAnswer: z.string().trim().min(1).max(5_000),
    markingScheme: z.array(paperMarkingStepSchema).min(1).max(12),
    keyPoints: z.array(z.string().trim().min(1).max(300)).min(1).max(10),
    citations: z.array(notebookCitationSchema).min(1).max(8),
  })
  .strict();

export type PaperQuestion = z.infer<typeof paperQuestionSchema>;

export const paperSectionSummarySchema = z
  .object({
    section: z.enum(PAPER_SECTIONS),
    title: z.string().trim().min(1),
    marksPerQuestion: z.number().int().min(1).max(10),
    questionCount: z.number().int().min(1).max(60),
    totalMarks: z.number().int().min(1).max(120),
  })
  .strict();

export const paperVerificationSummarySchema = z
  .object({
    passed: z.boolean(),
    verifierModel: z.string().default(""),
    checkedAtMs: z.number().int().min(0),
    regeneratedQuestionNumbers: z.array(z.number().int().min(1)).default([]),
    numericalsReSolved: z.number().int().min(0).default(0),
    issuesFixed: z.array(z.string()).default([]),
  })
  .strict();

export const verifiedQuestionPaperSchema = z
  .object({
    title: z.string().trim().min(1).max(180),
    presetId: z.enum(PAPER_PRESET_IDS),
    totalMarks: z.number().int().min(10).max(100),
    timeMinutes: z.number().int().min(10).max(240),
    difficulty: z.enum(PAPER_DIFFICULTIES),
    focusInstructions: z.string().default(""),
    selectedSourceNames: z.array(z.string().trim().min(1)).min(1),
    sections: z.array(paperSectionSummarySchema).min(1),
    questions: z.array(paperQuestionSchema).min(1),
    verificationSummary: paperVerificationSummarySchema,
  })
  .strict();

export type VerifiedQuestionPaper = z.infer<typeof verifiedQuestionPaperSchema>;

export interface SlotAllocation {
  questionNumber: number;
  section: PaperSectionId;
  type: PaperQuestionType;
  marks: number;
  sourceId: string;
  sourceName: string;
  topic: string;
  targetPages: number[];
}

export interface DraftedQuestionStem {
  questionNumber: number;
  section: PaperSectionId;
  type: PaperQuestionType;
  marks: number;
  questionText: string;
  options: string[];
  correctOption: "A" | "B" | "C" | "D" | null;
  draftAnswerHint: string;
  citations: Array<{ sourceName: string; pages: number[] }>;
}

/**
 * Computes exact section blueprints guaranteeing `sum(count * marksPerQuestion) === totalMarks`.
 * Throws [PaperBlueprintError] if a custom total cannot be formed from the selected question types.
 */
export function buildPaperBlueprint(input: {
  presetId: PaperPresetId;
  difficulty?: PaperDifficulty;
  totalMarks?: number;
  timeMinutes?: number;
  questionTypes?: PaperQuestionType[];
  focusInstructions?: string;
  title?: string;
  topicPrompt?: string;
}): PaperBlueprint {
  const difficulty = input.difficulty ?? "STANDARD";
  const focusInstructions = (input.focusInstructions ?? "").trim();
  const topicPrompt = (input.topicPrompt ?? "").trim() || undefined;

  if (input.presetId !== "CUSTOM") {
    const spec = PAPER_PRESET_SPECS[input.presetId];
    const sections: PaperSectionBlueprint[] = spec.sections.map((s) => ({
      section: s.section,
      title: s.title,
      marksPerQuestion: s.marksPerQuestion,
      questionCount: s.questionCount,
      allowedTypes: [...s.allowedTypes],
      mcqCount: s.mcqCount ?? 0,
      arCount: s.arCount ?? 0,
      numericalTarget: s.numericalTarget ?? 0,
    }));
    const totalQuestions = sections.reduce((sum, s) => sum + s.questionCount, 0);
    const sumMarks = sections.reduce((sum, s) => sum + s.questionCount * s.marksPerQuestion, 0);
    if (sumMarks !== spec.totalMarks) {
      throw new PaperBlueprintError(
        "PRESET_SUM_MISMATCH",
        `Preset ${input.presetId} marks sum to ${sumMarks}, expected ${spec.totalMarks}.`,
        500,
      );
    }
    const allTypes = [...new Set(sections.flatMap((s) => s.allowedTypes))];
    return {
      presetId: input.presetId,
      title: input.title?.trim() || (topicPrompt ? `${topicPrompt} — ${spec.label}` : `${spec.label} (${spec.totalMarks} Marks)`),
      totalMarks: spec.totalMarks,
      timeMinutes: spec.timeMinutes,
      difficulty,
      focusInstructions,
      questionTypes: allTypes,
      sections,
      totalQuestions,
      ...(topicPrompt ? { topicPrompt } : {}),
    };
  }

  const totalMarks = input.totalMarks ?? 30;
  if (!Number.isInteger(totalMarks) || totalMarks < 10 || totalMarks > 100) {
    throw new PaperBlueprintError(
      "INVALID_CUSTOM_TOTAL",
      "Custom paper total marks must be an integer between 10 and 100.",
      400,
    );
  }
  const enabledTypes = [
    ...new Set(input.questionTypes && input.questionTypes.length > 0 ? input.questionTypes : PAPER_QUESTION_TYPES),
  ];

  // Map enabled question types to available section mark weights
  const allowed1m: PaperQuestionType[] = [];
  if (enabledTypes.includes("MCQ")) allowed1m.push("MCQ");
  if (enabledTypes.includes("ASSERTION_REASON")) allowed1m.push("ASSERTION_REASON");

  const allowed2m: PaperQuestionType[] = [];
  if (enabledTypes.includes("SHORT_ANSWER")) allowed2m.push("SHORT_ANSWER");
  if (enabledTypes.includes("NUMERICAL")) allowed2m.push("NUMERICAL");

  const allowed3m: PaperQuestionType[] = [];
  if (enabledTypes.includes("SHORT_ANSWER")) allowed3m.push("SHORT_ANSWER");
  if (enabledTypes.includes("NUMERICAL")) allowed3m.push("NUMERICAL");

  const allowed5m: PaperQuestionType[] = [];
  if (enabledTypes.includes("LONG_ANSWER")) allowed5m.push("LONG_ANSWER");
  if (enabledTypes.includes("NUMERICAL")) allowed5m.push("NUMERICAL");

  const allowed4m: PaperQuestionType[] = [];
  if (enabledTypes.includes("CASE_STUDY")) allowed4m.push("CASE_STUDY");

  const buckets: Array<{
    section: PaperSectionId;
    title: string;
    marks: number;
    ratio: number;
    allowed: PaperQuestionType[];
  }> = ([
    { section: "A" as const, title: "Section A — Objective (MCQ & Assertion-Reason)", marks: 1, ratio: 0.25, allowed: allowed1m },
    { section: "B" as const, title: "Section B — Short Answer I", marks: 2, ratio: 0.18, allowed: allowed2m },
    { section: "C" as const, title: "Section C — Short Answer II", marks: 3, ratio: 0.22, allowed: allowed3m },
    { section: "D" as const, title: "Section D — Long Answer", marks: 5, ratio: 0.2, allowed: allowed5m },
    { section: "E" as const, title: "Section E — Case Study", marks: 4, ratio: 0.15, allowed: allowed4m },
  ]).filter((b) => b.allowed.length > 0);

  if (buckets.length === 0) {
    throw new PaperBlueprintError(
      "NO_QUESTION_TYPES",
      "Select at least one question type for a custom paper.",
      400,
    );
  }

  // Exact target distribution with DP feasibility check so ANY solvable total always sums cleanly!
  const ratioSum = buckets.reduce((sum, b) => sum + b.ratio, 0);
  const counts = new Map<PaperSectionId, number>();
  let remaining = totalMarks;

  // Initial balanced pass
  for (const b of buckets) {
    const share = (b.ratio / ratioSum) * totalMarks;
    const rawCount = Math.floor(share / b.marks);
    const capped = rawCount > 0 ? rawCount : 0;
    counts.set(b.section, capped);
    remaining -= capped * b.marks;
  }

  // Solve exact remainder using bounded DP over allowed mark values
  const canMake = (target: number): PaperSectionId[] | null => {
    if (target < 0) return null;
    const dp: Array<PaperSectionId[] | null> = Array(target + 1).fill(null);
    dp[0] = [];
    for (let m = 1; m <= target; m++) {
      for (const b of buckets) {
        if (m >= b.marks && dp[m - b.marks] !== null) {
          dp[m] = [...dp[m - b.marks]!, b.section];
          break;
        }
      }
    }
    return dp[target];
  };

  let fix = canMake(remaining);
  if (!fix) {
    // Back off existing counts greedily until exact remainder becomes solvable
    const allReset = new Map<PaperSectionId, number>(buckets.map((b) => [b.section, 0]));
    fix = canMake(totalMarks);
    if (!fix) {
      const weights = [...new Set(buckets.map((b) => b.marks))].sort((a, b) => a - b);
      throw new PaperBlueprintError(
        "IMPOSSIBLE_MARKS_SUM",
        `Cannot form exactly ${totalMarks} marks using only ${weights.map((w) => `${w}-mark`).join(", ")} questions. Adjust total marks or enable another question type.`,
        400,
      );
    }
    for (const b of buckets) counts.set(b.section, allReset.get(b.section) ?? 0);
  }

  for (const sec of fix) {
    counts.set(sec, (counts.get(sec) ?? 0) + 1);
  }

  const sections: PaperSectionBlueprint[] = [];
  for (const b of buckets) {
    const cnt = counts.get(b.section) ?? 0;
    if (cnt <= 0) continue;
    let mcqCount = 0;
    let arCount = 0;
    if (b.section === "A") {
      if (b.allowed.includes("MCQ") && b.allowed.includes("ASSERTION_REASON")) {
        arCount = cnt >= 4 ? Math.max(1, Math.round(cnt * 0.2)) : cnt >= 2 ? 1 : 0;
        mcqCount = cnt - arCount;
      } else if (b.allowed.includes("ASSERTION_REASON")) {
        arCount = cnt;
      } else {
        mcqCount = cnt;
      }
    }
    const numericalTarget =
      b.allowed.includes("NUMERICAL") && (b.section === "B" || b.section === "C" || b.section === "D")
        ? Math.max(b.allowed.length === 1 ? cnt : 0, Math.min(cnt, Math.floor(cnt / 2)))
        : 0;
    sections.push({
      section: b.section,
      title: b.title,
      marksPerQuestion: b.marks,
      questionCount: cnt,
      allowedTypes: [...b.allowed],
      mcqCount,
      arCount,
      numericalTarget:
        b.allowed.length === 1 && b.allowed[0] === "NUMERICAL" ? cnt : numericalTarget,
    });
  }

  const finalSum = sections.reduce((sum, s) => sum + s.questionCount * s.marksPerQuestion, 0);
  if (finalSum !== totalMarks) {
    throw new PaperBlueprintError(
      "IMPOSSIBLE_MARKS_SUM",
      `Could not allocate exactly ${totalMarks} marks (got ${finalSum}).`,
      400,
    );
  }

  const timeMinutes = input.timeMinutes ?? Math.min(240, Math.max(15, Math.round(totalMarks * 1.5)));
  return {
    presetId: "CUSTOM",
    title: input.title?.trim() || (topicPrompt ? `${topicPrompt} — Custom (${totalMarks}M)` : `Custom Exam Paper (${totalMarks} Marks)`),
    totalMarks,
    timeMinutes,
    difficulty,
    focusInstructions,
    questionTypes: enabledTypes,
    sections,
    totalQuestions: sections.reduce((sum, s) => sum + s.questionCount, 0),
    ...(topicPrompt ? { topicPrompt } : {}),
  };
}
