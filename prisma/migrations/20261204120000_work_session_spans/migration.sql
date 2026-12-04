-- TIME_TRUTH_PLAN stage 3 (12-04): a session row keeps when its time happened (spans: [[fromSec, toSec], ...]) and who
-- keeps its time (the hook or an agent). Additive: two nullable columns, no backfill.

-- AlterTable
ALTER TABLE "WorkSession" ADD COLUMN "spans" JSONB,
ADD COLUMN "timedBy" "SessionSource";
