import { prisma, runTransaction } from '../lib/prisma.js';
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
  quantidadeDisponivel?: number;
  quantidadeQuebrada?: number;
}

export async function listarEquipamentos() {
  return prisma.equipamento.findMany({
    include: { categoria: true, ...autoriaEquipamentoInclude },
    orderBy: { categoria: { nome: 'asc' } },
  });
}

/** Guest Mode list: never loads authorship (projected by publicEquipment). */
export async function listarEquipamentosPublicos() {
  return prisma.equipamento.findMany({
    include: { categoria: true },
    orderBy: { categoria: { nome: 'asc' } },
  });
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
      ['categoriaId', 'modelo', 'quantidadeTotal', 'quantidadeDisponivel']);
    return criado;
  });
}

export async function atualizarEquipamento(id: number, dados: EquipamentoUpdateInput, actorId: number) {
  const { modelo, ativo, quantidadeTotal, quantidadeDisponivel, quantidadeQuebrada } = dados;
  const mexeEstoque = quantidadeTotal !== undefined || quantidadeDisponivel !== undefined || quantidadeQuebrada !== undefined;

  return runTransaction(async (tx) => {
    // Serialize admin stock edits with loan and occurrence inventory updates.
    await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "Equipamento" WHERE id = ${id} FOR UPDATE`;
    const atual = await tx.equipamento.findUnique({ where: { id } });
    if (!atual) throw new AppError(404, 'backend.equipamentos.nao_encontrado');

    if (modelo !== undefined) await exigirModeloUnico(tx, atual.categoriaId, modelo, id);
    if (ativo === false && atual.ativo) await exigirDesativavel(tx, id);
    if (ativo === true && atual.ativo === false) await exigirCategoriaAtiva(tx, atual.categoriaId);
    if (mexeEstoque) await validarEstoqueEditado(tx, atual, { quantidadeTotal, quantidadeDisponivel, quantidadeQuebrada });

    const ajusteAutomatico = quantidadeTotal !== undefined && quantidadeDisponivel === undefined;
    const disponivelFinal = ajusteAutomatico
      ? atual.quantidadeDisponivel + (quantidadeTotal - atual.quantidadeTotal)
      : quantidadeDisponivel;
    const atualizado = await tx.equipamento.update({
      where: { id },
      // Only this explicit edit (audited as UPDATE) sets atualizadoPorId; stock moves caused by loans and occurrences
      // are audited on those records and leave the equipment's editor untouched.
      data: { modelo, ativo, quantidadeTotal, quantidadeDisponivel: disponivelFinal, quantidadeQuebrada, atualizadoPorId: actorId },
      include: { categoria: true, ...autoriaEquipamentoInclude },
    });
    const campos = Object.keys(dados);
    if (ajusteAutomatico && disponivelFinal !== atual.quantidadeDisponivel) campos.push('quantidadeDisponivel');
    await writeAuditLog(tx, actorId, 'UPDATE', 'Equipamento', id, campos);
    return atualizado;
  });
}

type EquipamentoAtual = { id: number; quantidadeTotal: number; quantidadeDisponivel: number; quantidadeQuebrada: number };

/** Stock edit checks on the locked row (unchanged rules; only run when a quantity is sent). */
async function validarEstoqueEditado(
  tx: Prisma.TransactionClient,
  atual: EquipamentoAtual,
  dados: Pick<EquipamentoUpdateInput, 'quantidadeTotal' | 'quantidadeDisponivel' | 'quantidadeQuebrada'>,
) {
  const { quantidadeTotal, quantidadeDisponivel, quantidadeQuebrada } = dados;
  const id = atual.id;
  const totalFinal = quantidadeTotal ?? atual.quantidadeTotal;
  // Total sent without Disponivel: apply the delta to Disponivel here, on the locked row, so concurrent loans cannot be lost.
  const ajusteAutomatico = quantidadeTotal !== undefined && quantidadeDisponivel === undefined;
  const disponivelFinal = ajusteAutomatico
    ? atual.quantidadeDisponivel + (quantidadeTotal - atual.quantidadeTotal)
    : quantidadeDisponivel ?? atual.quantidadeDisponivel;
  if (disponivelFinal < 0) throw new AppError(409, 'backend.equipamentos.quantidade_em_uso');
  const quebradaFinal = quantidadeQuebrada ?? atual.quantidadeQuebrada;
  const emprestados = await tx.itemEmprestimo.aggregate({
    where: { equipamentoId: id, emprestimo: { status: 'ABERTO' } },
    _sum: { quantidade: true, quantidadeDevolvida: true },
  });
  const manutencoesAbertas = await tx.ocorrencia.count({
    where: { equipamentoId: id, status: 'ABERTO', tipo: 'MANUTENCAO' },
  });
  const ocorrenciasQuebradasAbertas = await tx.ocorrencia.count({
    where: { equipamentoId: id, status: 'ABERTO', tipo: 'QUEBRADO' },
  });
  // Units of a partial return are back on the shelf, so they are not on loan.
  const quantidadeEmprestada = (emprestados._sum.quantidade ?? 0) - (emprestados._sum.quantidadeDevolvida ?? 0);

  if (quebradaFinal < ocorrenciasQuebradasAbertas ||
      disponivelFinal + quebradaFinal + quantidadeEmprestada + manutencoesAbertas > totalFinal) {
    throw new AppError(409, 'backend.equipamentos.quantidade_em_uso');
  }

  // A capacity drop must still cover the peak occupation of open loans and schedules from now on (the row lock
  // above serializes this with schedule creation).
  const capacidadeAtual = atual.quantidadeTotal - atual.quantidadeQuebrada - manutencoesAbertas;
  const capacidadeFinal = totalFinal - quebradaFinal - manutencoesAbertas;
  if (capacidadeFinal < capacidadeAtual) {
    const agora = Date.now();
    const ocupacoes = (await carregarDisponibilidade(tx, [id], agora)).get(id)?.ocupacoes ?? [];
    if (capacidadeFinal < picoOcupacao(ocupacoes, { inicio: agora, fim: Number.POSITIVE_INFINITY })) {
      throw new AppError(409, 'backend.equipamentos.quantidade_reservada');
    }
  }

}
