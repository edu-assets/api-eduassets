-- Catalog deactivation and expired-schedule resolution. Purely additive: every existing category and equipment
-- becomes active (constant default, no table rewrite on PostgreSQL 11+), existing loans get no note, and the new
-- enum value is not used inside this migration (PostgreSQL forbids using a value added in the same transaction).

-- AlterTable
ALTER TABLE "Categoria" ADD COLUMN "ativo" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Equipamento" ADD COLUMN "ativo" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Emprestimo" ADD COLUMN "notaResolucao" TEXT;

-- AlterEnum
ALTER TYPE "StatusEmprestimo" ADD VALUE 'NAO_RETIRADO';
