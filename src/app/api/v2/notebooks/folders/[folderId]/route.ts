import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import { NOTEBOOK_HEADERS, notebookJsonError, requireNotebookSession } from "@/lib/notebooks/auth";
import { notebookFolderPatchSchema } from "@/lib/notebooks/contracts";

export const runtime = "nodejs";
export const maxDuration = 30;

type Context = { params: Promise<{ folderId: string }> };

export async function PATCH(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { folderId } = await context.params;

  const existing = await db.notebookFolder.findFirst({
    where: { id: folderId, userId: session.user.id, deletedAt: null },
  });
  if (!existing) {
    return notebookJsonError("FOLDER_NOT_FOUND", "Folder not found.", 404);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, 16 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read folder update payload.", 400);
  }

  const parsed = notebookFolderPatchSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_FOLDER_PATCH", "Invalid folder fields.", 400);
  }

  const updated = await db.notebookFolder.update({
    where: { id: existing.id },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.colorToken !== undefined ? { colorToken: parsed.data.colorToken } : {}),
      updatedAtMs: BigInt(parsed.data.updatedAtMs ?? Date.now()),
      revision: { increment: 1 },
    },
  });

  return NextResponse.json(
    {
      ok: true,
      folder: {
        id: updated.id,
        name: updated.name,
        colorToken: updated.colorToken,
        updatedAtMs: Number(updated.updatedAtMs),
        revision: updated.revision,
      },
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function DELETE(request: NextRequest, context: Context) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;
  const { folderId } = await context.params;

  const existing = await db.notebookFolder.findFirst({
    where: { id: folderId, userId: session.user.id, deletedAt: null },
  });
  if (!existing) {
    return notebookJsonError("FOLDER_NOT_FOUND", "Folder not found.", 404);
  }

  await db.$transaction([
    db.studyNotebook.updateMany({
      where: { userId: session.user.id, folderId: existing.id },
      data: { folderId: null },
    }),
    db.notebookFolder.update({
      where: { id: existing.id },
      data: { deletedAt: new Date(), updatedAtMs: BigInt(Date.now()), revision: { increment: 1 } },
    }),
  ]);

  return NextResponse.json({ ok: true, deletedId: existing.id }, { headers: NOTEBOOK_HEADERS });
}
