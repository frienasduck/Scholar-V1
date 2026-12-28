import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { readBoundedJson, RequestBodyError } from "@/lib/security/request-body";
import { NOTEBOOK_HEADERS, notebookJsonError, requireNotebookSession } from "@/lib/notebooks/auth";
import { studyNotebookCreateSchema } from "@/lib/notebooks/contracts";

export const runtime = "nodejs";
export const maxDuration = 30;

function serializeFolder(f: {
  id: string;
  name: string;
  colorToken: string;
  createdAt: Date;
  updatedAtMs: bigint;
  revision: number;
  deletedAt: Date | null;
}) {
  return {
    id: f.id,
    name: f.name,
    colorToken: f.colorToken,
    createdAtMs: f.createdAt.getTime(),
    updatedAtMs: Number(f.updatedAtMs),
    revision: f.revision,
    deleted: Boolean(f.deletedAt),
  };
}

function serializeNotebook(n: {
  id: string;
  folderId: string | null;
  title: string;
  iconKey: string;
  classTag: string | null;
  userGoal: string;
  familiarityLevel: string;
  customFocusPrompt: string;
  xpEarned: number;
  overallProgress: number;
  lastOpenedAt: Date;
  createdAt: Date;
  updatedAtMs: bigint;
  revision: number;
  deletedAt: Date | null;
  _count?: { sources: number; artifacts: number };
}) {
  return {
    id: n.id,
    folderId: n.folderId,
    title: n.title,
    iconKey: n.iconKey,
    classTag: n.classTag,
    userGoal: n.userGoal,
    familiarityLevel: n.familiarityLevel,
    customFocusPrompt: n.customFocusPrompt,
    xpEarned: n.xpEarned,
    overallProgress: n.overallProgress,
    lastOpenedAtMs: n.lastOpenedAt.getTime(),
    createdAtMs: n.createdAt.getTime(),
    updatedAtMs: Number(n.updatedAtMs),
    revision: n.revision,
    deleted: Boolean(n.deletedAt),
    sourceCount: n._count?.sources ?? 0,
    artifactCount: n._count?.artifacts ?? 0,
  };
}

export async function GET(request: NextRequest) {
  const session = await requireNotebookSession(request);
  if (!session.ok) return session.response;

  const [folders, notebooks] = await Promise.all([
    db.notebookFolder.findMany({
      where: { userId: session.user.id, deletedAt: null },
      orderBy: [{ name: "asc" }],
    }),
    db.studyNotebook.findMany({
      where: { userId: session.user.id, deletedAt: null },
      include: {
        _count: {
          select: {
            sources: { where: { deletedAt: null } },
            artifacts: { where: { deletedAt: null } },
          },
        },
      },
      orderBy: [{ lastOpenedAt: "desc" }],
      take: 200,
    }),
  ]);

  return NextResponse.json(
    {
      ok: true,
      folders: folders.map(serializeFolder),
      notebooks: notebooks.map(serializeNotebook),
    },
    { headers: NOTEBOOK_HEADERS },
  );
}

export async function POST(request: NextRequest) {
  const session = await requireNotebookSession(request, { checkOrigin: true });
  if (!session.ok) return session.response;

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, 32 * 1024);
  } catch (err) {
    if (err instanceof RequestBodyError) {
      return notebookJsonError(err.code, err.message, err.status);
    }
    return notebookJsonError("INVALID_JSON", "Could not read notebook request body.", 400);
  }

  const parsed = studyNotebookCreateSchema.safeParse(raw);
  if (!parsed.success) {
    return notebookJsonError("INVALID_NOTEBOOK", "Please check the notebook title and settings.", 400);
  }

  const data = parsed.data;
  if (data.folderId) {
    const folder = await db.notebookFolder.findFirst({
      where: { id: data.folderId, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!folder) {
      return notebookJsonError("FOLDER_NOT_FOUND", "Selected folder does not belong to your account.", 404);
    }
  }

  const nowMs = BigInt(data.updatedAtMs ?? Date.now());
  const id = data.id ?? `nb-${randomUUID()}`;
  const existing = await db.studyNotebook.findFirst({
    where: { id, userId: session.user.id },
  });
  if (existing) {
    return NextResponse.json(
      { ok: true, notebook: serializeNotebook(existing), duplicate: true },
      { status: 200, headers: NOTEBOOK_HEADERS },
    );
  }

  const created = await db.studyNotebook.create({
    data: {
      id,
      userId: session.user.id,
      folderId: data.folderId ?? null,
      title: data.title,
      iconKey: data.iconKey,
      classTag: data.classTag ?? null,
      userGoal: data.userGoal,
      familiarityLevel: data.familiarityLevel,
      customFocusPrompt: data.customFocusPrompt,
      xpEarned: data.xpEarned,
      overallProgress: data.overallProgress,
      updatedAtMs: nowMs,
    },
  });

  return NextResponse.json(
    { ok: true, notebook: serializeNotebook(created) },
    { status: 201, headers: NOTEBOOK_HEADERS },
  );
}
