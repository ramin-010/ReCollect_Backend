-- REVISION_SCHEDULE_PLAN §2 (12-05): schedules the user chooses. Additive: every existing row reads as 1, 3, 7, 21
-- (cycles 4 by the default, the rule columns null).

-- AlterTable
ALTER TABLE "Revision" ADD COLUMN "cycles" INTEGER DEFAULT 4;

-- AlterTable
ALTER TABLE "Topic" ADD COLUMN "schedule" JSONB;

-- AlterTable
ALTER TABLE "Capture" ADD COLUMN "schedule" JSONB;

-- AlterTable
ALTER TABLE "User" ADD COLUMN "revisionSchedule" JSONB;
