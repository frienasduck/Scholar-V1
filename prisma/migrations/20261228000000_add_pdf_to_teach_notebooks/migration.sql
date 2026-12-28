-- Additive PDF-to-Teach & Multi-PDF AI Notebook Studio migration.
-- Strictly non-destructive: creates new class-agnostic tables only; touches zero existing tables.

CREATE TABLE IF NOT EXISTS "NotebookFolder" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "colorToken" TEXT NOT NULL DEFAULT 'sapphire',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedAtMs" BIGINT NOT NULL DEFAULT 0,
    "deletedAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "NotebookFolder_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "StudyNotebook" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "folderId" TEXT,
    "title" TEXT NOT NULL,
    "iconKey" TEXT NOT NULL DEFAULT 'book-open-text',
    "classTag" TEXT,
    "userGoal" TEXT NOT NULL DEFAULT 'LEARN_NEW',
    "familiarityLevel" TEXT NOT NULL DEFAULT 'BRAND_NEW',
    "customFocusPrompt" TEXT NOT NULL DEFAULT '',
    "xpEarned" INTEGER NOT NULL DEFAULT 0,
    "overallProgress" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "lastOpenedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedAtMs" BIGINT NOT NULL DEFAULT 0,
    "deletedAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "StudyNotebook_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "NotebookSource" (
    "id" TEXT NOT NULL,
    "notebookId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'PDF',
    "displayName" TEXT NOT NULL,
    "fileSizeBytes" INTEGER NOT NULL DEFAULT 0,
    "contentHash" TEXT NOT NULL,
    "pageCount" INTEGER NOT NULL DEFAULT 0,
    "extractionStatus" TEXT NOT NULL DEFAULT 'UPLOADING',
    "extractedCharCount" INTEGER NOT NULL DEFAULT 0,
    "isSelectedForGeneration" BOOLEAN NOT NULL DEFAULT true,
    "summarySnippet" TEXT NOT NULL DEFAULT '',
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedAtMs" BIGINT NOT NULL DEFAULT 0,
    "deletedAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "NotebookSource_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "NotebookSourceChunk" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "notebookId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pageStart" INTEGER NOT NULL,
    "pageEnd" INTEGER NOT NULL,
    "heading" TEXT NOT NULL DEFAULT '',
    "chunkIndex" INTEGER NOT NULL,
    "contentText" TEXT NOT NULL,
    "tokenEstimate" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotebookSourceChunk_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "NotebookIngestionJob" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "notebookId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "totalBatches" INTEGER NOT NULL DEFAULT 1,
    "receivedBatches" INTEGER NOT NULL DEFAULT 0,
    "acknowledgedBatches" JSONB NOT NULL DEFAULT '[]',
    "receivedChunks" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'UPLOADING',
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotebookIngestionJob_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "NotebookGeneratedArtifact" (
    "id" TEXT NOT NULL,
    "notebookId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "sourceIdsUsed" JSONB NOT NULL DEFAULT '[]',
    "citationsJson" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedAtMs" BIGINT NOT NULL DEFAULT 0,
    "deletedAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "NotebookGeneratedArtifact_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "NotebookFolder_userId_deletedAt_updatedAtMs_idx" ON "NotebookFolder"("userId", "deletedAt", "updatedAtMs");
CREATE INDEX IF NOT EXISTS "StudyNotebook_userId_folderId_deletedAt_updatedAtMs_idx" ON "StudyNotebook"("userId", "folderId", "deletedAt", "updatedAtMs");
CREATE INDEX IF NOT EXISTS "StudyNotebook_userId_deletedAt_lastOpenedAt_idx" ON "StudyNotebook"("userId", "deletedAt", "lastOpenedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "NotebookSource_notebookId_contentHash_key" ON "NotebookSource"("notebookId", "contentHash");
CREATE INDEX IF NOT EXISTS "NotebookSource_userId_notebookId_deletedAt_createdAt_idx" ON "NotebookSource"("userId", "notebookId", "deletedAt", "createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "NotebookSourceChunk_sourceId_chunkIndex_key" ON "NotebookSourceChunk"("sourceId", "chunkIndex");
CREATE INDEX IF NOT EXISTS "NotebookSourceChunk_userId_notebookId_sourceId_chunkIndex_idx" ON "NotebookSourceChunk"("userId", "notebookId", "sourceId", "chunkIndex");
CREATE INDEX IF NOT EXISTS "NotebookSourceChunk_fts_idx" ON "NotebookSourceChunk" USING GIN (to_tsvector('simple', coalesce("heading", '') || ' ' || "contentText"));
CREATE UNIQUE INDEX IF NOT EXISTS "NotebookIngestionJob_sourceId_key" ON "NotebookIngestionJob"("sourceId");
CREATE INDEX IF NOT EXISTS "NotebookIngestionJob_userId_notebookId_status_idx" ON "NotebookIngestionJob"("userId", "notebookId", "status");
CREATE INDEX IF NOT EXISTS "NotebookGeneratedArtifact_userId_notebookId_deletedAt_createdAt_idx" ON "NotebookGeneratedArtifact"("userId", "notebookId", "deletedAt", "createdAt");

ALTER TABLE "NotebookFolder" ADD CONSTRAINT "NotebookFolder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StudyNotebook" ADD CONSTRAINT "StudyNotebook_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StudyNotebook" ADD CONSTRAINT "StudyNotebook_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "NotebookFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "NotebookSource" ADD CONSTRAINT "NotebookSource_notebookId_fkey" FOREIGN KEY ("notebookId") REFERENCES "StudyNotebook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookSource" ADD CONSTRAINT "NotebookSource_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookSourceChunk" ADD CONSTRAINT "NotebookSourceChunk_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "NotebookSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookSourceChunk" ADD CONSTRAINT "NotebookSourceChunk_notebookId_fkey" FOREIGN KEY ("notebookId") REFERENCES "StudyNotebook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookSourceChunk" ADD CONSTRAINT "NotebookSourceChunk_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookIngestionJob" ADD CONSTRAINT "NotebookIngestionJob_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "NotebookSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookIngestionJob" ADD CONSTRAINT "NotebookIngestionJob_notebookId_fkey" FOREIGN KEY ("notebookId") REFERENCES "StudyNotebook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookIngestionJob" ADD CONSTRAINT "NotebookIngestionJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookGeneratedArtifact" ADD CONSTRAINT "NotebookGeneratedArtifact_notebookId_fkey" FOREIGN KEY ("notebookId") REFERENCES "StudyNotebook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotebookGeneratedArtifact" ADD CONSTRAINT "NotebookGeneratedArtifact_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
