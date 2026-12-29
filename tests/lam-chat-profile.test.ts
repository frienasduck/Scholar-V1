import { beforeEach, describe, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

mock.module("server-only", () => ({}));

let authOk = true;
mock.module("../src/lib/ai/access", () => ({
  checkAssistantAccess: async () =>
    authOk
      ? {
          ok: true,
          user: { id: "user-class9-test", email: "student9@example.com", timezone: "Asia/Kolkata" },
        }
      : {
          ok: false,
          response: new Response(JSON.stringify({ ok: false, error: "Sign in required." }), { status: 401 }),
        },
}));

mock.module("../src/lib/ai/user-provider", () => ({
  getUserAISettings: async () => null,
}));

mock.module("../src/lib/subscriptions/entitlements", () => ({
  resolveUserEntitlements: async () => ({ plan: "FREE", isPlus: false, source: "none" }),
}));

mock.module("../src/lib/security/rate-limit", () => ({
  RateLimitError: class RateLimitError extends Error {
    retryAfterSeconds = 60;
  },
  enforceRateLimit: async () => undefined,
}));

mock.module("../src/lib/resources/service", () => ({
  retrieve: async () => [],
}));

mock.module("../src/lib/db", () => ({
  db: {
    learningProfile: { findUnique: async () => null },
    customEbook: { findFirst: async () => null },
    liveTutorSession: {
      findUnique: async () => null,
      create: async () => ({}),
      update: async () => ({}),
      updateMany: async () => ({}),
    },
    liveTutorMessage: {
      findUnique: async () => null,
      create: async () => ({}),
      upsert: async () => ({}),
    },
  },
}));

mock.module("../src/lib/live-tutor/memory", () => ({
  loadLiveTutorMemoryContext: async () => null,
}));

mock.module("../src/lib/live-tutor/providers", () => ({
  liveTutorProviderStatus: () => [],
  streamLamSmartRoutedText: async ({
    onProviderResolved,
    onDelta,
  }: {
    onProviderResolved?: (meta: { provider: string; model: string; effectiveMode: string; fallbackUsed: boolean }) => void;
    onDelta?: (delta: string) => void;
  }) => {
    onProviderResolved?.({ provider: "groq", model: "openai/gpt-oss-20b", effectiveMode: "auto", fallbackUsed: false });
    onDelta?.("Hello from LAM!");
    return { provider: "groq", model: "openai/gpt-oss-20b" };
  },
}));

const { POST } = await import("../src/app/api/lam/chat/route");

function makeLamRequest(body: Record<string, unknown>) {
  return new NextRequest("https://scholar-staging.vercel.app/api/lam/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function validPayload(scholarClass: 9 | 10 | 11, profileId: string = `class-${scholarClass}`, message = "yoo") {
  return {
    profileId,
    message,
    inputMode: "text",
    assistantMode: "general",
    pageContext: {
      profileId,
      profileName: `Class ${scholarClass}`,
      scholarClass,
      currentView: "lam",
      currentRoute: "/lam",
    },
    messages: [],
    responseDetail: "balanced",
    routingMode: "auto",
  };
}

describe("POST /api/lam/chat profile matching", () => {
  beforeEach(() => {
    authOk = true;
  });

  test("accepts Class 9 requests (previously broken by slice(-2) returning '-9')", async () => {
    const res = await POST(makeLamRequest(validPayload(9, "class-9", "yoo")));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Hello from LAM!");
  });

  test("accepts Class 10 requests cleanly", async () => {
    const res = await POST(makeLamRequest(validPayload(10, "class-10", "explain ohms law")));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Hello from LAM!");
  });

  test("accepts Class 11 requests cleanly", async () => {
    const res = await POST(makeLamRequest(validPayload(11, "class-11", "hlo")));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Hello from LAM!");
  });

  test("rejects mismatched profileId vs scholarClass with 400", async () => {
    const payload = validPayload(11, "class-9", "hlo");
    const res = await POST(makeLamRequest(payload));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { ok: boolean; error: string };
    expect(json.ok).toBe(false);
    expect(json.error).toBe("Invalid or profile-mismatched LAM request.");
  });

  test("rejects mismatched top-level profileId vs pageContext.profileId with 400", async () => {
    const payload = validPayload(9, "class-9", "yoo");
    payload.profileId = "class-11";
    const res = await POST(makeLamRequest(payload));
    expect(res.status).toBe(400);
  });

  test("preserves auth gate when unauthenticated", async () => {
    authOk = false;
    const res = await POST(makeLamRequest(validPayload(9, "class-9", "yoo")));
    expect(res.status).toBe(401);
  });
});
