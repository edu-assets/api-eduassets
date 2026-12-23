import { prisma, runTransaction } from '../lib/prisma.js';
import { lerDaMemoria } from '../lib/leituras.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { autoriaOcorrenciaInclude } from '../lib/authorship.js';
import { AppError } from '../errors/AppError.js';
import { decrementarComSeguranca } from './estoque.service.js';
import {
  agendamentosQueNaoCabem,
  bloquearEquipamentos,
  carregarDisponibilidade,
} from './disponibilidade.service.js';
import type { Prisma } from '@prisma/client';

/** Shape loaded for Guest Mode (projected by publicOccurrence): no authorship. */
export const ocorrenciaPublicaInclude = {
  equipamento: { include: { categoria: true } },
};

/** Authenticated shape: equipment plus who created, edited and resolved the occurrence ({ id, nome } only). */
export const ocorrenciaInclude = {
  ...ocorrenciaPublicaInclude,
  // Who had the unit when the problem was found ("devolver com problema").
  emprestimo: { select: { id: true, solicitanteNome: true, responsavel: { select: { id: true, nome: true } } } },
  ...autoriaOcorrenciaInclude,
};

export interface OcorrenciaCreateInput {
  equipamentoId: number;
  tipo: 'OBSERVACAO' | 'MANUTENCAO' | 'QUEBRADO';
  problema: string;
  descricao: string;
  numeros: string[];
}

export interface OcorrenciaUpdateInput {
  tipo?: OcorrenciaCreateInput['tipo'];
  problema?: string;
  descricao?: string;
  numero?: string;
  medidasTomadas?: string;
}

export async function listarOcorrencias() {
  return lerDaMemoria('ocorrencias', () => prisma.ocorrencia.findMany({
    include: ocorrenciaInclude,
    orderBy: { createdAt: 'desc' },
  }));
}

/** Guest Mode list: never loads authorship. */
export async function listarOcorrenciasPublicas() {
  return lerDaMemoria('ocorrencias:publicas', () => prisma.ocorrencia.findMany({
    include: ocorrenciaPublicaInclude,
    orderBy: { createdAt: 'desc' },
  }));
}

/** A current or future schedule that no longer fits after an occurrence reduced the equipment's capacity. */
export interface AgendamentoAfetado {
  id: number;
  solicitanteNome: string;
  /** Dropped by the controller (semNomesDeAgendamentos). */
  responsavelId: number;
  dataAgendada: Date | null;
  dataPrevistaDevolucao: Date | null;
}

/** Schedules of the equipment (window not over yet) that the current capacity can no longer honor. */
async function listarAgendamentosAfetados(
  tx: Prisma.TransactionClient,
  equipamentoId: number,
  agora: number,
): Promise<AgendamentoAfetado[]> {
  const estado = (await carregarDisponibilidade(tx, [equipamentoId], agora)).get(equipamentoId);
  if (!estado) return [];
  const fixos = estado.ocupacoes.filter((ocupacao) => ocupacao.status === 'ABERTO');
  // One entry per schedule (a schedule may hold several lines of the same equipment).
  const porAgendamento = new Map<number, { emprestimoId: number; inicio: number; fim: number; quantidade: number }>();
  for (const ocupacao of estado.ocupacoes) {
    if (ocupacao.status !== 'AGENDADO') continue;
    const atual = porAgendamento.get(ocupacao.emprestimoId);
    if (atual) atual.quantidade += ocupacao.quantidade;
    else porAgendamento.set(ocupacao.emprestimoId, { ...ocupacao });
  }
  const ids = agendamentosQueNaoCabem(estado.capacidade, fixos, [...porAgendamento.values()], agora);
  if (ids.length === 0) return [];
  return tx.emprestimo.findMany({
    where: { id: { in: ids } },
    select: { id: true, solicitanteNome: true, responsavelId: true, dataAgendada: true, dataPrevistaDevolucao: true },
    orderBy: [{ dataAgendada: 'asc' }, { id: 'asc' }],
  });
}

/** MANUTENCAO and QUEBRADO keep the unit off the shelf while the occurrence is open. */
const TIPOS_FORA_DA_PRATELEIRA = ['MANUTENCAO', 'QUEBRADO'] as const;
export type TipoOcorrencia = OcorrenciaCreateInput['tipo'];
const tiraDaPrateleira = (tipo: TipoOcorrencia): boolean => tipo !== 'OBSERVACAO';

/**
 * Comparable form of a unit number: "07" and "7" are the same unit. Null when it identifies no unit (blank, "s/n",
 * "-", "0"), so those may repeat.
 */
export function chaveNumero(numero: string | null | undefined): string | null {
  const limpo = (numero ?? '').trim().toLocaleLowerCase('pt-BR').replace(/\s+/g, ' ');
  if (!limpo || /^(s\/?n|sem n.*|n\/?a|[-–—.?]+|0+)$/.test(limpo)) return null;
  return /^\d+$/.test(limpo) ? limpo.replace(/^0+/, '') : limpo;
}

/**
 * One unit cannot be broken or under repair twice: each open occurrence takes a unit off the shelf. Refuses a number
 * repeated in the request (400) or already in an open MANUTENCAO/QUEBRADO of the equipment (409). Call after locking
 * the equipment row.
 */
async function exigirNumerosLivres(
  tx: Prisma.TransactionClient,
  equipamentoId: number,
  numeros: ReadonlyArray<string | null | undefined>,
  ignorarId?: number,
): Promise<void> {
  const chaves = numeros.map(chaveNumero).filter((chave) => chave !== null);
  if (chaves.length === 0) return;
  if (new Set(chaves).size !== chaves.length) throw new AppError(400, 'backend.ocorrencias.numero_repetido');
  const abertas = await tx.ocorrencia.findMany({
    where: { equipamentoId, status: 'ABERTO', tipo: { in: [...TIPOS_FORA_DA_PRATELEIRA] } },
    select: { id: true, numero: true },
  });
  if (abertas.some((aberta) => aberta.id !== ignorarId && chaves.includes(chaveNumero(aberta.numero) ?? ''))) {
    throw new AppError(409, 'backend.ocorrencias.numero_ja_aberto');
  }
}

/** A deactivated model cannot have open MANUTENCAO/QUEBRADO occurrences (owner decision 14/12/2026). */
async function exigirEquipamentoAtivo(tx: Prisma.TransactionClient, equipamentoId: number): Promise<void> {
  if (await tx.equipamento.count({ where: { id: equipamentoId, ativo: false } })) {
    throw new AppError(409, 'backend.ocorrencias.equipamento_inativo');
  }
}

/** One unit of an occurrence about to be created. */
export interface UnidadeComProblema {
  tipo: TipoOcorrencia;
  problema: string;
  descricao: string;
  numero?: string | null;
}

/**
 * Opens one occurrence per unit of a single equipment, inside the caller's transaction (which locked the equipment
 * row). MANUTENCAO/QUEBRADO take units off the shelf and are never blocked by schedules; the returned
 * `agendamentosAfetados` lists the schedules that no longer fit afterwards, so the app can warn the operator.
 */
export async function abrirOcorrencias(
  tx: Prisma.TransactionClient,
  equipamentoId: number,
  unidades: UnidadeComProblema[],
  actorId: number,
  emprestimoId?: number,
) {
  const fora = unidades.filter((unidade) => tiraDaPrateleira(unidade.tipo));
  if (fora.length > 0) {
    await exigirEquipamentoAtivo(tx, equipamentoId);
    await exigirNumerosLivres(tx, equipamentoId, fora.map((unidade) => unidade.numero));
    await decrementarComSeguranca(tx, new Map([[equipamentoId, fora.length]]));
  }
  const criadas = [];
  for (const { tipo, problema, descricao, numero } of unidades) {
    const criada = await tx.ocorrencia.create({
      data: { equipamentoId, tipo, problema, descricao, numero: numero || null, criadoPorId: actorId, ...(emprestimoId ? { emprestimoId } : {}) },
      include: ocorrenciaInclude,
    });
    await writeAuditLog(tx, actorId, 'CREATE', 'Ocorrencia', criada.id,
      ['equipamentoId', 'tipo', 'problema', 'descricao', 'numero', ...(emprestimoId ? ['emprestimoId'] : [])],
      { depois: { equipamentoId, tipo, emprestimoId } });
    criadas.push(criada);
  }
  const quebradas = unidades.filter((unidade) => unidade.tipo === 'QUEBRADO').length;
  if (quebradas > 0) {
    await tx.equipamento.update({ where: { id: equipamentoId }, data: { quantidadeQuebrada: { increment: quebradas } } });
  }
  const agendamentosAfetados = fora.length > 0 ? await listarAgendamentosAfetados(tx, equipamentoId, Date.now()) : [];
  return criadas.map((criada) => ({ ...criada, agendamentosAfetados }));
}

/** Creates one occurrence per patrimony number (see abrirOcorrencias). */
export async function criarOcorrencias(dados: OcorrenciaCreateInput, actorId: number) {
  const { equipamentoId, tipo, problema, descricao, numeros } = dados;
  return runTransaction(async (tx) => {
    if (tiraDaPrateleira(tipo)) await bloquearEquipamentos(tx, [equipamentoId]);
    return abrirOcorrencias(tx, equipamentoId, numeros.map((numero) => ({ tipo, problema, descricao, numero })), actorId);
  });
}

/**
 * Edits an occurrence. Changing `tipo` (only while it is open) moves the unit accordingly: on or off the shelf, in or
 * out of the broken count. Returns `agendamentosAfetados` like a new occurrence.
 *
 * A teacher (`professor`) may report something worse, never put the unit back on the shelf or touch a resolved record:
 * that would be resolving it.
 */
export async function atualizarOcorrencia(id: number, dados: OcorrenciaUpdateInput, actorId: number, professor = false) {
  const { tipo, problema, descricao, numero, medidasTomadas } = dados;

  return runTransaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "Ocorrencia" WHERE id = ${id} FOR UPDATE`;
    const atual = await tx.ocorrencia.findUnique({ where: { id } });
    if (!atual) throw new AppError(404, 'backend.geral.registro_nao_encontrado');
    const { equipamentoId } = atual;
    const novoTipo = tipo ?? atual.tipo;
    const mudouTipo = novoTipo !== atual.tipo;
    if (mudouTipo && atual.status !== 'ABERTO') throw new AppError(409, 'backend.ocorrencias.ja_resolvida');
    const volta = tiraDaPrateleira(atual.tipo) && !tiraDaPrateleira(novoTipo);
    if (professor && (volta || atual.status !== 'ABERTO' || (medidasTomadas ?? atual.medidasTomadas) !== atual.medidasTomadas)) {
      throw new AppError(403, 'backend.ocorrencias.somente_equipe');
    }

    const sai = tiraDaPrateleira(novoTipo) && !tiraDaPrateleira(atual.tipo);
    const mudouNumero = numero !== undefined && chaveNumero(numero) !== chaveNumero(atual.numero);
    if (atual.status === 'ABERTO' && tiraDaPrateleira(novoTipo) && (sai || mudouNumero)) {
      await bloquearEquipamentos(tx, [equipamentoId]);
      await exigirNumerosLivres(tx, equipamentoId, [numero ?? atual.numero], id);
    }
    if (mudouTipo) {
      if (sai) {
        await exigirEquipamentoAtivo(tx, equipamentoId);
        await decrementarComSeguranca(tx, new Map([[equipamentoId, 1]]));
      }
      const quebradas = Number(novoTipo === 'QUEBRADO') - Number(atual.tipo === 'QUEBRADO');
      if (volta || quebradas !== 0) {
        await tx.equipamento.update({
          where: { id: equipamentoId },
          data: {
            ...(volta ? { quantidadeDisponivel: { increment: 1 } } : {}),
            ...(quebradas !== 0 ? { quantidadeQuebrada: { increment: quebradas } } : {}),
          },
        });
      }
    }

    const atualizada = await tx.ocorrencia.update({
      where: { id },
      data: {
        ...(mudouTipo ? { tipo: novoTipo } : {}),
        problema, descricao, numero, ...(medidasTomadas !== undefined ? { medidasTomadas } : {}),
        atualizadoPorId: actorId, atualizadoEm: new Date(),
      },
      include: ocorrenciaInclude,
    });
    await writeAuditLog(tx, actorId, 'UPDATE', 'Ocorrencia', id, Object.keys(dados),
      mudouTipo ? { antes: { tipo: atual.tipo }, depois: { tipo: novoTipo } } : undefined);
    return { ...atualizada, agendamentosAfetados: sai ? await listarAgendamentosAfetados(tx, equipamentoId, Date.now()) : [] };
  });
}

export type DesfechoOcorrencia = 'CONSERTADO' | 'BAIXA';

/**
 * Closes an occurrence. A MANUTENCAO/QUEBRADO unit goes back to the shelf (CONSERTADO, the default) or leaves the
 * inventory for good (BAIXA: one unit less in the total; administrators only).
 */
export async function resolverOcorrencia(
  id: number,
  medidasTomadas: string,
  actor: { id: number; nivelAcesso: string },
  desfechoPedido: DesfechoOcorrencia = 'CONSERTADO',
) {
  if (desfechoPedido === 'BAIXA' && actor.nivelAcesso !== 'ADMINISTRADOR') {
    throw new AppError(403, 'backend.ocorrencias.baixa_somente_admin');
  }
  return runTransaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "Ocorrencia" WHERE id = ${id} FOR UPDATE`;
    const ocorrenciaAtual = await tx.ocorrencia.findUnique({ where: { id } });
    if (!ocorrenciaAtual) {
      throw new AppError(404, 'backend.geral.registro_nao_encontrado');
    }

    // Garante que resolver uma ocorrência ajusta o estoque exatamente uma vez
    if (ocorrenciaAtual.status === 'RESOLVIDO') {
      throw new AppError(409, 'backend.geral.registro_duplicado');
    }
    const foraDaPrateleira = tiraDaPrateleira(ocorrenciaAtual.tipo);
    // An OBSERVACAO never held a unit, so it has no outcome.
    const desfecho = foraDaPrateleira ? desfechoPedido : null;

    const claim = await tx.ocorrencia.updateMany({
      where: { id, status: 'ABERTO' },
      data: { status: 'RESOLVIDO', resolvidoEm: new Date(), medidasTomadas, resolvidoPorId: actor.id, desfecho },
    });
    if (claim.count !== 1) throw new AppError(409, 'backend.geral.registro_duplicado');

    const resolvida = await tx.ocorrencia.findUniqueOrThrow({
      where: { id },
      include: ocorrenciaInclude,
    });

    if (foraDaPrateleira) {
      const equipamento = await tx.equipamento.update({
        where: { id: resolvida.equipamentoId },
        data: {
          ...(desfecho === 'BAIXA' ? { quantidadeTotal: { decrement: 1 } } : { quantidadeDisponivel: { increment: 1 } }),
          ...(resolvida.tipo === 'QUEBRADO' ? { quantidadeQuebrada: { decrement: 1 } } : {}),
        },
      });
      if (desfecho === 'BAIXA') {
        await writeAuditLog(tx, actor.id, 'WRITE_OFF', 'Equipamento', resolvida.equipamentoId, ['quantidadeTotal'], {
          antes: { quantidadeTotal: equipamento.quantidadeTotal + 1 }, depois: { quantidadeTotal: equipamento.quantidadeTotal },
        });
      }
    }

    await writeAuditLog(tx, actor.id, 'RESOLVE', 'Ocorrencia', id,
      ['status', 'resolvidoEm', 'medidasTomadas', ...(desfecho ? ['desfecho'] : [])],
      { antes: { status: 'ABERTO' }, depois: { status: 'RESOLVIDO', desfecho, equipamentoId: resolvida.equipamentoId } });

    return resolvida;
  });
}

export async function excluirOcorrencia(id: number, actorId: number) {
  return runTransaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "Ocorrencia" WHERE id = ${id} FOR UPDATE`;
    const ocorrencia = await tx.ocorrencia.findUnique({ where: { id } });
    if (!ocorrencia) return;

    // Se a ocorrência ainda estava aberta, devolve ao estoque disponível;
    // se já estava resolvida, o ajuste já foi feito na resolução e não deve ser revertido novamente.
    if (ocorrencia.status === 'ABERTO' && (ocorrencia.tipo === 'MANUTENCAO' || ocorrencia.tipo === 'QUEBRADO')) {
      await tx.equipamento.update({
        where: { id: ocorrencia.equipamentoId },
        data: {
          quantidadeDisponivel: { increment: 1 },
          ...(ocorrencia.tipo === 'QUEBRADO' ? { quantidadeQuebrada: { decrement: 1 } } : {}),
        },
      });
    }

    await tx.ocorrencia.delete({ where: { id } });
    await writeAuditLog(tx, actorId, 'DELETE', 'Ocorrencia', id,
      ['equipamentoId', 'tipo', 'problema', 'descricao', 'numero', 'status', 'resolvidoEm', 'medidasTomadas'],
      { antes: { equipamentoId: ocorrencia.equipamentoId, tipo: ocorrencia.tipo, status: ocorrencia.status, emprestimoId: ocorrencia.emprestimoId } });
  });
}
