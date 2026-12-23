import { AppError } from '../errors/AppError.js';
import type { ResponsavelUpdateSchemaInput } from '../schemas/responsavel.schema.js';
import { prisma, runTransaction, type TransactionClient } from '../lib/prisma.js';
import { lerDaMemoria } from '../lib/leituras.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { autoriaResponsavelInclude } from '../lib/authorship.js';
import { normalizarNome } from './equipamento.service.js';

/** Active responsible people only; `incluirInativos` (admins only, enforced by the controller) lists everyone. */
export async function listarResponsaveis(incluirInativos = false) {
  return lerDaMemoria(`responsaveis:${incluirInativos}`, () => prisma.responsavel.findMany({
    where: incluirInativos ? undefined : { ativo: true },
    include: autoriaResponsavelInclude,
    orderBy: { nome: 'asc' },
  }));
}

/** One record per person: refuses a name that differs only by case or spaces (409 nome_duplicado). */
async function exigirNomeUnico(tx: TransactionClient, nome: string, ignorarId?: number): Promise<void> {
  const todos = await tx.responsavel.findMany({ select: { id: true, nome: true } });
  const alvo = normalizarNome(nome);
  if (todos.some((r) => r.id !== ignorarId && normalizarNome(r.nome) === alvo)) {
    throw new AppError(409, 'backend.responsaveis.nome_duplicado');
  }
}

export async function criarResponsavel(nome: string, cargo: string, actorId: number) {
  return runTransaction(async (tx) => {
    await exigirNomeUnico(tx, nome);
    const criado = await tx.responsavel.create({ data: { nome, cargo, criadoPorId: actorId }, include: autoriaResponsavelInclude });
    await writeAuditLog(tx, actorId, 'CREATE', 'Responsavel', criado.id, ['nome', 'cargo']);
    return criado;
  });
}

/** Partial update. Responsavel has no editor column (only criadoPorId), so the edit is traced only in the AuditLog. */
export async function atualizarResponsavel(id: number, dados: ResponsavelUpdateSchemaInput, actorId: number) {
  const data = {
    ...(dados.nome !== undefined ? { nome: dados.nome } : {}),
    ...(dados.cargo !== undefined ? { cargo: dados.cargo } : {}),
    ...(dados.ativo !== undefined ? { ativo: dados.ativo } : {}),
  };
  return runTransaction(async (tx) => {
    const atual = await tx.responsavel.findUnique({ where: { id }, select: { id: true, nome: true, ativo: true } });
    if (!atual) throw new AppError(404, 'backend.responsaveis.nao_encontrado');
    // Old duplicates must stay editable (position, active flag): only an actual rename is checked.
    if (dados.nome !== undefined && dados.nome !== atual.nome) await exigirNomeUnico(tx, dados.nome, id);
    if (dados.ativo === false && atual.ativo) {
      const pendentes = await tx.emprestimo.count({ where: { responsavelId: id, status: { in: ['ABERTO', 'AGENDADO'] } } });
      if (pendentes > 0) throw new AppError(409, 'backend.responsaveis.desativar_em_uso');
    }
    const atualizado = await tx.responsavel.update({
      where: { id }, data,
      // The linked account keeps signing in after its person is deactivated, so the app can warn about it.
      include: { ...autoriaResponsavelInclude, usuario: { select: { id: true, nome: true, ativo: true } } },
    });
    await writeAuditLog(tx, actorId, 'UPDATE', 'Responsavel', id, Object.keys(data),
      dados.ativo !== undefined ? { antes: { ativo: atual.ativo }, depois: { ativo: dados.ativo } } : undefined);
    return atualizado;
  });
}
