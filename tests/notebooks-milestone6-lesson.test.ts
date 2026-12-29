import { describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));

import {
  buildPersonalizationDirectives,
  ensureCheckpointCadence,
  fillInTheBlankCardSchema,
  mcqCardSchema,
  recommendedExamDifficulty,
  visualDiagramCardSchema,
} from "../src/lib/notebooks/lesson-contracts";
import {
  runFastBlueprintAndModule1,
  runGenerateSingleModule,
} from "../src/lib/notebooks/lesson-pipeline";

const USER_ID = "u-m6";
const NB_ID = "nb-m6";

const SOURCES = [
  { id: "src-1", notebookId: NB_ID, userId: USER_ID, displayName: "Light.pdf", extractionStatus: "READY", extractedCharCount: 800 },
  { id: "src-2", notebookId: NB_ID, userId: USER_ID, displayName: "Electricity.pdf", extractionStatus: "READY", extractedCharCount: 800 },
  { id: "src-unselected", notebookId: NB_ID, userId: USER_ID, displayName: "SecretUnselected.pdf", extractionStatus: "READY", extractedCharCount: 800 },
];

const CHUNKS = [
  { id: "c1", sourceId: "src-1", notebookId: NB_ID, pageStart: 1, pageEnd: 1, heading: "Reflection", chunkIndex: 0, contentText: "Concave mirrors converge parallel rays to the principal focus F where f = R/2.", tokenEstimate: 30 },
  { id: "c2", sourceId: "src-2", notebookId: NB_ID, pageStart: 2, pageEnd: 2, heading: "Ohm Law", chunkIndex: 0, contentText: "Ohm law states V = I * R for a metallic conductor at constant temperature.", tokenEstimate: 30 },
  { id: "c3", sourceId: "src-unselected", notebookId: NB_ID, pageStart: 1, pageEnd: 1, heading: "Secret", chunkIndex: 0, contentText: "Do not leak this unselected content.", tokenEstimate: 20 },
];

describe("PDF-to-Teach Milestone 6 — Interactive Lesson Generation", () => {
  test("validates all 5 native VISUAL_DIAGRAM schemas and rejects image URLs", () => {
    const base = { id: "d1", type: "VISUAL_DIAGRAM" as const, title: "Demo", caption: "Caption text", citations: [{ sourceName: "Light.pdf", pages: [1] }] };

    expect(visualDiagramCardSchema.safeParse({ ...base, diagram: { kind: "INDEXED_BOX_ARRAY", cells: ["A", "B", "C"], highlightIndices: [1], showNegativeIndices: true } }).success).toBe(true);
    expect(visualDiagramCardSchema.safeParse({ ...base, diagram: { kind: "COMPARISON_SPLIT", leftTitle: "Concave", leftPoints: ["Converges", "Real/Virtual"], rightTitle: "Convex", rightPoints: ["Diverges", "Always Virtual"] } }).success).toBe(true);
    expect(visualDiagramCardSchema.safeParse({ ...base, diagram: { kind: "FLOW_PIPELINE", steps: [{ label: "Ray hits" }, { label: "Reflects" }, { label: "Focuses" }] } }).success).toBe(true);
    expect(visualDiagramCardSchema.safeParse({ ...base, diagram: { kind: "LABELED_HIERARCHY", rootLabel: "Mirrors", branches: [{ label: "Concave", children: ["Torch"] }, { label: "Convex", children: ["Rear-view"] }] } }).success).toBe(true);
    expect(visualDiagramCardSchema.safeParse({ ...base, diagram: { kind: "KEY_VALUE_MATRIX", keyHeader: "Symbol", valueHeader: "Meaning", rows: [{ key: "V", value: "Voltage" }, { key: "R", value: "Resistance" }] } }).success).toBe(true);

    // Reject image URLs!
    expect(
      visualDiagramCardSchema.safeParse({
        ...base,
        diagram: { kind: "FLOW_PIPELINE", steps: [{ label: "https://evil.com/x.png" }, { label: "B" }, { label: "C" }] },
      }).success,
    ).toBe(false);
  });

  test("rejects invalid MCQ and FILL_IN_THE_BLANK cards", () => {
    expect(
      mcqCardSchema.safeParse({
        id: "m1", type: "MCQ", question: "Valid question?", options: ["A", "B", "C", "D"], correctIndex: 4, reinforcement: "Ok", explanation: "Expl", citations: [{ sourceName: "Light.pdf", pages: [1] }],
      }).success,
    ).toBe(false);

    expect(
      fillInTheBlankCardSchema.safeParse({
        id: "f1", type: "FILL_IN_THE_BLANK", promptBefore: "V equals", promptAfter: "times R", wordBank: ["I", "P", "Q"], correctWord: "Z", explanation: "Ohm law", citations: [{ sourceName: "Electricity.pdf", pages: [2] }],
      }).success,
    ).toBe(false);
  });

  test("ensureCheckpointCadence inserts checkpoint every 3 to 4 modules and personalization adapts difficulty", () => {
    const bp = ensureCheckpointCadence([
      { index: 1, title: "Intro", summary: "s", isCheckpoint: false, targetSourceNames: ["Light.pdf"], targetPages: [1] },
      { index: 2, title: "Mirrors", summary: "s", isCheckpoint: false, targetSourceNames: ["Light.pdf"], targetPages: [1] },
      { index: 3, title: "Circuits", summary: "s", isCheckpoint: false, targetSourceNames: ["Electricity.pdf"], targetPages: [2] },
      { index: 4, title: "Review", summary: "s", isCheckpoint: false, targetSourceNames: ["Light.pdf"], targetPages: [1] },
    ]);
    expect(bp.some((m) => m.isCheckpoint)).toBe(true);
    expect(buildPersonalizationDirectives("EXAM", "BRAND_NEW")).toContain("analogies");
    expect(buildPersonalizationDirectives("EXAM", "BRAND_NEW")).toContain("exam-trap");
    expect(recommendedExamDifficulty("EXAM", "EXPERT")).toBe("EXAM_TRAP");
    expect(recommendedExamDifficulty("LEARN_NEW", "BRAND_NEW")).toBe("EASY");
  });

  test("fast blueprint + Module 1 + Module 2 never leak unselected PDFs and personalize from diagnostic", async () => {
    let callNum = 0;
    const seenPrompts: string[] = [];
    const fakeInvoker = async (_cand: unknown, msgs: Array<{ role: string; content: string }>) => {
      callNum++;
      seenPrompts.push(msgs.map((m) => m.content).join("\n"));
      if (callNum === 1) {
        return JSON.stringify({
          title: "Optics & Circuits Studio",
          iconKey: "physics",
          overview: "Master mirrors and Ohm law.",
          modules: [
            { index: 1, title: "Getting Started", summary: "Intro & warm-up", isCheckpoint: false, targetSourceNames: ["Light.pdf"], targetPages: [1] },
            { index: 2, title: "Spherical Mirrors", summary: "Focus and radius", isCheckpoint: false, targetSourceNames: ["Light.pdf"], targetPages: [1] },
            { index: 3, title: "Ohm Law", summary: "V = IR basics", isCheckpoint: false, targetSourceNames: ["Electricity.pdf"], targetPages: [2] },
            { index: 4, title: "Checkpoint Quiz", summary: "Mixed check", isCheckpoint: true, targetSourceNames: ["Light.pdf", "Electricity.pdf"], targetPages: [1, 2] },
          ],
        });
      }
      if (callNum === 2) {
        return JSON.stringify({
          introHeading: "Welcome to Optics & Circuits",
          introBody: "We will explore **concave mirrors** and **Ohm's law** directly from your two PDFs.",
          introCitations: [{ sourceName: "Light.pdf", pages: [1] }],
          outlineBullets: ["Spherical mirrors", "Principal focus", "Ohm's law"],
          warmupMcq: {
            question: "Which equation states Ohm's law?",
            options: ["V = I R", "V = I / R", "P = I R", "Q = I R"],
            correctIndex: 0,
            reinforcement: "Exact match with Electricity.pdf!",
            explanation: "Voltage equals current times resistance.",
            citations: [{ sourceName: "Electricity.pdf", pages: [2] }],
          },
          warmupBlank: {
            promptBefore: "Concave mirrors converge parallel rays to the",
            promptAfter: ".",
            wordBank: ["focus", "pole", "shadow"],
            correctWord: "focus",
            explanation: "f = R/2 locates the principal focus.",
            citations: [{ sourceName: "Light.pdf", pages: [1] }],
          },
        });
      }
      return JSON.stringify({
        cards: [
          { type: "CONCEPT_NARRATIVE", heading: "Focus Formula", body: "For paraxial rays, **focal length** is half the radius: $f = R/2$.", citations: [{ sourceName: "Light.pdf", pages: [1] }] },
          { type: "VISUAL_DIAGRAM", title: "Ray Path", caption: "Parallel ray converges at F.", citations: [{ sourceName: "Light.pdf", pages: [1] }], diagram: { kind: "FLOW_PIPELINE", steps: [{ label: "Parallel Ray" }, { label: "Concave Mirror" }, { label: "Focus F" }] } },
          { type: "MCQ", question: "If R = 20 cm, what is f?", options: ["10 cm", "20 cm", "40 cm", "5 cm"], correctIndex: 0, reinforcement: "f = R/2 = 10 cm!", explanation: "Half of 20 cm is 10 cm.", citations: [{ sourceName: "Light.pdf", pages: [1] }] },
        ],
      });
    };

    const controller = new AbortController();
    const { blueprint, module1 } = await runFastBlueprintAndModule1({
      userId: USER_ID,
      notebookId: NB_ID,
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      candidates: [{ provider: "groq", model: "openai/gpt-oss-120b" }],
      invokeModel: fakeInvoker,
      signal: controller.signal,
    });
    expect(module1.cards.map((c) => c.type)).toEqual([
      "CONCEPT_NARRATIVE",
      "OUTLINE",
      "DIAGNOSTIC",
      "DIAGNOSTIC",
      "MCQ",
      "FILL_IN_THE_BLANK",
      "SECTION_COMPLETE",
    ]);
    expect(seenPrompts.join("\n")).not.toContain("SecretUnselected.pdf");

    const mod2 = await runGenerateSingleModule({
      blueprint,
      moduleBlueprint: blueprint.modules[1],
      userId: USER_ID,
      notebookId: NB_ID,
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      userGoal: "EXAM",
      familiarityLevel: "BRAND_NEW",
      candidates: [{ provider: "groq", model: "openai/gpt-oss-120b" }],
      invokeModel: fakeInvoker,
      signal: controller.signal,
    });
    expect(mod2.status).toBe("READY");
    expect(mod2.cards.some((c) => c.type === "VISUAL_DIAGRAM")).toBe(true);
    expect(seenPrompts[2]).toContain("EXAM GOAL");
    expect(seenPrompts[2]).toContain("BRAND NEW LEARNER");
  });
});
