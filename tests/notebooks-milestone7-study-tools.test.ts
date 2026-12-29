import { describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));

import {
  deduplicateFlashcards,
  planFlashcardBatches,
  studyNoteDiagramOrTableDraftSchema,
} from "../src/lib/notebooks/study-tools-contracts";
import {
  runGenerateFlashcardDeck,
  runGenerateQuizQuestions,
  runGenerateQuizTopics,
  runGenerateStudyNotes,
} from "../src/lib/notebooks/study-tools-pipeline";

const USER_ID = "u-m7";
const NB_ID = "nb-m7";
const FAKE_CANDIDATES = [{ provider: "groq" as const, model: "openai/gpt-oss-120b" }];

const SOURCES = [
  { id: "src-1", notebookId: NB_ID, userId: USER_ID, displayName: "Optics.pdf", extractionStatus: "READY", extractedCharCount: 1200 },
  { id: "src-2", notebookId: NB_ID, userId: USER_ID, displayName: "Circuits.pdf", extractionStatus: "READY", extractedCharCount: 1200 },
  { id: "src-unselected", notebookId: NB_ID, userId: USER_ID, displayName: "SecretUnselected.pdf", extractionStatus: "READY", extractedCharCount: 1200 },
];

const CHUNKS = [
  { id: "c1", sourceId: "src-1", notebookId: NB_ID, pageStart: 1, pageEnd: 1, heading: "Mirrors", chunkIndex: 0, contentText: "Concave mirrors converge parallel rays to focus F where f = R/2.", tokenEstimate: 30 },
  { id: "c2", sourceId: "src-2", notebookId: NB_ID, pageStart: 2, pageEnd: 2, heading: "Ohm Law", chunkIndex: 0, contentText: "Ohm law states V = I * R at constant temperature.", tokenEstimate: 30 },
  { id: "c3", sourceId: "src-unselected", notebookId: NB_ID, pageStart: 1, pageEnd: 1, heading: "Secret", chunkIndex: 0, contentText: "Forbidden content from unselected PDF.", tokenEstimate: 20 },
];

describe("PDF-to-Teach Milestone 7 — Notes, Quiz & Flashcards", () => {
  test("studyNoteDiagramOrTableDraftSchema rejects image URLs and incomplete tables", () => {
    expect(
      studyNoteDiagramOrTableDraftSchema.safeParse({
        title: "Comparison",
        caption: "Mirrors",
        kind: "TABLE",
        headers: ["Mirror", "Image"],
        rows: [["Concave", "Real/Virtual"], ["Convex", "Virtual"]],
        citations: [{ sourceName: "Optics.pdf", pages: [1] }],
      }).success,
    ).toBe(true);

    expect(
      studyNoteDiagramOrTableDraftSchema.safeParse({
        title: "Bad URL",
        caption: "Nope",
        kind: "TABLE",
        headers: ["Col A", "Col B"],
        rows: [["https://evil.com/img.png", "X"]],
        citations: [{ sourceName: "Optics.pdf", pages: [1] }],
      }).success,
    ).toBe(false);

    expect(
      studyNoteDiagramOrTableDraftSchema.safeParse({
        title: "Too few headers",
        caption: "Nope",
        kind: "TABLE",
        headers: ["Only one"],
        rows: [["a"]],
        citations: [{ sourceName: "Optics.pdf", pages: [1] }],
      }).success,
    ).toBe(false);
  });

  test("runGenerateStudyNotes uses only selected PDFs and assigns deterministic IDs", async () => {
    let seenPrompt = "";
    const invoker = async (_cand: unknown, msgs: Array<{ role: string; content: string }>) => {
      seenPrompt = msgs.map((m) => m.content).join("\n");
      return JSON.stringify({
        title: "Optics & Circuits Cheat Sheet",
        summary: "Covers **spherical mirrors** and **Ohm's law** strictly from your two PDFs.",
        keyDefinitions: [
          { term: "Principal Focus", definition: "Point where parallel rays converge.", citations: [{ sourceName: "Optics.pdf", pages: [1] }] },
          { term: "Resistance", definition: "Opposition to electric current flow.", citations: [{ sourceName: "Circuits.pdf", pages: [2] }] },
        ],
        formulaCheatSheet: [
          { title: "Focal Length", expression: "$f = R/2$", explanation: "Half the radius of curvature.", kind: "FORMULA", citations: [{ sourceName: "Optics.pdf", pages: [1] }] },
        ],
        diagramsAndTables: [
          {
            title: "Mirror vs Circuit",
            caption: "Key laws side by side",
            kind: "TABLE",
            headers: ["Concept", "Law"],
            rows: [["Optics", "f = R/2"], ["Circuits", "V = IR"]],
            citations: [{ sourceName: "Optics.pdf", pages: [1] }, { sourceName: "Circuits.pdf", pages: [2] }],
          },
        ],
        examTraps: [
          { title: "Sign Convention", mistake: "Using positive f for concave mirror", correction: "Use negative f in New Cartesian convention.", citations: [{ sourceName: "Optics.pdf", pages: [1] }] },
        ],
      });
    };

    const res = await runGenerateStudyNotes({
      userId: USER_ID,
      notebookId: NB_ID,
      notebookTitle: "Physics Pack",
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      userGoal: "EXAM",
      familiarityLevel: "BRAND_NEW",
      candidates: FAKE_CANDIDATES,
      invokeModel: invoker,
      signal: new AbortController().signal,
    });

    expect(seenPrompt).not.toContain("SecretUnselected.pdf");
    expect(seenPrompt).not.toContain("Forbidden content");
    expect(res.artifact.keyDefinitions.map((d) => d.id)).toEqual(["def_1", "def_2"]);
    expect(res.artifact.formulaCheatSheet[0].id).toBe("frm_1");
    expect(res.artifact.diagramsAndTables[0].id).toBe("dt_1");
    expect(res.artifact.examTraps[0].id).toBe("trap_1");
    expect(res.artifact.sourceIdsUsed).toEqual(["src-1", "src-2"]);
  });

  test("runGenerateQuizTopics enforces 4-8 topics and multi-PDF non-Cartesian page validation", async () => {
    const invoker = async () =>
      JSON.stringify({
        welcomeSummary: "Ready to test your grasp of mirrors and circuits!",
        topics: [
          { title: "Concave Mirrors", description: "Focus & rays", targetSourceNames: ["Optics.pdf"], targetPages: [1] },
          { title: "Ohm Law", description: "V = IR basics", targetSourceNames: ["Circuits.pdf"], targetPages: [2] },
          { title: "Mixed Synthesis", description: "Cross-PDF check", targetSourceNames: ["Optics.pdf", "Circuits.pdf"], targetPages: [1, 2] },
          { title: "Problem Solving", description: "Numerical practice", targetSourceNames: ["Circuits.pdf"], targetPages: [2] },
        ],
      });

    const res = await runGenerateQuizTopics({
      userId: USER_ID,
      notebookId: NB_ID,
      notebookTitle: "Physics Pack",
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      userGoal: "LEARN_NEW",
      familiarityLevel: "SEEN_SOME",
      candidates: FAKE_CANDIDATES,
      invokeModel: invoker,
      signal: new AbortController().signal,
    });

    expect(res.artifact.topics.length).toBe(4);
    expect(res.artifact.topics[0].id).toBe("topic_1");
  });

  test("runGenerateQuizQuestions respects saved familiarity level directives and isolates unselected PDFs", async () => {
    const seenPrompts: string[] = [];
    const makeInvoker = () => async (_cand: unknown, msgs: Array<{ role: string; content: string }>) => {
      seenPrompts.push(msgs.map((m) => m.content).join("\n"));
      return JSON.stringify({
        title: "Quiz Set",
        questions: [1, 2, 3, 4].map((i) => ({
          question: `Question ${i}: what holds true?`,
          options: ["A", "B", "C", "D"],
          correctIndex: 0,
          explanation: "Grounded explanation from PDF.",
          difficultyLabel: "STANDARD",
          citations: [{ sourceName: "Optics.pdf", pages: [1] }],
        })),
      });
    };

    await runGenerateQuizQuestions({
      userId: USER_ID,
      notebookId: NB_ID,
      notebookTitle: "Physics Pack",
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      questionCount: 5,
      userGoal: "LEARN_NEW",
      familiarityLevel: "BRAND_NEW",
      candidates: FAKE_CANDIDATES,
      invokeModel: makeInvoker(),
      signal: new AbortController().signal,
    });

    await runGenerateQuizQuestions({
      userId: USER_ID,
      notebookId: NB_ID,
      notebookTitle: "Physics Pack",
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      questionCount: 5,
      userGoal: "EXAM",
      familiarityLevel: "EXPERT",
      candidates: FAKE_CANDIDATES,
      invokeModel: makeInvoker(),
      signal: new AbortController().signal,
    });

    expect(seenPrompts[0]).toContain("BRAND NEW LEARNER");
    expect(seenPrompts[0]).toContain("targeting difficulty: EASY");
    expect(seenPrompts[1]).toContain("EXPERT / TOUGH MODE");
    expect(seenPrompts[1]).toContain("targeting difficulty: EXAM_TRAP");
    expect(seenPrompts.join("\n")).not.toContain("SecretUnselected.pdf");
  });

  test("flashcard batch plans, deduplication, exact count 30, and honest insufficient material reporting", async () => {
    expect(planFlashcardBatches(10)).toEqual([10]);
    expect(planFlashcardBatches(20)).toEqual([20]);
    expect(planFlashcardBatches(30)).toEqual([15, 15]);
    expect(planFlashcardBatches(50)).toEqual([20, 20, 10]);

    const deduped = deduplicateFlashcards([
      { front: "What is Ohm's Law?" },
      { front: "what is ohms law" },
      { front: "Define focal length of a concave mirror" },
      { front: "Define focal length of a concave mirror!" },
      { front: "State the mirror formula." },
    ]);
    expect(deduped.length).toBe(3);

    // Exact 30 cards across 2 batches (15 + 15) with duplicate inside batch 2 triggering top-up
    let batchCall = 0;
    const invoker30 = async (_cand: unknown, msgs: Array<{ role: string; content: string }>) => {
      batchCall++;
      const joined = msgs.map((m) => m.content).join("\n");
      expect(joined).not.toContain("SecretUnselected.pdf");
      if (batchCall === 1) {
        return JSON.stringify({
          title: "Optics 30",
          cards: Array.from({ length: 15 }, (_, i) => ({
            front: `Unique Concept A-${i + 1}: explain principle`,
            back: `Answer A-${i + 1}`,
            hint: "",
            tag: "Concept",
            citations: [{ sourceName: "Optics.pdf", pages: [1] }],
          })),
          materialExhausted: false,
          exhaustionReason: "",
        });
      }
      if (batchCall === 2) {
        // Contains 1 duplicate of A-1 plus 14 unique B cards -> total 29 -> top-up adds 1 card -> exact 30!
        return JSON.stringify({
          cards: [
            { front: "Unique Concept A-1: explain principle", back: "Dup", hint: "", tag: "Concept", citations: [{ sourceName: "Optics.pdf", pages: [1] }] },
            ...Array.from({ length: 14 }, (_, i) => ({
              front: `Unique Circuit Fact B-${i + 1}: describe behavior`,
              back: `Answer B-${i + 1}`,
              hint: "",
              tag: "Formula",
              citations: [{ sourceName: "Circuits.pdf", pages: [2] }],
            })),
          ],
          materialExhausted: false,
          exhaustionReason: "",
        });
      }
      return JSON.stringify({
        cards: [
          {
            front: "Final distinct principle C-1",
            back: "Answer C-1",
            hint: "",
            tag: "Trap",
            citations: [{ sourceName: "Circuits.pdf", pages: [2] }],
          },
        ],
        materialExhausted: false,
        exhaustionReason: "",
      });
    };

    const deck30 = await runGenerateFlashcardDeck({
      userId: USER_ID,
      notebookId: NB_ID,
      notebookTitle: "Physics Pack",
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1", "src-2"],
      requestedCount: 30,
      candidates: FAKE_CANDIDATES,
      invokeModel: invoker30,
      signal: new AbortController().signal,
    });
    expect(deck30.artifact.actualCount).toBe(30);
    expect(deck30.artifact.cards.length).toBe(30);
    expect(deck30.artifact.insufficientMaterialReason).toBeNull();
    expect(new Set(deck30.artifact.cards.map((c) => c.front)).size).toBe(30);

    // Honest insufficient material when PDF supports only 4 distinct cards out of 20 requested
    const shortDeck = await runGenerateFlashcardDeck({
      userId: USER_ID,
      notebookId: NB_ID,
      notebookTitle: "Tiny Pack",
      allSources: SOURCES,
      allChunks: CHUNKS,
      selectedSourceIds: ["src-1"],
      requestedCount: 20,
      candidates: FAKE_CANDIDATES,
      invokeModel: async () =>
        JSON.stringify({
          title: "Short Optics Deck",
          cards: [1, 2, 3, 4].map((i) => ({
            front: `Optics fact #${i}`,
            back: `Explanation #${i}`,
            hint: "",
            tag: "Concept",
            citations: [{ sourceName: "Optics.pdf", pages: [1] }],
          })),
          materialExhausted: true,
          exhaustionReason: "Only 1 short page was selected, supporting 4 non-repetitive cards.",
        }),
      signal: new AbortController().signal,
    });
    expect(shortDeck.artifact.requestedCount).toBe(20);
    expect(shortDeck.artifact.actualCount).toBe(4);
    expect(shortDeck.artifact.insufficientMaterialReason).toContain("4 non-repetitive cards");
  });
});
