import { AppError } from '../errors/AppError.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { autorResumo, autorSelect } from '../lib/authorship.js';
import { prisma, runTransaction } from '../lib/prisma.js';
import { bloquearEquipamentos } from './disponibilidade.service.js';
import { corrigirPelaContagem } from './equipamento.service.js';

export interface ItemContado {
  equipamentoId: number;
  /** Units the system said were on the shelf when the person counted. */
  esperado: number;
  contado: number;
  /** Administrators only: make the stock follow the count instead of only recording it. */
  corrigir: boolean;
}

const itensInclude = { itens: { include: { equipamento: { include: { categoria: true } } } }, criadoPor: autorSelect } as const;

/**
 * POST /conferencias: records a shelf count. If a loan or a return moved a counted model meanwhile, 409 estoque_mudou
 * lists the models to look at again and nothing is saved.
 */
export async function registrarConferencia(itens: ItemContado[], ator: { id: number; nivelAcesso: string }) {
  if (ator.nivelAcesso !== 'ADMINISTRADOR' && itens.some((item) => item.corrigir)) {
    throw new AppError(403, 'backend.conferencias.correcao_somente_admin');
  }
  return runTransaction(async (tx) => {
    const ids = itens.map((item) => item.equipamentoId);
    await bloquearEquipamentos(tx, ids);
    const equipamentos = new Map((await tx.equipamento.findMany({ where: { id: { in: ids } } })).map((eq) => [eq.id, eq]));
    if (equipamentos.size !== ids.length) throw new AppError(404, 'backend.equipamentos.nao_encontrado');
    const mudaram = itens
      .filter((item) => equipamentos.get(item.equipamentoId)!.quantidadeDisponivel !== item.esperado)
      .map(({ equipamentoId }) => ({ equipamentoId, disponivel: equipamentos.get(equipamentoId)!.quantidadeDisponivel }));
    if (mudaram.length > 0) throw new AppError(409, 'backend.conferencias.estoque_mudou', { itens: mudaram });

    const linhas = [];
    for (const { equipamentoId, esperado, contado, corrigir } of itens) {
      const equipamento = equipamentos.get(equipamentoId)!;
      const totalDepois = corrigir ? await corrigirPelaContagem(tx, equipamento, contado, ator.id) : null;
      linhas.push({ equipamentoId, esperado, contado, totalAntes: corrigir ? equipamento.quantidadeTotal : null, totalDepois });
    }
    const conferencia = await tx.conferencia.create({ data: { criadoPorId: ator.id, itens: { create: linhas } }, include: itensInclude });
    await writeAuditLog(tx, ator.id, 'CREATE', 'Conferencia', conferencia.id, ['itens'], {
      depois: { modelos: linhas.length, diferencas: linhas.filter((linha) => linha.contado !== linha.esperado).length },
    });
    return resumirConferencia(conferencia);
  });
}

type ConferenciaCompleta = Awaited<ReturnType<typeof buscarConferencias>>[number];

function resumirConferencia({ id, createdAt, criadoPor, itens }: ConferenciaCompleta) {
  return {
    id, criadoEm: createdAt.toISOString(), criadoPor: autorResumo(criadoPor),
    itens: itens.map(({ equipamento, equipamentoId, esperado, contado, totalAntes, totalDepois }) => ({
      equipamentoId, modelo: equipamento.modelo, categoria: equipamento.categoria.nome, esperado, contado, totalAntes, totalDepois,
    })).sort((a, b) => a.categoria.localeCompare(b.categoria, 'pt-BR') || a.modelo.localeCompare(b.modelo, 'pt-BR')),
  };
}

const POR_PAGINA = 20;

function buscarConferencias(cursor?: number) {
  return prisma.conferencia.findMany({
    where: cursor ? { id: { lt: cursor } } : {}, orderBy: { id: 'desc' }, take: POR_PAGINA + 1, include: itensInclude,
  });
}

/** Counts, newest first, each with its items (keyset cursor on id). */
export async function listarConferencias(cursor?: number) {
  const linhas = await buscarConferencias(cursor);
  const pagina = linhas.slice(0, POR_PAGINA);
  return { itens: pagina.map(resumirConferencia), proximoCursor: linhas.length > POR_PAGINA ? pagina[pagina.length - 1].id : null };
}
