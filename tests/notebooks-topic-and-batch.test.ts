import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { AIProviderError } from "@/lib/ai/errors";
import { runReliableStructuredGeneration } from "@/lib/notebooks/ai-reliability";
import { createLessonJobRequestSchema } from "@/lib/notebooks/lesson-contracts";
import { buildPaperBlueprint, createPaperJobRequestSchema } from "@/lib/notebooks/paper-contracts";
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
});
