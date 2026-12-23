import { prisma, runTransaction } from '../lib/prisma.js';
import { lerDaMemoria } from '../lib/leituras.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { autoriaEquipamentoInclude } from '../lib/authorship.js';
import { AppError } from '../errors/AppError.js';
import { carregarDisponibilidade, picoOcupacao } from './disponibilidade.service.js';
import type { Prisma } from '@prisma/client';

export interface EquipamentoCreateInput {
  categoriaId: number;
  modelo: string;
  quantidadeTotal: number;
}

export interface EquipamentoUpdateInput {
  modelo?: string;
  ativo?: boolean;
  quantidadeTotal?: number;
}

export async function listarEquipamentos() {
  return lerDaMemoria('equipamentos', () => prisma.equipamento.findMany({
    include: { categoria: true, ...autoriaEquipamentoInclude },
    orderBy: { categoria: { nome: 'asc' } },
  }));
}

/** Guest Mode list: never loads authorship (projected by publicEquipment). */
export async function listarEquipamentosPublicos() {
  return lerDaMemoria('equipamentos:publicos', () => prisma.equipamento.findMany({
    include: { categoria: true },
    orderBy: { categoria: { nome: 'asc' } },
  }));
}

/** Names compare without case and repeated spaces: "Positivo  t2072d" is the same model as "Positivo T2072D". */
export function normalizarNome(nome: string): string {
  return nome.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
}

/** One model name per category: refuses a duplicate (409 modelo_duplicado), ignoring the equipment being renamed. */
async function exigirModeloUnico(tx: Prisma.TransactionClient, categoriaId: number, modelo: string, ignorarId?: number) {
  const mesmos = await tx.equipamento.findMany({ where: { categoriaId }, select: { id: true, modelo: true } });
  const alvo = normalizarNome(modelo);
  if (mesmos.some((eq) => eq.id !== ignorarId && normalizarNome(eq.modelo) === alvo)) {
    throw new AppError(409, 'backend.equipamentos.modelo_duplicado');
  }
}

async function exigirCategoriaAtiva(tx: Prisma.TransactionClient, categoriaId: number) {
  const categoria = await tx.categoria.findUnique({ where: { id: categoriaId }, select: { ativo: true } });
  // A missing category is still caught by the foreign key on create.
  if (categoria?.ativo === false) throw new AppError(409, 'backend.equipamentos.categoria_inativa');
}

/**
 * Deactivation rules (owner decision 14/12/2026): refused while any unit is out on an open loan or reserved by a
 * schedule (expired ones included: they may still become a late pickup), or while a QUEBRADO/MANUTENCAO occurrence
 * is open. History is never touched.
 */
async function exigirDesativavel(tx: Prisma.TransactionClient, id: number) {
  const itens = await tx.itemEmprestimo.findMany({
    where: { equipamentoId: id, emprestimo: { status: { in: ['ABERTO', 'AGENDADO'] } } },
    select: { quantidade: true, quantidadeDevolvida: true, emprestimo: { select: { status: true } } },
  });
  if (itens.some((item) => item.emprestimo.status === 'AGENDADO' || item.quantidadeDevolvida < item.quantidade)) {
    throw new AppError(409, 'backend.equipamentos.desativar_em_uso');
  }
  const ocorrencias = await tx.ocorrencia.count({
    where: { equipamentoId: id, status: 'ABERTO', tipo: { in: ['QUEBRADO', 'MANUTENCAO'] } },
  });
  if (ocorrencias > 0) throw new AppError(409, 'backend.equipamentos.desativar_ocorrencias');
}

export async function criarEquipamento(dados: EquipamentoCreateInput, actorId: number) {
  const { categoriaId, modelo, quantidadeTotal } = dados;
  return runTransaction(async (tx) => {
    await exigirCategoriaAtiva(tx, categoriaId);
    await exigirModeloUnico(tx, categoriaId, modelo);
    const criado = await tx.equipamento.create({
      data: { categoriaId, modelo, quantidadeTotal, quantidadeDisponivel: quantidadeTotal, criadoPorId: actorId },
      include: { categoria: true, ...autoriaEquipamentoInclude },
    });
    await writeAuditLog(tx, actorId, 'CREATE', 'Equipamento', criado.id,
      ['categoriaId', 'modelo', 'quantidadeTotal', 'quantidadeDisponivel'], { depois: { quantidadeTotal } });
    return criado;
  });
}

export async function atualizarEquipamento(id: number, dados: EquipamentoUpdateInput, actorId: number) {
  const { modelo, ativo, quantidadeTotal } = dados;

  return runTransaction(async (tx) => {
    // Serialize admin stock edits with loan and occurrence inventory updates.
    await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "Equipamento" WHERE id = ${id} FOR UPDATE`;
    const atual = await tx.equipamento.findUnique({ where: { id } });
    if (!atual) throw new AppError(404, 'backend.equipamentos.nao_encontrado');

    if (modelo !== undefined) await exigirModeloUnico(tx, atual.categoriaId, modelo, id);
    if (ativo === false && atual.ativo) await exigirDesativavel(tx, id);
    if (ativo === true && atual.ativo === false) await exigirCategoriaAtiva(tx, atual.categoriaId);
    if (quantidadeTotal !== undefined) await validarTotalEditado(tx, atual, quantidadeTotal);

    // The delta goes to Disponivel here, on the locked row, so concurrent loans cannot be lost.
    const quantidadeDisponivel = quantidadeTotal === undefined
      ? undefined
      : atual.quantidadeDisponivel + (quantidadeTotal - atual.quantidadeTotal);
    const atualizado = await tx.equipamento.update({
      where: { id },
      // Only this explicit edit (audited as UPDATE) sets atualizadoPorId; stock moves caused by loans and occurrences
      // are audited on those records and leave the equipment's editor untouched.
      data: { modelo, ativo, quantidadeTotal, quantidadeDisponivel, atualizadoPorId: actorId },
      include: { categoria: true, ...autoriaEquipamentoInclude },
    });
    const campos = Object.keys(dados);
    if (quantidadeDisponivel !== undefined && quantidadeDisponivel !== atual.quantidadeDisponivel) campos.push('quantidadeDisponivel');
    const estoque = (eq: { ativo: boolean; quantidadeTotal: number; quantidadeDisponivel: number }) => ({
      ...(ativo !== undefined ? { ativo: eq.ativo } : {}),
      ...(quantidadeTotal !== undefined ? { quantidadeTotal: eq.quantidadeTotal, quantidadeDisponivel: eq.quantidadeDisponivel } : {}),
    });
    await writeAuditLog(tx, actorId, 'UPDATE', 'Equipamento', id, campos, { antes: estoque(atual), depois: estoque(atualizado) });
    return atualizado;
  });
}

type EquipamentoAtual = { id: number; modelo: string; quantidadeTotal: number; quantidadeDisponivel: number; quantidadeQuebrada: number };

/** Checks of a new total on the locked row. */
async function validarTotalEditado(tx: Prisma.TransactionClient, atual: EquipamentoAtual, totalFinal: number) {
  const id = atual.id;
  const disponivelFinal = atual.quantidadeDisponivel + (totalFinal - atual.quantidadeTotal);
  if (disponivelFinal < 0) throw new AppError(409, 'backend.equipamentos.quantidade_em_uso');
  const { quantidadeEmprestada, manutencoesAbertas } = await foraDaPrateleira(tx, id);
  const ocorrenciasQuebradasAbertas = await tx.ocorrencia.count({
    where: { equipamentoId: id, status: 'ABERTO', tipo: 'QUEBRADO' },
  });

  if (atual.quantidadeQuebrada < ocorrenciasQuebradasAbertas ||
      disponivelFinal + atual.quantidadeQuebrada + quantidadeEmprestada + manutencoesAbertas > totalFinal) {
    throw new AppError(409, 'backend.equipamentos.quantidade_em_uso');
  }
  await exigirReservasAtendidas(tx, atual, totalFinal, manutencoesAbertas);
}

/** Units on loan and under repair, on the locked row. */
async function foraDaPrateleira(tx: Prisma.TransactionClient, id: number) {
  const emprestados = await tx.itemEmprestimo.aggregate({
    where: { equipamentoId: id, emprestimo: { status: 'ABERTO' } },
    _sum: { quantidade: true, quantidadeDevolvida: true },
  });
  const manutencoesAbertas = await tx.ocorrencia.count({
    where: { equipamentoId: id, status: 'ABERTO', tipo: 'MANUTENCAO' },
  });
  // Units of a partial return are back on the shelf, so they are not on loan.
  const quantidadeEmprestada = (emprestados._sum.quantidade ?? 0) - (emprestados._sum.quantidadeDevolvida ?? 0);
  return { quantidadeEmprestada, manutencoesAbertas };
}

/**
 * A capacity drop must still cover the peak occupation of open loans and schedules from now on (the caller's row lock
 * serializes this with schedule creation).
 */
async function exigirReservasAtendidas(tx: Prisma.TransactionClient, atual: EquipamentoAtual, totalFinal: number, manutencoesAbertas: number) {
  const capacidadeAtual = atual.quantidadeTotal - atual.quantidadeQuebrada - manutencoesAbertas;
  const capacidadeFinal = totalFinal - atual.quantidadeQuebrada - manutencoesAbertas;
  if (capacidadeFinal < capacidadeAtual) {
    const agora = Date.now();
    const ocupacoes = (await carregarDisponibilidade(tx, [atual.id], agora)).get(atual.id)?.ocupacoes ?? [];
    if (capacidadeFinal < picoOcupacao(ocupacoes, { inicio: agora, fim: Number.POSITIVE_INFINITY })) {
      throw new AppError(409, 'backend.equipamentos.quantidade_reservada', { equipamentoId: atual.id, modelo: atual.modelo });
    }
  }
}

/**
 * Makes the stock follow a shelf count (services/conferencia.service.ts, on the locked row): what was counted is
 * available, and the total is that plus what is known to be elsewhere (on loan, under repair, broken). Unlike an edit of
 * the total, it also repairs a record whose parts no longer add up. Returns the new total.
 */
export async function corrigirPelaContagem(tx: Prisma.TransactionClient, atual: EquipamentoAtual, contado: number, actorId: number): Promise<number> {
  const { quantidadeEmprestada, manutencoesAbertas } = await foraDaPrateleira(tx, atual.id);
  const quantidadeTotal = contado + atual.quantidadeQuebrada + quantidadeEmprestada + manutencoesAbertas;
  if (quantidadeTotal === atual.quantidadeTotal && contado === atual.quantidadeDisponivel) return quantidadeTotal;
  await exigirReservasAtendidas(tx, atual, quantidadeTotal, manutencoesAbertas);
  await tx.equipamento.update({ where: { id: atual.id }, data: { quantidadeTotal, quantidadeDisponivel: contado, atualizadoPorId: actorId } });
  await writeAuditLog(tx, actorId, 'UPDATE', 'Equipamento', atual.id, ['quantidadeTotal', 'quantidadeDisponivel'], {
    antes: { quantidadeTotal: atual.quantidadeTotal, quantidadeDisponivel: atual.quantidadeDisponivel },
    depois: { quantidadeTotal, quantidadeDisponivel: contado },
  });
  return quantidadeTotal;
}
