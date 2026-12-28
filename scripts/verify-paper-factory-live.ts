/**
 * One-shot Milestone 3 live verification script (NO database writes, NO secret logging).
 * Extracts real pages via pdfjs-dist from NCERT Class 10 Science PDFs and generates:
 *   1. Real 20-mark Quick Chapter Test from 1 PDF (Light – Reflection and Refraction)
 *   2. Real 40-mark Unit Exam from 2 PDFs (Light + Electricity)
 * Writes full outputs to the conversation scratch artifact path for owner inspection.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

// Allow running server-only pipeline helpers cleanly under standalone Bun CLI
Bun.plugin({
  name: "noop-server-only",
  setup(build) {
    build.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "noop-so" }));
    build.onLoad({ filter: /.*/, namespace: "noop-so" }, () => ({ contents: "export {};", loader: "js" }));
  },
});

const { chunkPagesByHeading, detectScannedPdf } = await import("../src/lib/notebooks/chunking");
const { buildPaperBlueprint } = await import("../src/lib/notebooks/paper-contracts");
const {
  buildDraftBatches,
  runStage1ReadSources,
  runStage2AllocateBlueprint,
  runStage3DraftSectionBatch,
  runStage4WriteMarkingSchemesBatch,
  runStage5VerifyAndRegenerate,
} = await import("../src/lib/notebooks/paper-pipeline");
import type { PaperModelInvoker } from "../src/lib/notebooks/paper-pipeline";
import type { DraftedQuestionStem, PaperQuestion } from "../src/lib/notebooks/paper-contracts";
import type { RoutedCandidate } from "../src/lib/ai/provider-registry";

function loadEnvLocal(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const envLocal = loadEnvLocal(join(import.meta.dir, "..", ".env.local"));
const GROQ_KEY = envLocal.GROQ_API_KEY || process.env.GROQ_API_KEY || "";
const GROQ_FAST = envLocal.GROQ_MODEL || "openai/gpt-oss-20b";
const GROQ_THINK = envLocal.GROQ_REASONING_MODEL || "openai/gpt-oss-120b";

if (!GROQ_KEY) {
  console.error("GROQ_API_KEY missing in .env.local");
  process.exit(1);
}

const CANDIDATES: RoutedCandidate[] = [...new Map(
  [
    { provider: "groq" as const, model: GROQ_THINK },
    { provider: "groq" as const, model: "openai/gpt-oss-20b" },
    { provider: "groq" as const, model: GROQ_FAST },
  ].map((c) => [`${c.provider}:${c.model}`, c]),
).values()];

const invokeLiveGroq: PaperModelInvoker = async (candidate, messages, signal) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${GROQ_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: candidate.model,
        messages,
        temperature: 0.25,
        max_tokens: 2_800,
      }),
    });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "12");
      if (attempt === 0) {
        const waitMs = Math.min(52_000, Math.max(2_000, retryAfter * 1000));
        // If another candidate exists and wait is long, try rotating immediately when model is primary
        if (waitMs > 15_000 && candidate.model === CANDIDATES[0].model && CANDIDATES.length > 1) {
          console.log(`  [Rotate] Groq 429 on ${candidate.model} (retry-after=${retryAfter}s) -> trying ${CANDIDATES[1].model}...`);
          throw Object.assign(new Error(`Groq HTTP 429 (${candidate.model})`), { status: 429, retryAfterSeconds: 1 });
        }
        console.log(`  [TPM pause] Groq 429 on ${candidate.model}, waiting ${Math.round(waitMs / 1000)}s...`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      console.log(`  [Rotate] Groq 429 on ${candidate.model} (retry-after=${retryAfter}s) -> rotating...`);
      throw Object.assign(new Error(`Groq HTTP 429 (${candidate.model})`), { status: 429, retryAfterSeconds: 1 });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw Object.assign(new Error(`Groq HTTP ${res.status}: ${text.slice(0, 220)}`), { status: res.status });
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content ?? "";
    if (!content.trim()) {
      throw Object.assign(new Error("Groq returned empty content"), { status: 502 });
    }
    return content;
  }
  throw Object.assign(new Error("Groq TPM retries exhausted"), { status: 429, retryAfterSeconds: 2 });
};

async function extractRealPdf(filePath: string, sourceId: string, displayName: string) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const bytes = new Uint8Array(readFileSync(filePath));
  const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: true, disableFontFace: true });
  const doc = await loadingTask.promise;
  const pages: Array<{ pageNumber: number; text: string }> = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const lines: string[] = [];
    let current = "";
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const s = String(item.str);
      current += (current && !current.endsWith(" ") && !s.startsWith(" ") ? " " : "") + s;
      if ("hasEOL" in item && item.hasEOL) {
        if (current.trim()) lines.push(current.trim());
        current = "";
      }
    }
    if (current.trim()) lines.push(current.trim());
    pages.push({ pageNumber: p, text: lines.join("\n") });
  }
  await loadingTask.destroy();

  const scan = detectScannedPdf(pages);
  const chunks = chunkPagesByHeading(pages, { targetTokens: 420, maxTokens: 650 }).map((c) => ({
    id: `${sourceId}-c${c.chunkIndex}`,
    sourceId,
    notebookId: "nb-live-verify",
    ...c,
  }));
  const source = {
    id: sourceId,
    notebookId: "nb-live-verify",
    userId: "verify-owner",
    displayName,
    extractionStatus: scan.isScannedLowText ? "SCANNED_LOW_TEXT" : "READY",
    extractedCharCount: scan.extractedCharCount,
  };
  return { source, chunks, scan };
}

async function withTpmRetry<T>(label: string, fn: () => Promise<T>, maxTries = 6): Promise<T> {
  for (let i = 0; i < maxTries; i++) {
    try {
      return await fn();
    } catch (err: unknown) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
      const status = err && typeof err === "object" && "status" in err ? Number((err as { status?: unknown }).status) : 0;
      if ((code === "RATE_LIMITED" || code === "PROVIDERS_UNAVAILABLE" || status === 429 || status === 502 || status === 503 || status === 504) && i < maxTries - 1) {
        const waitMs = 18_000;
        console.log(`  [Stage retry ${i + 1}] ${label} hit 429 — waiting ${waitMs / 1000}s for TPM refill...`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Exhausted retries for ${label}`);
}

async function runPaperEndToEnd(label: string, presetId: "QUICK_20" | "UNIT_40", pdfs: Array<{ path: string; id: string; name: string }>) {
  console.log(`\n========== ${label} ==========`);
  const loaded = await Promise.all(pdfs.map((p) => extractRealPdf(p.path, p.id, p.name)));
  for (const l of loaded) {
    console.log(`Extracted ${l.source.displayName}: ${l.scan.pageCount} pages, ${l.scan.extractedCharCount} chars (${l.scan.charsPerPage}/p), ${l.chunks.length} chunks`);
  }
  const allSources = loaded.map((l) => l.source);
  const allChunks = loaded.flatMap((l) => l.chunks);
  const blueprint = buildPaperBlueprint({ presetId, difficulty: "STANDARD" });
  const signal = AbortSignal.timeout(900_000);

  const bundle = runStage1ReadSources({
    userId: "verify-owner",
    notebookId: "nb-live-verify",
    allSources,
    allChunks,
    selectedSourceIds: allSources.map((s) => s.id),
  });
  console.log(`Stage 1 complete: ${bundle.selectedSources.length} sources ready.`);

  const allocations = await withTpmRetry("Stage 2", () =>
    runStage2AllocateBlueprint({
      blueprint,
      selectedSources: bundle.selectedSources,
      allChunks,
      signal,
      invokeModel: invokeLiveGroq,
      candidates: CANDIDATES,
    }),
  );
  console.log(`Stage 2 complete: ${allocations.length} slots allocated across ${new Set(allocations.map((a) => a.sourceName)).size} PDF(s).`);

  const draftBatches = buildDraftBatches(blueprint, allocations);
  const drafts: DraftedQuestionStem[] = [];
  for (const batch of draftBatches) {
    console.log(`Stage 3 drafting ${batch.sectionTitle} (${batch.slots.length} Qs)...`);
    const part = await withTpmRetry(`Stage 3 ${batch.key}`, () =>
      runStage3DraftSectionBatch({
        blueprint,
        batch,
        selectedSources: bundle.selectedSources,
        allChunks,
        existingStems: drafts.map((d) => d.questionText),
        signal,
        invokeModel: invokeLiveGroq,
        candidates: CANDIDATES,
      }),
    );
    drafts.push(...part);
    await new Promise((r) => setTimeout(r, 3_000));
  }
  drafts.sort((a, b) => a.questionNumber - b.questionNumber);

  const completed: PaperQuestion[] = [];
  for (let i = 0; i < drafts.length; i += 3) {
    const slice = drafts.slice(i, i + 3);
    console.log(`Stage 4 writing marking schemes ${i + 1}-${i + slice.length}/${drafts.length}...`);
    const part = await withTpmRetry(`Stage 4 ${i + 1}-${i + slice.length}`, () =>
      runStage4WriteMarkingSchemesBatch({
        draftBatch: slice,
        selectedSources: bundle.selectedSources,
        allChunks,
        signal,
        invokeModel: invokeLiveGroq,
        candidates: CANDIDATES,
      }),
    );
    completed.push(...part);
    await new Promise((r) => setTimeout(r, 3_000));
  }

  console.log("Stage 5 running independent verification & targeted regeneration...");
  const verified = await withTpmRetry("Stage 5", () =>
    runStage5VerifyAndRegenerate({
      blueprint,
      questions: completed,
      selectedSources: bundle.selectedSources,
      allChunks,
      signal,
      invokeModel: invokeLiveGroq,
      candidates: CANDIDATES,
      onProgress: (msg) => console.log(`  [Stage 5] ${msg}`),
    }),
  );

  const sumMarks = verified.questions.reduce((s, q) => s + q.marks, 0);
  console.log(`DONE: ${verified.title} | Marks=${sumMarks}/${verified.totalMarks} | Qs=${verified.questions.length} | Verified=${verified.verificationSummary.passed} | Regen=[${verified.verificationSummary.regeneratedQuestionNumbers.join(",")}] | NumericalsReSolved=${verified.verificationSummary.numericalsReSolved}`);
  return verified;
}

const LIGHT_PDF = "C:\\Users\\Lenovo\\Desktop\\Scroll Project\\NCERT Resources\\Class 10\\Science\\Science\\09 - Light – Reflection and Refraction.pdf";
const ELEC_PDF = "C:\\Users\\Lenovo\\Desktop\\Scroll Project\\NCERT Resources\\Class 10\\Science\\Science\\11 - Electricity.pdf";
const OUT_PATH = "C:\\Users\\Lenovo\\.gemini\\antigravity\\brain\\6f0916a1-edbb-46e7-88b5-e8037536e27d\\scratch\\milestone3_live_papers.json";

let saved: { paper20?: unknown; paper40?: unknown } = {};
try {
  saved = JSON.parse(readFileSync(OUT_PATH, "utf8"));
} catch {
  saved = {};
}

mkdirSync(dirname(OUT_PATH), { recursive: true });

if (!saved.paper20) {
  const paper20 = await runPaperEndToEnd("20-MARK PAPER (1 PDF: Light)", "QUICK_20", [
    { path: LIGHT_PDF, id: "light", name: "09 - Light – Reflection and Refraction.pdf" },
  ]);
  saved.paper20 = paper20;
  writeFileSync(OUT_PATH, JSON.stringify(saved, null, 2), "utf8");
  console.log(`Saved paper20 checkpoint to: ${OUT_PATH}`);
} else {
  console.log("Loaded existing valid paper20 checkpoint.");
}

if (!saved.paper40) {
  const paper40 = await runPaperEndToEnd("40-MARK PAPER (2 PDFs: Light + Electricity)", "UNIT_40", [
    { path: LIGHT_PDF, id: "light", name: "09 - Light – Reflection and Refraction.pdf" },
    { path: ELEC_PDF, id: "elec", name: "11 - Electricity.pdf" },
  ]);
  saved.paper40 = paper40;
  writeFileSync(OUT_PATH, JSON.stringify(saved, null, 2), "utf8");
}

console.log(`\nSaved both real verified papers to: ${OUT_PATH}`);
