import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { clearAuthSession, getSessionUser } from "@/lib/auth/session";
import { publicAuthConfig } from "@/lib/auth/config";
import { AuthFlowError, authFlowErrorResponse } from "@/lib/auth/flow-errors";
import { assertAuthMutation } from "@/lib/auth/request-security";
import { enforceRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import { cookies } from "next/headers";
import { USER_AI_COOKIE } from "@/lib/ai/user-provider";

const deleteSchema = z
  .object({
    confirmation: z.literal("DELETE"),
  })
  .strict();

export async function GET() {
  try {
    const user = await getSessionUser();
    if (!user) throw new AuthFlowError("SIGN_IN_REQUIRED", "Sign in to manage your account.", 401);
    const account = await db.user.findUnique({
      where: { id: user.id },
      select: { emailVerifiedAt: true, oauthAccounts: { select: { provider: true } } },
    });
    return NextResponse.json(
      {
        ...publicAuthConfig(),
        emailVerified: Boolean(account?.emailVerifiedAt),
        googleConnected: account?.oauthAccounts.some((item) => item.provider === "google") ?? false,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return authFlowErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    assertAuthMutation(request);
    const user = await getSessionUser();
    if (!user) throw new AuthFlowError("SIGN_IN_REQUIRED", "Sign in to delete your account.", 401);
    await enforceRateLimit(`account-delete:${user.id}`, "account-delete", 5, 60 * 60 * 1000);
    const parsed = deleteSchema.safeParse(await readBoundedJson(request, 2 * 1024));
    if (!parsed.success) {
      throw new AuthFlowError("CONFIRMATION_REQUIRED", 'Send {"confirmation":"DELETE"} to delete your account.', 400);
    }

    await db.$transaction(async (tx) => {
      await tx.scholarPaymentRequest.updateMany({ where: { reviewedByUserId: user.id }, data: { reviewedByUserId: null } });
      await tx.scholarSubscription.updateMany({ where: { approvedByUserId: user.id }, data: { approvedByUserId: null } });
      await tx.auditEvent.updateMany({ where: { actorUserId: user.id }, data: { actorUserId: null } });
      await tx.auditEvent.updateMany({ where: { targetUserId: user.id }, data: { targetUserId: null } });
      await tx.coinLedger.deleteMany({ where: { userId: user.id } });
      await tx.scholarSubscription.deleteMany({ where: { userId: user.id } });
      await tx.scholarPaymentRequest.deleteMany({ where: { userId: user.id } });
      await tx.user.delete({ where: { id: user.id } });
    });

    await clearAuthSession();
    (await cookies()).delete(USER_AI_COOKIE);
    return NextResponse.json({ ok: true, deleted: true }, { headers: { "Cache-Control": "no-store" } });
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
