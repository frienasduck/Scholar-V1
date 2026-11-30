import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

let currentPrincipal: {
  id: string;
  role: "host" | "participant";
  userId?: string;
} | null = null;
let rejectOrigin = false;
let rateLimited = false;
const auditCalls: Array<{ eventType: string; metadata: Record<string, unknown> | undefined }> = [];

class MockGroupStudyError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = "GROUP_STUDY_ERROR",
  ) {
    super(message);
  }
}

mock.module("../src/lib/group-study/server", () => ({
  GroupStudyError: MockGroupStudyError,
  assertRoomMutationRequest: () => {
    if (rejectOrigin) throw new MockGroupStudyError("This request is not allowed.", 403, "INVALID_ORIGIN");
  },
  getRoomPrincipal: async (roomId: string) => {
    if (!currentPrincipal) throw new MockGroupStudyError("Join this study room with its invite code.", 401, "AUTH_REQUIRED");
    if (roomId === "missing_room") throw new MockGroupStudyError("Study room not found.", 404, "ROOM_NOT_FOUND");
    return currentPrincipal;
  },
  groupStudyErrorResponse: (error: unknown) => {
    if (error instanceof MockGroupStudyError) {
      return Response.json({ ok: false, error: error.code, message: error.message }, { status: error.status });
    }
    if (error instanceof Error && "retryAfterSeconds" in error) {
      return Response.json(
        { ok: false, error: "RATE_LIMITED", message: "Too many attempts." },
        { status: 429, headers: { "Retry-After": String((error as { retryAfterSeconds: number }).retryAfterSeconds) } },
      );
    }
    return Response.json({ ok: false, error: "INTERNAL" }, { status: 500 });
  },
}));

mock.module("../src/lib/security/rate-limit", () => ({
  RateLimitError: class extends Error {
    retryAfterSeconds = 600;
  },
  opaqueRateLimitKey: (ns: string, val: string) => `${ns}:${val}`,
  enforceRateLimit: async () => {
    if (rateLimited) {
      throw new (class extends Error {
        retryAfterSeconds = 600;
      })("Rate limited");
    }
  },
}));

mock.module("../src/lib/subscriptions/audit", () => ({
  recordAudit: async (eventType: string, input: { metadata?: Record<string, unknown> }) => {
    auditCalls.push({ eventType, metadata: input.metadata });
  },
}));

const { POST } = await import("../src/app/api/group-study/rooms/[roomId]/report/route");

describe("POST /api/group-study/rooms/[roomId]/report", () => {
  beforeEach(() => {
    currentPrincipal = { id: "part_1", role: "participant" };
    rejectOrigin = false;
    rateLimited = false;
    auditCalls.length = 0;
  });

  test("rejects invalid reason with 400 and unauthenticated caller with 401", async () => {
    const badRes = await POST(
      new Request("https://scholar.example/api/group-study/rooms/room_12345678/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "bogus" }),
      }),
      { params: Promise.resolve({ roomId: "room_12345678" }) },
    );
    expect(badRes.status).toBe(400);

    currentPrincipal = null;
    const unauthRes = await POST(
      new Request("https://scholar.example/api/group-study/rooms/room_12345678/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "harassment" }),
      }),
      { params: Promise.resolve({ roomId: "room_12345678" }) },
    );
    expect(unauthRes.status).toBe(401);
  });

  test("records safety report via recordAudit and enforces rate limit", async () => {
    const okRes = await POST(
      new Request("https://scholar.example/api/group-study/rooms/room_12345678/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "safety",
          targetParticipantId: "part_9",
          details: "Off-topic spam in chat",
        }),
      }),
      { params: Promise.resolve({ roomId: "room_12345678" }) },
    );
    expect(okRes.status).toBe(201);
    const body = (await okRes.json()) as { ok: boolean; reportId: string };
    expect(body.ok).toBe(true);
    expect(body.reportId.length).toBeGreaterThan(10);
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0]?.eventType).toBe("GROUP_STUDY_SAFETY_REPORT");
    expect(auditCalls[0]?.metadata?.targetParticipantId).toBe("part_9");

    rateLimited = true;
    const throttled = await POST(
      new Request("https://scholar.example/api/group-study/rooms/room_12345678/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "spam" }),
      }),
      { params: Promise.resolve({ roomId: "room_12345678" }) },
    );
    expect(throttled.status).toBe(429);
  });
});
