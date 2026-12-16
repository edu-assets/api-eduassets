-- Teacher accounts: a user may be linked to one responsible person (and each responsible person to one user).
-- Purely additive: nullable column, unique index and ON DELETE SET NULL foreign key.

-- AlterTable
ALTER TABLE "Usuario" ADD COLUMN "responsavelId" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "Usuario_responsavelId_key" ON "Usuario"("responsavelId");

-- AddForeignKey
ALTER TABLE "Usuario" ADD CONSTRAINT "Usuario_responsavelId_fkey" FOREIGN KEY ("responsavelId") REFERENCES "Responsavel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
