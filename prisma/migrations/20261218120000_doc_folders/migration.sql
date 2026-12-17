-- DOC_FOLDERS_PLAN §3 (12-18): folders in the docs list. Additive: a new table, a nullable column (null on every
-- existing doc) and three enum values (an added value is not used in the transaction that adds it).

-- AlterEnum
ALTER TYPE "AgentEditKind" ADD VALUE 'folder_create';
ALTER TYPE "AgentEditKind" ADD VALUE 'folder_update';
ALTER TYPE "AgentEditKind" ADD VALUE 'folder_delete';

-- AlterTable
ALTER TABLE "Doc" ADD COLUMN     "folderId" TEXT;

-- CreateTable
CREATE TABLE "DocFolder" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DocFolder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DocFolder_userId_idx" ON "DocFolder"("userId");

-- CreateIndex
CREATE INDEX "Doc_folderId_idx" ON "Doc"("folderId");

-- Two folders of one owner never share a name in any case (Prisma can't express this index; the service checks it
-- too, under the owner's tree lock).
CREATE UNIQUE INDEX "DocFolder_userId_lower_name_key" ON "DocFolder"("userId", lower("name"));

-- AddForeignKey
ALTER TABLE "Doc" ADD CONSTRAINT "Doc_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "DocFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocFolder" ADD CONSTRAINT "DocFolder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
