-- QUIZ_TESTS_PLAN §3 (12-18): quiz settings per subject, tests on a doc, exams on a subject. Additive: two new enums,
-- nullable columns (null on every existing row), RecallSet.kind and .source with defaults (every existing set is a
-- review written by the app), RecallSet.revisionId made optional (still required for a review: the CHECK below) and an
-- AgentEditKind value (an added value is not used in the transaction that adds it).

-- CreateEnum
CREATE TYPE "RecallSetKind" AS ENUM ('review', 'test', 'exam');

-- CreateEnum
CREATE TYPE "RecallSource" AS ENUM ('app', 'agent');

-- AlterEnum
ALTER TYPE "AgentEditKind" ADD VALUE 'test_record';

-- AlterTable
ALTER TABLE "RecallSet" ADD COLUMN     "agentName" VARCHAR(80),
ADD COLUMN     "kind" "RecallSetKind" NOT NULL DEFAULT 'review',
ADD COLUMN     "passMark" INTEGER,
ADD COLUMN     "passed" BOOLEAN,
ADD COLUMN     "scorePct" INTEGER,
ADD COLUMN     "settings" JSONB,
ADD COLUMN     "source" "RecallSource" NOT NULL DEFAULT 'app',
ADD COLUMN     "subjectId" TEXT,
ADD COLUMN     "topicId" TEXT,
ALTER COLUMN "revisionId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Subject" ADD COLUMN     "quizSettings" JSONB;

-- CreateIndex
CREATE INDEX "RecallSet_userId_kind_finishedAt_idx" ON "RecallSet"("userId", "kind", "finishedAt");

-- CreateIndex
CREATE INDEX "RecallSet_docId_kind_finishedAt_idx" ON "RecallSet"("docId", "kind", "finishedAt");

-- CreateIndex
CREATE INDEX "RecallSet_subjectId_kind_finishedAt_idx" ON "RecallSet"("subjectId", "kind", "finishedAt");

-- AddForeignKey
ALTER TABLE "RecallSet" ADD CONSTRAINT "RecallSet_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topic"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecallSet" ADD CONSTRAINT "RecallSet_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A review always has its revision (Prisma can't express a CHECK; prisma migrate diff leaves it alone). Every existing
-- row is a review with a revision, so this holds from the start.
ALTER TABLE "RecallSet" ADD CONSTRAINT "RecallSet_review_has_revision" CHECK ("kind" <> 'review' OR "revisionId" IS NOT NULL);
