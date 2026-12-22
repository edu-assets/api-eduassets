import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import type { AuditoriaQuery } from '../schemas/consulta.schema.js';

const LIMITE_PADRAO = 50;

/** Audit pages, newest first (keyset cursor on id). Names are looked up now: the log itself stores only ids. */
export async function listarAuditoria({ cursor, limit = LIMITE_PADRAO, entidade, ator, de, ate }: AuditoriaQuery) {
  const linhas = await prisma.auditLog.findMany({
    where: {
      ...(cursor ? { id: { lt: cursor } } : {}),
      ...(entidade ? { entity: entidade } : {}),
      ...(ator ? { actorId: ator } : {}),
      ...(de || ate ? { createdAt: { ...(de ? { gte: de } : {}), ...(ate ? { lte: ate } : {}) } } : {}),
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    include: { actor: { select: { id: true, nome: true } } },
  });
  const pagina = linhas.slice(0, limit);
  return {
    itens: pagina.map((l) => ({
      id: l.id, criadoEm: l.createdAt.toISOString(), ator: l.actor, acao: l.action, entidade: l.entity,
      entidadeId: Number(l.entityId), campos: l.changedFields, detalhes: l.detalhes,
    })),
    proximoCursor: linhas.length > limit ? pagina[pagina.length - 1].id : null,
    nomes: await nomesDosRegistros(pagina),
  };
}

type Linha = { entity: string; entityId: string; detalhes: Prisma.JsonValue };

/** { Entidade: { id: name } } for the records on the page and the equipment listed in their details. */
async function nomesDosRegistros(linhas: Linha[]): Promise<Record<string, Record<number, string>>> {
  const ids = (entidade: string) => [...new Set(linhas.filter((l) => l.entity === entidade).map((l) => Number(l.entityId)).filter(Number.isSafeInteger))];
  const equipamentos = new Set(ids('Equipamento'));
  for (const { detalhes } of linhas) coletarEquipamentos(detalhes, equipamentos);
  const [eqs, cats, resps, usus, emps, ocs] = await Promise.all([
    prisma.equipamento.findMany({ where: { id: { in: [...equipamentos] } }, select: { id: true, modelo: true } }),
    prisma.categoria.findMany({ where: { id: { in: ids('Categoria') } }, select: { id: true, nome: true } }),
    prisma.responsavel.findMany({ where: { id: { in: ids('Responsavel') } }, select: { id: true, nome: true } }),
    prisma.usuario.findMany({ where: { id: { in: ids('Usuario') } }, select: { id: true, nome: true } }),
    prisma.emprestimo.findMany({ where: { id: { in: ids('Emprestimo') } }, select: { id: true, solicitanteNome: true, responsavel: { select: { nome: true } } } }),
    prisma.ocorrencia.findMany({ where: { id: { in: ids('Ocorrencia') } }, select: { id: true, numero: true, equipamento: { select: { modelo: true } } } }),
  ]);
  const mapa = <T extends { id: number }>(lista: T[], nome: (item: T) => string) => Object.fromEntries(lista.map((item) => [item.id, nome(item)]));
  return {
    Equipamento: mapa(eqs, (e) => e.modelo),
    Categoria: mapa(cats, (c) => c.nome),
    Responsavel: mapa(resps, (r) => r.nome),
    Usuario: mapa(usus, (u) => u.nome),
    Emprestimo: mapa(emps, (e) => (e.solicitanteNome === e.responsavel.nome ? e.responsavel.nome : `${e.responsavel.nome} · ${e.solicitanteNome}`)),
    Ocorrencia: mapa(ocs, (o) => (o.numero ? `${o.equipamento.modelo} · ${o.numero}` : o.equipamento.modelo)),
  };
}

function coletarEquipamentos(valor: Prisma.JsonValue | undefined, ids: Set<number>): void {
  if (Array.isArray(valor)) valor.forEach((item) => coletarEquipamentos(item, ids));
  else if (valor && typeof valor === 'object') {
    if (typeof valor.equipamentoId === 'number') ids.add(valor.equipamentoId);
    Object.values(valor).forEach((item) => coletarEquipamentos(item, ids));
  }
}
