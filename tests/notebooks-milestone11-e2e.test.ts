import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

mock.module("server-only", () => ({}));

import type { SelectableChunk, SelectableSource } from "../src/lib/notebooks/source-selection";
import type { PaperQuestion } from "../src/lib/notebooks/paper-contracts";

const { extractPdf } = await import("../src/lib/resources/pdf");
const { chunkPagesByHeading, detectScannedPdf } = await import("../src/lib/notebooks/chunking");
const { buildGroundedSourceBundle, verifyCitationsAgainstChunks } = await import("../src/lib/notebooks/source-selection");
const { buildPaperBlueprint } = await import("../src/lib/notebooks/paper-contracts");
const {
  auditPaperDeterministically,
  buildDraftBatches,
  runStage1ReadSources,
  runStage2AllocateBlueprint,
  runStage3DraftSectionBatch,
  runStage4WriteMarkingSchemesBatch,
  runStage5VerifyAndRegenerate,
} = await import("../src/lib/notebooks/paper-pipeline");
const { gradeObjectiveQuestion, gradePaperAnswers } = await import("../src/lib/notebooks/paper-grading");
const { runFastBlueprintAndModule1, runGenerateSingleModule } = await import("../src/lib/notebooks/lesson-pipeline");
const {
  runGenerateFlashcardDeck,
  runGenerateQuizQuestions,
  runGenerateQuizTopics,
  runGenerateStudyNotes,
} = await import("../src/lib/notebooks/study-tools-pipeline");
const { runGeneratePodcastScript } = await import("../src/lib/notebooks/podcast-pipeline");

const USER_ID = "user-m11-e2e";
const NB_SINGLE = "nb-m11-single";
const NB_DUAL = "nb-m11-dual";
const CANDIDATES = [{ provider: "groq" as const, model: "openai/gpt-oss-120b" }];

const CHEM_PDF_PATH = join(process.cwd(), "public", "content", "ebooks", "class11-chemistry-part1", "clean-text.pdf");
const MATHS_PDF_PATH = join(process.cwd(), "public", "content", "ebooks", "class11-maths-part1", "clean-text.pdf");

const DECOY_SOURCE: SelectableSource = {
  id: "src-decoy",
  notebookId: NB_DUAL,
  userId: USER_ID,
  displayName: "UnselectedSecretDecoy.pdf",
  extractionStatus: "READY",
  extractedCharCount: 400,
};

const DECOY_CHUNK: SelectableChunk = {
  id: "decoy-c0",
  sourceId: "src-decoy",
  notebookId: NB_DUAL,
  pageStart: 1,
  pageEnd: 1,
  heading: "Forbidden",
  chunkIndex: 0,
  contentText: "TOP_SECRET_DECOY_TOKEN must never enter any prompt or citation.",
  tokenEstimate: 25,
};

async function ingestRealPdf(
  pdfPath: string,
  sourceId: string,
  notebookId: string,
  displayName: string,
): Promise<{
  pageCount: number;
  extractedCharCount: number;
  source: SelectableSource;
  chunks: SelectableChunk[];
}> {
  const bytes = new Uint8Array(readFileSync(pdfPath));
  const extracted = await extractPdf(bytes);
  expect(extracted.pageCount).toBeGreaterThan(1);
  expect(extracted.complete).toBe(true);

  const pageInputs = extracted.pages.map((text, idx) => ({ pageNumber: idx + 1, text }));
  const scanned = detectScannedPdf(pageInputs);
  expect(scanned.isScannedLowText).toBe(false);

  const rawChunks = chunkPagesByHeading(pageInputs);
  expect(rawChunks.length).toBeGreaterThan(0);

  const chunks: SelectableChunk[] = rawChunks.map((c) => ({
    id: `${sourceId}-c${c.chunkIndex}`,
    sourceId,
    notebookId,
    pageStart: c.pageStart,
    pageEnd: c.pageEnd,
    heading: c.heading,
    chunkIndex: c.chunkIndex,
    contentText: c.contentText,
    tokenEstimate: c.tokenEstimate,
  }));

  const totalChars = extracted.pages.reduce((sum, p) => sum + p.length, 0);
  const source: SelectableSource = {
    id: sourceId,
    notebookId,
    userId: USER_ID,
    displayName,
    extractionStatus: "READY",
    extractedCharCount: totalChars,
  };
  return { pageCount: extracted.pageCount, extractedCharCount: totalChars, source, chunks };
}

function firstValidPage(chunks: SelectableChunk[], sourceId: string): number {
  const hit = chunks.find((c) => c.sourceId === sourceId && c.contentText.trim().length > 40);
  return hit ? hit.pageStart : 1;
}

function makeDistinctQuestionText(
  idx: number,
  type: PaperQuestion["type"],
  sourceName: string,
  page: number,
  topicTag: string,
): string {
  const isChem = sourceName.toLowerCase().includes("chemistry");
  const pool = isChem
    ? [
        "molar mass stoichiometry Avogadro constant mole conversion",
        "significant figures scientific notation precision accuracy rules",
        "law of conservation of mass definite multiple proportions",
        "empirical molecular formula percentage composition analysis",
        "limiting reagent theoretical yield balanced chemical equation",
        "molarity molality solution concentration dilution formula",
        "atomic mass unit isotopic abundance carbon twelve scale",
        "dimensional analysis SI base units temperature kelvin",
        "homogeneous heterogeneous mixtures elements compounds classification",
        "stoichiometric coefficients gaseous volume Gay Lussac law",
      ]
    : [
        "set builder roster notation element membership finite infinite",
        "empty singleton equal equivalent subsets cardinality power set",
        "universal set Venn diagram union intersection difference",
        "De Morgan laws complement distributive associative identities",
        "disjoint sets symmetric difference pairwise overlap proof",
        "number of elements in union inclusion exclusion formula",
        "intervals of real numbers open closed half open notation",
        "proper subset relation transitivity reflexivity properties",
        "complement of complement identity universal null set",
        "survey word problem two three sets Venn diagram cardinality",
      ];
  const phrase = pool[(idx - 1) % pool.length];
  const uniqueVariant = [
    "laboratory titration setup",
    "industrial synthesis reactor",
    "equilibrium graph reading",
    "standard temperature pressure case",
    "aqueous dilution beaker",
    "crystal lattice sample",
    "survey classroom cohort",
    "coordinate interval mapping",
    "complement diagram proof",
    "finite cardinality table",
    "binary mixture separation",
    "experimental error table",
    "symbolic logic translation",
    "partition subset enumeration",
    "boundary condition check",
    "mass ratio comparison",
    "density measurement trial",
    "thermometer calibration curve",
    "spectroscopic mass chart",
    "volumetric flask calculation",
  ][(idx - 1) % 20];
  if (type === "ASSERTION_REASON") {
    return `Assertion (A): In ${uniqueVariant}, ${phrase} holds (${topicTag}, p.${page}).\nReason (R): Verified via the theorem in ${sourceName} p.${page}.`;
  }
  if (type === "CASE_STUDY") {
    return `Case Study #${idx} (${sourceName}, p.${page}): Examining ${uniqueVariant} involving ${phrase}. (a) Define (1m). (b) State rule (1m). (c) Compute for $k = ${idx + 2}$ (2m).`;
  }
  return `Case #${idx} [${uniqueVariant}]: Analyze ${phrase} with parameter $x = ${idx + 3}$ from ${sourceName} p.${page}.`;
}

function buildPaperMockInvoker(
  selectedSources: SelectableSource[],
  selectedChunks: SelectableChunk[],
) {
  return async (_cand: unknown, msgs: Array<{ role: string; content: string }>) => {
    const sys = msgs[0]?.content ?? "";
    const user = msgs[1]?.content ?? "";
    expect(user).not.toContain("TOP_SECRET_DECOY_TOKEN");
    expect(user).not.toContain("UnselectedSecretDecoy.pdf");

    // Stage 2: Allocate blueprint
    if (sys.includes("blueprint planner")) {
      const slotLines = user.match(/^Q\d+ \[.*$/gm) ?? [];
      const allocations = slotLines.map((line, i) => {
        const m = line.match(/^Q(\d+)\s+.*prefer\s+"([^"]+)"/);
        const qNum = Number(m?.[1] ?? i + 1);
        const sName = m?.[2] ?? selectedSources[i % selectedSources.length].displayName;
        const src = selectedSources.find((s) => s.displayName === sName) ?? selectedSources[0];
        const pg = firstValidPage(selectedChunks, src.id);
        return {
          questionNumber: qNum,
          topic: `${src.displayName} topic ${qNum}`,
          sourceName: src.displayName,
          targetPages: [pg],
        };
      });
      return JSON.stringify({ allocations });
    }

    // Stage 3: Draft section batch
    if (sys.includes("board examination paper setter")) {
      const lines = user.match(/^- Q\d+:\s+section=[A-E],[^\n]*/gm) ?? [];
      const questions = lines.map((line, i) => {
        const m = line.match(/Q(\d+):\s+section=([A-E]),\s+type=([A-Z_]+),\s+marks=(\d+),\s+source="([^"]+)"/);
        const qNum = Number(m?.[1] ?? i + 1);
        const type = (m?.[3] ?? "MCQ") as PaperQuestion["type"];
        const marks = Number(m?.[4] ?? 1);
        const quoted = m?.[5];
        const src =
          selectedSources.find((s) => s.displayName.toLowerCase() === quoted?.toLowerCase()) ??
          selectedSources[i % selectedSources.length];
        const pg = firstValidPage(selectedChunks, src.id);
        const isAr = type === "ASSERTION_REASON";
        const isMcq = type === "MCQ";
        return {
          questionNumber: qNum,
          type,
          marks,
          questionText: makeDistinctQuestionText(qNum, type, src.displayName, pg, `Topic${qNum}`),
          options: isAr
            ? [
                "Both A and R are true and R is the correct explanation of A.",
                "Both A and R are true but R is not the correct explanation of A.",
                "A is true but R is false.",
                "A is false but R is true.",
              ]
            : isMcq
              ? [`Option Alpha ${qNum}`, `Option Beta ${qNum}`, `Option Gamma ${qNum}`, `Option Delta ${qNum}`]
              : [],
          correctOption: isAr || isMcq ? "A" : null,
          draftAnswerHint: `Grounded answer hint from ${src.displayName} page ${pg}.`,
          citations: [{ sourceName: src.displayName, pages: [pg] }],
        };
      });
      return JSON.stringify({ questions });
    }

    // Stage 4: Marking schemes
    if (sys.includes("marking scheme author")) {
      const qBlocks = user.match(/^Q(\d+)\s+\[Sec\s+[A-E],\s+[A-Z_]+,\s+(\d+)m\]/gm) ?? [];
      const items = qBlocks.map((hdr) => {
        const m = hdr.match(/^Q(\d+).*?(\d+)m\]/);
        const qNum = Number(m?.[1] ?? 1);
        const marks = Number(m?.[2] ?? 1);
        const scheme =
          marks === 1
            ? [{ step: "Select correct answer and state reason", marks: 1 }]
            : [
                { step: "State definition or governing formula", marks: Math.floor(marks / 2) },
                { step: "Complete derivation/application with final result", marks: marks - Math.floor(marks / 2) },
              ];
        return {
          questionNumber: qNum,
          modelAnswer: `Verified textbook answer for Q${qNum} matching the cited page.`,
          markingScheme: scheme,
          keyPoints: [`Core point Q${qNum}`],
        };
      });
      return JSON.stringify({ items });
    }

    // Stage 5: Targeted regeneration of flagged questions ONLY
    if (sys.includes("fixing specific flagged questions")) {
      const flagged = [...user.matchAll(/^- Q(\d+) \[Sec ([A-E]), ([A-Z_]+), (\d+)m\]/gm)];
      const questions = flagged.map((m, i) => {
        const qNum = Number(m[1]);
        const section = m[2] as PaperQuestion["section"];
        const type = m[3] as PaperQuestion["type"];
        const marks = Number(m[4]);
        const src = selectedSources[i % selectedSources.length];
        const pg = firstValidPage(selectedChunks, src.id);
        const isAr = type === "ASSERTION_REASON";
        const isMcq = type === "MCQ";
        return {
          questionNumber: qNum,
          section,
          type,
          marks,
          questionText: `Regenerated distinct problem #${qNum + 100} on ${src.displayName} page ${pg} with unique parameter $z = ${qNum + 41}$.`,
          options: isAr
            ? [
                "Both A and R are true and R is the correct explanation of A.",
                "Both A and R are true but R is not the correct explanation of A.",
                "A is true but R is false.",
                "A is false but R is true.",
              ]
            : isMcq
              ? [`Unique A${qNum}`, `Unique B${qNum}`, `Unique C${qNum}`, `Unique D${qNum}`]
              : [],
          correctOption: isAr || isMcq ? "B" : null,
          modelAnswer: `Verified regenerated answer for Q${qNum} grounded on page ${pg}.`,
          markingScheme:
            marks === 1
              ? [{ step: "Correct option and reason", marks: 1 }]
              : [
                  { step: "Core principle", marks: Math.floor(marks / 2) },
                  { step: "Application and result", marks: marks - Math.floor(marks / 2) },
                ],
          keyPoints: [`Regenerated key point Q${qNum}`],
          citations: [{ sourceName: src.displayName, pages: [pg] }],
        };
      });
      return JSON.stringify({ questions });
    }

    // Stage 5: Independent verifier pass (marks all valid)
    const nums = [...user.matchAll(/^Q(\d+)\s+\[Sec/gm)].map((m) => Number(m[1]));
    return JSON.stringify({
      numericalsReSolved: 0,
      passedQuestionNumbers: nums,
      failingQuestions: [],
    });
  };
}

async function runFullPaperPipeline(
  nbId: string,
  presetId: "QUICK_20" | "UNIT_40",
  allSources: SelectableSource[],
  allChunks: SelectableChunk[],
  selectedSourceIds: string[],
) {
  const signal = new AbortController().signal;
  const bundle = runStage1ReadSources({
    userId: USER_ID,
    notebookId: nbId,
    allSources,
    allChunks,
    selectedSourceIds,
  });
  const invoker = buildPaperMockInvoker(bundle.selectedSources, bundle.selectedChunks);
  const blueprint = buildPaperBlueprint({ presetId, difficulty: "STANDARD" });
  const allocations = await runStage2AllocateBlueprint({
    blueprint,
    selectedSources: bundle.selectedSources,
    allChunks: bundle.selectedChunks,
    signal,
    invokeModel: invoker,
    candidates: CANDIDATES,
  });
  const batches = buildDraftBatches(blueprint, allocations);
  const drafted: Awaited<ReturnType<typeof runStage3DraftSectionBatch>> = [];
  for (const batch of batches) {
    const part = await runStage3DraftSectionBatch({
      blueprint,
      batch,
      selectedSources: bundle.selectedSources,
      allChunks: bundle.selectedChunks,
      existingStems: drafted.map((d) => d.questionText),
      signal,
      invokeModel: invoker,
      candidates: CANDIDATES,
    });
    drafted.push(...part);
  }
  const withSchemes: PaperQuestion[] = [];
  for (let i = 0; i < drafted.length; i += 6) {
    const part = await runStage4WriteMarkingSchemesBatch({
      draftBatch: drafted.slice(i, i + 6),
      selectedSources: bundle.selectedSources,
      allChunks: bundle.selectedChunks,
      signal,
      invokeModel: invoker,
      candidates: CANDIDATES,
    });
    withSchemes.push(...part);
  }
  const verified = await runStage5VerifyAndRegenerate({
    blueprint,
    questions: withSchemes,
    selectedSources: bundle.selectedSources,
    allChunks: bundle.selectedChunks,
    signal,
    invokeModel: invoker,
    candidates: CANDIDATES,
  });
  const audit = auditPaperDeterministically({
    blueprint,
    questions: verified.questions,
    selectedSources: bundle.selectedSources,
    selectedChunks: bundle.selectedChunks,
  });
  return { bundle, verified, audit };
}

describe("PDF-to-Teach Milestone 11 — Real 1-PDF & 2-PDF E2E Suite", () => {
  test("Scenario A: Single real multi-page PDF (Chemistry) end-to-end across all 8 pipelines", async () => {
    const chem = await ingestRealPdf(CHEM_PDF_PATH, "src-chem-1", NB_SINGLE, "Class11_Chemistry_Ch1.pdf");
    const chemPage = firstValidPage(chem.chunks, chem.source.id);
    const signal = new AbortController().signal;

    // 1. Ingestion & citation grounding
    const bundle = buildGroundedSourceBundle({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
    });
    expect(bundle.selectedSources.length).toBe(1);
    expect(
      verifyCitationsAgainstChunks(
        [{ sourceName: chem.source.displayName, pages: [chemPage] }],
        bundle.selectedSources,
        bundle.selectedChunks,
      ).valid,
    ).toBe(true);

    // 2. Interactive Lesson (blueprint + Module 1 + Module 2)
    let lessonCall = 0;
    const { blueprint: lessonBp, module1 } = await runFastBlueprintAndModule1({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      candidates: CANDIDATES,
      signal,
      invokeModel: async (_cand, msgs) => {
        lessonCall++;
        const isBlueprint = (msgs[0]?.content ?? "").includes("learning blueprint");
        if (isBlueprint) {
          const maxP = Math.max(chemPage, chem.chunks.reduce((m, c) => Math.max(m, c.pageEnd), 1));
          const modCount = 12;
          return JSON.stringify({
            title: "Some Basic Concepts of Chemistry",
            iconKey: "science",
            overview: "Core stoichiometry and mole concept from the real NCERT PDF.",
            modules: Array.from({ length: modCount }, (_, idx) => {
              const p = Math.min(maxP, Math.max(chemPage, Math.round((idx / (modCount - 1)) * (maxP - chemPage) + chemPage)));
              return {
                index: idx + 1,
                title: idx === 0 ? "Getting Started" : (idx + 1) % 4 === 0 ? `Checkpoint Quiz ${idx + 1}` : `Chemistry Module ${idx + 1}`,
                summary: `Covers core concepts through page ${p}`,
                isCheckpoint: (idx + 1) % 4 === 0,
                targetSourceNames: [chem.source.displayName],
                targetPages: [p],
              };
            }),
          });
        }
        return JSON.stringify({
          introHeading: "Welcome to Chemistry Foundations",
          introBody: "We will master **units, laws, and stoichiometry** from your uploaded PDF.",
          introCitations: [{ sourceName: chem.source.displayName, pages: [chemPage] }],
          outlineBullets: ["Matter & classification", "SI units", "Mole concept"],
          warmupMcq: {
            question: "Which scale is the standard reference for atomic mass?",
            options: ["Carbon-12", "Hydrogen-1", "Oxygen-16", "Nitrogen-14"],
            correctIndex: 0,
            reinforcement: "Correct — Carbon-12 is the IUPAC reference.",
            explanation: "One amu is 1/12 of the mass of a Carbon-12 atom.",
            citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }],
          },
          warmupBlank: {
            promptBefore: "The SI unit of amount of substance is the",
            promptAfter: ".",
            wordBank: ["mole", "litre", "gram"],
            correctWord: "mole",
            explanation: "Mole measures amount of substance in SI units.",
            citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }],
          },
        });
      },
    });
    expect(module1.cards.length).toBe(7);

    const mod2 = await runGenerateSingleModule({
      blueprint: lessonBp,
      moduleBlueprint: lessonBp.modules[1],
      userId: USER_ID,
      notebookId: NB_SINGLE,
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      userGoal: "EXAM",
      familiarityLevel: "BRAND_NEW",
      candidates: CANDIDATES,
      signal,
      invokeModel: async () =>
        JSON.stringify({
          cards: [
            { type: "CONCEPT_NARRATIVE", heading: "Conservation of Mass", body: "Matter is **neither created nor destroyed** in a chemical reaction.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] },
            { type: "VISUAL_DIAGRAM", title: "Reaction Pipeline", caption: "Reactants transform with conserved mass.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }], diagram: { kind: "FLOW_PIPELINE", steps: [{ label: "Reactants" }, { label: "Reaction" }, { label: "Products" }] } },
            { type: "MCQ", question: "What remains constant in a closed chemical reaction?", options: ["Total mass", "Volume of gas", "Temperature", "Colour"], correctIndex: 0, reinforcement: "Mass is conserved!", explanation: "Law of conservation of mass.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] },
          ],
        }),
    });
    expect(mod2.status).toBe("READY");

    // 3. Exam Paper Factory (20-mark Quick Chapter Test)
    const { verified: paper, audit } = await runFullPaperPipeline(
      NB_SINGLE,
      "QUICK_20",
      [chem.source],
      chem.chunks,
      [chem.source.id],
    );
    expect(audit.passed).toBe(true);
    expect(paper.questions.reduce((s, q) => s + q.marks, 0)).toBe(20);
    expect(paper.questions.every((q) => q.citations.every((c) => c.sourceName === chem.source.displayName))).toBe(true);

    // 4. Grading (objective + written step-mark clamping)
    const mcq = paper.questions.find((q) => q.type === "MCQ")!;
    expect(gradeObjectiveQuestion(mcq, mcq.correctOption ?? "A").awardedMarks).toBe(1);
    const written = paper.questions.find((q) => q.marks >= 2 && q.type !== "MCQ" && q.type !== "ASSERTION_REASON")!;
    const graded = await gradePaperAnswers({
      questions: [written],
      answers: [{ questionNumber: written.questionNumber, answerText: "Mass is conserved and mole ratio gives yield." }],
      signal,
      capabilities: { visionAvailable: false, visionProvider: null },
      candidates: CANDIDATES,
      invokeTextModel: async () =>
        JSON.stringify({
          grades: [
            {
              questionNumber: written.questionNumber,
              awardedMarks: 99,
              whatWasRight: "Correct principle stated.",
              whatWasMissed: "Missing final unit.",
              stepBreakdown: written.markingScheme.map((s) => ({ step: s.step, awardedMarks: s.marks, maxMarks: s.marks })),
            },
          ],
        }),
    });
    expect(graded.grades[0].awardedMarks).toBeLessThanOrEqual(written.marks);

    // 5. Study Notes
    const notes = await runGenerateStudyNotes({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      notebookTitle: "Chemistry Ch 1",
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      userGoal: "EXAM",
      familiarityLevel: "SEEN_SOME",
      candidates: CANDIDATES,
      signal,
      invokeModel: async () =>
        JSON.stringify({
          title: "Chemistry Chapter 1 Notes",
          summary: "Covers matter, SI units, chemical laws, and stoichiometry.",
          keyDefinitions: [
            { term: "Mole", definition: "Amount of substance containing $6.022 \\times 10^{23}$ entities.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] },
            { term: "Molar Mass", definition: "Mass of one mole of a substance expressed in g/mol.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] },
          ],
          formulaCheatSheet: [{ title: "Moles", expression: "$n = m / M$", explanation: "Mass divided by molar mass.", kind: "FORMULA", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] }],
          diagramsAndTables: [{ title: "Core Units", caption: "SI Base", kind: "TABLE", headers: ["Quantity", "Unit"], rows: [["Amount", "mol"], ["Mass", "kg"]], citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] }],
          examTraps: [{ title: "Molarity vs Molality", mistake: "Confusing volume with mass of solvent", correction: "Molarity uses litres of solution; molality uses kg of solvent.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] }],
        }),
    });
    expect(notes.artifact.sourceIdsUsed).toEqual([chem.source.id]);

    // 6. Quiz Topics + Questions
    const qTopics = await runGenerateQuizTopics({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      notebookTitle: "Chemistry Ch 1",
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      userGoal: "EXAM",
      familiarityLevel: "SEEN_SOME",
      candidates: CANDIDATES,
      signal,
      invokeModel: async () =>
        JSON.stringify({
          welcomeSummary: "Check your grasp of stoichiometry and units.",
          topics: [
            { title: "SI Units", description: "Base quantities", targetSourceNames: [chem.source.displayName], targetPages: [chemPage] },
            { title: "Chemical Laws", description: "Mass conservation", targetSourceNames: [chem.source.displayName], targetPages: [chemPage] },
            { title: "Mole Concept", description: "Avogadro number", targetSourceNames: [chem.source.displayName], targetPages: [chemPage] },
            { title: "Stoichiometry", description: "Limiting reagent", targetSourceNames: [chem.source.displayName], targetPages: [chemPage] },
          ],
        }),
    });
    expect(qTopics.artifact.topics.length).toBe(4);

    const quizSet = await runGenerateQuizQuestions({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      notebookTitle: "Chemistry Ch 1",
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      questionCount: 4,
      userGoal: "EXAM",
      familiarityLevel: "SEEN_SOME",
      candidates: CANDIDATES,
      signal,
      invokeModel: async () =>
        JSON.stringify({
          title: "Chemistry Quick Quiz",
          questions: [1, 2, 3, 4].map((i) => ({
            question: `Chemistry check ${i}: which SI quantity matches?`,
            options: ["mol", "m", "s", "K"],
            correctIndex: 0,
            explanation: "Grounded in Chemistry Ch 1.",
            difficultyLabel: "STANDARD",
            citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }],
          })),
        }),
    });
    expect(quizSet.artifact.questions.length).toBe(4);

    // 7. Flashcards (exact count 10)
    const deck = await runGenerateFlashcardDeck({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      notebookTitle: "Chemistry Ch 1",
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      requestedCount: 10,
      candidates: CANDIDATES,
      signal,
      invokeModel: async () =>
        JSON.stringify({
          title: "Chemistry Rapid 10",
          cards: Array.from({ length: 10 }, (_, i) => ({
            front: `Chemistry core term ${i + 1}: define clearly`,
            back: `Grounded textbook definition ${i + 1}`,
            hint: "Recall SI units",
            tag: "Concept",
            citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }],
          })),
          materialExhausted: false,
          exhaustionReason: "",
        }),
    });
    expect(deck.artifact.cards.length).toBe(10);

    // 8. Podcast script
    const pod = await runGeneratePodcastScript({
      userId: USER_ID,
      notebookId: NB_SINGLE,
      notebookTitle: "Chemistry Ch 1",
      allSources: [chem.source],
      allChunks: chem.chunks,
      selectedSourceIds: [chem.source.id],
      style: "TWO_HOSTS",
      userGoal: "REVISION",
      familiarityLevel: "BRAND_NEW",
      candidates: CANDIDATES,
      signal,
      invokeModel: async () =>
        JSON.stringify({
          title: "Chemistry Chapter 1 Audio Recap",
          subtitle: "Two-host review",
          segments: Array.from({ length: 6 }, (_, i) => ({
            speaker: i % 2 === 0 ? "HOST_A" : "HOST_B",
            speakerName: i % 2 === 0 ? "Alex" : "Maya",
            text: `Turn ${i + 1}: let us review the mole concept and mass conservation from page ${chemPage}.`,
            exampleNote: i === 1 ? "12 g of Carbon-12" : "",
            citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }],
          })),
        }),
    });
    expect(pod.artifact.segments.length).toBe(6);
    expect(pod.artifact.totalEstimatedSeconds).toBeGreaterThan(15);
  }, 30_000);

  test("Scenario B: Real 2-PDF set (Chemistry + Maths) + unselected decoy enforces zero leakage and cross-PDF coverage", async () => {
    const chem = await ingestRealPdf(CHEM_PDF_PATH, "src-chem-2", NB_DUAL, "Class11_Chemistry_Ch1.pdf");
    const maths = await ingestRealPdf(MATHS_PDF_PATH, "src-maths-2", NB_DUAL, "Class11_Maths_Ch1.pdf");
    const allSources = [chem.source, maths.source, DECOY_SOURCE];
    const allChunks = [...chem.chunks, ...maths.chunks, DECOY_CHUNK];
    const selectedIds = [chem.source.id, maths.source.id];
    const chemPage = firstValidPage(chem.chunks, chem.source.id);
    const mathsPage = firstValidPage(maths.chunks, maths.source.id);
    const signal = new AbortController().signal;

    // Exam Paper Factory: 40-mark Unit Exam spanning BOTH real PDFs, ZERO decoy leakage
    const { verified: paper40, audit } = await runFullPaperPipeline(
      NB_DUAL,
      "UNIT_40",
      allSources,
      allChunks,
      selectedIds,
    );
    expect(audit.passed).toBe(true);
    expect(paper40.questions.reduce((s, q) => s + q.marks, 0)).toBe(40);
    const citedNames = new Set(paper40.questions.flatMap((q) => q.citations.map((c) => c.sourceName)));
    expect(citedNames.has(chem.source.displayName)).toBe(true);
    expect(citedNames.has(maths.source.displayName)).toBe(true);
    expect(citedNames.has(DECOY_SOURCE.displayName)).toBe(false);

    // Study Notes across BOTH real PDFs, ZERO decoy leakage
    let notesPrompt = "";
    const notes = await runGenerateStudyNotes({
      userId: USER_ID,
      notebookId: NB_DUAL,
      notebookTitle: "Chem + Maths Pack",
      allSources,
      allChunks,
      selectedSourceIds: selectedIds,
      userGoal: "EXAM",
      familiarityLevel: "BRAND_NEW",
      candidates: CANDIDATES,
      signal,
      invokeModel: async (_c, msgs) => {
        notesPrompt = msgs.map((m) => m.content).join("\n");
        return JSON.stringify({
          title: "Dual PDF Notes",
          summary: "Combines Chemistry stoichiometry and Mathematics set theory.",
          keyDefinitions: [
            { term: "Mole", definition: "Amount of substance.", citations: [{ sourceName: chem.source.displayName, pages: [chemPage] }] },
            { term: "Set", definition: "Well-defined collection of objects.", citations: [{ sourceName: maths.source.displayName, pages: [mathsPage] }] },
          ],
          formulaCheatSheet: [
            { title: "Union Cardinality", expression: "$n(A \\cup B) = n(A) + n(B) - n(A \\cap B)$", explanation: "Inclusion-exclusion for two finite sets.", kind: "FORMULA", citations: [{ sourceName: maths.source.displayName, pages: [mathsPage] }] },
          ],
          diagramsAndTables: [],
          examTraps: [
            { title: "Null Set vs Zero", mistake: "Writing {0} for empty set", correction: "Empty set is $\\emptyset$ or {}.", citations: [{ sourceName: maths.source.displayName, pages: [mathsPage] }] },
          ],
        });
      },
    });
    expect(notesPrompt).not.toContain("TOP_SECRET_DECOY_TOKEN");
    expect(notes.artifact.sourceIdsUsed).toEqual(selectedIds);

    // Podcast across BOTH real PDFs, ZERO decoy leakage
    let podPrompt = "";
    const pod = await runGeneratePodcastScript({
      userId: USER_ID,
      notebookId: NB_DUAL,
      notebookTitle: "Chem + Maths Pack",
      allSources,
      allChunks,
      selectedSourceIds: selectedIds,
      style: "SINGLE_TUTOR",
      userGoal: "LEARN_NEW",
      familiarityLevel: "BRAND_NEW",
      candidates: CANDIDATES,
      signal,
      invokeModel: async (_c, msgs) => {
        podPrompt = msgs.map((m) => m.content).join("\n");
        return JSON.stringify({
          title: "Dual Subject Walkthrough",
          subtitle: "Guided tutor",
          segments: Array.from({ length: 6 }, (_, i) => ({
            speaker: "TUTOR",
            speakerName: "Scholar Tutor",
            text: i < 3
              ? `Chemistry step ${i + 1}: measure matter accurately using SI units and mole ratios.`
              : `Maths step ${i - 2}: group well-defined elements cleanly inside sets and Venn diagrams.`,
            exampleNote: "",
            citations: [
              i < 3
                ? { sourceName: chem.source.displayName, pages: [chemPage] }
                : { sourceName: maths.source.displayName, pages: [mathsPage] },
            ],
          })),
        });
      },
    });
    expect(podPrompt).not.toContain("TOP_SECRET_DECOY_TOKEN");
    expect(pod.artifact.segments.length).toBe(6);

    // Scanned PDF detection (< 40 chars/page)
    const scanned = detectScannedPdf([
      { pageNumber: 1, text: "pg 1" },
      { pageNumber: 2, text: "tiny scan" },
      { pageNumber: 3, text: "" },
    ]);
    expect(scanned.isScannedLowText).toBe(true);
  }, 30_000);
});
