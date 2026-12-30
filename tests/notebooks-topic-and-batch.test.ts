import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { AIProviderError } from "@/lib/ai/errors";
import { providerHealthTracker } from "@/lib/ai/provider-registry";
import {
  resolveNotebookFallbackCandidates,
  runReliableStructuredGeneration,
} from "@/lib/notebooks/ai-reliability";
import {
  createLessonJobRequestSchema,
  ensureCheckpointCadence,
  fillInTheBlankBodyDraftSchema,
  visualDiagramSpecSchema,
} from "@/lib/notebooks/lesson-contracts";
import {
  buildFullDocumentBlueprintDigest,
  computeDynamicModuleTarget,
} from "@/lib/notebooks/lesson-pipeline";
import { buildPaperBlueprint, createPaperJobRequestSchema } from "@/lib/notebooks/paper-contracts";
import { normalizeMarkingSchemeToExactMarks } from "@/lib/notebooks/paper-pipeline";
import { podcastGenerateRequestSchema } from "@/lib/notebooks/podcast-contracts";
import {
  buildGroundedSourceBundle,
  createGeneralTopicSyntheticSources,
  verifyCitationsAgainstChunks,
} from "@/lib/notebooks/source-selection";
import {
  flashcardsGenerateRequestSchema,
  notesGenerateRequestSchema,
  quizGenerateRequestSchema,
} from "@/lib/notebooks/study-tools-contracts";

describe("Topic-Only Mode Schemas (all 6 Studio tools)", () => {
  it("accepts topicPrompt with empty selectedSourceIds across all 6 endpoints", () => {
    expect(createLessonJobRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "Dinosaurs" }).success).toBe(true);
    expect(createPaperJobRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "Thermodynamics", presetId: "QUICK_20" }).success).toBe(true);
    expect(notesGenerateRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "Cell Division" }).success).toBe(true);
    expect(quizGenerateRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "Ohm Law", mode: "TOPICS" }).success).toBe(true);
    expect(flashcardsGenerateRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "Optics", requestedCount: 10 }).success).toBe(true);
    expect(podcastGenerateRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "French Revolution", style: "TWO_HOSTS" }).success).toBe(true);
  });

  it("rejects empty selectedSourceIds when topicPrompt is blank or missing", () => {
    expect(createLessonJobRequestSchema.safeParse({ selectedSourceIds: [] }).success).toBe(false);
    expect(createPaperJobRequestSchema.safeParse({ selectedSourceIds: [], topicPrompt: "   " }).success).toBe(false);
    expect(notesGenerateRequestSchema.safeParse({ selectedSourceIds: [] }).success).toBe(false);
    expect(quizGenerateRequestSchema.safeParse({ selectedSourceIds: [], mode: "TOPICS" }).success).toBe(false);
    expect(flashcardsGenerateRequestSchema.safeParse({ selectedSourceIds: [], requestedCount: 10 }).success).toBe(false);
    expect(podcastGenerateRequestSchema.safeParse({ selectedSourceIds: [] }).success).toBe(false);
  });

  it("propagates topicPrompt into PaperBlueprint and keeps exact preset sums", () => {
    const bp = buildPaperBlueprint({ presetId: "QUICK_20", topicPrompt: "Dinosaurs" });
    expect(bp.topicPrompt).toBe("Dinosaurs");
    expect(bp.totalMarks).toBe(20);
    expect(bp.title).toContain("Dinosaurs");
    expect(bp.sections.reduce((s, x) => s + x.marksPerQuestion * x.questionCount, 0)).toBe(20);
  });

  it("creates valid synthetic source/chunk bundle passing grounding and citation verification", () => {
    const syn = createGeneralTopicSyntheticSources({
      userId: "u1",
      notebookId: "nb1",
      topicPrompt: "Thermodynamics",
      focusInstructions: "Focus on laws and entropy",
    });
    const bundle = buildGroundedSourceBundle({
      userId: "u1",
      notebookId: "nb1",
      allSources: syn.sources,
      allChunks: syn.chunks,
      selectedSourceIds: syn.selectedSourceIds,
    });
    expect(bundle.selectedSources.length).toBe(1);
    expect(bundle.selectedSources[0].displayName).toBe("General Topic: Thermodynamics");
    const check = verifyCitationsAgainstChunks(
      [{ sourceName: "General Topic: Thermodynamics", pages: [1] }],
      bundle.selectedSources,
      bundle.selectedChunks,
    );
    expect(check.valid).toBe(true);
  });
});

describe("AI Reliability truncation fallback", () => {
  it("falls back to next candidate when first model returns 422 AI_OUTPUT_TRUNCATED", async () => {
    let calls = 0;
    const res = await runReliableStructuredGeneration({
      schema: z.object({ ok: z.boolean() }),
      messages: [{ role: "user", content: "Return JSON" }],
      signal: new AbortController().signal,
      candidates: [
        { provider: "groq", model: "openai/gpt-oss-120b" },
        { provider: "groq", model: "openai/gpt-oss-20b" },
      ],
      baseBackoffMs: 0,
      sleep: async () => {},
      random: () => 0,
      invokeModel: async () => {
        calls++;
        if (calls === 1) {
          throw new AIProviderError("Truncated", 422, "AI_OUTPUT_TRUNCATED");
        }
        return '{"ok":true}';
      },
    });
    expect(calls).toBe(2);
    expect(res.fallbackUsed).toBe(true);
    expect(res.data.ok).toBe(true);
  });

  it("exposes multi-model Groq + Gemini + NVIDIA fallback chain with isolated per-model cooldowns", () => {
    providerHealthTracker.resetForTests();
    const env = {
      NODE_ENV: "production",
      GROQ_API_KEY: "test-groq",
      GROQ_MODEL: "openai/gpt-oss-120b",
      GEMINI_API_KEY: "test-gemini",
      NVIDIA_TEXT_API_KEY: "test-nvidia",
      NVIDIA_TEXT_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
    } as NodeJS.ProcessEnv;

    const initial = resolveNotebookFallbackCandidates(env);
    expect(initial.some((c) => c.provider === "groq" && c.model === "openai/gpt-oss-120b")).toBe(true);
    expect(initial.some((c) => c.provider === "groq" && c.model === "openai/gpt-oss-20b")).toBe(true);
    expect(initial.some((c) => c.provider === "groq" && c.model === "openai/gpt-oss-120b")).toBe(true);
    expect(initial.some((c) => c.provider === "groq" && c.model === "openai/gpt-oss-20b")).toBe(true);
    expect(initial.some((c) => c.provider === "groq" && c.model === "llama-3.3-70b-versatile")).toBe(false);
    expect(initial.some((c) => c.provider === "gemini" && c.model === "gemini-3.6-flash")).toBe(true);
    expect(initial.some((c) => c.provider === "gemini" && c.model === "gemini-2.5-flash")).toBe(false);
    expect(initial.some((c) => c.provider === "nvidia" && c.model === "meta/llama-3.3-70b-instruct")).toBe(true);

    // Rate-limiting one Groq model must NOT poison sibling Groq models, Gemini, or NVIDIA
    providerHealthTracker.recordFailure("groq:openai/gpt-oss-120b", { status: 429, retryAfterSec: 30 });
    const afterCooldown = resolveNotebookFallbackCandidates(env);
    expect(afterCooldown.some((c) => c.provider === "groq" && c.model === "openai/gpt-oss-120b")).toBe(false);
    expect(afterCooldown[0]).toEqual({ provider: "groq", model: "openai/gpt-oss-20b", endpoint: undefined });
    expect(afterCooldown.some((c) => c.provider === "gemini" && c.model === "gemini-3.6-flash")).toBe(true);
    expect(afterCooldown.some((c) => c.provider === "nvidia")).toBe(true);
    providerHealthTracker.resetForTests();
  });

  it("normalizes slight marking-scheme rounding mismatches to exact marks and rejects extreme ones", () => {
    const sum = (items: Array<{ step: string; marks: number }> | null) =>
      items ? items.reduce((a, b) => a + b.marks, 0) : -1;

    const exact = normalizeMarkingSchemeToExactMarks(
      [{ step: "Formula", marks: 1 }, { step: "Answer", marks: 1 }],
      2,
    );
    expect(sum(exact)).toBe(2);

    const under2 = normalizeMarkingSchemeToExactMarks(
      [{ step: "Definition", marks: 1 }, { step: "Example", marks: 0.5 }],
      2,
    );
    expect(sum(under2)).toBe(2);

    const under3 = normalizeMarkingSchemeToExactMarks(
      [{ step: "Given", marks: 0.75 }, { step: "Derivation", marks: 1.5 }],
      3,
    );
    expect(sum(under3)).toBe(3);

    const over3 = normalizeMarkingSchemeToExactMarks(
      [{ step: "Step 1", marks: 1.5 }, { step: "Step 2", marks: 2 }],
      3,
    );
    expect(sum(over3)).toBe(3);

    const zeroFiltered = normalizeMarkingSchemeToExactMarks(
      [{ step: "Correct option", marks: 1 }, { step: "Distractor note", marks: 0 }],
      1,
    );
    expect(zeroFiltered).toHaveLength(1);
    expect(zeroFiltered?.[0]?.marks).toBe(1);

    const extreme = normalizeMarkingSchemeToExactMarks([{ step: "Tiny", marks: 0.5 }], 5);
    expect(extreme).toBeNull();
  });

  it("rotates cleanly to the next provider when a candidate hits PROVIDER_CANDIDATE_TIMEOUT", async () => {
    providerHealthTracker.resetForTests();
    const seen: string[] = [];
    const res = await runReliableStructuredGeneration({
      schema: z.object({ ok: z.boolean() }),
      messages: [{ role: "user", content: "hi" }],
      signal: new AbortController().signal,
      baseBackoffMs: 0,
      candidates: [
        { provider: "gemini", model: "gemini-3.6-flash" },
        { provider: "nvidia", model: "meta/llama-3.3-70b-instruct" },
      ],
      invokeModel: async (cand) => {
        seen.push(`${cand.provider}:${cand.model}`);
        if (cand.provider === "gemini") {
          throw new AIProviderError("GEMINI timed out after 18s.", 504, "PROVIDER_CANDIDATE_TIMEOUT");
        }
        return JSON.stringify({ ok: true });
      },
    });
    expect(res.data.ok).toBe(true);
    expect(res.fallbackUsed).toBe(true);
    expect(seen).toEqual(["gemini:gemini-3.6-flash", "nvidia:meta/llama-3.3-70b-instruct"]);
    providerHealthTracker.resetForTests();
  });
});

describe("Full-PDF Roadmap Scaling & Relaxed Lesson Schemas", () => {
  it("computes dynamic module targets and covers page 1 through page 25 in blueprint digest", () => {
    const target25 = computeDynamicModuleTarget(25, false);
    expect(target25.min).toBe(10);
    expect(target25.max).toBe(14);
    expect(computeDynamicModuleTarget(5, true)).toEqual({ min: 5, max: 6, label: "5 or 6" });

    const sources = [
      {
        id: "src-1",
        notebookId: "nb-1",
        userId: "u-1",
        displayName: "Chapter.pdf",
        extractionStatus: "READY",
        extractedCharCount: 25_000,
      },
    ];
    const chunks = Array.from({ length: 25 }, (_, i) => ({
      id: `c-${i + 1}`,
      sourceId: "src-1",
      notebookId: "nb-1",
      pageStart: i + 1,
      pageEnd: i + 1,
      heading: `Section ${i + 1}`,
      chunkIndex: i,
      contentText: `Content covering topic ${i + 1} in detail.`,
      tokenEstimate: 120,
    }));

    const digest = buildFullDocumentBlueprintDigest(sources, chunks, 7_500);
    expect(digest.maxPage).toBe(25);
    expect(digest.sampledPageCount).toBe(25);
    expect(digest.digestText).toContain("[p.1]");
    expect(digest.digestText).toContain("[p.13]");
    expect(digest.digestText).toContain("[p.25]");

    const bp = Array.from({ length: 10 }, (_, i) => ({
      index: i + 1,
      title: `Module ${i + 1}`,
      summary: `Covers section ${i + 1}`,
      isCheckpoint: false,
      targetSourceNames: ["Chapter.pdf"],
      targetPages: [i + 1],
    }));
    const withCheckpoints = ensureCheckpointCadence(bp);
    expect(withCheckpoints.filter((m) => m.isCheckpoint).length).toBeGreaterThanOrEqual(2);
    expect(withCheckpoints.length).toBeLessThanOrEqual(18);
  });

  it("tolerates extra LLM keys in visual diagrams and auto-heals missing correctWord in fill-in-the-blank", () => {
    const diag = visualDiagramSpecSchema.safeParse({
      kind: "COMPARISON_SPLIT",
      leftTitle: "Extensive",
      leftPoints: ["Depends on mass", "Volume"],
      rightTitle: "Intensive",
      rightPoints: ["Independent of mass", "Temperature"],
      extraCaptionHint: "ignored cleanly",
    });
    expect(diag.success).toBe(true);

    const blank = fillInTheBlankBodyDraftSchema.safeParse({
      type: "FILL_IN_THE_BLANK",
      promptBefore: "Internal energy is a",
      promptAfter: "function.",
      wordBank: ["path", "heat", "work"],
      correctWord: "state",
      explanation: "It depends only on initial and final states.",
      citations: [{ sourceName: "Chapter.pdf", pages: [2] }],
    });
    expect(blank.success).toBe(true);
    if (blank.success) {
      expect(blank.data.wordBank.map((w) => w.toLowerCase())).toContain("state");
    }
  });
});
