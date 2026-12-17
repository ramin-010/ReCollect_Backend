-- The trash fix (12-18): a lesson's topic leaves the path while its doc is in the trash. Additive: one column, false on
-- every existing row. Moving a doc to the trash archives the topics of the docs that go (isArchived) and marks the ones it
-- archived here; restoring the doc clears exactly those.

-- AlterTable
ALTER TABLE "Topic" ADD COLUMN     "archivedByTrash" BOOLEAN NOT NULL DEFAULT false;
