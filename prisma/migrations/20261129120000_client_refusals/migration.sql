-- ECOSYSTEM_AUDIT_PLAN rule 2 (11-29): refusals answered to token clients, kept 30 days. Additive: one new table.

-- CreateTable
CREATE TABLE "ClientRefusal" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" INTEGER NOT NULL,
    "route" VARCHAR(200) NOT NULL,
    "agent" VARCHAR(60) NOT NULL,
    "issue" VARCHAR(200) NOT NULL,

    CONSTRAINT "ClientRefusal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClientRefusal_at_idx" ON "ClientRefusal"("at");

-- CreateIndex
CREATE INDEX "ClientRefusal_userId_at_idx" ON "ClientRefusal"("userId", "at");

-- AddForeignKey
ALTER TABLE "ClientRefusal" ADD CONSTRAINT "ClientRefusal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
