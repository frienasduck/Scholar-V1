import "server-only";
import { GoogleGenAI } from "@google/genai";
import { AIProviderError } from "@/lib/ai/errors";
import { retryAfterSeconds } from "@/lib/ai/retry-after";
import { generateScholarGroqText } from "@/lib/ai/scholar-groq";
import type { PaperModelInvoker } from "./paper-pipeline";

type InvokerOpts = {
  temperature?: number;
  maxTokens?: number;
};

function statusOf(error: unknown): number {
  if (error && typeof error === "object" && "status" in error) {
    return Number((error as { status?: unknown }).status) || 0;
  }
  return 0;
}

async function invokeGeminiDirect(params: {
  model: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature: number;
  maxTokens: number;
  signal: AbortSignal;
}): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AIProviderError("Gemini API key is not configured.", 503, "GEMINI_NOT_CONFIGURED");
  }
  const system = params.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents = params.messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  try {
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: params.model,
      contents,
      config: {
        ...(system ? { systemInstruction: system } : {}),
        temperature: params.temperature,
        maxOutputTokens: Math.min(16_384, Math.max(512, params.maxTokens)),
        responseMimeType: "application/json",
        ...(params.model.startsWith("gemini-2.5")
          ? { thinkingConfig: { thinkingBudget: 0 } }
          : {}),
        abortSignal: params.signal,
      },
    });
    const text = response.text?.trim() ?? "";
    const finish = response.candidates?.[0]?.finishReason
      ? String(response.candidates[0].finishReason)
      : undefined;
    if (finish === "MAX_TOKENS") {
      throw new AIProviderError("Gemini answer exceeded output limit.", 422, "AI_OUTPUT_TRUNCATED");
    }
    if (!text) {
      throw new AIProviderError("Gemini returned empty output.", 502, "GEMINI_EMPTY_RESPONSE");
    }
    return text;
  } catch (err) {
    if (err instanceof AIProviderError) throw err;
    if (params.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new AIProviderError("Gemini request timed out.", 504, "AI_TIMEOUT");
    }
    const status = statusOf(err);
    if (status === 429) throw new AIProviderError("Gemini is rate-limited.", 429, "GEMINI_RATE_LIMITED");
    if (status === 404) throw new AIProviderError(`Gemini model ${params.model} unavailable.`, 404, "GEMINI_MODEL_UNAVAILABLE");
    if (status === 401 || status === 403) throw new AIProviderError("Gemini auth failed.", 503, "GEMINI_AUTH_FAILED");
    if (status === 400 || status === 413 || status === 422) {
      throw new AIProviderError("Gemini rejected this request.", 422, "GEMINI_INVALID_REQUEST");
    }
    if (status === 503) throw new AIProviderError("Gemini temporarily overloaded.", 503, "GEMINI_OVERLOADED");
    throw new AIProviderError("Gemini request failed.", 502, "GEMINI_REQUEST_FAILED");
  }
}

async function invokeOpenAiCompatibleDirect(params: {
  provider: string;
  endpoint: string;
  apiKey: string;
  model: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature: number;
  maxTokens: number;
  signal: AbortSignal;
}): Promise<string> {
  const prefix = params.provider.toUpperCase();
  const buildBody = (withJsonFormat: boolean) =>
    JSON.stringify({
      model: params.model,
      messages: params.messages,
      temperature: params.temperature,
      max_tokens: Math.min(16_384, Math.max(512, params.maxTokens)),
      stream: false,
      ...(withJsonFormat ? { response_format: { type: "json_object" } } : {}),
      ...(params.provider === "nvidia" && params.model.startsWith("nvidia/nemotron-3-")
        ? { chat_template_kwargs: { enable_thinking: false } }
        : {}),
    });

  const execute = async (withJsonFormat: boolean) => {
    const response = await fetch(params.endpoint, {
      method: "POST",
      headers: {
        ...(params.apiKey ? { Authorization: `Bearer ${params.apiKey}` } : {}),
        "Content-Type": "application/json",
      },
      body: buildBody(withJsonFormat),
      signal: params.signal,
    });
    return response;
  };

  try {
    let response = await execute(true);
    // Some OpenAI-compatible models reject response_format json_object with 400 — retry once cleanly without it.
    if (response.status === 400) {
      response = await execute(false);
    }
    if (!response.ok) {
      const retrySec = retryAfterSeconds({ headers: response.headers });
      if (response.status === 429) {
        throw new AIProviderError(`${prefix} is rate-limited.`, 429, `${prefix}_RATE_LIMITED`, retrySec);
      }
      if (response.status === 404 || response.status === 410) {
        throw new AIProviderError(`${prefix} model ${params.model} unavailable.`, 404, `${prefix}_MODEL_UNAVAILABLE`);
      }
      if (response.status === 401 || response.status === 403) {
        throw new AIProviderError(`${prefix} auth failed.`, 503, `${prefix}_AUTH_FAILED`);
      }
      if (response.status === 400 || response.status === 413 || response.status === 422) {
        throw new AIProviderError(`${prefix} rejected this request.`, 422, `${prefix}_INVALID_REQUEST`);
      }
      if (response.status === 503) {
        throw new AIProviderError(`${prefix} temporarily overloaded.`, 503, `${prefix}_OVERLOADED`);
      }
      throw new AIProviderError(`${prefix} request failed (HTTP ${response.status}).`, 502, `${prefix}_REQUEST_FAILED`);
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
    };
    const choice = json.choices?.[0];
    const content = choice?.message?.content?.trim() ?? "";
    if (choice?.finish_reason === "length") {
      throw new AIProviderError(`${prefix} output exceeded limit.`, 422, "AI_OUTPUT_TRUNCATED");
    }
    if (!content) {
      throw new AIProviderError(`${prefix} returned empty output.`, 502, `${prefix}_EMPTY_RESPONSE`);
    }
    return content;
  } catch (err) {
    if (err instanceof AIProviderError) throw err;
    if (params.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new AIProviderError(`${prefix} request timed out.`, 504, "AI_TIMEOUT");
    }
    throw new AIProviderError(`${prefix} request failed.`, 502, `${prefix}_REQUEST_FAILED`);
  }
}

async function runWithCandidateTimeout<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  provider: string,
  run: (candidateSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const local = new AbortController();
  let timedOut = false;
  const onParentAbort = () => local.abort(parentSignal.reason);
  if (parentSignal.aborted) {
    local.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    local.abort(new Error("candidate_timeout"));
  }, timeoutMs);
  try {
    return await run(local.signal);
  } catch (err) {
    if (timedOut && !parentSignal.aborted) {
      throw new AIProviderError(
        `${provider.toUpperCase()} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        504,
        "PROVIDER_CANDIDATE_TIMEOUT",
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

export function createNotebookServerInvoker(opts: InvokerOpts = {}): PaperModelInvoker {
  const temperature = opts.temperature ?? 0.25;
  const maxTokens = opts.maxTokens ?? 6_500;
  const perCandidateTimeoutMs = 18_000;

  return async (candidate, msgs, sig) => {
    if (candidate.provider === "groq") {
      return runWithCandidateTimeout(sig, perCandidateTimeoutMs, "groq", (candidateSignal) =>
        generateScholarGroqText({
          messages: msgs,
          model: candidate.model,
          temperature,
          maxTokens,
          jsonObject: true,
          signal: candidateSignal,
          singleAttempt: true,
        }),
      );
    }

    if (candidate.provider === "gemini") {
      return runWithCandidateTimeout(sig, perCandidateTimeoutMs, "gemini", (candidateSignal) =>
        invokeGeminiDirect({
          model: candidate.model,
          messages: msgs,
          temperature,
          maxTokens,
          signal: candidateSignal,
        }),
      );
    }

    if (candidate.provider === "nvidia") {
      const apiKey = (process.env.NVIDIA_TEXT_API_KEY ?? process.env.NVIDIA_API_KEY)?.trim() ?? "";
      if (!apiKey) {
        throw new AIProviderError("NVIDIA API key not configured.", 503, "NVIDIA_NOT_CONFIGURED");
      }
      const nvBase = (process.env.NVIDIA_TEXT_BASE_URL?.trim() || "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");
      const endpoint = candidate.endpoint ?? (/\/chat\/completions$/i.test(nvBase) ? nvBase : `${nvBase}/chat/completions`);
      return runWithCandidateTimeout(sig, perCandidateTimeoutMs, "nvidia", (candidateSignal) =>
        invokeOpenAiCompatibleDirect({
          provider: "nvidia",
          endpoint,
          apiKey,
          model: candidate.model,
          messages: msgs,
          temperature,
          maxTokens,
          signal: candidateSignal,
        }),
      );
    }

    const endpoint = candidate.endpoint;
    if (!endpoint) {
      throw new AIProviderError(`${candidate.provider} endpoint is not configured.`, 503, "PROVIDER_UNAVAILABLE");
    }
    const apiKey =
      candidate.provider === "cloudflare"
        ? (process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "")
        : candidate.provider === "openrouter"
          ? (process.env.OPENROUTER_API_KEY?.trim() ?? "")
          : (process.env.LAM_LOCAL_API_KEY?.trim() ?? "");

    return runWithCandidateTimeout(sig, perCandidateTimeoutMs, candidate.provider, (candidateSignal) =>
      invokeOpenAiCompatibleDirect({
        provider: candidate.provider,
        endpoint,
        apiKey,
        model: candidate.model,
        messages: msgs,
        temperature,
        maxTokens,
        signal: candidateSignal,
      }),
    );
  };
}

export const invokeNotebookServerModel: PaperModelInvoker = createNotebookServerInvoker({
  temperature: 0.25,
  maxTokens: 6_500,
});
