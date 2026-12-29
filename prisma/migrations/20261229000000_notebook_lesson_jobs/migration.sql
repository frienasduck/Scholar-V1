-- Additive migration for Milestone 6: Resumable Interactive Lesson Generation Jobs
-- Does NOT modify or drop any existing table.

CREATE TABLE "NotebookLessonJob" (
    "id" TEXT NOT NULL,
    "notebookId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'BLUEPRINT',
    "stageLabel" TEXT NOT NULL DEFAULT 'Building lesson blueprint...',
    "progressFraction" DOUBLE PRECISION NOT NULL DEFAULT 0.05,
    "selectedSourceIdsJson" JSONB NOT NULL DEFAULT '[]',
    "blueprintJson" JSONB,
    "modulesJson" JSONB NOT NULL DEFAULT '[]',
    "moduleStatesJson" JSONB NOT NULL DEFAULT '[]',
    "artifactId" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotebookLessonJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "NotebookLessonJob_userId_notebookId_status_createdAt_idx"
ON "NotebookLessonJob"("userId", "notebookId", "status", "createdAt");

ALTER TABLE "NotebookLessonJob"
ADD CONSTRAINT "NotebookLessonJob_notebookId_fkey"
FOREIGN KEY ("notebookId") REFERENCES "StudyNotebook"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "NotebookLessonJob"
ADD CONSTRAINT "NotebookLessonJob_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
