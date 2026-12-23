-- Release 2.1. Purely additive: three new tables. The 2.0 API and app keep working on this schema.

-- School timetable edited by an administrator: at most one row. Without it, the timetable in the code applies.
CREATE TABLE "GradeHoraria" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "turnos" JSONB NOT NULL,
    "atualizadoEm" TIMESTAMP(3) NOT NULL,
    "atualizadoPorId" INTEGER,

    CONSTRAINT "GradeHoraria_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GradeHoraria_linha_unica_check" CHECK ("id" = 1)
);

-- Shelf counts and what each one found.
CREATE TABLE "Conferencia" (
    "id" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "criadoPorId" INTEGER,

    CONSTRAINT "Conferencia_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ConferenciaItem" (
    "conferenciaId" INTEGER NOT NULL,
    "equipamentoId" INTEGER NOT NULL,
    "esperado" INTEGER NOT NULL,
    "contado" INTEGER NOT NULL,
    "totalAntes" INTEGER,
    "totalDepois" INTEGER,

    CONSTRAINT "ConferenciaItem_pkey" PRIMARY KEY ("conferenciaId","equipamentoId"),
    CONSTRAINT "ConferenciaItem_quantidades_check" CHECK ("esperado" >= 0 AND "contado" >= 0)
);

CREATE INDEX "GradeHoraria_atualizadoPorId_idx" ON "GradeHoraria"("atualizadoPorId");
CREATE INDEX "Conferencia_criadoPorId_idx" ON "Conferencia"("criadoPorId");
CREATE INDEX "ConferenciaItem_equipamentoId_idx" ON "ConferenciaItem"("equipamentoId");

ALTER TABLE "GradeHoraria" ADD CONSTRAINT "GradeHoraria_atualizadoPorId_fkey" FOREIGN KEY ("atualizadoPorId") REFERENCES "Usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Conferencia" ADD CONSTRAINT "Conferencia_criadoPorId_fkey" FOREIGN KEY ("criadoPorId") REFERENCES "Usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ConferenciaItem" ADD CONSTRAINT "ConferenciaItem_conferenciaId_fkey" FOREIGN KEY ("conferenciaId") REFERENCES "Conferencia"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConferenciaItem" ADD CONSTRAINT "ConferenciaItem_equipamentoId_fkey" FOREIGN KEY ("equipamentoId") REFERENCES "Equipamento"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
