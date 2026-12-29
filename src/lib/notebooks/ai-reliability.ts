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
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  return err instanceof AIProviderError && err.code === "AI_OUTPUT_TRUNCATED";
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
    params.signal.throwIfAborted();
    attemptsUsed++;
    try {
      const text = await params.invokeModel(candidate, params.messages, params.signal);
      providerHealthTracker.recordSuccess(candidate.provider);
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
      providerHealthTracker.recordFailure(candidate.provider, {
        status,
        retryAfterSec,
        code: `HTTP_${status}`,
      });
      // Backoff with jitter before switching to the next fallback candidate.
      if (i < params.candidates.length - 1) {
        const expDelay = Math.min(4_000, params.baseBackoffMs * Math.pow(2, i));
        const jitter = Math.floor(params.random() * Math.max(10, Math.floor(expDelay * 0.25)));
        const hintedDelay = retryAfterSec ? Math.min(4_000, retryAfterSec * 1000) : 0;
        await params.sleep(Math.max(expDelay + jitter, hintedDelay), params.signal);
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
      : resolveSmartRouterCandidates({
          effectiveMode: "think",
          platformPremium: false,
        });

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

  const secondCall = await invokeWithFallback({
    candidates,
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
