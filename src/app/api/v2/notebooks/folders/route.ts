import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import { NOTEBOOK_HEADERS, notebookJsonError, requireNotebookSession } from "@/lib/notebooks/auth";
import { notebookFolderCreateSchema } from "@/lib/notebooks/contracts";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(request: NextRequest) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;

  const folders = await db.notebookFolder.findMany({
    where: { userId: session.user.id, deletedAt: null },
    orderBy: [{ name: "asc" }],
  });

  return NextResponse.json(
    {
      ok: true,
      folders: folders.map((f) => ({
        id: f.id,
        name: f.name,
        colorToken: f.colorToken,
        createdAtMs: f.createdAt.getTime(),
        updatedAtMs: Number(f.updatedAtMs),
        revision: f.revision,
      })),
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function POST(request: NextRequest) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, 16 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read folder payload.", 400);
  }

  const parsed = notebookFolderCreateSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_FOLDER", "Provide a valid folder name.", 400);
  }

  const data = parsed.data;
  const id = data.id ?? `fld-${randomUUID()}`;
  const existing = await db.notebookFolder.findFirst({ where: { id, userId: session.user.id } });
  if (existing) {
    return NextResponse.json(
      {
        ok: true,
        duplicate: true,
        folder: {
          id: existing.id,
          name: existing.name,
          colorToken: existing.colorToken,
          createdAtMs: existing.createdAt.getTime(),
          updatedAtMs: Number(existing.updatedAtMs),
          revision: existing.revision,
        },
      },
      { headers: NOTEBOOK_HEADERS },
    );
  }

  const created = await db.notebookFolder.create({
    data: {
      id,
      userId: session.user.id,
      name: data.name,
      colorToken: data.colorToken,
      updatedAtMs: BigInt(data.updatedAtMs ?? Date.now()),
    },
  });

  return NextResponse.json(
    {
      ok: true,
      folder: {
        id: created.id,
        name: created.name,
        colorToken: created.colorToken,
        createdAtMs: created.createdAt.getTime(),
        updatedAtMs: Number(created.updatedAtMs),
        revision: created.revision,
      },
    },
    { status: 201, headers: NOTEBOOK_HEADERS },
  );
}
