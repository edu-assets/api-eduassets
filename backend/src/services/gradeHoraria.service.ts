import { FUSO_ESCOLA, GRADE_PADRAO, fimDoDiaEscolar, type GradeHoraria, type Turno } from '../config/gradeHoraria.js';
import { AppError } from '../errors/AppError.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { autorResumo, autorSelect } from '../lib/authorship.js';
import { prisma, runTransaction } from '../lib/prisma.js';
import type { Prisma } from '@prisma/client';

/**
 * The timetable in force: the one an administrator saved, or GRADE_PADRAO. Read from the database once and kept in
 * memory (single API process, like changeFeed.ts), so the reminders' clock and the app's opening never wake the Neon
 * compute.
 */
let emVigor: GradeHoraria | null = null;
let leitura: Promise<GradeHoraria> | null = null;

export async function gradeAtual(): Promise<GradeHoraria> {
  if (emVigor) return emVigor;
  leitura ??= (async () => {
    const linha = await prisma.gradeHoraria.findUnique({ where: { id: 1 } });
    // A save that finished meanwhile wins over what this read saw.
    emVigor ??= linha ? { fuso: FUSO_ESCOLA, turnos: linha.turnos as unknown as Turno[] } : GRADE_PADRAO;
    return emVigor;
  })().finally(() => { leitura = null; });
  return leitura;
}

/** Test hook: the next read goes to the database again. */
export function esquecerGradeForTests(): void {
  emVigor = null;
}

export async function obterGradeParaEdicao() {
  const linha = await prisma.gradeHoraria.findUnique({ where: { id: 1 }, include: { atualizadoPor: autorSelect } });
  return {
    turnos: (await gradeAtual()).turnos,
    padrao: GRADE_PADRAO.turnos,
    atualizadoEm: linha?.atualizadoEm.toISOString() ?? null,
    atualizadoPor: autorResumo(linha?.atualizadoPor ?? null),
  };
}

/** One line per shift for the audit: "07:00-07:50 07:50-08:40"; null = shift off. */
function resumo(turnos: Turno[]): Record<string, string | null> {
  return Object.fromEntries(['manha', 'tarde', 'noite'].map((id) => [
    id, turnos.find((turno) => turno.id === id)?.aulas.map((aula) => `${aula.inicio}-${aula.fim}`).join(' ') ?? null,
  ]));
}

/**
 * PUT /grade-horaria. Loans and reservations already made keep their times. When teachers' reservations would end after
 * the new school day, 409 reservas_fora_da_grade says how many, and nothing is saved until `confirmar`.
 */
export async function salvarGrade(turnos: Turno[], confirmar: boolean, actorId: number) {
  const nova: GradeHoraria = { fuso: FUSO_ESCOLA, turnos };
  const anterior = await gradeAtual();
  await runTransaction(async (tx) => {
    if (!confirmar) {
      const reservas = await tx.emprestimo.findMany({
        where: {
          status: 'AGENDADO', dataPrevistaDevolucao: { gt: new Date() },
          responsavel: { usuario: { is: { nivelAcesso: 'EDITOR' } } },
        },
        select: { dataAgendada: true, dataRetirada: true, dataPrevistaDevolucao: true },
      });
      const cabe = (reserva: (typeof reservas)[number], grade: GradeHoraria) =>
        reserva.dataPrevistaDevolucao!.getTime() <= fimDoDiaEscolar((reserva.dataAgendada ?? reserva.dataRetirada).getTime(), grade);
      const fora = reservas.filter((reserva) => cabe(reserva, anterior) && !cabe(reserva, nova)).length;
      if (fora > 0) throw new AppError(409, 'backend.grade.reservas_fora_da_grade', { reservas: fora });
    }
    const dados = { turnos: turnos as unknown as Prisma.InputJsonValue, atualizadoEm: new Date(), atualizadoPorId: actorId };
    await tx.gradeHoraria.upsert({ where: { id: 1 }, create: dados, update: dados });
    await writeAuditLog(tx, actorId, 'UPDATE', 'GradeHoraria', 1, ['turnos'], { antes: resumo(anterior.turnos), depois: resumo(turnos) });
  });
  emVigor = nova;
  return obterGradeParaEdicao();
}
