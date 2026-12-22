-- Release 2.0. Purely additive: new nullable columns, constant defaults, one enum, one small table and two indexes.
-- The 1.10 API and app keep working on this schema.

-- CreateEnum
CREATE TYPE "DesfechoOcorrencia" AS ENUM ('CONSERTADO', 'BAIXA');

-- Audit entries may carry quantities, dates and status before/after a change (never names or free text).
ALTER TABLE "AuditLog" ADD COLUMN "detalhes" JSONB;

-- Set when the requester name and notes of an old loan are erased.
ALTER TABLE "Emprestimo" ADD COLUMN "anonimizadoEm" TIMESTAMP(3);

-- An occurrence may name the loan the unit came back from, and how it ended.
ALTER TABLE "Ocorrencia" ADD COLUMN "desfecho" "DesfechoOcorrencia",
ADD COLUMN "emprestimoId" INTEGER;

ALTER TABLE "PushSubscription" ADD COLUMN "notificarPrazo" BOOLEAN NOT NULL DEFAULT true;

-- Accounts created by invitation that have not chosen a password yet.
ALTER TABLE "Usuario" ADD COLUMN "convitePendente" BOOLEAN NOT NULL DEFAULT false;

-- Sessions ended on one device before their token expired.
CREATE TABLE "SessaoEncerrada" (
    "jti" TEXT NOT NULL,
    "expiraEm" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SessaoEncerrada_pkey" PRIMARY KEY ("jti")
);

CREATE INDEX "SessaoEncerrada_expiraEm_idx" ON "SessaoEncerrada"("expiraEm");
CREATE INDEX "Ocorrencia_emprestimoId_idx" ON "Ocorrencia"("emprestimoId");

ALTER TABLE "Ocorrencia" ADD CONSTRAINT "Ocorrencia_emprestimoId_fkey" FOREIGN KEY ("emprestimoId") REFERENCES "Emprestimo"("id") ON DELETE SET NULL ON UPDATE CASCADE;
