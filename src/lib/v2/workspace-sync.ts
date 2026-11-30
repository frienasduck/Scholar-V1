import { z } from "zod";

export const WORKSPACE_SYNC_COLLECTIONS = [
  "profile",
  "notes",
  "chapter_progress",
  "question_attempts",
  "flashcards",
  "saved_resources",
  "lam_threads",
  "lam_messages",
] as const;

export type WorkspaceSyncCollection = (typeof WORKSPACE_SYNC_COLLECTIONS)[number];

export const workspaceSyncScholarClassSchema = z.union([z.literal(9), z.literal(11)]);

export const workspaceSyncDocumentInputSchema = z
  .object({
    collection: z.enum(WORKSPACE_SYNC_COLLECTIONS),
    documentId: z.string().trim().min(1).max(160),
    payloadJson: z.string().max(65_536),
    deleted: z.boolean().default(false),
    baseRevision: z.number().int().min(0).optional(),
    updatedAtMs: z.number().int().min(0).max(9_000_000_000_000),
  })
  .strict();

export const workspaceSyncPushSchema = z
  .object({
    scholarClass: workspaceSyncScholarClassSchema,
    documents: z.array(workspaceSyncDocumentInputSchema).max(100),
  })
  .strict();

export type WorkspaceSyncDocumentInput = z.infer<typeof workspaceSyncDocumentInputSchema>;

export interface StoredWorkspaceDocumentRow {
  id: string;
  userId: string;
  scholarClass: number;
  collection: string;
  documentId: string;
  payloadJson: string;
  deleted: boolean;
  revision: number;
  clientUpdatedAtMs: bigint | number;
  updatedAt?: Date;
}

export interface SerializedWorkspaceDocument {
  id: string;
  scholarClass: number;
  collection: WorkspaceSyncCollection;
  documentId: string;
  payloadJson: string;
  deleted: boolean;
  revision: number;
  updatedAtMs: number;
  serverUpdatedAtIso?: string;
}

export function serializeWorkspaceDocument(
  row: StoredWorkspaceDocumentRow,
): SerializedWorkspaceDocument {
  return {
    id: row.id,
    scholarClass: row.scholarClass,
    collection: row.collection as WorkspaceSyncCollection,
    documentId: row.documentId,
    payloadJson: row.payloadJson,
    deleted: Boolean(row.deleted),
    revision: row.revision,
    updatedAtMs: Number(row.clientUpdatedAtMs),
    ...(row.updatedAt ? { serverUpdatedAtIso: row.updatedAt.toISOString() } : {}),
  };
}

export type WorkspaceReconcileResult =
  | {
      action: "apply";
      nextRevision: number;
    }
  | {
      action: "conflict";
      reason: "STALE_REVISION" | "OLDER_TIMESTAMP";
      serverDocument: SerializedWorkspaceDocument;
    };

export function reconcileWorkspaceMutation(
  existing: StoredWorkspaceDocumentRow | null | undefined,
  incoming: WorkspaceSyncDocumentInput,
): WorkspaceReconcileResult {
  if (!existing) {
    return {
      action: "apply",
      nextRevision: 1,
    };
  }

  const existingUpdatedAtMs = Number(existing.clientUpdatedAtMs);

  if (
    incoming.baseRevision !== undefined &&
    incoming.baseRevision === existing.revision
  ) {
    return {
      action: "apply",
      nextRevision: existing.revision + 1,
    };
  }

  if (incoming.updatedAtMs >= existingUpdatedAtMs) {
    return {
      action: "apply",
      nextRevision: existing.revision + 1,
    };
  }

  return {
    action: "conflict",
    reason:
      incoming.baseRevision !== undefined && incoming.baseRevision < existing.revision
        ? "STALE_REVISION"
        : "OLDER_TIMESTAMP",
    serverDocument: serializeWorkspaceDocument(existing),
  };
}
