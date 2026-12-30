import type { z } from "zod";
import { AIProviderError } from "@/lib/ai/errors";
import {
  providerHealthTracker,
  resolveSmartRouterCandidates,
  type RoutedCandidate,
} from "@/lib/ai/provider-registry";
import { parseJSONObject } from "@/lib/ai/scholar-groq";

export class NotebookAiReliabilityError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 502,
    public readonly details?: string[],
  ) {
    super(message);
  }
}

export interface ReliableMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ReliableGenerationParams<T> {
  schema: z.ZodType<T>;
  messages: ReliableMessage[];
  signal: AbortSignal;
  semanticValidate?: (data: T) => { valid: boolean; invalidReasons: string[] };
  candidates?: RoutedCandidate[];
  invokeModel: (
    candidate: RoutedCandidate,
    messages: ReliableMessage[],
    signal: AbortSignal,
  ) => Promise<string>;
  baseBackoffMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface ReliableGenerationResult<T> {
  data: T;
  provider: string;
  model: string;
  repairAttempted: boolean;
  attemptsUsed: number;
  fallbackUsed: boolean;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new NotebookAiReliabilityError("AI_TIMEOUT", "The request was cancelled or timed out.", 504));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new NotebookAiReliabilityError("AI_TIMEOUT", "The request was cancelled or timed out.", 504));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function statusFromError(err: unknown): number {
  if (err instanceof AIProviderError) return err.status;
  if (err && typeof err === "object" && "status" in err) {
    return Number((err as { status?: unknown }).status) || 0;
  }
  return 0;
}

function retryAfterFromError(err: unknown): number | undefined {
  if (err instanceof AIProviderError && err.retryAfterSeconds) return err.retryAfterSeconds;
  if (err && typeof err === "object" && "retryAfterSeconds" in err) {
    const val = Number((err as { retryAfterSeconds?: unknown }).retryAfterSeconds);
    return Number.isFinite(val) && val > 0 ? val : undefined;
  }
  return undefined;
}

function isRetryableProviderError(err: unknown): boolean {
  const status = statusFromError(err);
  if (
    status === 0 ||
    status === 404 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return true;
  }
  return (
    err instanceof AIProviderError &&
    [
      "AI_OUTPUT_TRUNCATED",
      "GROQ_INVALID_JSON",
      "GROQ_EMPTY_RESPONSE",
      "GROQ_INVALID_REQUEST",
      "GROQ_MODEL_UNAVAILABLE",
      "GEMINI_INVALID_REQUEST",
      "GEMINI_MODEL_UNAVAILABLE",
      "GEMINI_EMPTY_RESPONSE",
      "NVIDIA_INVALID_REQUEST",
      "NVIDIA_MODEL_UNAVAILABLE",
      "NVIDIA_EMPTY_RESPONSE",
      "PROVIDER_CANDIDATE_TIMEOUT",
      "AI_STREAM_INCOMPLETE",
    ].includes(err.code)
  );
}

function candidateHealthKey(c: RoutedCandidate): string {
  return `${c.provider}:${c.model}`;
}

/**
 * Multi-model & multi-provider fallback chain dedicated to server-side Notebook Studio generation.
 *
 * Uses **independent per-model quota keys** (`provider:model`) so a 429 on one Groq model
 * immediately rotates across sibling Groq models → Gemini direct JSON → NVIDIA NIM →
 * Cloudflare / OpenRouter / Local without ever poisoning healthy models.
 */
export function resolveNotebookFallbackCandidates(
  env: NodeJS.ProcessEnv = process.env,
): RoutedCandidate[] {
  const ordered: RoutedCandidate[] = [];
  const pushUnique = (provider: RoutedCandidate["provider"], model: string, endpoint?: string) => {
    const cleanModel = model.trim();
    if (!cleanModel) return;
    if (!ordered.some((c) => c.provider === provider && c.model === cleanModel)) {
      ordered.push({ provider, model: cleanModel, endpoint });
    }
  };

  // 1. Groq multi-model pool (each model carries its own independent Groq TPM quota)
  if (env.GROQ_API_KEY?.trim() && env.LAM_PROVIDER_GROQ_ENABLED?.toLowerCase() !== "false") {
    pushUnique("groq", "openai/gpt-oss-120b");
    pushUnique("groq", "openai/gpt-oss-20b");
    pushUnique("groq", "qwen/qwen3.8-27b");
    const envModel = env.GROQ_MODEL?.trim();
    if (envModel && envModel !== "llama-3.3-70b-versatile") pushUnique("groq", envModel);
    const envFallback = env.GROQ_FALLBACK_MODEL?.trim();
    if (envFallback && envFallback !== "llama-3.3-70b-versatile") pushUnique("groq", envFallback);
    const envReason = env.GROQ_REASONING_MODEL?.trim();
    if (envReason && envReason !== "llama-3.3-70b-versatile") pushUnique("groq", envReason);
  }

  const hasNvidia =
    Boolean((env.NVIDIA_TEXT_API_KEY ?? env.NVIDIA_API_KEY)?.trim()) &&
    env.LAM_PROVIDER_NVIDIA_ENABLED?.toLowerCase() !== "false";
  const nvBase = (env.NVIDIA_TEXT_BASE_URL?.trim() || "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");
  const nvEndpoint = /\/chat\/completions$/i.test(nvBase) ? nvBase : `${nvBase}/chat/completions`;

  // 2. Fast verified NVIDIA NIM model (responds in ~2-4s on staging)
  if (hasNvidia) {
    pushUnique("nvidia", "meta/llama-3.3-70b-instruct", nvEndpoint);
  }

  // 3. Gemini direct JSON fallback
  if (env.GEMINI_API_KEY?.trim() && env.LAM_PROVIDER_GEMINI_ENABLED?.toLowerCase() !== "false") {
    const envGemini = env.GEMINI_TEXT_MODEL?.trim();
    if (envGemini) {
      pushUnique("gemini", envGemini);
    }
    pushUnique("gemini", "gemini-3.6-flash");
  }

  // 4. Secondary NVIDIA NIM models
  if (hasNvidia) {
    pushUnique("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", nvEndpoint);
    const nvText = env.NVIDIA_TEXT_MODEL?.trim();
    if (nvText) pushUnique("nvidia", nvText, nvEndpoint);
    const nvDefault = env.NVIDIA_MODEL?.trim();
    if (nvDefault) pushUnique("nvidia", nvDefault, nvEndpoint);
  }

  // 4. Optional additional providers if configured
  if (env.CLOUDFLARE_ACCOUNT_ID?.trim() && env.CLOUDFLARE_API_TOKEN?.trim()) {
    const cfModel = env.CLOUDFLARE_AI_MODEL?.trim() || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    pushUnique(
      "cloudflare",
      cfModel,
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID.trim()}/ai/v1/chat/completions`,
    );
  }
  if (env.OPENROUTER_API_KEY?.trim()) {
    pushUnique(
      "openrouter",
      env.OPENROUTER_MODEL?.trim() || "meta-llama/llama-3.3-70b-instruct:free",
      "https://openrouter.ai/api/v1/chat/completions",
    );
  }
  if (env.LAM_LOCAL_BASE_URL?.trim()) {
    pushUnique(
      "local",
      env.LAM_LOCAL_MODEL?.trim() || "qwen2.5:7b",
      `${env.LAM_LOCAL_BASE_URL.trim().replace(/\/$/, "")}/v1/chat/completions`,
    );
  }

  if (ordered.length === 0) return resolveSmartRouterCandidates({ effectiveMode: "think", platformPremium: false, env });

  // Filter out cooling-down per-model keys; if all are cooling down, try earliest-expiring first.
  const healthy = ordered.filter((c) => !providerHealthTracker.isCoolingDown(candidateHealthKey(c)));
  if (healthy.length > 0) return healthy;
  return [...ordered].sort(
    (a, b) =>
      providerHealthTracker.cooldownUntil(candidateHealthKey(a)) -
      providerHealthTracker.cooldownUntil(candidateHealthKey(b)),
  );
}

async function invokeWithFallback(params: {
  candidates: RoutedCandidate[];
  messages: ReliableMessage[];
  signal: AbortSignal;
  invokeModel: ReliableGenerationParams<unknown>["invokeModel"];
  baseBackoffMs: number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  random: () => number;
}): Promise<{ text: string; candidate: RoutedCandidate; attemptsUsed: number; fallbackUsed: boolean }> {
  let attemptsUsed = 0;
  let lastError: unknown;

  for (let i = 0; i < params.candidates.length; i++) {
    const candidate = params.candidates[i];
    const healthKey = candidateHealthKey(candidate);
    params.signal.throwIfAborted();
    attemptsUsed++;
    try {
      const text = await params.invokeModel(candidate, params.messages, params.signal);
      providerHealthTracker.recordSuccess(healthKey);
      return { text, candidate, attemptsUsed, fallbackUsed: i > 0 };
    } catch (err) {
      lastError = err;
      const status = statusFromError(err);
      const retryAfterSec = retryAfterFromError(err);
      if (params.signal.aborted) {
        throw new NotebookAiReliabilityError("AI_TIMEOUT", "The AI request timed out or was cancelled.", 504);
      }
      if (!isRetryableProviderError(err)) {
        throw err;
      }
      const errCode = err instanceof AIProviderError ? err.code : undefined;
      console.warn("[Notebooks AI fallback]", {
        provider: candidate.provider,
        model: candidate.model,
        status,
        code: errCode,
        attempt: i + 1,
        of: params.candidates.length,
      });
      const isModelUnavailable =
        status === 404 || (typeof errCode === "string" && errCode.endsWith("_MODEL_UNAVAILABLE"));
      providerHealthTracker.recordFailure(healthKey, {
        status: isModelUnavailable ? 429 : status,
        retryAfterSec: isModelUnavailable ? 600 : retryAfterSec,
        code: `HTTP_${status}`,
      });
      // Fast switch when rotating to a DIFFERENT model/provider; short bounded jitter backoff.
      if (i < params.candidates.length - 1) {
        const next = params.candidates[i + 1];
        const sameTarget = next.provider === candidate.provider && next.model === candidate.model;
        if (sameTarget) {
          const expDelay = Math.min(4_000, params.baseBackoffMs * Math.pow(2, i));
          const jitter = Math.floor(params.random() * Math.max(10, Math.floor(expDelay * 0.25)));
          const hintedDelay = retryAfterSec ? Math.min(4_000, retryAfterSec * 1000) : 0;
          await params.sleep(Math.max(expDelay + jitter, hintedDelay), params.signal);
        } else {
          const quickDelay = Math.min(1_500, params.baseBackoffMs);
          const jitter = Math.floor(params.random() * Math.max(10, Math.floor(quickDelay * 0.2)));
          await params.sleep(Math.min(1_500, quickDelay + jitter), params.signal);
        }
      }
    }
  }

  const lastStatus = statusFromError(lastError);
  const lastRetryAfter = retryAfterFromError(lastError);
  throw new NotebookAiReliabilityError(
    lastStatus === 429 ? "RATE_LIMITED" : "PROVIDERS_UNAVAILABLE",
    lastStatus === 429
      ? `All configured AI providers are temporarily rate-limited${lastRetryAfter ? ` (retry in ${lastRetryAfter}s)` : ""}. Please retry shortly.`
      : "AI providers are temporarily unavailable. Your sources are safely saved — please retry.",
    lastStatus === 429 ? 429 : 503,
  );
}

function parseAndValidate<T>(
  rawText: string,
  schema: z.ZodType<T>,
  semanticValidate?: (data: T) => { valid: boolean; invalidReasons: string[] },
): { ok: true; data: T } | { ok: false; reasons: string[] } {
  let parsedJson: unknown;
  try {
    parsedJson = parseJSONObject(rawText);
  } catch {
    return { ok: false, reasons: ["Output was not valid JSON."] };
  }

  const zodResult = schema.safeParse(parsedJson);
  if (!zodResult.success) {
    const reasons = zodResult.error.issues.map(
      (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
    );
    return { ok: false, reasons };
  }

  if (semanticValidate) {
    const semantic = semanticValidate(zodResult.data);
    if (!semantic.valid) {
      return { ok: false, reasons: semantic.invalidReasons };
    }
  }

  return { ok: true, data: zodResult.data };
}

/**
 * Reliable structured AI generation pipeline:
 * 1. Rotates across healthy fallback providers with exponential backoff + jitter on 429/503.
 * 2. Validates every response with Zod + optional semantic citation check.
 * 3. Runs EXACTLY ONE automatic JSON repair retry on malformed JSON or schema/citation failure.
 * 4. Fails cleanly with a clear student-facing error if the repair retry also fails.
 */
export async function runReliableStructuredGeneration<T>(
  params: ReliableGenerationParams<T>,
): Promise<ReliableGenerationResult<T>> {
  const candidates =
    params.candidates && params.candidates.length > 0
      ? params.candidates
      : resolveNotebookFallbackCandidates();

  if (candidates.length === 0) {
    throw new NotebookAiReliabilityError(
      "NO_AI_PROVIDER",
      "No AI provider is currently configured for Notebook generation.",
      503,
    );
  }

  const baseBackoffMs = params.baseBackoffMs ?? 250;
  const sleep = params.sleep ?? defaultSleep;
  const random = params.random ?? Math.random;

  const firstCall = await invokeWithFallback({
    candidates,
    messages: params.messages,
    signal: params.signal,
    invokeModel: params.invokeModel,
    baseBackoffMs,
    sleep,
    random,
  });

  const firstCheck = parseAndValidate(firstCall.text, params.schema, params.semanticValidate);
  if (firstCheck.ok) {
    return {
      data: firstCheck.data,
      provider: firstCall.candidate.provider,
      model: firstCall.candidate.model,
      repairAttempted: false,
      attemptsUsed: firstCall.attemptsUsed,
      fallbackUsed: firstCall.fallbackUsed,
    };
  }

  // Exactly ONE JSON repair retry including the exact validation failures (bounded for 8k TPM safety).
  const repairMessages: ReliableMessage[] = [
    ...params.messages,
    { role: "assistant", content: firstCall.text.slice(0, 3_500) },
    {
      role: "user",
      content: [
        "Your previous response failed strict JSON/citation validation:",
        ...firstCheck.reasons.slice(0, 8).map((r) => `- ${r}`),
        "Return ONLY a single corrected valid JSON object matching the required schema and citing ONLY real pages from the provided study material.",
      ].join("\n"),
    },
  ];

  const failedKey = candidateHealthKey(firstCall.candidate);
  const repairCandidates =
    candidates.length > 1
      ? [
          ...candidates.filter((c) => candidateHealthKey(c) !== failedKey),
          firstCall.candidate,
        ]
      : candidates;

  const secondCall = await invokeWithFallback({
    candidates: repairCandidates,
    messages: repairMessages,
    signal: params.signal,
    invokeModel: params.invokeModel,
    baseBackoffMs,
    sleep,
    random,
  });

  const secondCheck = parseAndValidate(secondCall.text, params.schema, params.semanticValidate);
  if (secondCheck.ok) {
    return {
      data: secondCheck.data,
      provider: secondCall.candidate.provider,
      model: secondCall.candidate.model,
      repairAttempted: true,
      attemptsUsed: firstCall.attemptsUsed + secondCall.attemptsUsed,
      fallbackUsed: firstCall.fallbackUsed || secondCall.fallbackUsed,
    };
  }

  throw new NotebookAiReliabilityError(
    "AI_SCHEMA_INVALID",
    "The AI returned invalid structured output even after one automatic repair retry. Please retry or narrow your selected sources.",
    502,
    secondCheck.reasons,
  );
}
