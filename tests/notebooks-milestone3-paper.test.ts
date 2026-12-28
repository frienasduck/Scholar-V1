import { describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));
import {
  buildPaperBlueprint,
  PaperBlueprintError,
  verifiedQuestionPaperSchema,
  type PaperQuestion,
} from "../src/lib/notebooks/paper-contracts";
import {
  auditPaperDeterministically,
  buildDefaultSlotSkeleton,
  normalizePaperMath,
  runStage5VerifyAndRegenerate,
} from "../src/lib/notebooks/paper-pipeline";
import { buildGroundedSourceBundle } from "../src/lib/notebooks/source-selection";

const USER_ID = "user-m3";
const NB_ID = "nb-m3";

function makeSource(id: string, displayName: string) {
  return {
    id,
    notebookId: NB_ID,
    userId: USER_ID,
    displayName,
    extractionStatus: "READY",
    extractedCharCount: 500,
  };
}

function makeChunks(sourceId: string, pageCount: number, tag: string) {
  return Array.from({ length: pageCount }, (_, i) => ({
    id: `${sourceId}-c${i}`,
    sourceId,
    notebookId: NB_ID,
    pageStart: i + 1,
    pageEnd: i + 1,
    heading: `${tag} Heading ${i + 1}`,
    chunkIndex: i,
    contentText: `${tag} textbook concept on page ${i + 1} with formula $f = \\frac{R}{2}$ and SI units.`.repeat(4),
    tokenEstimate: 60,
  }));
}

const DISTINCT_TOPICS = [
  "concave mirror principal focus converging parallel beam geometry",
  "convex rear view mirror erect diminished wide field traffic safety",
  "snell law refractive index diamond glass critical angle bending",
  "power of lens dioptre myopia hypermetropia prescription sign convention",
  "ohms law metallic conductor resistance temperature resistivity wire",
  "series parallel resistor network equivalent current voltage divider",
  "joule heating effect electric iron fuse wire tungsten filament",
  "lateral displacement rectangular glass slab emergent ray parallel shift",
  "commercial electrical energy kilowatt hour billing appliance consumption",
  "total internal reflection mirage optical fibre communication cable",
  "spherical lens magnification real inverted virtual upright image table",
];

function makeValidQuestionForSlot(
  qNum: number,
  section: "A" | "B" | "C" | "D" | "E",
  type: PaperQuestion["type"],
  marks: number,
  sourceName: string,
  page: number,
): PaperQuestion {
  const isObj = type === "MCQ" || type === "ASSERTION_REASON";
  const stem = DISTINCT_TOPICS[(qNum - 1) % DISTINCT_TOPICS.length];
  return {
    questionNumber: qNum,
    section,
    type,
    marks,
    questionText: isObj
      ? `Analyze ${stem} for case ${qNum} with parameter $p = ${qNum + 5}$.`
      : `Derive and evaluate ${stem} using given value $${qNum + 10}$ in SI units.`,
    options: isObj
      ? [`Alpha ${qNum}`, `Beta ${qNum}`, `Gamma ${qNum}`, `Delta ${qNum}`]
      : [],
    correctOption: isObj ? "B" : null,
    modelAnswer: `Verified answer for Q${qNum} grounded on page ${page} of ${sourceName} ($f = ${qNum + 5}\\text{ cm}$).`,
    markingScheme:
      marks === 1
        ? [{ step: "Correct option and brief justification", marks: 1 }]
        : [
            { step: "Formula or core principle", marks: Math.floor(marks / 2) },
            { step: "Calculation/derivation and final unit", marks: marks - Math.floor(marks / 2) },
          ],
    keyPoints: [`Key concept ${qNum}`],
    citations: [{ sourceName, pages: [page] }],
  };
}

describe("PDF-to-Teach Milestone 3 — Question Paper Factory", () => {
  test("exact marks sum for all 3 presets (20, 40, 80) and section counts", () => {
    const q20 = buildPaperBlueprint({ presetId: "QUICK_20" });
    expect(q20.totalMarks).toBe(20);
    expect(q20.timeMinutes).toBe(30);
    expect(q20.totalQuestions).toBe(11);
    expect(q20.sections.reduce((s, x) => s + x.questionCount * x.marksPerQuestion, 0)).toBe(20);
    expect(q20.sections.find((s) => s.section === "A")).toMatchObject({ questionCount: 6, marksPerQuestion: 1, mcqCount: 5, arCount: 1 });
    expect(q20.sections.find((s) => s.section === "B")).toMatchObject({ questionCount: 2, marksPerQuestion: 2 });
    expect(q20.sections.find((s) => s.section === "C")).toMatchObject({ questionCount: 2, marksPerQuestion: 3 });
    expect(q20.sections.find((s) => s.section === "D")).toBeUndefined();
    expect(q20.sections.find((s) => s.section === "E")).toMatchObject({ questionCount: 1, marksPerQuestion: 4 });

    const u40 = buildPaperBlueprint({ presetId: "UNIT_40" });
    expect(u40.totalMarks).toBe(40);
    expect(u40.timeMinutes).toBe(60);
    expect(u40.totalQuestions).toBe(20);
    expect(u40.sections.reduce((s, x) => s + x.questionCount * x.marksPerQuestion, 0)).toBe(40);
    expect(u40.sections.find((s) => s.section === "A")).toMatchObject({ questionCount: 10, marksPerQuestion: 1, mcqCount: 8, arCount: 2 });
    expect(u40.sections.find((s) => s.section === "D")).toMatchObject({ questionCount: 1, marksPerQuestion: 5 });
    expect(u40.sections.find((s) => s.section === "E")).toMatchObject({ questionCount: 2, marksPerQuestion: 4 });

    const f80 = buildPaperBlueprint({ presetId: "FULL_80" });
    expect(f80.totalMarks).toBe(80);
    expect(f80.timeMinutes).toBe(180);
    expect(f80.totalQuestions).toBe(39);
    expect(f80.sections.reduce((s, x) => s + x.questionCount * x.marksPerQuestion, 0)).toBe(80);
    expect(f80.sections.find((s) => s.section === "A")).toMatchObject({ questionCount: 20, marksPerQuestion: 1, mcqCount: 16, arCount: 4 });
    expect(f80.sections.find((s) => s.section === "B")).toMatchObject({ questionCount: 6, marksPerQuestion: 2 });
    expect(f80.sections.find((s) => s.section === "C")).toMatchObject({ questionCount: 7, marksPerQuestion: 3 });
    expect(f80.sections.find((s) => s.section === "D")).toMatchObject({ questionCount: 3, marksPerQuestion: 5 });
    expect(f80.sections.find((s) => s.section === "E")).toMatchObject({ questionCount: 3, marksPerQuestion: 4 });
  });

  test("custom paper totals always sum exactly and reject impossible combinations", () => {
    for (const total of [10, 15, 23, 25, 30, 47, 50, 65, 75, 100]) {
      const bp = buildPaperBlueprint({
        presetId: "CUSTOM",
        totalMarks: total,
        difficulty: "EXAM_TRAP",
        questionTypes: ["MCQ", "SHORT_ANSWER", "NUMERICAL", "LONG_ANSWER", "CASE_STUDY"],
      });
      expect(bp.totalMarks).toBe(total);
      expect(bp.sections.reduce((s, x) => s + x.questionCount * x.marksPerQuestion, 0)).toBe(total);
    }

    // Only LONG_ANSWER (5m) cannot sum to 22
    expect(() =>
      buildPaperBlueprint({
        presetId: "CUSTOM",
        totalMarks: 22,
        questionTypes: ["LONG_ANSWER"],
      }),
    ).toThrow(PaperBlueprintError);
  });

  test("deterministic audit catches unselected PDF citations, duplicates, wrong marks sum, and bad math", () => {
    const bp = buildPaperBlueprint({ presetId: "QUICK_20" });
    const src1 = makeSource("s1", "Light.pdf");
    const srcUnselected = makeSource("s2", "Unselected.pdf");
    const chunks = [...makeChunks("s1", 5, "LIGHT"), ...makeChunks("s2", 5, "SECRET")];
    const skeleton = buildDefaultSlotSkeleton(bp, [src1], chunks);
    const qs = skeleton.map((slot) =>
      makeValidQuestionForSlot(slot.questionNumber, slot.section, slot.type, slot.marks, "Light.pdf", slot.targetPages[0]),
    );

    // Clean baseline passes
    expect(auditPaperDeterministically({ blueprint: bp, questions: qs, selectedSources: [src1], selectedChunks: chunks.filter((c) => c.sourceId === "s1") }).passed).toBe(true);

    // Unselected PDF citation strictly rejected
    const badCit = qs.map((q) =>
      q.questionNumber === 2 ? { ...q, citations: [{ sourceName: "Unselected.pdf", pages: [1] }] } : q,
    );
    const resCit = auditPaperDeterministically({ blueprint: bp, questions: badCit, selectedSources: [src1], selectedChunks: chunks.filter((c) => c.sourceId === "s1") });
    expect(resCit.passed).toBe(false);
    expect(resCit.failingQuestionNumbers).toContain(2);

    // Unselected PDF never leaks in bundle
    const bundle = buildGroundedSourceBundle({
      userId: USER_ID,
      notebookId: NB_ID,
      allSources: [src1, srcUnselected],
      allChunks: chunks,
      selectedSourceIds: ["s1"],
    });
    expect(bundle.promptContext).not.toContain("SECRET");

    // Duplicate question & markingScheme mismatch
    const badDup = qs.map((q) =>
      q.questionNumber === 3 ? { ...q, questionText: qs[0].questionText } : q,
    );
    expect(auditPaperDeterministically({ blueprint: bp, questions: badDup, selectedSources: [src1], selectedChunks: chunks.filter((c) => c.sourceId === "s1") }).failingQuestionNumbers).toContain(3);

    const badSum = qs.map((q) =>
      q.questionNumber === 7 ? { ...q, markingScheme: [{ step: "Only 1m", marks: 1 }] } : q,
    );
    expect(auditPaperDeterministically({ blueprint: bp, questions: badSum, selectedSources: [src1], selectedChunks: chunks.filter((c) => c.sourceId === "s1") }).failingQuestionNumbers).toContain(7);

    // Raw sqrt normalization
    expect(normalizePaperMath("Hypotenuse is sqrt(20) cm")).toBe("Hypotenuse is $\\sqrt{20}$ cm");
    expect(normalizePaperMath("Already $x = \\sqrt{20}$")).toBe("Already $x = \\sqrt{20}$");
  });

  test("Stage 5 separate verifier regenerates ONLY failing questions and passes schema validation", async () => {
    const bp = buildPaperBlueprint({ presetId: "QUICK_20" });
    const src1 = makeSource("s1", "Light.pdf");
    const src2 = makeSource("s2", "Electricity.pdf");
    const chunks = [...makeChunks("s1", 4, "LIGHT"), ...makeChunks("s2", 4, "ELEC")];
    const skeleton = buildDefaultSlotSkeleton(bp, [src1, src2], chunks);
    const initialQs = skeleton.map((slot) =>
      makeValidQuestionForSlot(slot.questionNumber, slot.section, slot.type, slot.marks, slot.sourceName, slot.targetPages[0]),
    );
    // Inject a hallucinated citation into Q4
    const withBadQ4 = initialQs.map((q) =>
      q.questionNumber === 4 ? { ...q, citations: [{ sourceName: "Ghost.pdf", pages: [1] }] } : q,
    );

    let callIdx = 0;
    const regeneratedPrompts: string[] = [];
    const verified = await runStage5VerifyAndRegenerate({
      blueprint: bp,
      questions: withBadQ4,
      selectedSources: [src1, src2],
      allChunks: chunks,
      signal: new AbortController().signal,
      candidates: [{ provider: "groq", model: "openai/gpt-oss-120b" }],
      invokeModel: async (_cand, msgs) => {
        callIdx++;
        const sysText = msgs[0]?.content ?? "";
        const userText = msgs[1]?.content ?? "";
        if (sysText.includes("independent, strict")) {
          // Separate verifier slice: flag Q9 only when Q9 appears in this slice
          const hasQ9 = userText.includes("Q9 [Sec");
          return JSON.stringify({
            numericalsReSolved: hasQ9 ? 2 : 0,
            passedQuestionNumbers: [],
            failingQuestions: hasQ9
              ? [{ questionNumber: 9, reasons: ["Arithmetic check gave 20 cm instead of 15 cm."] }]
              : [],
          });
        }
        regeneratedPrompts.push(msgs.map((m) => m.content).join("\n"));
        // Regenerate ONLY Q4 and Q9
        return JSON.stringify({
          questions: [
            makeValidQuestionForSlot(4, initialQs[3].section, initialQs[3].type, initialQs[3].marks, "Light.pdf", 2),
            makeValidQuestionForSlot(9, initialQs[8].section, initialQs[8].type, initialQs[8].marks, "Electricity.pdf", 2),
          ],
        });
      },
    });

    expect(verified.verificationSummary.passed).toBe(true);
    expect(verified.verificationSummary.regeneratedQuestionNumbers).toEqual([4, 9]);
    expect(verified.verificationSummary.numericalsReSolved).toBe(2);
    // Untouched passing questions stayed byte-for-byte identical
    expect(verified.questions[0].questionText).toBe(initialQs[0].questionText);
    expect(verified.questions[10].questionText).toBe(initialQs[10].questionText);
    // Schema validation passes
    expect(verifiedQuestionPaperSchema.safeParse(verified).success).toBe(true);
  });
});
