import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  assertRoomMutationRequest,
  getRoomPrincipal,
  groupStudyErrorResponse,
} from "@/lib/group-study/server";
import { enforceRateLimit, opaqueRateLimitKey } from "@/lib/security/rate-limit";
import { readBoundedJson } from "@/lib/security/request-body";
import { recordAudit } from "@/lib/subscriptions/audit";

export const runtime = "nodejs";
export const maxDuration = 30;

const reportSafetySchema = z
  .object({
    reason: z.enum(["harassment", "spam", "inappropriate", "safety", "other"]),
    details: z.string().trim().max(500).optional(),
    targetParticipantId: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export async function POST(
  request: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  try {
    assertRoomMutationRequest(request);
    const { roomId } = await params;
    const raw = await readBoundedJson(request, 16 * 1024);
    const parsed = reportSafetySchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "Select a valid safety report reason (up to 500 chars details).",
        },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const principal = await getRoomPrincipal(roomId, { allowPending: true });
    await enforceRateLimit(
      opaqueRateLimitKey("group-report", `${roomId}:${principal.id}`),
      "group-report",
      5,
      10 * 60_000,
    );

    const reportId = randomUUID();
    await recordAudit("GROUP_STUDY_SAFETY_REPORT", {
      actorUserId: principal.userId,
      metadata: {
        reportId,
        roomId,
        reporterParticipantId: principal.id,
        reporterRole: principal.role,
        reason: parsed.data.reason,
        targetParticipantId: parsed.data.targetParticipantId ?? null,
        details: parsed.data.details ?? "",
      },
    });

    return NextResponse.json(
      { ok: true, reportId },
      { status: 201, headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return groupStudyErrorResponse(error);
  }
}
