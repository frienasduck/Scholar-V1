import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser } from "@/lib/auth/session";
import { enforceRateLimit, opaqueRateLimitKey, RateLimitError } from "@/lib/security/rate-limit";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import {
  reconcileWorkspaceMutation,
  serializeWorkspaceDocument,
  workspaceSyncPushSchema,
  type SerializedWorkspaceDocument,
} from "@/lib/v2/workspace-sync";

export const runtime = "nodejs";
export const maxDuration = 30;

function parseClassParam(raw: string | null, fallbackClass: number): 9 | 11 | null {
  if (!raw || raw.trim() === "") return fallbackClass === 9 ? 9 : 11;
  const parsed = Number(raw);
  if (parsed === 9 || parsed === 11) return parsed;
  return null;
}

export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, error: "Authentication required." },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const { searchParams } = new URL(request.url);
  const scholarClass = parseClassParam(searchParams.get("scholarClass"), user.currentScholarClass);
  if (!scholarClass) {
    return NextResponse.json(
      { ok: false, error: "Invalid scholarClass parameter. Expected 9 or 11." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const rawSince = searchParams.get("sinceMs");
  const parsedSince = rawSince ? Number(rawSince) : 0;
  if (!Number.isFinite(parsedSince) || parsedSince < 0) {
    return NextResponse.json(
      { ok: false, error: "Invalid sinceMs parameter." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const sinceFloor = Math.trunc(parsedSince);

  const rows = await db.userWorkspaceDocument.findMany({
    where: {
      userId: user.id,
      scholarClass,
      clientUpdatedAtMs: sinceFloor <= 0 ? { gte: BigInt(0) } : { gt: BigInt(sinceFloor) },
    },
    orderBy: [{ clientUpdatedAtMs: "asc" }, { id: "asc" }],
    take: 500,
  });

  return NextResponse.json(
    {
      ok: true,
      scholarClass,
      serverTimeMs: Date.now(),
      documents: rows.map(serializeWorkspaceDocument),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, error: "Authentication required." },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  try {
    await enforceRateLimit(
      opaqueRateLimitKey("workspace-sync", user.id),
      "workspace-sync",
      60,
      60_000,
    );
  } catch (error) {
    if (error instanceof RateLimitError) {
      return NextResponse.json(
        { ok: false, error: "Too many sync requests. Please wait briefly." },
        { status: 429, headers: { "Retry-After": String(error.retryAfterSeconds), "Cache-Control": "private, no-store" } },
      );
    }
    throw error;
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, 2 * 1024 * 1024);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json(
        { ok: false, error: error.message },
        { status: error.status, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return NextResponse.json(
      { ok: false, error: "Invalid sync JSON body." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const parsed = workspaceSyncPushSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: "Invalid workspace sync payload (check collection, scholarClass, or document size)." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const { scholarClass, documents } = parsed.data;
  const applied: SerializedWorkspaceDocument[] = [];
  const conflicts: Array<{
    collection: string;
    documentId: string;
    reason: string;
    serverDocument: SerializedWorkspaceDocument;
  }> = [];

  await db.$transaction(async (tx) => {
    for (const item of documents) {
      const existing = await tx.userWorkspaceDocument.findUnique({
        where: {
          userId_scholarClass_collection_documentId: {
            userId: user.id,
            scholarClass,
            collection: item.collection,
            documentId: item.documentId,
          },
        },
      });

      const decision = reconcileWorkspaceMutation(existing, item);
      if (decision.action === "conflict") {
        conflicts.push({
          collection: item.collection,
          documentId: item.documentId,
          reason: decision.reason,
          serverDocument: decision.serverDocument,
        });
        continue;
      }

      const saved = existing
        ? await tx.userWorkspaceDocument.update({
            where: { id: existing.id },
            data: {
              payloadJson: item.payloadJson,
              deleted: item.deleted,
              revision: decision.nextRevision,
              clientUpdatedAtMs: BigInt(item.updatedAtMs),
            },
          })
        : await tx.userWorkspaceDocument.create({
            data: {
              userId: user.id,
              scholarClass,
              collection: item.collection,
              documentId: item.documentId,
              payloadJson: item.payloadJson,
              deleted: item.deleted,
              revision: decision.nextRevision,
              clientUpdatedAtMs: BigInt(item.updatedAtMs),
            },
          });

      applied.push(serializeWorkspaceDocument(saved));
    }
  });

  return NextResponse.json(
    {
      ok: true,
      scholarClass,
      serverTimeMs: Date.now(),
      applied,
      conflicts,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
