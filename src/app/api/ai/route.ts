import { NextRequest, NextResponse } from "next/server";
import { retrieve } from "@/lib/resources/service";
import { retrievalPrompt } from "@/lib/resources/engine";
import { citationFooter, citationStream, groundStructured } from "@/lib/resources/grounding";
import {
  generateScholarGroqJSON,
  generateScholarGroqText,
  streamScholarGroqText,
  parseJSONObject,
  type ScholarGroqMessage,
} from "@/lib/ai/scholar-groq";
import { publicAIError, AIProviderError } from "@/lib/ai/errors";
import { sanitizeMathString, sanitizeStructuredMath, structuredContainsCorruptedMath } from "@/lib/ai/math-sanitize";
import { AIRequestBodyError, readBoundedAIJSON } from "@/lib/ai/request";
import { buildSystemPrompt } from "@/lib/ai/personas";
import { aiRequestSchema, quizGenerationSchema, schemaForMode, type AIMode } from "@/lib/ai/schemas";
import { getSessionUser } from "@/lib/auth/session";
import { requireEntitlement, resolveUserEntitlements } from "@/lib/subscriptions/entitlements";
import { reserveGeneration, commitGeneration, releaseGeneration, QuotaExceededError, ReservationConflictError } from "@/lib/v2/usage/ledger";
import { enforceRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import { commitMonthlyUsage, MonthlyQuotaError, releaseMonthlyUsage, reserveMonthlyUsage } from "@/lib/subscriptions/monthly-usage";
import { getUserAISettings, type UserAISettings } from "@/lib/ai/user-provider";
import { streamLiveTutorText } from "@/lib/live-tutor/providers";

export const runtime = "nodejs";
export const maxDuration = 60;

const JSON_MODES = new Set<AIMode>([
  "json",
  "checkpoint",
  "flashcards",
  "mock-exam",
  "answer-evaluation",
]);

export async function POST(request: NextRequest) {
  // One budget for provider fallback AND schema repair; nested attempts must
  // never outlive the browser's 60-second deadline.
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(50_000)]);
  let raw: unknown;
  try {
    raw = await readBoundedAIJSON(request, 320 * 1024);
  } catch (error) {
    if (error instanceof AIRequestBodyError) return errorResponse(error.message, error.status, error.code);
    return errorResponse("The request body could not be read.", 400, "INVALID_JSON_BODY");
  }

  const parsed = aiRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({
      ok: false,
      error: {
        code: "INVALID_AI_REQUEST",
        message: "The AI request is invalid.",
        fields: parsed.error.flatten().fieldErrors,
      },
    }, { status: 400 });
  }

  const body = parsed.data;
  let sessionUser: Awaited<ReturnType<typeof getSessionUser>>;
  try { sessionUser = await getSessionUser(); }
  catch { return errorResponse("Scholar could not verify your session. Please retry.", 503, "SESSION_UNAVAILABLE"); }
  if (!sessionUser) return errorResponse("Sign in to use Scholar AI.", 401, "AUTH_REQUIRED");
  const savedProvider = await getUserAISettings(sessionUser.id);
  const custom = savedProvider?.scopes.includes("ai-tutor") ? savedProvider : null;
  if (sessionUser) {
    try {
      await enforceRateLimit(sessionUser.id, "ai-generation-burst", 20, 60 * 1000);
      await enforceRateLimit(sessionUser.id, "ai-generation", 90, 60 * 60 * 1000);
      const requiredFeature = body.usage === "slideshow_generation" ? "slideshow_generation_plus" : body.feature;
      if (requiredFeature) {
        const required = await requireEntitlement(requiredFeature);
        if (!required.ok) return required.response;
      }
      if (body.jeeMode) {
        const required = await requireEntitlement("jee_focused_mode");
        if (!required.ok) return required.response;
      }
    } catch (error) {
      if (error instanceof RateLimitError) return errorResponse("Too many AI requests. Please wait and try again.", 429, "RATE_LIMITED");
      if (error instanceof Error && (error as Error & { code?: string }).code === "QUOTA_REACHED") return errorResponse("Your daily generation limit has been reached. Upgrade to Scholar Plus for a higher limit.", 429, "QUOTA_REACHED");
      return errorResponse("Scholar could not verify this AI request.", 500, "ACCESS_CHECK_FAILED");
    }
  }
  const queryStream = request.nextUrl.searchParams.get("stream") === "1";
  const mode: AIMode = body.mode ?? (queryStream ? "stream" : (body.json ? "json" : "chat"));
  const wantsStream = queryStream || mode === "stream";
  if (wantsStream && JSON_MODES.has(mode)) {
    return errorResponse("Structured AI modes do not support streaming. Retry without stream mode.", 400, "INVALID_STREAM_MODE");
  }
  const totalCharacters = body.messages.reduce((sum, message) => sum + message.content.length, 0);
  if (totalCharacters > 60_000) {
    return errorResponse("The conversation is too long. Start a new chat or shorten the input.", 413, "AI_CONTEXT_TOO_LARGE");
  }

  const systemPrompt = buildSystemPrompt({
    persona: body.persona,
    mode,
    scholarClass: body.scholarClass,
    jeeMode: body.jeeMode,
  });
  let resourceSources: Awaited<ReturnType<typeof retrieve>> = [];
  if (body.resourceContext) {
    try {
      resourceSources = await retrieve(sessionUser.id, { q: body.messages.filter(m => m.role === "user").at(-1)?.content.slice(0, 2000), grade: body.scholarClass, subjectId: body.resourceContext.subjectId, chapterId: body.resourceContext.chapterId, pageStart: body.resourceContext.pageStart, pageEnd: body.resourceContext.pageEnd }, body.resourceContext.resourceIds);
      if (body.resourceContext.resourceIds?.length && !resourceSources.length) return errorResponse("This source has no permitted, readable text. Open the original source or wait for indexing; Scholar will not invent a source-grounded answer.", 409, "RESOURCE_TEXT_UNAVAILABLE");
    } catch { return errorResponse("The resource index could not be safely retrieved. Please retry.", 503, "RESOURCE_INDEX_UNAVAILABLE"); }
  }
  const grounding = body.resourceContext ? retrievalPrompt(resourceSources) : "";
  const messages: ScholarGroqMessage[] = [
    { role: "system", content: systemPrompt + "\n" + grounding + (body.usage === "quiz_generation" ? "\nFor quiz generation: stay strictly within the requested chapter. Solve each question before constructing four distinct options. Include exactly one correct option matching the answer and explanation. State constants and rounding assumptions in numerical questions. Recalculate arithmetic and units; replace any question with inconsistent choices. Return only polished final explanations, never draft self-corrections or a nearest-option guess." : "") },
    ...body.messages
      .filter((message) => message.role !== "system")
      .slice(-24)
      .map((message) => ({ role: message.role, content: message.content }) as ScholarGroqMessage),
  ];

  let reservationKey: string | undefined;
  let monthlyReservationKey: string | undefined;
  if (body.usage) {
    try {
      const key = `${sessionUser.id}:${body.requestId ?? crypto.randomUUID()}:${body.usage}`;
      const reserved = await reserveGeneration({ userId: sessionUser.id, feature: body.usage === "quiz_generation" ? "quiz" : "slideshow", idempotencyKey: key, access: await resolveUserEntitlements(sessionUser.id) });
      if (reserved.replayed) return errorResponse("This generation is already running or completed. Check your saved result before retrying.", 409, "GENERATION_REPLAY");
      reservationKey = key;
    } catch (error) {
      if (error instanceof QuotaExceededError) return errorResponse("Your daily generation allowance has been reached.", 429, "QUOTA_REACHED");
      if (error instanceof ReservationConflictError) return errorResponse("This request has already been handled. Start a new generation to retry.", 409, "GENERATION_REPLAY");
      console.warn("[Scholar AI] quota reservation unavailable");
      return errorResponse("Scholar could not check your generation allowance. Please retry.", 503, "QUOTA_UNAVAILABLE");
    }
  }
  if (mode === "mock-exam") {
    try {
      const key = `${sessionUser.id}:mock-exam:${body.requestId ?? crypto.randomUUID()}`;
      const reserved = await reserveMonthlyUsage({ userId: sessionUser.id, feature: "mock_exam_generation", idempotencyKey: key, access: await resolveUserEntitlements(sessionUser.id) });
      if (reserved.replayed) return errorResponse("This mock exam request has already been handled.", 409, "GENERATION_REPLAY");
      monthlyReservationKey = key;
    } catch (error) {
      if (error instanceof MonthlyQuotaError) return errorResponse(`Your ${error.limit} monthly mock exam generations have been used.`, 429, "MONTHLY_QUOTA_REACHED");
      return errorResponse("Scholar could not verify your monthly mock exam allowance.", 503, "QUOTA_UNAVAILABLE");
    }
  }
  if (wantsStream) {
    return streamResponse(messages, body.temperature, signal, reservationKey, sessionUser.id, custom, resourceSources);
  }

  try {
    if (JSON_MODES.has(mode)) {
      const schema = body.usage === "quiz_generation" ? quizGenerationSchema : schemaForMode(mode);
      let repair = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const generation = { messages: [...withJSONInstruction(messages), ...(repair ? [{ role: "system" as const, content: repair }] : [])], temperature: Math.min(body.temperature, attempt ? 0.4 : 0.8), signal };
          const rawValue = custom ? parseJSONObject(await completeCustom(generation.messages, generation.temperature, signal, custom, 12_000)) : await generateScholarGroqJSON(generation);
          const value = sanitizeStructuredMath(rawValue);
          const validated = schema?.safeParse(value);
          if (validated && !validated.success) {
            repair = `Return a complete JSON object matching the requested format with properly double-escaped LaTeX (\\\\times, \\\\frac, \\\\mathrm). Fix these validation issues: ${validated.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ").slice(0, 1500)}`;
            throw new AIProviderError("The AI response did not match the required structure. Please retry.", 502, "AI_SCHEMA_MISMATCH");
          }
          if (structuredContainsCorruptedMath(validated?.success ? validated.data : value)) {
            repair = "Double-escape all LaTeX commands inside JSON strings (e.g. \\\\times, \\\\frac{a}{b}, \\\\mathrm{m^2}, \\\\circ). Avoid raw 'mathrm', 'imes10', or '^{circ}'.";
            throw new AIProviderError("The AI response contained malformed mathematical notation. Retrying repair.", 502, "AI_SCHEMA_MISMATCH");
          }
          await recordUsage(reservationKey, sessionUser.id);
          if (monthlyReservationKey) await commitMonthlyUsage(sessionUser.id, monthlyReservationKey);
          const grounded = groundStructured(validated?.success ? validated.data : value, resourceSources);
          return NextResponse.json({ ok: true, data: grounded.data, citations: grounded.citations });
        } catch (error) {
          if (attempt || signal.aborted || !(error instanceof AIProviderError) || !["AI_SCHEMA_MISMATCH", "GROQ_INVALID_JSON"].includes(error.code)) throw error;
          repair ||= "Return valid JSON only. Escape newlines and backslashes correctly, close all brackets, and include every requested field.";
        }
      }
      throw new AIProviderError("The AI returned invalid structured data. Please retry.");
    }

    const generation = {
      messages,
      temperature: body.temperature,
      signal,
      maxTokens: 4_000,
    };
    const text = sanitizeMathString(custom ? await completeCustom(messages, body.temperature, signal, custom) : await generateScholarGroqText(generation));
    await recordUsage(reservationKey, sessionUser.id);
    if (monthlyReservationKey) await commitMonthlyUsage(sessionUser.id, monthlyReservationKey);
    const grounded = citationFooter(text, resourceSources);
    return NextResponse.json({ ok: true, text: grounded.text, citations: grounded.citations });
  } catch (error) {
    await releaseUsage(reservationKey, sessionUser.id);
    if (monthlyReservationKey) await releaseMonthlyUsage(sessionUser.id, monthlyReservationKey);
    const detail = publicAIError(error);
    return errorResponse(detail.message, detail.status, detail.code);
  }
}

function withJSONInstruction(
  messages: ScholarGroqMessage[],
): ScholarGroqMessage[] {
  const [system, ...rest] = messages;
  return [
    {
      role: "system",
      content: `${typeof system.content === "string" ? system.content : ""}\n\nReturn only one valid JSON object. Do not use markdown fences or add commentary outside the object.`,
    },
    ...rest,
  ];
}

/**
 * Record a successful generation against the user's daily quota.
 * A reserved unit is committed exactly once, only after output validation.
 */
async function recordUsage(key: string | undefined, userId: string) {
  if (key) await commitGeneration(key, userId);
}

async function releaseUsage(key: string | undefined, userId: string) {
  if (key) await releaseGeneration(key, userId).catch(() => console.warn("[Scholar AI] reservation release deferred to expiry"));
}

async function streamCustom(messages: ScholarGroqMessage[], temperature: number, signal: AbortSignal, custom: UserAISettings, onDelta: (value: string) => void, maxTokens = 4_000) {
  await streamLiveTutorText({
    provider: custom.provider,
    credential: { apiKey: custom.apiKey, model: custom.model },
    messages: messages.map((message) => ({ role: message.role as "system" | "user" | "assistant", content: typeof message.content === "string" ? message.content : "" })),
    temperature,
    maxTokens,
    signal,
    onDelta,
  });
}

async function completeCustom(messages: ScholarGroqMessage[], temperature: number, signal: AbortSignal, custom: UserAISettings, maxTokens = 4_000) {
  let text = "";
  await streamCustom(messages, temperature, signal, custom, (delta) => { text += delta; }, maxTokens);
  if (!text.trim()) throw new AIProviderError("Your selected model returned no answer. Try another model.", 502, "AI_EMPTY_RESPONSE");
  return text;
}

function streamResponse(
  messages: ScholarGroqMessage[],
  temperature: number,
  signal: AbortSignal,
  reservationKey: string | undefined,
  userId: string,
  custom: UserAISettings | null,
  resourceSources: Awaited<ReturnType<typeof retrieve>> = [],
): Response {
  const encoder = new TextEncoder();
  const disconnected = new AbortController();
  const streamSignal = AbortSignal.any([signal, disconnected.signal]);
  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const close = () => {
        if (closed || disconnected.signal.aborted) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
      };
      const send = (event: unknown) => {
        if (closed || disconnected.signal.aborted) return;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };

      try {
        let full = "";
        const citationFilter = citationStream(resourceSources.map(s => s.citation.id));
        const onDelta = (value: string) => { const delta = citationFilter.push(value); full += delta; if (delta) send({ delta }); };
        if (custom) await streamCustom(messages, temperature, streamSignal, custom, onDelta);
        else await streamScholarGroqText({ messages, temperature, signal: streamSignal, maxTokens: 4_000 }, onDelta);
        const tail = citationFilter.finish(); full += tail; if (tail) send({ delta: tail });
        const grounded = citationFooter(full, resourceSources);
        if (grounded.text.startsWith(full) && grounded.text.length > full.length) send({ delta: grounded.text.slice(full.length) });
        send({ citations: grounded.citations });
        // Usage is recorded only after the stream completes without error, so
        // aborted or failed generations never consume daily quota.
        await recordUsage(reservationKey, userId);
        send({ done: true });
      } catch (error) {
        await releaseUsage(reservationKey, userId);
        const detail = publicAIError(error);
        send({ error: { code: detail.code, message: detail.message } });
      } finally {
        close();
      }
    },
    cancel() {
      disconnected.abort();
    },
  });

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

function errorResponse(message: string, status: number, code: string) {
  return NextResponse.json({ ok: false, error: { code, message } }, { status });
}
