-- Additive Milestone 3 migration: staged resumable Question Paper Factory jobs
CREATE TABLE "NotebookPaperJob" (
    "id" TEXT NOT NULL,
    "notebookId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'READING_SOURCES',
    "stageIndex" INTEGER NOT NULL DEFAULT 1,
    "totalStages" INTEGER NOT NULL DEFAULT 5,
    "stageLabel" TEXT NOT NULL DEFAULT 'Reading selected PDFs...',
    "progressFraction" DOUBLE PRECISION NOT NULL DEFAULT 0.05,
    "configJson" JSONB NOT NULL,
    "selectedSourceIdsJson" JSONB NOT NULL DEFAULT '[]',
    "blueprintJson" JSONB,
    "draftSectionsJson" JSONB NOT NULL DEFAULT '[]',
    "draftQuestionsJson" JSONB NOT NULL DEFAULT '[]',
    "markingCursor" INTEGER NOT NULL DEFAULT 0,
    "verifierReportJson" JSONB,
    "artifactId" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotebookPaperJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "NotebookPaperJob_userId_notebookId_status_createdAt_idx"
    ON "NotebookPaperJob"("userId", "notebookId", "status", "createdAt");

ALTER TABLE "NotebookPaperJob"
    ADD CONSTRAINT "NotebookPaperJob_notebookId_fkey"
    FOREIGN KEY ("notebookId") REFERENCES "StudyNotebook"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "NotebookPaperJob"
    ADD CONSTRAINT "NotebookPaperJob_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
