import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/AppError.js';
import { prisma } from './prisma.js';
import { publicLoan, publicOccurrence } from './publicDto.js';

/**
 * Teacher accounts: an EDITOR linked to a responsible person (Usuario.responsavelId). A teacher lends only in that
 * person's name, acts only on that person's loans and on occurrences they opened, and sees everyone else's records
 * through the Guest Mode masks. ADMINISTRADOR and unlinked EDITOR accounts (operators) keep the full behaviour.
 */
export function responsavelDoProfessor(user: Request['user']): number | null {
  return user?.nivelAcesso === 'EDITOR' ? user.responsavelId ?? null : null;
}

/** POST /emprestimos, before validation: the teacher's own link and name replace whatever the client sent. */
export function preencherEmprestimoDoProfessor(req: Request, _res: Response, next: NextFunction): void {
  const responsavelId = responsavelDoProfessor(req.user);
  if (responsavelId !== null && req.body && typeof req.body === 'object') {
    req.body = { ...req.body, responsavelId, solicitanteNome: req.user!.nome };
  }
  next();
}

/**
 * Loan routes with :id. A loan's responsavelId only changes when staff corrects it (PATCH /dados), so checking it before
 * the service's transaction is safe enough: at worst a teacher finishes an action started before the correction. A missing loan passes through, and the service answers 404 as before.
 */
export async function exigirEmprestimoDoProfessor(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const responsavelId = responsavelDoProfessor(req.user);
  if (responsavelId !== null) {
    const emprestimo = await prisma.emprestimo.findUnique({ where: { id: Number(req.params.id) }, select: { responsavelId: true } });
    if (emprestimo && emprestimo.responsavelId !== responsavelId) throw new AppError(403, 'backend.emprestimos.somente_proprios');
  }
  next();
}

/** Occurrence routes with :id: a teacher edits only the occurrences they opened (criadoPorId never changes). */
export async function exigirOcorrenciaDoProfessor(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (responsavelDoProfessor(req.user) !== null) {
    const ocorrencia = await prisma.ocorrencia.findUnique({ where: { id: Number(req.params.id) }, select: { criadoPorId: true } });
    if (ocorrencia && ocorrencia.criadoPorId !== req.user!.sub) throw new AppError(403, 'backend.ocorrencias.somente_proprias');
  }
  next();
}

/** Actions left to the school's staff (e.g. resolving an occurrence). */
export function bloquearProfessor(req: Request, _res: Response, next: NextFunction): void {
  if (responsavelDoProfessor(req.user) !== null) throw new AppError(403, 'backend.auth.acesso_restrito_admin');
  next();
}

type EmprestimoCompleto = Parameters<typeof publicLoan>[0];

/**
 * How a teacher sees someone else's loan: the Guest Mode mask, and never as overdue. Once the expected return has
 * passed the forecast is dropped, so the loan reads as plain "in use".
 */
export function emprestimoDeOutro(emprestimo: EmprestimoCompleto, agora: number = Date.now()) {
  const mascara = publicLoan(emprestimo);
  const prevista = mascara.dataPrevistaDevolucao?.getTime();
  return mascara.status === 'ABERTO' && prevista !== undefined && prevista <= agora
    ? { ...mascara, dataPrevistaDevolucao: null }
    : mascara;
}

/** Maps a loan list for the caller: unchanged for staff; for a teacher, other people's loans are masked. */
export function emprestimosVisiveis<T extends EmprestimoCompleto>(user: Request['user'], emprestimos: T[]) {
  const responsavelId = responsavelDoProfessor(user);
  if (responsavelId === null) return emprestimos;
  const agora = Date.now();
  return emprestimos.map((emprestimo) => (emprestimo.responsavelId === responsavelId ? emprestimo : emprestimoDeOutro(emprestimo, agora)));
}

/**
 * Occurrence list for the caller: a teacher sees in full only the occurrences they opened, and the linked loan only
 * while it is theirs (staff may have corrected its responsible person since).
 */
export function ocorrenciasVisiveis<T extends Parameters<typeof publicOccurrence>[0] & { emprestimo?: { responsavel: { id: number } } | null }>(
  user: Request['user'], ocorrencias: T[],
) {
  const responsavelId = responsavelDoProfessor(user);
  if (responsavelId === null) return ocorrencias;
  return ocorrencias.map((ocorrencia) => {
    if (ocorrencia.criadoPorId !== user!.sub) return publicOccurrence(ocorrencia);
    return ocorrencia.emprestimo && ocorrencia.emprestimo.responsavel.id !== responsavelId ? { ...ocorrencia, emprestimo: null } : ocorrencia;
  });
}

/**
 * A new or edited occurrence lists the schedules it affects with the requester's name; a teacher gets only their own
 * names, as everywhere else.
 */
export function semNomesDeAgendamentos<T extends { agendamentosAfetados: Array<{ solicitanteNome: string; responsavelId?: number }> }>(
  user: Request['user'], ocorrencias: T[],
) {
  const responsavelId = responsavelDoProfessor(user);
  return ocorrencias.map((ocorrencia) => ({
    ...ocorrencia,
    agendamentosAfetados: ocorrencia.agendamentosAfetados.map(({ responsavelId: dono, solicitanteNome, ...resto }) => (
      responsavelId === null || dono === responsavelId ? { ...resto, solicitanteNome } : { ...resto, solicitanteNome: null })),
  }));
}

/** 409 unidades_nao_devolvidas lists the overdue loans holding the units; a teacher gets them without names. */
export function semNomesParaProfessor(user: Request['user'], error: unknown): unknown {
  if (responsavelDoProfessor(user) === null || !(error instanceof AppError) || !Array.isArray(error.extra?.emprestimosPendentes)) return error;
  const pendentes = (error.extra.emprestimosPendentes as Array<Record<string, unknown>>)
    .map(({ solicitanteNome: _nome, ...resto }) => resto);
  return new AppError(error.status, error.chaveI18n, { ...error.extra, emprestimosPendentes: pendentes });
}

/** Notification routes: administrators and teachers only. */
export function recusarOperador(req: Request, _res: Response, next: NextFunction): void {
  if (req.user?.nivelAcesso !== 'ADMINISTRADOR' && responsavelDoProfessor(req.user) === null) {
    throw new AppError(403, 'backend.auth.acesso_restrito_admin');
  }
  next();
}
