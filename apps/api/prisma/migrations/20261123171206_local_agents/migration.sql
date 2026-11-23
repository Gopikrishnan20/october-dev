-- AlterTable
ALTER TABLE "Agent" ADD COLUMN     "lastSeenAt" TIMESTAMP(3),
ADD COLUMN     "localTool" TEXT,
ADD COLUMN     "runtime" TEXT NOT NULL DEFAULT 'api';

-- CreateTable
CREATE TABLE "AgentAccessToken" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentAccessToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentAccessToken_tokenHash_key" ON "AgentAccessToken"("tokenHash");

-- CreateIndex
CREATE INDEX "AgentAccessToken_agentId_idx" ON "AgentAccessToken"("agentId");

-- AddForeignKey
ALTER TABLE "AgentAccessToken" ADD CONSTRAINT "AgentAccessToken_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentAccessToken" ADD CONSTRAINT "AgentAccessToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
