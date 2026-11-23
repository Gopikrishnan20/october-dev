-- AlterTable
ALTER TABLE "CodeChange" ADD COLUMN     "conflictPaths" TEXT[],
ADD COLUMN     "mergeCommitSha" TEXT,
ADD COLUMN     "revertCommitSha" TEXT,
ADD COLUMN     "reviewNote" TEXT,
ADD COLUMN     "summary" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "title" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "ExecutionJob" ADD COLUMN     "codeChangeId" TEXT,
ADD COLUMN     "triggeredBy" TEXT;

-- AlterTable
ALTER TABLE "Repository" ADD COLUMN     "cloneUrl" TEXT,
ADD COLUMN     "headSha" TEXT,
ADD COLUMN     "lastSyncedAt" TIMESTAMP(3),
ADD COLUMN     "protectedBranches" TEXT[] DEFAULT ARRAY['main']::TEXT[],
ADD COLUMN     "sandboxImage" TEXT NOT NULL DEFAULT 'node:22-alpine',
ADD COLUMN     "setupCommand" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "testCommand" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "repositoryId" TEXT;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExecutionJob" ADD CONSTRAINT "ExecutionJob_codeChangeId_fkey" FOREIGN KEY ("codeChangeId") REFERENCES "CodeChange"("id") ON DELETE SET NULL ON UPDATE CASCADE;
