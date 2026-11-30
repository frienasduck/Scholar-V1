import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

const priorAndroidId = process.env.GOOGLE_ANDROID_SERVER_CLIENT_ID;
const priorSecret = process.env.AUTH_SESSION_SECRET;
process.env.GOOGLE_ANDROID_SERVER_CLIENT_ID = "android-backend-web-client-id.apps.googleusercontent.com";
process.env.AUTH_SESSION_SECRET = "unit-test-session-secret-minimum-32-chars";

afterAll(() => {
  if (priorAndroidId === undefined) delete process.env.GOOGLE_ANDROID_SERVER_CLIENT_ID;
  else process.env.GOOGLE_ANDROID_SERVER_CLIENT_ID = priorAndroidId;
  if (priorSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
  else process.env.AUTH_SESSION_SECRET = priorSecret;
});

mock.module("server-only", () => ({}));

const headerMap = new Map<string, string>();
const cookieMap = new Map<string, string>();
mock.module("next/headers", () => ({
  cookies: async () => ({
    get: (k: string) => (cookieMap.has(k) ? { value: cookieMap.get(k)! } : undefined),
    set: (k: string, v: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0) cookieMap.delete(k);
      else cookieMap.set(k, v);
    },
    delete: (k: string) => cookieMap.delete(k),
  }),
  headers: async () => ({
    get: (k: string) => headerMap.get(k.toLowerCase()) ?? null,
  }),
}));

let configuredAndroidId: string | null = process.env.GOOGLE_ANDROID_SERVER_CLIENT_ID!;
mock.module("../src/lib/auth/config", () => ({
  authBaseUrl: () => "https://scholar.example",
  googleConfigured: () => true,
  googleAndroidServerClientId: () => configuredAndroidId,
  mobileGoogleConfigured: () => Boolean(configuredAndroidId),
  authEmailConfigured: () => true,
  publicAuthConfig: () => ({
    registrationEnabled: true,
    googleConfigured: true,
    mobileGoogleConfigured: Boolean(configuredAndroidId),
    androidGoogleServerClientId: configuredAndroidId,
    passwordResetConfigured: true,
    emailVerificationConfigured: true,
  }),
}));

let mockTokenPayload: Record<string, unknown> | null = null;
let throwVerifyError = false;
mock.module("google-auth-library", () => ({
  CodeChallengeMethod: { S256: "S256" },
  OAuth2Client: class {
    async verifyIdToken({ idToken, audience }: { idToken: string; audience: string }) {
      if (throwVerifyError || !mockTokenPayload || !idToken.startsWith("valid.")) {
        throw new Error("Invalid ID token signature");
      }
      if (mockTokenPayload.aud !== audience) {
        throw new Error("Wrong audience");
      }
      return { getPayload: () => mockTokenPayload };
    }
  },
}));

type MockUser = {
  id: string;
  email: string;
  name: string | null;
  role: "USER" | "ADMIN";
  coins: number;
  sessionVersion: number;
  currentScholarClass: number;
  emailVerifiedAt: Date | null;
};

let users: MockUser[] = [];
let oauthAccounts: Array<{ provider: string; providerAccountId: string; userId: string }> = [];
let sessions: Array<{ id: string; tokenHash: string; userId: string; expiresAt: Date }> = [];
let attemptHashes = new Set<string>();
let clearedAudit = false;

const dbMock = {
  user: {
    findUnique: async ({ where }: { where: { id?: string; email?: string } }) => {
      const found = users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null;
      if (!found) return null;
      return {
        ...found,
        oauthAccounts: oauthAccounts.filter((o) => o.userId === found.id),
      };
    },
    create: async ({ data }: { data: { email: string; name?: string; currentScholarClass?: number; oauthAccounts?: { create: { provider: string; providerAccountId: string } } } }) => {
      const id = `user_${users.length + 1}`;
      const row: MockUser = {
        id,
        email: data.email,
        name: data.name ?? "Scholar",
        role: "USER",
        coins: 0,
        sessionVersion: 1,
        currentScholarClass: data.currentScholarClass ?? 11,
        emailVerifiedAt: new Date(),
      };
      users.push(row);
      if (data.oauthAccounts?.create) {
        oauthAccounts.push({ ...data.oauthAccounts.create, userId: id });
      }
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<MockUser> }) => {
      const found = users.find((u) => u.id === where.id);
      if (found) Object.assign(found, data);
      return found;
    },
    delete: async ({ where }: { where: { id: string } }) => {
      users = users.filter((u) => u.id !== where.id);
      oauthAccounts = oauthAccounts.filter((o) => o.userId !== where.id);
      sessions = sessions.filter((s) => s.userId !== where.id);
      return { id: where.id };
    },
  },
  oAuthAccount: {
    findUnique: async ({ where }: { where: { provider_providerAccountId?: { provider: string; providerAccountId: string }; userId_provider?: { userId: string; provider: string } } }) => {
      if (where.provider_providerAccountId) {
        return (
          oauthAccounts.find(
            (o) =>
              o.provider === where.provider_providerAccountId!.provider &&
              o.providerAccountId === where.provider_providerAccountId!.providerAccountId,
          ) ?? null
        );
      }
      if (where.userId_provider) {
        return (
          oauthAccounts.find(
            (o) => o.userId === where.userId_provider!.userId && o.provider === where.userId_provider!.provider,
          ) ?? null
        );
      }
      return null;
    },
    create: async ({ data }: { data: { provider: string; providerAccountId: string; userId: string } }) => {
      oauthAccounts.push(data);
      return data;
    },
  },
  oAuthAttempt: {
    deleteMany: async () => ({ count: 0 }),
    create: async ({ data }: { data: { stateHash: string } }) => {
      if (attemptHashes.has(data.stateHash)) {
        const err = new Error("Duplicate") as Error & { code: string };
        err.code = "P2002";
        throw err;
      }
      attemptHashes.add(data.stateHash);
      return data;
    },
  },
  session: {
    create: async ({ data }: { data: { tokenHash: string; userId: string; expiresAt: Date } }) => {
      const row = { id: `sess_${sessions.length + 1}`, ...data };
      sessions.push(row);
      return row;
    },
    findUnique: async ({ where }: { where: { tokenHash: string } }) => {
      const sess = sessions.find((s) => s.tokenHash === where.tokenHash);
      if (!sess) return null;
      const u = users.find((x) => x.id === sess.userId);
      return u ? { id: sess.id, expiresAt: sess.expiresAt, user: { ...u, timezone: "Asia/Kolkata", plusBonusGrantedAt: null, createdAt: new Date(), updatedAt: new Date() } } : null;
    },
    deleteMany: async ({ where }: { where: { tokenHash?: string } }) => {
      const before = sessions.length;
      if (where.tokenHash) sessions = sessions.filter((s) => s.tokenHash !== where.tokenHash);
      return { count: before - sessions.length };
    },
    delete: async ({ where }: { where: { id: string } }) => {
      sessions = sessions.filter((s) => s.id !== where.id);
      return { id: where.id };
    },
  },
  scholarPaymentRequest: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
  scholarSubscription: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
  auditEvent: {
    updateMany: async () => {
      clearedAudit = true;
      return { count: 0 };
    },
  },
  coinLedger: { deleteMany: async () => ({ count: 0 }) },
  $queryRaw: async () => [],
};
const txProxy = { ...dbMock, $transaction: async <T>(fn: (tx: typeof dbMock) => Promise<T>) => fn(dbMock) };

mock.module("../src/lib/db", () => ({ db: txProxy }));
mock.module("../src/lib/security/rate-limit", () => ({
  enforceRateLimit: async () => {},
  requestRateLimitKey: () => "ip-key",
  RateLimitError: class extends Error { retryAfterSeconds = 60; },
}));
mock.module("../src/lib/subscriptions/entitlements", () => ({
  resolveUserEntitlements: async () => ({
    plan: "FREE",
    entitlements: ["class_11_access", "class_9_access", "lam_ai"],
    entitlementsLoaded: true,
  }),
}));

const { extractBearerAuthToken, getSessionUser } = await import("../src/lib/auth/session");
const { POST: mobileGooglePost } = await import("../src/app/api/auth/mobile/google/route");
const { DELETE: deleteAccount } = await import("../src/app/api/auth/account/route");

beforeEach(() => {
  configuredAndroidId = "android-backend-web-client-id.apps.googleusercontent.com";
  throwVerifyError = false;
  users = [];
  oauthAccounts = [];
  sessions = [];
  attemptHashes.clear();
  cookieMap.clear();
  headerMap.clear();
  clearedAudit = false;

  const nowSec = Math.floor(Date.now() / 1000);
  const rawNonce = "mobile_nonce_value_1234567890_abcdef";
  mockTokenPayload = {
    iss: "https://accounts.google.com",
    aud: configuredAndroidId,
    sub: "google-sub-android-001",
    iat: nowSec - 15,
    exp: nowSec + 600,
    nonce: createHash("sha256").update(rawNonce).digest("hex"),
    email: "student@example.edu",
    email_verified: true,
    name: "Aarav Student",
  };
});

describe("mobile Google auth, dual bearer session & account deletion", () => {
  test("extractBearerAuthToken validates format cleanly", () => {
    expect(extractBearerAuthToken("Bearer abcDEF_1234567890-xyz987654321012")).toBe("abcDEF_1234567890-xyz987654321012");
    expect(extractBearerAuthToken("Bearer short")).toBeNull();
    expect(extractBearerAuthToken("Basic something")).toBeNull();
    expect(extractBearerAuthToken(null)).toBeNull();
  });

  test("rejects when GOOGLE_ANDROID_SERVER_CLIENT_ID is missing", async () => {
    configuredAndroidId = null;
    const req = new Request("https://scholar.example/api/auth/mobile/google", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Scholar-Client": "android" },
      body: JSON.stringify({ idToken: "valid." + "a".repeat(60), rawNonce: "mobile_nonce_value_1234567890_abcdef" }),
    });
    const res = await mobileGooglePost(req as never);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("GOOGLE_ANDROID_NOT_CONFIGURED");
  });

  test("verifies Android Google ID token, hashes nonce, prevents replay, and restores Bearer session", async () => {
    const rawNonce = "mobile_nonce_value_1234567890_abcdef";
    const idToken = "valid." + "b".repeat(80);
    const req = new Request("https://scholar.example/api/auth/mobile/google", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Scholar-Client": "android" },
      body: JSON.stringify({ idToken, rawNonce, intent: "signin" }),
    });
    const res = await mobileGooglePost(req as never);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.authenticated).toBe(true);
    expect(data.user.email).toBe("student@example.edu");
    expect(typeof data.sessionToken).toBe("string");
    expect(data.sessionToken.length).toBeGreaterThanOrEqual(32);

    // Dual session lookup works strictly via Authorization: Bearer even without cookies!
    cookieMap.clear();
    headerMap.set("authorization", `Bearer ${data.sessionToken}`);
    const resolvedUser = await getSessionUser();
    expect(resolvedUser?.email).toBe("student@example.edu");

    // Replaying the same ID token must be rejected
    const replayReq = new Request("https://scholar.example/api/auth/mobile/google", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Scholar-Client": "android" },
      body: JSON.stringify({ idToken, rawNonce, intent: "signin" }),
    });
    const replayRes = await mobileGooglePost(replayReq as never);
    expect(replayRes.status).toBe(401);
    expect((await replayRes.json()).error).toBe("GOOGLE_REPLAY");
  });

  test("rejects tampered tokens and unmerged existing email without account overwrite", async () => {
    throwVerifyError = true;
    const badRes = await mobileGooglePost(
      new Request("https://scholar.example/api/auth/mobile/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "tampered." + "c".repeat(60), rawNonce: "mobile_nonce_value_1234567890_abcdef" }),
      }) as never,
    );
    expect(badRes.status).toBe(401);

    throwVerifyError = false;
    users.push({
      id: "existing-email-user",
      email: "student@example.edu",
      name: "Existing",
      role: "USER",
      coins: 120,
      sessionVersion: 1,
      currentScholarClass: 11,
      emailVerifiedAt: null,
    });
    const conflictRes = await mobileGooglePost(
      new Request("https://scholar.example/api/auth/mobile/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "valid." + "d".repeat(60), rawNonce: "mobile_nonce_value_1234567890_abcdef" }),
      }) as never,
    );
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()).error).toBe("GOOGLE_LINK_REQUIRED");
  });

  test("DELETE /api/auth/account requires confirmation, cleans FKs, deletes user & clears session", async () => {
    const rawNonce = "mobile_nonce_value_1234567890_abcdef";
    const signRes = await mobileGooglePost(
      new Request("https://scholar.example/api/auth/mobile/google", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Scholar-Client": "android" },
        body: JSON.stringify({ idToken: "valid." + "e".repeat(60), rawNonce }),
      }) as never,
    );
    const { sessionToken } = await signRes.json();
    headerMap.set("authorization", `Bearer ${sessionToken}`);

    const badDelete = await deleteAccount(
      new Request("https://scholar.example/api/auth/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "NOPE" }),
      }) as never,
    );
    expect(badDelete.status).toBe(400);
    expect(users).toHaveLength(1);

    const okDelete = await deleteAccount(
      new Request("https://scholar.example/api/auth/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "DELETE" }),
      }) as never,
    );
    expect(okDelete.status).toBe(200);
    expect(clearedAudit).toBe(true);
    expect(users).toHaveLength(0);
    expect(sessions).toHaveLength(0);
  });
});
