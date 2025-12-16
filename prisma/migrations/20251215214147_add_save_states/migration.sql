-- CreateTable
CREATE TABLE "SaveState" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "romId" TEXT NOT NULL,
    "slotNumber" INTEGER NOT NULL DEFAULT 0,
    "name" TEXT,
    "stateData" BYTEA NOT NULL,
    "thumbnail" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SaveState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SaveState_userId_idx" ON "SaveState"("userId");

-- CreateIndex
CREATE INDEX "SaveState_romId_idx" ON "SaveState"("romId");

-- CreateIndex
CREATE INDEX "SaveState_expiresAt_idx" ON "SaveState"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "SaveState_userId_romId_slotNumber_key" ON "SaveState"("userId", "romId", "slotNumber");

-- AddForeignKey
ALTER TABLE "SaveState" ADD CONSTRAINT "SaveState_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaveState" ADD CONSTRAINT "SaveState_romId_fkey" FOREIGN KEY ("romId") REFERENCES "Roms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
