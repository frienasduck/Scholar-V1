export interface SyncStateComparable {
  revision: number;
  updatedAtMs: number;
  deleted: boolean;
  xpEarned?: number;
  overallProgress?: number;
}

export type SyncDecision =
  | { action: "apply_incoming"; mergedXp?: number; mergedProgress?: number }
  | { action: "keep_server"; reason: string };

/**
 * Pure deterministic offline-edit & conflict merger shared conceptually with Android:
 * - Soft-delete tombstone wins over older non-delete edits.
 * - Newer `updatedAtMs` wins Last-Write-Wins; server wins exact ties.
 * - Monotonic counters (`xpEarned`, `overallProgress`) take `Math.max(server, incoming)`.
 */
export function reconcileNotebookEntity(
  server: SyncStateComparable | null,
  incoming: SyncStateComparable,
): SyncDecision {
  if (!server) {
    return {
      action: "apply_incoming",
      mergedXp: incoming.xpEarned,
      mergedProgress: incoming.overallProgress,
    };
  }

  if (server.deleted && !incoming.deleted && incoming.updatedAtMs <= server.updatedAtMs) {
    return { action: "keep_server", reason: "server_tombstone_newer" };
  }

  if (incoming.deleted && !server.deleted && incoming.updatedAtMs >= server.updatedAtMs) {
    return {
      action: "apply_incoming",
      mergedXp: Math.max(server.xpEarned ?? 0, incoming.xpEarned ?? 0),
      mergedProgress: Math.max(server.overallProgress ?? 0, incoming.overallProgress ?? 0),
    };
  }

  if (incoming.updatedAtMs < server.updatedAtMs) {
    return { action: "keep_server", reason: "server_timestamp_newer" };
  }

  if (incoming.updatedAtMs === server.updatedAtMs) {
    return { action: "keep_server", reason: "server_tie_break" };
  }

  return {
    action: "apply_incoming",
    mergedXp: Math.max(server.xpEarned ?? 0, incoming.xpEarned ?? 0),
    mergedProgress: Math.max(server.overallProgress ?? 0, incoming.overallProgress ?? 0),
  };
}
