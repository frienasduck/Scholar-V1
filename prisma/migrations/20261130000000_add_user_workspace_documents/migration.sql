-- Additive cross-device workspace sync store (Phase 5 Connect - API-03)
-- Non-destructive: creates isolated per-user, per-class JSON document sync table.

CREATE TABLE "UserWorkspaceDocument" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scholarClass" INTEGER NOT NULL,
    "collection" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL,
    "deleted" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "clientUpdatedAtMs" BIGINT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserWorkspaceDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UserWorkspaceDocument_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "UserWorkspaceDocument_userId_scholarClass_collection_documentId_key"
ON "UserWorkspaceDocument"("userId", "scholarClass", "collection", "documentId");

CREATE INDEX "UserWorkspaceDocument_userId_scholarClass_clientUpdatedAtMs_idx"
ON "UserWorkspaceDocument"("userId", "scholarClass", "clientUpdatedAtMs");
