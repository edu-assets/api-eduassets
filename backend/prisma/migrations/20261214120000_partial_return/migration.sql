-- Partial return: each loan item records how many of its units are already back on the shelf. The loan stays ABERTO
-- until every item is fully returned. Purely additive: existing rows get 0, and returned loans keep reading as
-- returned through their status (the full-return path also sets this column to "quantidade" from now on).

-- AlterTable
ALTER TABLE "ItemEmprestimo" ADD COLUMN "quantidadeDevolvida" INTEGER NOT NULL DEFAULT 0;

-- Never negative, never more than was lent.
ALTER TABLE "ItemEmprestimo"
  ADD CONSTRAINT "ItemEmprestimo_quantidadeDevolvida_check"
  CHECK ("quantidadeDevolvida" >= 0 AND "quantidadeDevolvida" <= "quantidade");

-- Returned loans already have every unit back: say so in the new column too.
UPDATE "ItemEmprestimo" AS i
SET "quantidadeDevolvida" = i."quantidade"
FROM "Emprestimo" AS e
WHERE e."id" = i."emprestimoId" AND e."status" = 'DEVOLVIDO';
