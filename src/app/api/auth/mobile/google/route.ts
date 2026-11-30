import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { resolveGoogleAccount, verifyMobileGoogleIdToken } from "@/lib/auth/google";
import { createAuthSession, currentAuthSessionHash, getSessionUser } from "@/lib/auth/session";
import { assertAuthMutation } from "@/lib/auth/request-security";
import { AuthFlowError, authFlowErrorResponse } from "@/lib/auth/flow-errors";
import { enforceRateLimit, requestRateLimitKey, RateLimitError } from "@/lib/security/rate-limit";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import { resolveUserEntitlements } from "@/lib/subscriptions/entitlements";

const schema = z
  .object({
    idToken: z.string().trim().min(40).max(4096),
    rawNonce: z.string().trim().min(16).max(256),
    intent: z.enum(["signin", "link"]).default("signin"),
  })
  .strict();

export async function POST(request: NextRequest) {
  try {
    assertAuthMutation(request);
    await enforceRateLimit(requestRateLimitKey(request, "mobile-google-ip"), "mobile-google-ip", 30, 15 * 60 * 1000);
    const parsed = schema.safeParse(await readBoundedJson(request, 8 * 1024));
    if (!parsed.success) {
      throw new AuthFlowError("VALIDATION_ERROR", "Valid Google ID token and nonce are required.", 400);
    }

    const { idToken, rawNonce, intent } = parsed.data;
    let linkUserId: string | null = null;
    let linkSessionHash: string | null = null;
    if (intent === "link") {
      const currentUser = await getSessionUser();
      linkSessionHash = await currentAuthSessionHash();
      if (!currentUser || !linkSessionHash) {
        throw new AuthFlowError("SIGN_IN_REQUIRED", "Sign in to your existing Scholar account before connecting Google.", 401);
      }
      linkUserId = currentUser.id;
    }

    const identity = await verifyMobileGoogleIdToken(idToken, rawNonce, intent, linkUserId);
    const account = await resolveGoogleAccount(identity, linkUserId, linkSessionHash);
    const user = await db.user.findUnique({
      where: { id: account.id },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        coins: true,
        sessionVersion: true,
        currentScholarClass: true,
      },
    });
    if (!user) {
      throw new AuthFlowError("GOOGLE_FAILED", "Scholar account could not be loaded.", 500);
    }

    const session = (await createAuthSession(user)) as { token?: string; expiresAt?: Date } | undefined;
    const access = await resolveUserEntitlements(user.id).catch(() => null);
    const isAndroid = request.headers.get("x-scholar-client")?.trim().toLowerCase() === "android";

    return NextResponse.json(
      {
        ok: true,
        authenticated: true,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          coins: user.coins,
          currentScholarClass: user.currentScholarClass,
        },
        ...(access ? { plan: access.plan, entitlements: access.entitlements, developerMode: access.plan === "DEVELOPER" } : {}),
        ...(session?.expiresAt ? { sessionExpiresAt: session.expiresAt.toISOString() } : {}),
        ...(isAndroid && session?.token ? { sessionToken: session.token } : {}),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
    }
    if (error instanceof RateLimitError) {
      return NextResponse.json(
        { error: "RATE_LIMITED", message: error.message },
        { status: 429, headers: { "Retry-After": String(error.retryAfterSeconds) } },
      );
    }
    return authFlowErrorResponse(error);
  }
}
