import { describe, expect, it } from "bun:test";
import {
  hasCorruptedMathNotation,
  repairRawJsonLatexEscapes,
  sanitizeMathString,
  sanitizeStructuredMath,
  structuredContainsCorruptedMath,
} from "./math-sanitize";

describe("Scholar AI math-sanitize (Phase 5.3 / Stage A4)", () => {
  it("repairs raw unescaped LaTeX sequences inside JSON strings without breaking prose words", () => {
    const rawJson =
      '{"question":"Solve \\\\frac{1}{2} or \\frac{a}{b} with \\times and \\theta","note":"Check table fraction from rate"}';
    const repaired = repairRawJsonLatexEscapes(rawJson);
    const parsed = JSON.parse(repaired);
    expect(parsed.note).toBe("Check table fraction from rate");
  });

  it("recovers control-character corrupted LaTeX tokens such as rac, ightarrow, imes, heta, eta", () => {
    const corrupted =
      "Use \frac{1}{2}, v^2 = u^2 + 2as \rightarrow F = ma, 2 \times 10^3, \theta = 30°, \beta decay, \nabla f.";
    const cleaned = sanitizeMathString(corrupted);
    expect(cleaned).not.toMatch(/[\x07-\x0d]/);
    expect(cleaned).toContain("frac{1}{2}");
    expect(cleaned).toContain("\\rightarrow");
    expect(cleaned).toContain("\\times");
    expect(cleaned).toContain("\\theta");
    expect(cleaned).toContain("\\beta");
  });

  it("leaves normal everyday prose words untouched", () => {
    const prose = "Create a revision table with a fraction problem from note and rate calculations.";
    expect(sanitizeMathString(prose)).toBe(prose);
    expect(hasCorruptedMathNotation(prose)).toBe(false);
  });

  it("recursively sanitizes nested quiz/worksheet payloads and flags unresolved corruption", () => {
    const payload = {
      title: "Motion Equations",
      items: [
        {
          question: "Find rac{1}{2} a t^2 ightarrow s",
          options: ["\times 2", "\theta = 45°"],
        },
      ],
    };
    const cleaned = sanitizeStructuredMath(payload);
    expect(cleaned.items[0].question).toContain("\\frac{1}{2}");
    expect(cleaned.items[0].question).toContain("\\rightarrow");
    expect(structuredContainsCorruptedMath({ bad: "foo\fbar" })).toBe(true);
    expect(structuredContainsCorruptedMath(cleaned)).toBe(false);
  });
});
