import { describe, expect, test } from "bun:test";
import {
  generalLessonOutputSchema,
  notebookGenerateRequestSchema,
} from "../src/lib/notebooks/contracts";

describe("PDF-to-Teach Milestone 5 — General Topic Lesson Validation", () => {
  test("keeps strict selectedSourceIds >= 1 requirement for PDF-grounded generation", () => {
    expect(
      notebookGenerateRequestSchema.safeParse({
        selectedSourceIds: [],
        artifactType: "STUDY_GUIDE",
      }).success,
    ).toBe(false);

    expect(
      notebookGenerateRequestSchema.safeParse({
        selectedSourceIds: [],
        generalTopicMode: false,
        topicPrompt: "How do planes fly?",
      }).success,
    ).toBe(false);

    expect(
      notebookGenerateRequestSchema.safeParse({
        selectedSourceIds: ["src-1"],
        artifactType: "STUDY_GUIDE",
      }).success,
    ).toBe(true);
  });

  test("validates generalTopicMode strictly (empty sources + meaningful topic)", () => {
    expect(
      notebookGenerateRequestSchema.safeParse({
        selectedSourceIds: [],
        generalTopicMode: true,
        topicPrompt: "a",
      }).success,
    ).toBe(false);

    expect(
      notebookGenerateRequestSchema.safeParse({
        selectedSourceIds: ["src-1"],
        generalTopicMode: true,
        topicPrompt: "How do planes fly?",
      }).success,
    ).toBe(false);

    expect(
      notebookGenerateRequestSchema.safeParse({
        selectedSourceIds: [],
        generalTopicMode: true,
        topicPrompt: "How do planes fly?",
        artifactType: "STUDY_GUIDE",
      }).success,
    ).toBe(true);
  });

  test("generalLessonOutputSchema mandates generalTopicNotFromSources: true", () => {
    const valid = {
      title: "How Airplanes Fly",
      overview: "An introduction to lift, thrust, drag, and weight.",
      generalTopicNotFromSources: true,
      disclaimer: "General lesson — not based on your uploaded PDF sources.",
      items: [
        {
          title: "Four Forces of Flight",
          content: "Lift opposes weight while thrust opposes drag.",
        },
      ],
    };
    expect(generalLessonOutputSchema.safeParse(valid).success).toBe(true);
    expect(
      generalLessonOutputSchema.safeParse({
        ...valid,
        generalTopicNotFromSources: false,
      }).success,
    ).toBe(false);
  });
});
