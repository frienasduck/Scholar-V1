import "server-only";

import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { AIProviderError } from "@/lib/ai/errors";
import {
  classifyLamRoutingMode,
  getProviderRegistry,
  providerHealthTracker,
  resolveSmartRouterCandidates,
  type LamRegistryProviderId,
  type LamRoutingMode,
} from "@/lib/ai/provider-registry";
import { consumeSSEChunk } from "@/lib/ai/sse";
import { retryAfterSeconds } from "@/lib/ai/retry-after";
import { getScholarGroqConfig, streamScholarGroqText, type ScholarGroqMessage } from "@/lib/ai/scholar-groq";
import type { LiveTutorProvider, LiveTutorProviderStatus } from "./types";

export interface LiveTutorProviderRequest {
  provider: LiveTutorProvider;
  credential?: { apiKey: string; model: string };
  model?: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  signal: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  preferLargeContext?: boolean;
  singleAttempt?: boolean;
  jsonSchema?: Record<string, unknown>;
  thinkingBudget?: number;
  thinkingLevel?: "low";
  deadlineMs?: number;
  nvidiaThinking?: boolean;
  onDelta: (value: string) => void;
  onProviderResolved?: (provider: Exclude<LiveTutorProvider, "auto">, model: string) => void;
}

export function liveTutorProviderStatus(): LiveTutorProviderStatus[] {
  const groqModel = process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-20b";
  const geminiModel = process.env.GEMINI_TEXT_MODEL?.trim() || "gemini-3.6-flash";
  const nvidiaModel = process.env.NVIDIA_TEXT_MODEL?.trim() || "nvidia/nemotron-3-ultra-550b-a55b";
  const groq = Boolean(process.env.GROQ_API_KEY?.trim());
  const gemini = Boolean(process.env.GEMINI_API_KEY?.trim());
  const nvidia = Boolean((process.env.NVIDIA_TEXT_API_KEY ?? process.env.NVIDIA_API_KEY)?.trim());
  return [
    { id: "auto", label: "Auto", available: groq || gemini || nvidia, note: "Chooses the best available model for this turn." },
    { id: "groq", label: "Groq", available: groq, model: groq ? groqModel : undefined, models: [...new Set([groqModel, "openai/gpt-oss-20b", "openai/gpt-oss-120b"])], note: groq ? "Fast streamed tutoring" : "Not configured" },
    { id: "gemini", label: "Gemini", available: gemini, model: gemini ? geminiModel : undefined, models: [...new Set([geminiModel, "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"])], note: gemini ? "Large-context tutoring" : "Text model not configured" },
    { id: "nvidia", label: "NVIDIA Nemotron", available: nvidia, model: nvidia ? nvidiaModel : undefined, models: [nvidiaModel], note: nvidia ? "Nemotron reasoning model" : "Text model not configured" },
  ];
}

const LIVE_TUTOR_DEADLINE_MS = 50_000;

export function resolveProviderOrder(requested: LiveTutorProvider, preferLargeContext: boolean): Array<Exclude<LiveTutorProvider, "auto">> {
  const status = liveTutorProviderStatus();
  const available = (id: LiveTutorProvider) => status.some((item) => item.id === id && item.available);
  if (requested !== "auto") {
    if (!available(requested)) throw new AIProviderError(`${requested === "gemini" ? "Gemini" : requested === "nvidia" ? "NVIDIA" : "Groq"} text tutoring is not configured on this Scholar server. Choose Auto or another available provider.`, 503, "LIVE_TUTOR_PROVIDER_UNAVAILABLE");
    return [requested];
  }
  const preferred: Array<Exclude<LiveTutorProvider, "auto">> = preferLargeContext
    ? ["gemini", "groq", "nvidia"]
    : ["groq", "gemini", "nvidia"];
  const providers = preferred.filter(available);
  if (providers.length) return providers;
  throw new AIProviderError("No LAM AI text provider is configured on this Scholar server.", 503, "LIVE_TUTOR_PROVIDER_UNAVAILABLE");
}

function statusOf(error: unknown) {
  return error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
}

function canAutoFallback(error: unknown) {
  if (!(error instanceof AIProviderError)) return true;
  return error.status === 429 || error.status === 502 || error.status === 503 || error.status === 504;
}

export function validateGeminiCompletion(received: boolean, finishReason: string | undefined) {
  if (!received) throw new AIProviderError("Gemini returned no answer. Please retry.", 502, "GEMINI_EMPTY_RESPONSE");
  if (finishReason === "STOP") return;
  if (finishReason === "MAX_TOKENS") {
    throw new AIProviderError("The Gemini answer exceeded its output limit. Ask for a shorter response.", 422, "AI_OUTPUT_TRUNCATED");
  }
  if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"].includes(finishReason ?? "")) {
    throw new AIProviderError("Gemini stopped this answer for safety. Rephrase the request and try again.", 422, "AI_CONTENT_FILTERED");
  }
  throw new AIProviderError("Connection to Gemini closed before the answer finished. Please retry.", 502, "AI_STREAM_INCOMPLETE");
}

async function streamGemini(request: LiveTutorProviderRequest) {
  const apiKey = request.credential?.apiKey ?? process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new AIProviderError("Gemini text tutoring is not configured.", 503, "GEMINI_NOT_CONFIGURED");
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  const contents = request.messages.filter((message) => message.role !== "system").map((message) => ({
    role: message.role === "assistant" ? "model" : "user",
    parts: [{ text: message.content }],
  }));
  const model = request.credential?.model ?? request.model ?? process.env.GEMINI_TEXT_MODEL?.trim() ?? "gemini-3.6-flash";
  try {
    // This SDK makes one fetch when retryOptions are omitted. Its optional
    // retry wrapper discards HTTP status (including 404/429), so do not enable it.
    const ai = new GoogleGenAI({ apiKey });
    request.onProviderResolved?.("gemini", model);
    const stream = await ai.models.generateContentStream({
      model,
      contents,
      config: {
        systemInstruction: system,
        ...(!/^gemini-[34]/.test(model)?{temperature: request.temperature ?? 0.35}:{}),
        maxOutputTokens: request.maxTokens ?? 4_000,
        abortSignal: request.signal,
        ...(request.jsonSchema ? {responseMimeType:"application/json", responseJsonSchema:request.jsonSchema} : {}),
        ...(request.thinkingBudget !== undefined ? {thinkingConfig:{thinkingBudget:request.thinkingBudget}} : {}),
        ...(request.thinkingLevel === "low" ? {thinkingConfig:{thinkingLevel:ThinkingLevel.LOW}} : {}),
      },
    });
    let received = false;
    let finishReason: string | undefined;
    for await (const chunk of stream) {
      request.signal.throwIfAborted();
      const candidateFinishReason = chunk.candidates?.[0]?.finishReason;
      if (candidateFinishReason) finishReason = String(candidateFinishReason);
      const value = chunk.text;
      if (value) { received = true; request.onDelta(value); }
    }
    validateGeminiCompletion(received, finishReason);
    return model;
  } catch (error) {
    if (error instanceof AIProviderError) throw error;
    if (request.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw new AIProviderError("The Gemini request was cancelled or timed out.", 504, "AI_TIMEOUT");
    const status = statusOf(error);
    if (status === 401 || status === 403) throw new AIProviderError("Gemini text tutoring is temporarily unavailable. Try Auto or contact support.", 503, "GEMINI_AUTH_FAILED");
    if (status === 404) throw new AIProviderError("The configured Gemini model is unavailable. Try Auto or another provider.", 503, "GEMINI_MODEL_UNAVAILABLE");
    if (status === 429) throw new AIProviderError("Gemini is busy right now. Try Auto or retry shortly.", 429, "GEMINI_RATE_LIMITED");
    if (status === 400 || status === 413 || status === 422) throw new AIProviderError("Gemini could not process this input. Shorten the conversation and retry.", 422, "GEMINI_INVALID_REQUEST");
    if (status === 503) throw new AIProviderError("Gemini is temporarily overloaded. Try Auto or retry shortly.", 503, "GEMINI_OVERLOADED");
    throw new AIProviderError("Gemini could not finish this response.", 502, "GEMINI_REQUEST_FAILED");
  }
}

async function streamOpenAICompatibleModel<P extends LamRegistryProviderId = LamRegistryProviderId>(
  request: {
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    signal: AbortSignal;
    temperature?: number;
    maxTokens?: number;
    nvidiaThinking?: boolean;
    onDelta: (value: string) => void;
    onProviderResolved?: (provider: P, model: string) => void;
  },
  providerId: P,
  providerDisplay: string,
  apiKey: string,
  endpoint: string,
  model: string,
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const codePrefix = providerId.toUpperCase();
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: request.messages,
        temperature: request.temperature ?? 0.35,
        max_tokens: request.maxTokens ?? 4_000,
        stream: true,
        ...(providerId === "nvidia" && request.nvidiaThinking !== undefined && model.startsWith("nvidia/nemotron-3-")
          ? { chat_template_kwargs: { enable_thinking: request.nvidiaThinking } }
          : {}),
      }),
      signal: request.signal,
    });
    if (!response.ok || !response.body) {
      if (response.status === 401 || response.status === 403) throw new AIProviderError(`${providerDisplay} text tutoring is temporarily unavailable. Try Auto or contact support.`, 503, `${codePrefix}_AUTH_FAILED`);
      if (response.status === 404 || response.status === 410) throw new AIProviderError(`The selected ${providerDisplay} model is unavailable. Try Auto or another provider.`, 503, `${codePrefix}_MODEL_UNAVAILABLE`);
      if (response.status === 429) throw new AIProviderError(`${providerDisplay} is rate-limited. Wait before explicitly retrying.`, 429, `${codePrefix}_RATE_LIMITED`, retryAfterSeconds({ headers: response.headers }));
      if (response.status === 503) throw new AIProviderError(`${providerDisplay} is temporarily overloaded. Try Auto or retry shortly.`, 503, `${codePrefix}_OVERLOADED`);
      if (response.status === 400 || response.status === 413 || response.status === 422) throw new AIProviderError(`${providerDisplay} could not process this input. Shorten the conversation and retry.`, 422, `${codePrefix}_INVALID_REQUEST`);
      throw new AIProviderError(`${providerDisplay} could not start this response.`, 502, `${codePrefix}_REQUEST_FAILED`);
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) throw new AIProviderError(`${providerDisplay} returned an unsupported stream format.`, 502, `${codePrefix}_MALFORMED_STREAM`);

    request.onProviderResolved?.(providerId, model);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let received = false;
    let completed = false;
    const consumeEvent = (data: string) => {
      if (!data) return;
      if (data === "[DONE]") { completed = true; return; }
      let parsed: {
        choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        error?: { message?: string; code?: number | string };
      };
      try {
        const value = JSON.parse(data) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid event");
        parsed = value as typeof parsed;
      } catch {
        throw new AIProviderError(`${providerDisplay} returned malformed streaming data. Try Auto or retry.`, 502, `${codePrefix}_MALFORMED_STREAM`);
      }
      if (parsed.error) {
        if (String(parsed.error.code) === "429") throw new AIProviderError(`${providerDisplay} is rate-limited. Wait before explicitly retrying.`, 429, `${codePrefix}_RATE_LIMITED`);
        const overloaded = parsed.error.code === 503 || /overload|unavailable/i.test(parsed.error.message ?? "");
        throw new AIProviderError(
          overloaded ? `${providerDisplay} is temporarily overloaded. Try Auto or retry shortly.` : `${providerDisplay} could not finish this response.`,
          overloaded ? 503 : 502,
          overloaded ? `${codePrefix}_OVERLOADED` : `${codePrefix}_STREAM_ERROR`,
        );
      }
      const choice = parsed.choices?.[0];
      const value = choice?.delta?.content;
      if (value) { received = true; request.onDelta(value); }
      if (choice?.finish_reason === "stop") completed = true;
      else if (choice?.finish_reason === "length") throw new AIProviderError(`The ${providerDisplay} answer exceeded its output limit. Ask for a shorter response.`, 422, "AI_OUTPUT_TRUNCATED");
      else if (choice?.finish_reason) throw new AIProviderError(`${providerDisplay} stopped before completing the answer. Please retry.`, 502, "AI_STREAM_INCOMPLETE");
    };

    while (true) {
      const chunk = await reader.read();
      const parsed = consumeSSEChunk(buffer, chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true }), { flush: chunk.done });
      buffer = parsed.buffer;
      for (const event of parsed.events) consumeEvent(event);
      if (chunk.done) break;
    }
    if (!received) throw new AIProviderError(`${providerDisplay} returned no answer. Please retry.`, 502, `${codePrefix}_EMPTY_RESPONSE`);
    if (!completed) throw new AIProviderError(`Connection to ${providerDisplay} closed before the answer finished. Please retry.`, 502, "AI_STREAM_INCOMPLETE");
  } catch (error) {
    if (error instanceof AIProviderError) throw error;
    if (request.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw new AIProviderError(`The ${providerDisplay} request was cancelled or timed out.`, 504, "AI_TIMEOUT");
    throw new AIProviderError(`${providerDisplay} could not finish this response.`, 502, `${codePrefix}_REQUEST_FAILED`);
  } finally {
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
}

async function streamNvidia(request: LiveTutorProviderRequest): Promise<string> {
  const apiKey = request.credential?.apiKey ?? (process.env.NVIDIA_TEXT_API_KEY ?? process.env.NVIDIA_API_KEY)?.trim();
  if (!apiKey) throw new AIProviderError("NVIDIA text tutoring is not configured.", 503, "NVIDIA_NOT_CONFIGURED");
  const configuredEndpoint = process.env.NVIDIA_TEXT_BASE_URL?.trim() || "https://integrate.api.nvidia.com/v1";
  const endpoint = /\/chat\/completions\/?$/i.test(configuredEndpoint)
    ? configuredEndpoint
    : `${configuredEndpoint.replace(/\/$/, "")}/chat/completions`;
  const configuredModel = request.credential?.model ?? request.model ?? process.env.NVIDIA_TEXT_MODEL?.trim() ?? "nvidia/nemotron-3-ultra-550b-a55b";
  await streamOpenAICompatibleModel(request, "nvidia", "NVIDIA", apiKey, endpoint, configuredModel);
  return configuredModel;
}

export interface SmartLamRouteRequest {
  requestedProvider?: string;
  requestedModel?: string;
  routingMode?: LamRoutingMode;
  assistantMode: string;
  prompt: string;
  hasLargeContext?: boolean;
  platformPremium: boolean;
  credential?: { provider: string; apiKey: string; model: string } | null;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  signal: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  deadlineMs?: number;
  onDelta: (value: string) => void;
  onProviderResolved?: (info: {
    provider: LamRegistryProviderId;
    model: string;
    effectiveMode: Exclude<LamRoutingMode, "auto">;
    fallbackUsed: boolean;
  }) => void;
}

export async function streamLamSmartRoutedText(
  request: SmartLamRouteRequest,
): Promise<{ provider: LamRegistryProviderId; model: string; effectiveMode: Exclude<LamRoutingMode, "auto">; fallbackUsed: boolean }> {
  const deadline = AbortSignal.timeout(Math.min(120_000, Math.max(1_000, request.deadlineMs ?? LIVE_TUTOR_DEADLINE_MS)));
  const signal = AbortSignal.any([request.signal, deadline]);
  const effectiveMode = classifyLamRoutingMode({
    requestedMode: request.routingMode,
    prompt: request.prompt,
    assistantMode: request.assistantMode,
    hasLargeContext: request.hasLargeContext,
  });

  const explicitProvider = request.requestedProvider && request.requestedProvider !== "auto"
    ? request.requestedProvider
    : undefined;

  const candidates = request.credential && (!explicitProvider || explicitProvider === request.credential.provider)
    ? [{ provider: request.credential.provider as LamRegistryProviderId, model: request.credential.model }]
    : resolveSmartRouterCandidates({
        effectiveMode,
        platformPremium: request.platformPremium,
        requestedProvider: explicitProvider,
        requestedModel: request.requestedModel,
      });

  if (!candidates.length) {
    throw new AIProviderError(
      explicitProvider
        ? `${explicitProvider.toUpperCase()} is not enabled or available for your current Scholar plan.`
        : "No eligible LAM AI provider is available right now. Please retry shortly.",
      503,
      "LIVE_TUTOR_PROVIDER_UNAVAILABLE",
    );
  }

  let lastError: unknown;
  const allowFallback = !explicitProvider && !request.credential;
  const registry = new Map(getProviderRegistry().map((r) => [r.id, r]));

  for (const [idx, candidate] of candidates.entries()) {
    let emitted = false;
    const onDelta = (value: string) => {
      emitted = true;
      request.onDelta(value);
    };
    const fallbackUsed = idx > 0;
    try {
      signal.throwIfAborted();
      let resolvedModel = candidate.model;
      if (candidate.provider === "groq") {
        resolvedModel = await streamScholarGroqText(
          {
            messages: request.messages as ScholarGroqMessage[],
            credential: request.credential ? { apiKey: request.credential.apiKey, model: request.credential.model } : undefined,
            model: candidate.model,
            temperature: request.temperature,
            maxTokens: request.maxTokens,
            signal,
            singleAttempt: true,
          },
          onDelta,
          (actualModel) =>
            request.onProviderResolved?.({
              provider: "groq",
              model: actualModel,
              effectiveMode,
              fallbackUsed,
            }),
        );
      } else if (candidate.provider === "gemini") {
        resolvedModel = await streamGemini({
          provider: "gemini",
          credential: request.credential ? { apiKey: request.credential.apiKey, model: request.credential.model } : undefined,
          model: candidate.model,
          messages: request.messages,
          signal,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          onDelta,
          onProviderResolved: (_p, m) =>
            request.onProviderResolved?.({
              provider: "gemini",
              model: m,
              effectiveMode,
              fallbackUsed,
            }),
        });
      } else if (candidate.provider === "nvidia") {
        resolvedModel = await streamNvidia({
          provider: "nvidia",
          credential: request.credential ? { apiKey: request.credential.apiKey, model: request.credential.model } : undefined,
          model: candidate.model,
          messages: request.messages,
          signal,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          onDelta,
          onProviderResolved: (_p, m) =>
            request.onProviderResolved?.({
              provider: "nvidia",
              model: m,
              effectiveMode,
              fallbackUsed,
            }),
        });
      } else {
        const rec = registry.get(candidate.provider);
        const endpoint = candidate.endpoint ?? rec?.endpoint;
        if (!endpoint) {
          throw new AIProviderError(`${candidate.provider} endpoint is not configured.`, 503, "LIVE_TUTOR_PROVIDER_UNAVAILABLE");
        }
        const apiKey =
          candidate.provider === "cloudflare"
            ? (process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "")
            : candidate.provider === "openrouter"
              ? (process.env.OPENROUTER_API_KEY?.trim() ?? "")
              : (process.env.LAM_LOCAL_API_KEY?.trim() ?? "");
        await streamOpenAICompatibleModel(
          {
            messages: request.messages,
            signal,
            temperature: request.temperature,
            maxTokens: request.maxTokens,
            onDelta,
            onProviderResolved: (_p, m) =>
              request.onProviderResolved?.({
                provider: candidate.provider,
                model: m,
                effectiveMode,
                fallbackUsed,
              }),
          },
          candidate.provider,
          rec?.label ?? candidate.provider,
          apiKey,
          endpoint,
          candidate.model,
        );
      }

      providerHealthTracker.recordSuccess(candidate.provider);
      return { provider: candidate.provider, model: resolvedModel, effectiveMode, fallbackUsed };
    } catch (error) {
      lastError = error;
      if (signal.aborted) {
        throw new AIProviderError("The LAM AI request was cancelled or timed out.", 504, "AI_TIMEOUT");
      }
      if (emitted) {
        throw error instanceof AIProviderError
          ? error
          : new AIProviderError("The response stream was interrupted before completion. Tap Retry to try again.", 502, "AI_STREAM_INCOMPLETE");
      }
      const errStatus = statusOf(error);
      const retrySec = error instanceof AIProviderError ? error.retryAfterSeconds : undefined;
      const errCode = error instanceof AIProviderError ? error.code : "PROVIDER_FAILURE";
      if (canAutoFallback(error)) {
        providerHealthTracker.recordFailure(candidate.provider, {
          status: errStatus,
          retryAfterSec: retrySec,
          code: errCode,
        });
      }
      if (!allowFallback || !canAutoFallback(error)) {
        throw error;
      }
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new AIProviderError("All configured LAM AI providers are temporarily unavailable. Please retry in a moment.", 503, "LIVE_TUTOR_PROVIDER_UNAVAILABLE");
}

export async function streamLiveTutorText(request: LiveTutorProviderRequest): Promise<{ provider: Exclude<LiveTutorProvider, "auto">; model: string }> {
  const deadline = AbortSignal.timeout(Math.min(120000, Math.max(1000, request.deadlineMs ?? LIVE_TUTOR_DEADLINE_MS)));
  const signal = AbortSignal.any([request.signal, deadline]);
  const providers = request.credential && request.provider !== "auto"
    ? [request.provider as Exclude<LiveTutorProvider, "auto">]
    : resolveProviderOrder(request.provider, Boolean(request.preferLargeContext));
  let lastError: unknown;

  for (const provider of providers) {
    let emitted = false;
    const attempt: LiveTutorProviderRequest = {
      ...request,
      signal,
      onDelta: (value) => { emitted = true; request.onDelta(value); },
    };
    try {
      signal.throwIfAborted();
      if (provider === "groq") {
        const config = getScholarGroqConfig(request.credential, request.model);
        const model = await streamScholarGroqText({
          messages: request.messages as ScholarGroqMessage[],
          credential: request.credential,
          model: request.model,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          signal,
          singleAttempt: request.singleAttempt,
        }, attempt.onDelta, (resolvedModel) => request.onProviderResolved?.(provider, resolvedModel));
        return { provider, model: model || config.model };
      }
      if (provider === "gemini") return { provider, model: await streamGemini(attempt) };
      return { provider, model: await streamNvidia(attempt) };
    } catch (error) {
      lastError = error;
      if (signal.aborted) throw new AIProviderError("The LAM AI request was cancelled or timed out.", 504, "AI_TIMEOUT");
      if (request.singleAttempt || request.provider !== "auto" || emitted || !canAutoFallback(error)) throw error;
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new AIProviderError("No LAM AI provider could complete this response.", 503, "LIVE_TUTOR_PROVIDER_UNAVAILABLE");
}
