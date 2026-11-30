import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

type Row = {
  id: string;
  userId: string;
  scholarClass: number;
  collection: string;
  documentId: string;
  payloadJson: string;
  deleted: boolean;
  revision: number;
  clientUpdatedAtMs: bigint;
  updatedAt: Date;
};

let currentUser: { id: string; currentScholarClass: number } | null = null;
let rows: Row[] = [];
let rateLimited = false;

const dbMock = {
  userWorkspaceDocument: {
    findMany: async ({
      where,
    }: {
      where: {
        userId: string;
        scholarClass: number;
        clientUpdatedAtMs?: { gte?: bigint; gt?: bigint };
      };
    }) => {
      return rows
        .filter((r) => {
          if (r.userId !== where.userId || r.scholarClass !== where.scholarClass) return false;
          if (where.clientUpdatedAtMs?.gte !== undefined) {
            return r.clientUpdatedAtMs >= where.clientUpdatedAtMs.gte;
          }
          if (where.clientUpdatedAtMs?.gt !== undefined) {
            return r.clientUpdatedAtMs > where.clientUpdatedAtMs.gt;
          }
          return true;
        })
        .sort((a, b) => Number(a.clientUpdatedAtMs - b.clientUpdatedAtMs));
    },
    findUnique: async ({
      where,
    }: {
      where: {
        userId_scholarClass_collection_documentId: {
          userId: string;
          scholarClass: number;
          collection: string;
          documentId: string;
        };
      };
    }) => {
      const k = where.userId_scholarClass_collection_documentId;
      return (
        rows.find(
          (r) =>
            r.userId === k.userId &&
            r.scholarClass === k.scholarClass &&
            r.collection === k.collection &&
            r.documentId === k.documentId,
        ) ?? null
      );
    },
    create: async ({ data }: { data: Omit<Row, "id" | "updatedAt"> }) => {
      const created: Row = {
        id: `doc_${rows.length + 1}`,
        updatedAt: new Date(),
        ...data,
      };
      rows.push(created);
      return created;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Partial<Omit<Row, "id" | "updatedAt">>;
    }) => {
      const target = rows.find((r) => r.id === where.id);
      if (!target) throw new Error("Not found");
      Object.assign(target, data, { updatedAt: new Date() });
      return target;
    },
  },
  $transaction: async <T>(fn: (tx: typeof dbMock) => Promise<T>) => fn(dbMock),
};

mock.module("../src/lib/db", () => ({ db: dbMock }));
mock.module("../src/lib/auth/session", () => ({
  getSessionUser: async () => currentUser,
}));
mock.module("../src/lib/security/rate-limit", () => ({
  RateLimitError: class extends Error {
    retryAfterSeconds = 12;
  },
  opaqueRateLimitKey: (ns: string, val: string) => `${ns}:${val}`,
  enforceRateLimit: async () => {
    if (rateLimited) {
      throw new (class extends Error {
        retryAfterSeconds = 12;
      })("Rate limit");
    }
  },
}));

const { GET, POST } = await import("../src/app/api/v2/workspace/sync/route");
const { reconcileWorkspaceMutation } = await import("../src/lib/v2/workspace-sync");

describe("workspace-sync API-03", () => {
  beforeEach(() => {
    currentUser = { id: "user_a", currentScholarClass: 11 };
    rows = [];
    rateLimited = false;
  });

  test("rejects unauthenticated GET and POST with 401", async () => {
    currentUser = null;
    const resGet = await GET(new Request("https://scholar.example/api/v2/workspace/sync?scholarClass=11"));
    expect(resGet.status).toBe(401);

    const resPost = await POST(
      new Request("https://scholar.example/api/v2/workspace/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scholarClass: 11, documents: [] }),
      }),
    );
    expect(resPost.status).toBe(401);
  });

  test("rejects unknown collections and invalid class codes with 400", async () => {
    const badCol = await POST(
      new Request("https://scholar.example/api/v2/workspace/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scholarClass: 11,
          documents: [
            {
              collection: "evil_table",
              documentId: "x",
              payloadJson: "{}",
              deleted: false,
              updatedAtMs: 1000,
            },
          ],
        }),
      }),
    );
    expect(badCol.status).toBe(400);

    const badClass = await GET(new Request("https://scholar.example/api/v2/workspace/sync?scholarClass=10"));
    expect(badClass.status).toBe(400);
  });

  test("stores documents with strict userId & class isolation and handles soft deletes", async () => {
    const pushA = await POST(
      new Request("https://scholar.example/api/v2/workspace/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scholarClass: 11,
          documents: [
            {
              collection: "notes",
              documentId: "note-1",
              payloadJson: JSON.stringify({ title: "Laws of Motion" }),
              deleted: false,
              updatedAtMs: 2000,
            },
          ],
        }),
      }),
    );
    expect(pushA.status).toBe(200);
    const pushBody = (await pushA.json()) as {
      ok: boolean;
      applied: Array<{ revision: number; documentId: string }>;
      conflicts: unknown[];
    };
    expect(pushBody.applied).toHaveLength(1);
    expect(pushBody.applied[0]?.revision).toBe(1);
    expect(pushBody.conflicts).toHaveLength(0);

    // User A Class 9 should NOT see Class 11 notes
    const pullClass9 = await GET(new Request("https://scholar.example/api/v2/workspace/sync?scholarClass=9"));
    const body9 = (await pullClass9.json()) as { documents: unknown[] };
    expect(body9.documents).toHaveLength(0);

    // User B Class 11 should NOT see User A's notes
    currentUser = { id: "user_b", currentScholarClass: 11 };
    const pullUserB = await GET(new Request("https://scholar.example/api/v2/workspace/sync?scholarClass=11"));
    const bodyB = (await pullUserB.json()) as { documents: unknown[] };
    expect(bodyB.documents).toHaveLength(0);

    // User A soft-deletes note-1 and pulls sinceMs=1500
    currentUser = { id: "user_a", currentScholarClass: 11 };
    const pushDel = await POST(
      new Request("https://scholar.example/api/v2/workspace/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scholarClass: 11,
          documents: [
            {
              collection: "notes",
              documentId: "note-1",
              payloadJson: "{}",
              deleted: true,
              baseRevision: 1,
              updatedAtMs: 3000,
            },
          ],
        }),
      }),
    );
    expect(pushDel.status).toBe(200);
    const pullDelta = await GET(
      new Request("https://scholar.example/api/v2/workspace/sync?scholarClass=11&sinceMs=2500"),
    );
    const deltaJson = (await pullDelta.json()) as {
      documents: Array<{ documentId: string; deleted: boolean; revision: number }>;
    };
    expect(deltaJson.documents).toHaveLength(1);
    expect(deltaJson.documents[0]?.deleted).toBe(true);
    expect(deltaJson.documents[0]?.revision).toBe(2);
  });

  test("returns conflict for stale timestamp/revision instead of clobbering newer server state", async () => {
    await POST(
      new Request("https://scholar.example/api/v2/workspace/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scholarClass: 11,
          documents: [
            {
              collection: "chapter_progress",
              documentId: "phy-ch1",
              payloadJson: JSON.stringify({ completed: true }),
              deleted: false,
              updatedAtMs: 5000,
            },
          ],
        }),
      }),
    );

    const stalePush = await POST(
      new Request("https://scholar.example/api/v2/workspace/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scholarClass: 11,
          documents: [
            {
              collection: "chapter_progress",
              documentId: "phy-ch1",
              payloadJson: JSON.stringify({ completed: false }),
              deleted: false,
              baseRevision: 0,
              updatedAtMs: 4000,
            },
          ],
        }),
      }),
    );
    expect(stalePush.status).toBe(200);
    const conflictBody = (await stalePush.json()) as {
      applied: unknown[];
      conflicts: Array<{ reason: string; serverDocument: { payloadJson: string; revision: number } }>;
    };
    expect(conflictBody.applied).toHaveLength(0);
    expect(conflictBody.conflicts).toHaveLength(1);
    expect(conflictBody.conflicts[0]?.serverDocument.revision).toBe(1);
    expect(conflictBody.conflicts[0]?.serverDocument.payloadJson).toContain('"completed":true');

    const unitDecision = reconcileWorkspaceMutation(rows[0], {
      collection: "chapter_progress",
      documentId: "phy-ch1",
      payloadJson: "{}",
      deleted: false,
      updatedAtMs: 6000,
    });
    expect(unitDecision.action).toBe("apply");
  });
});
