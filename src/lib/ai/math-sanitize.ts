/**
 * Shared math & JSON-escape sanitizer for AI responses (`Phase 5.3 / Section 22`).
 *
 * Prevents LLM single-backslash LaTeX commands inside JSON strings (e.g. `"\times"`, `"\frac"`,
 * `"\beta"`, `"\right"`, `"\nabla"`, `"\mathrm"`) from being decoded into ASCII control chars
 * (`\t`, `\f`, `\b`, `\r`) or losing their leading backslash.
 */

const T_STEMS = /^(?:imes(?![a-zA-Z])|ext(?:bf|rm|it)?\{|heta(?![a-zA-Z])|au(?![a-zA-Z])|o(?![a-zA-Z])|riangle(?![a-zA-Z])|frac\{|anh?(?![a-zA-Z])|ilde\{)/;
const F_STEMS = /^(?:rac\{|orall(?![a-zA-Z]))/;
const B_STEMS = /^(?:eta(?![a-zA-Z])|ar\{|egin\{|inom\{|ecause(?![a-zA-Z]))/;
const R_STEMS = /^(?:ight(?:arrow|leftharpoons)?(?![a-zA-Z])|ho(?![a-zA-Z])|angle(?![a-zA-Z]))/;
const N_STEMS = /^(?:abla(?![a-zA-Z])|eq(?![a-zA-Z]))/;

const KNOWN_SINGLE_BACKSLASH_LATEX =
  /^(?:frac|dfrac|tfrac|sqrt|times|cdot|div|pm|mp|approx|equiv|leq|geq|neq|le|ge|ne|ll|gg|propto|infty|nabla|partial|triangle|angle|circ|degree|mathrm|text|textrm|mathbf|textbf|operatorname|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Sigma|Phi|Psi|Omega|vec|overrightarrow|hat|bar|overline|dot|ddot|sum|prod|int|oint|lim|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|log|ln|exp|left|right|begin|end|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftarrow|Leftrightarrow|implies|iff|therefore|because|ce|quad|qquad)(?![a-zA-Z])/;

/**
 * Repairs unescaped single backslashes inside JSON string literals before calling `JSON.parse`.
 * Preserves valid JSON escapes (`\"`, `\\`, `\/`, `\uXXXX`, ordinary `\n`, and `\t` not starting LaTeX).
 */
export function repairRawJsonLatexEscapes(rawJsonText: string): string {
  let out = "";
  let inString = false;
  let i = 0;

  while (i < rawJsonText.length) {
    const ch = rawJsonText[i];

    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      i++;
      continue;
    }

    if (ch === '"') {
      out += ch;
      inString = false;
      i++;
      continue;
    }

    if (ch === "\\") {
      const next = rawJsonText[i + 1];
      if (next === undefined) {
        out += "\\\\";
        i++;
        continue;
      }

      // Already escaped `\\`, `\"`, `\/`
      if (next === "\\" || next === '"' || next === "/") {
        out += ch + next;
        i += 2;
        continue;
      }

      // Unicode escape `\uXXXX`
      if (next === "u" && /^[0-9a-fA-F]{4}/.test(rawJsonText.slice(i + 2, i + 6))) {
        out += rawJsonText.slice(i, i + 6);
        i += 6;
        continue;
      }

      const rest = rawJsonText.slice(i + 1);
      // JSON control escapes `\n`, `\r`, `\t`, `\b`, `\f`: only keep un-doubled if NOT a LaTeX stem!
      if (
        (next === "t" && T_STEMS.test(rest.slice(1))) ||
        (next === "f" && F_STEMS.test(rest.slice(1))) ||
        (next === "b" && B_STEMS.test(rest.slice(1))) ||
        (next === "r" && R_STEMS.test(rest.slice(1))) ||
        (next === "n" && N_STEMS.test(rest.slice(1)))
      ) {
        out += "\\\\" + next;
        i += 2;
        continue;
      }

      if (next === "n" || next === "r" || next === "t" || next === "b" || next === "f") {
        out += ch + next;
        i += 2;
        continue;
      }

      // Any invalid JSON escape like `\m` in `\mathrm`, `\c` in `\cdot`, `\s` in `\sqrt`, `\(` `\)` `\[` `\]`
      if (KNOWN_SINGLE_BACKSLASH_LATEX.test(rest) || next === "(" || next === ")" || next === "[" || next === "]" || next === "{" || next === "}" || next === "%" || next === " ") {
        out += "\\\\" + next;
        i += 2;
        continue;
      }

      // Other invalid JSON escape inside string -> escape backslash cleanly
      out += "\\\\" + next;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Repairs already-decoded strings containing control-char LaTeX corruption or lost backslashes.
 */
export function sanitizeMathString(input: string): string {
  if (!input) return input;
  let s = input;

  // Recover ASCII control characters produced by JSON decoding single-backslash LaTeX
  s = s.replace(/\t(imes|ext|heta|au|riangle|frac|anh)/g, "\\t$1");
  s = s.replace(/\f(rac|orall)/g, "\\f$1");
  s = s.replace(/\x08(eta|ar|egin|inom|ecause)/g, "\\b$1");
  s = s.replace(/\r(ight|ho|angle)/g, "\\r$1");
  s = s.replace(/\n(abla|eq)(?![a-zA-Z])/g, "\\n$1");

  // Recover lost backslashes on unambiguous LaTeX fragments
  s = s.replace(/(^|[^\\a-zA-Z])imes(?=\s*10\b|\s*\\|\s*\d)/g, "$1\\times");
  s = s.replace(/(^|[^\\a-zA-Z])mathrm\{/g, "$1\\mathrm{");
  s = s.replace(/(^|[^\\a-zA-Z])text\{/g, "$1\\text{");
  s = s.replace(/(^|[^\\a-zA-Z])tfrac\{/g, "$1\\tfrac{");
  s = s.replace(/(^|[^\\a-zA-Z])dfrac\{/g, "$1\\dfrac{");
  s = s.replace(/(^|[^\\a-zA-Z])frac\{([^}]+)\}\{/g, "$1\\frac{$2}{");
  s = s.replace(/(^|[^\\a-zA-Z])rac\{/g, "$1\\frac{");
  s = s.replace(/(^|[^\\a-zA-Z])sqrt\{/g, "$1\\sqrt{");
  s = s.replace(/(^|[^\\a-zA-Z])cdot(?=\s|$|[a-zA-Z0-9\\])/g, "$1\\cdot");
  s = s.replace(/(^|[^\\a-zA-Z])rightarrow/g, "$1\\rightarrow");
  s = s.replace(/(^|[^\\a-zA-Z])ightarrow\b/g, "$1\\rightarrow");

  // Normalize dropped backslash in `^{circ}` or `^\circ` or `\^\{circ\}` -> `^{\circ}`
  s = s.replace(/\^\{?\s*circ\s*\}?/gi, "^{\\circ}");
  s = s.replace(/\^\\circ\b/g, "^{\\circ}");

  return s;
}

export function sanitizeStructuredMath<T>(value: T): T {
  if (typeof value === "string") {
    return sanitizeMathString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeStructuredMath(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeStructuredMath(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Returns true if unrecoverable or visibly corrupted mathematical syntax remains.
 */
export function hasCorruptedMathNotation(text: string): boolean {
  if (!text) return false;
  if (/[\x08\x0C]/.test(text)) return true;
  if (/(^|[^\\a-zA-Z])(imes\s*10|rac\{|ightarrow)/i.test(text)) return true;
  if (/(^|[^\\a-zA-Z])mathrm\s*\{/i.test(text)) return true;
  if (/\^\{\s*circ\s*\}/.test(text)) return true;
  if (/\^\s*\^\s*/.test(text)) return true;
  return false;
}

export function structuredContainsCorruptedMath(value: unknown): boolean {
  if (typeof value === "string") return hasCorruptedMathNotation(value);
  if (Array.isArray(value)) return value.some((item) => structuredContainsCorruptedMath(item));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) => structuredContainsCorruptedMath(v));
  }
  return false;
}
