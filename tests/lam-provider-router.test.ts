import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

const {
  buildLamModelCatalogue,
  classifyLamRoutingMode,
  getDailyLamMessageLimit,
  getProviderRegistry,
  providerHealthTracker,
  resetLamStreamSlotsForTests,
  resolveSmartRouterCandidates,
  stripStudentPiiForProvider,
  tryAcquireLamStreamSlot,
} = await import("../src/lib/ai/provider-registry");

const { streamLamSmartRoutedText } = await import("../src/lib/live-tutor/providers");

const originalFetch = globalThis.fetch;
const envKeys = [
  "NODE_ENV",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "GROQ_REASONING_MODEL",
  "GEMINI_API_KEY",
  "LAM_PROVIDER_GEMINI_ENABLED",
  "NVIDIA_API_KEY",
  "NVIDIA_TEXT_API_KEY",
  "NVIDIA_TEXT_BASE_URL",
  "NVIDIA_TEXT_MODEL",
  "LAM_PROVIDER_NVIDIA_ENABLED",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "LAM_PROVIDER_CLOUDFLARE_ENABLED",
] as const;
const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

beforeEach(() => {
  providerHealthTracker.resetForTests();
  resetLamStreamSlotsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  providerHealthTracker.resetForTests();
  resetLamStreamSlotsForTests();
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else (process.env as Record<string, string | undefined>)[k] = savedEnv[k];
  }
});

describe("LAM multi-provider registry, compliance gates, router & cooldown fallback", () => {
  test("gates Gemini (18+) and NVIDIA Trial (non-commercial) off in student production without explicit opt-in", () => {
    const prodEnv = {
      NODE_ENV: "production",
      GROQ_API_KEY: "gsk_test",
      GEMINI_API_KEY: "AIza_test",
      NVIDIA_API_KEY: "nvapi_test",
      CLOUDFLARE_ACCOUNT_ID: "cf_acc",
      CLOUDFLARE_API_TOKEN: "cf_tok",
      LAM_PROVIDER_CLOUDFLARE_ENABLED: "true",
    } as unknown as NodeJS.ProcessEnv;

    const reg = getProviderRegistry(prodEnv);
    expect(reg.find((r) => r.id === "groq")?.enabled).toBe(true);
    expect(reg.find((r) => r.id === "cloudflare")?.enabled).toBe(true);
    expect(reg.find((r) => r.id === "gemini")?.enabled).toBe(false);
    expect(reg.find((r) => r.id === "gemini")?.disabledReason).toContain("18+");
    expect(reg.find((r) => r.id === "nvidia")?.enabled).toBe(false);
    expect(reg.find((r) => r.id === "nvidia")?.disabledReason).toContain("non-commercial");

    const cat = buildLamModelCatalogue({ plan: "FREE", env: prodEnv });
    expect(cat.some((c) => c.id === "auto" && c.available)).toBe(true);
    expect(cat.some((c) => c.id === "flash" && c.available)).toBe(true);
    expect(cat.some((c) => c.id === "think" && c.available)).toBe(true);
    expect(cat.find((c) => c.id === "gemini")?.available).toBe(false);
  });

  test("classifies complexity into flash vs think vs vision", () => {
    expect(classifyLamRoutingMode({ prompt: "What is the SI unit of force?", assistantMode: "general" })).toBe("flash");
    expect(classifyLamRoutingMode({ prompt: "Derive the work-energy theorem step by step.", assistantMode: "general" })).toBe("think");
    expect(classifyLamRoutingMode({ prompt: "Solve this", assistantMode: "doubt-solver" })).toBe("think");
    expect(classifyLamRoutingMode({ prompt: "Summarize", assistantMode: "ebook-companion", hasLargeContext: true })).toBe("vision");
    expect(classifyLamRoutingMode({ requestedMode: "think", prompt: "Hi", assistantMode: "general" })).toBe("think");
  });

  test("prioritizes reasoning model for think and skips cooled-down providers", () => {
    const env = {
      NODE_ENV: "production",
      GROQ_API_KEY: "gsk_test",
      GROQ_MODEL: "openai/gpt-oss-20b",
      GROQ_REASONING_MODEL: "openai/gpt-oss-120b",
      CLOUDFLARE_ACCOUNT_ID: "cf_acc",
      CLOUDFLARE_API_TOKEN: "cf_tok",
      LAM_PROVIDER_CLOUDFLARE_ENABLED: "true",
    } as unknown as NodeJS.ProcessEnv;

    const thinkCandidates = resolveSmartRouterCandidates({ effectiveMode: "think", platformPremium: false, env });
    expect(thinkCandidates[0]).toMatchObject({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(thinkCandidates.some((c) => c.provider === "cloudflare")).toBe(true);

    providerHealthTracker.recordFailure("groq", { status: 429, retryAfterSec: 45 });
    const healthyOnly = resolveSmartRouterCandidates({ effectiveMode: "flash", platformPremium: false, env });
    expect(healthyOnly[0]?.provider).toBe("cloudflare");
  });

  test("streamLamSmartRoutedText automatically falls back from rate-limited Groq to Cloudflare Workers AI cleanly", async () => {
    process.env.GROQ_API_KEY = "test-groq";
    process.env.GROQ_MODEL = "openai/gpt-oss-20b";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acc123";
    process.env.CLOUDFLARE_API_TOKEN = "cf_tok";
    process.env.LAM_PROVIDER_CLOUDFLARE_ENABLED = "true";
    delete process.env.GEMINI_API_KEY;
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_TEXT_API_KEY;

    const deltas: string[] = [];
    let resolvedInfo = null as { provider: string; fallbackUsed: boolean } | null;
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("api.groq.com")) {
        return new Response('{"error":{"message":"Rate limit reached"}}', {
          status: 429,
          headers: { "content-type": "application/json", "Retry-After": "45" },
        });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"Newton\'s 2nd Law: F = ma"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

    const result = await streamLamSmartRoutedText({
      requestedProvider: "auto",
      routingMode: "flash",
      assistantMode: "general",
      prompt: "State Newton's second law",
      platformPremium: false,
      messages: [{ role: "user", content: "State Newton's second law" }],
      signal: AbortSignal.timeout(5_000),
      onProviderResolved: (info) => { resolvedInfo = info; },
      onDelta: (d) => deltas.push(d),
    });

    expect(result.provider).toBe("cloudflare");
    expect(result.fallbackUsed).toBe(true);
    expect(resolvedInfo?.fallbackUsed).toBe(true);
    expect(deltas.join("")).toContain("F = ma");
    expect(providerHealthTracker.isCoolingDown("groq")).toBe(true);
  });

  test("redacts student emails cleanly and enforces concurrency & daily quota helpers", () => {
    expect(stripStudentPiiForProvider("Email me at aarav@school.in about F = ma", "aarav@school.in")).toBe(
      "Email me at [student-email-redacted] about F = ma",
    );
    expect(getDailyLamMessageLimit(false)).toBeGreaterThanOrEqual(1);
    expect(getDailyLamMessageLimit(true)).toBeGreaterThan(getDailyLamMessageLimit(false));

    const r1 = tryAcquireLamStreamSlot("u1", 2);
    const r2 = tryAcquireLamStreamSlot("u1", 2);
    const r3 = tryAcquireLamStreamSlot("u1", 2);
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(r3).toBeNull();
    r1!();
    const r4 = tryAcquireLamStreamSlot("u1", 2);
    expect(r4).not.toBeNull();
    r2!();
    r4!();
  });
});
