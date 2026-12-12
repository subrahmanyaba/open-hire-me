-- Initial schema (generated: prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script).
-- pgvector must exist before any vector(1536) column is created.
-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "vector";

-- CreateEnum
CREATE TYPE "JobState" AS ENUM ('DRAFT', 'ACTIVE_SOURCING', 'PAUSED', 'CLOSED');

-- CreateEnum
CREATE TYPE "MatchState" AS ENUM ('SOURCED', 'MATCHED', 'PENDING_HITL_APPROVAL', 'OUTREACH_SENT', 'ACKNOWLEDGED', 'SLOT_SELECTED', 'INTERVIEW_IN_PROGRESS', 'SCORED', 'CLIENT_NOTIFIED', 'HIRED', 'REJECTED');

-- CreateEnum
CREATE TYPE "MatchVerdict" AS ENUM ('STRONG_MATCH', 'BORDERLINE', 'REJECT');

-- CreateEnum
CREATE TYPE "SourcingTrigger" AS ENUM ('CRON', 'THRESHOLD', 'MANUAL');

-- CreateEnum
CREATE TYPE "SourcingBatchStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('OUTBOUND', 'INBOUND');

-- CreateEnum
CREATE TYPE "ReplyIntent" AS ENUM ('POSITIVE_ACK', 'DECLINE', 'QUESTION');

-- CreateEnum
CREATE TYPE "InterviewSessionStatus" AS ENUM ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'ABANDONED');

-- CreateEnum
CREATE TYPE "InterviewRole" AS ENUM ('INTERVIEWER', 'CANDIDATE', 'SYSTEM');

-- CreateEnum
CREATE TYPE "ClientReportStatus" AS ENUM ('DRAFT', 'PENDING_SIGNOFF', 'DELIVERED');

-- CreateEnum
CREATE TYPE "HiringDecision" AS ENUM ('HIRED', 'REJECTED');

-- CreateEnum
CREATE TYPE "AgentRunStatus" AS ENUM ('SUCCESS', 'FAILED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('admin', 'recruiter', 'client');

-- CreateTable
CREATE TABLE "Job" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "client" TEXT NOT NULL,
    "rawDescription" TEXT NOT NULL,
    "constraints" JSONB NOT NULL,
    "criteria" JSONB,
    "rubric" JSONB,
    "booleanQueries" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "state" "JobState" NOT NULL DEFAULT 'DRAFT',
    "embedding" vector(1536),
    "embeddingJson" JSONB,
    "onboardedAt" TIMESTAMP(3),
    "lastSourcedAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SourcingBatch" (
    "id" TEXT NOT NULL,
    "trigger" "SourcingTrigger" NOT NULL,
    "status" "SourcingBatchStatus" NOT NULL DEFAULT 'PENDING',
    "jobIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "requestedBy" TEXT,
    "jobsProcessed" INTEGER NOT NULL DEFAULT 0,
    "candidatesFound" INTEGER NOT NULL DEFAULT 0,
    "candidatesNew" INTEGER NOT NULL DEFAULT 0,
    "candidatesDuplicate" INTEGER NOT NULL DEFAULT 0,
    "stats" JSONB,
    "error" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SourcingBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SourcedCandidate" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "jobId" TEXT,
    "source" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "headline" TEXT,
    "location" TEXT,
    "email" TEXT,
    "profileUrl" TEXT,
    "yearsExperience" DOUBLE PRECISION,
    "skills" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rawProfile" JSONB NOT NULL,
    "provenance" JSONB NOT NULL,
    "embedding" vector(1536),
    "embeddingJson" JSONB,
    "erasedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SourcedCandidate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JobMatch" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "batchId" TEXT,
    "state" "MatchState" NOT NULL DEFAULT 'SOURCED',
    "verdict" "MatchVerdict",
    "overallScore" DOUBLE PRECISION,
    "vectorSimilarity" DOUBLE PRECISION,
    "scores" JSONB,
    "evidence" JSONB,
    "fairnessNotes" JSONB,
    "redactedProfile" JSONB,
    "gaps" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "approvalNote" TEXT,
    "rejectedBy" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectedReason" TEXT,
    "stateChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JobMatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutreachThread" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "candidateName" TEXT,
    "candidateEmail" TEXT,
    "subject" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "scheduleTokenHash" TEXT,
    "scheduleTokenExpiresAt" TIMESTAMP(3),
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutreachThread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutreachMessage" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "direction" "MessageDirection" NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT,
    "body" TEXT NOT NULL,
    "intent" "ReplyIntent",
    "intentConfidence" DOUBLE PRECISION,
    "idempotencyKey" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutreachMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InterviewSlot" (
    "id" TEXT NOT NULL,
    "jobId" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "durationMinutes" INTEGER NOT NULL DEFAULT 30,
    "bookedMatchId" TEXT,
    "interviewTokenHash" TEXT,
    "bookedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InterviewSlot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InterviewSession" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "slotId" TEXT,
    "interviewTokenHash" TEXT NOT NULL,
    "linkExpiresAt" TIMESTAMP(3),
    "linkRevokedAt" TIMESTAMP(3),
    "linkRevokedBy" TEXT,
    "status" "InterviewSessionStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "modality" TEXT NOT NULL DEFAULT 'CHAT',
    "currentTurn" INTEGER NOT NULL DEFAULT 0,
    "maxTurns" INTEGER NOT NULL DEFAULT 7,
    "plan" JSONB,
    "signals" JSONB,
    "caliberScore" DOUBLE PRECISION,
    "scoreBreakdown" JSONB,
    "strengths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "redFlags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "evidence" JSONB,
    "summary" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InterviewSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InterviewMessage" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "role" "InterviewRole" NOT NULL,
    "turn" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InterviewMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClientReport" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "sessionId" TEXT,
    "status" "ClientReportStatus" NOT NULL DEFAULT 'DRAFT',
    "brief" JSONB NOT NULL,
    "matchScore" DOUBLE PRECISION,
    "caliberScore" DOUBLE PRECISION,
    "recommendation" TEXT,
    "signedOffBy" TEXT,
    "signedOffAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "decision" "HiringDecision",
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentRun" (
    "id" TEXT NOT NULL,
    "agentName" TEXT NOT NULL,
    "featureName" TEXT NOT NULL,
    "batchId" TEXT,
    "jobId" TEXT,
    "candidateId" TEXT,
    "matchId" TEXT,
    "toolCallsJson" JSONB NOT NULL,
    "tokensUsed" INTEGER NOT NULL DEFAULT 0,
    "latencyMs" INTEGER NOT NULL DEFAULT 0,
    "status" "AgentRunStatus" NOT NULL,
    "error" TEXT,
    "model" TEXT,
    "input" JSONB,
    "output" JSONB,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL,
    "correlationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "metadata" JSONB,
    "correlationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppSetting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "correlationId" TEXT,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeadLetter" (
    "id" TEXT NOT NULL,
    "queue" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "payload" JSONB,
    "error" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL,
    "correlationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeadLetter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "clientName" TEXT,
    "passwordHash" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Job_state_idx" ON "Job"("state");

-- CreateIndex
CREATE INDEX "SourcingBatch_status_idx" ON "SourcingBatch"("status");

-- CreateIndex
CREATE INDEX "SourcingBatch_createdAt_idx" ON "SourcingBatch"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SourcedCandidate_dedupeKey_key" ON "SourcedCandidate"("dedupeKey");

-- CreateIndex
CREATE INDEX "SourcedCandidate_batchId_idx" ON "SourcedCandidate"("batchId");

-- CreateIndex
CREATE INDEX "SourcedCandidate_source_idx" ON "SourcedCandidate"("source");

-- CreateIndex
CREATE INDEX "JobMatch_state_idx" ON "JobMatch"("state");

-- CreateIndex
CREATE INDEX "JobMatch_jobId_state_idx" ON "JobMatch"("jobId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "JobMatch_jobId_candidateId_key" ON "JobMatch"("jobId", "candidateId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachThread_matchId_key" ON "OutreachThread"("matchId");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachThread_scheduleTokenHash_key" ON "OutreachThread"("scheduleTokenHash");

-- CreateIndex
CREATE INDEX "OutreachThread_lastMessageAt_idx" ON "OutreachThread"("lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "OutreachMessage_idempotencyKey_key" ON "OutreachMessage"("idempotencyKey");

-- CreateIndex
CREATE INDEX "OutreachMessage_threadId_createdAt_idx" ON "OutreachMessage"("threadId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "InterviewSlot_bookedMatchId_key" ON "InterviewSlot"("bookedMatchId");

-- CreateIndex
CREATE UNIQUE INDEX "InterviewSlot_interviewTokenHash_key" ON "InterviewSlot"("interviewTokenHash");

-- CreateIndex
CREATE INDEX "InterviewSlot_jobId_startsAt_idx" ON "InterviewSlot"("jobId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "InterviewSession_matchId_key" ON "InterviewSession"("matchId");

-- CreateIndex
CREATE UNIQUE INDEX "InterviewSession_slotId_key" ON "InterviewSession"("slotId");

-- CreateIndex
CREATE UNIQUE INDEX "InterviewSession_interviewTokenHash_key" ON "InterviewSession"("interviewTokenHash");

-- CreateIndex
CREATE INDEX "InterviewMessage_sessionId_turn_idx" ON "InterviewMessage"("sessionId", "turn");

-- CreateIndex
CREATE UNIQUE INDEX "ClientReport_matchId_key" ON "ClientReport"("matchId");

-- CreateIndex
CREATE INDEX "ClientReport_status_idx" ON "ClientReport"("status");

-- CreateIndex
CREATE INDEX "AgentRun_jobId_idx" ON "AgentRun"("jobId");

-- CreateIndex
CREATE INDEX "AgentRun_candidateId_idx" ON "AgentRun"("candidateId");

-- CreateIndex
CREATE INDEX "AgentRun_batchId_idx" ON "AgentRun"("batchId");

-- CreateIndex
CREATE INDEX "AgentRun_matchId_idx" ON "AgentRun"("matchId");

-- CreateIndex
CREATE INDEX "AgentRun_correlationId_idx" ON "AgentRun"("correlationId");

-- CreateIndex
CREATE INDEX "AgentRun_createdAt_idx" ON "AgentRun"("createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_entityId_idx" ON "AuditLog"("entityId");

-- CreateIndex
CREATE INDEX "AuditLog_correlationId_idx" ON "AuditLog"("correlationId");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxEvent_idempotencyKey_key" ON "OutboxEvent"("idempotencyKey");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_availableAt_idx" ON "OutboxEvent"("status", "availableAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_correlationId_idx" ON "OutboxEvent"("correlationId");

-- CreateIndex
CREATE INDEX "DeadLetter_queue_createdAt_idx" ON "DeadLetter"("queue", "createdAt");

-- CreateIndex
CREATE INDEX "DeadLetter_correlationId_idx" ON "DeadLetter"("correlationId");

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE INDEX "User_role_idx" ON "User"("role");

-- AddForeignKey
ALTER TABLE "SourcedCandidate" ADD CONSTRAINT "SourcedCandidate_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SourcingBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobMatch" ADD CONSTRAINT "JobMatch_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobMatch" ADD CONSTRAINT "JobMatch_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "SourcedCandidate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachThread" ADD CONSTRAINT "OutreachThread_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "JobMatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutreachMessage" ADD CONSTRAINT "OutreachMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "OutreachThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterviewSession" ADD CONSTRAINT "InterviewSession_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "JobMatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterviewMessage" ADD CONSTRAINT "InterviewMessage_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "InterviewSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientReport" ADD CONSTRAINT "ClientReport_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "JobMatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

