import { AppError } from '../errors/AppError.js';
import { prisma, runTransaction } from '../lib/prisma.js';
import { lerDaMemoria } from '../lib/leituras.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { autoriaCategoriaInclude } from '../lib/authorship.js';
import { normalizarNome } from './equipamento.service.js';
import type { Prisma } from '@prisma/client';
import type { CategoriaUpdateInput } from '../schemas/categoria.schema.js';

export async function listarCategorias() {
  return lerDaMemoria('categorias', () => prisma.categoria.findMany({
    include: autoriaCategoriaInclude,
    orderBy: { nome: 'asc' },
  }));
}

/** Guest Mode list: only id and nome (no authorship). */
export async function listarCategoriasPublicas() {
  return lerDaMemoria('categorias:publicas', () => prisma.categoria.findMany({
    select: { id: true, nome: true, ativo: true },
    orderBy: { nome: 'asc' },
  }));
}

/** The unique index is case-sensitive; "notebook" and "Notebook " are the same category for people. */
async function exigirNomeUnico(tx: Prisma.TransactionClient, nome: string, ignorarId?: number) {
  const alvo = normalizarNome(nome);
  const todas = await tx.categoria.findMany({ select: { id: true, nome: true } });
  if (todas.some((c) => c.id !== ignorarId && normalizarNome(c.nome) === alvo)) {
    throw new AppError(409, 'backend.categorias.nome_duplicado');
  }
}

export async function criarCategoria(nome: string, actorId: number) {
  return runTransaction(async (tx) => {
    await exigirNomeUnico(tx, nome);
    const criada = await tx.categoria.create({ data: { nome, criadoPorId: actorId }, include: autoriaCategoriaInclude });
    await writeAuditLog(tx, actorId, 'CREATE', 'Categoria', criada.id, ['nome']);
    return criada;
  });
}

function isUniqueConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'P2002';
}

/**
 * Renames and/or (de)activates a category. A category may be deactivated only when none of its equipment is active
 * (409 desativar_com_equipamentos). Categoria has no editor column (only criadoPorId), so the edit is traced only in
 * the AuditLog.
 */
export async function atualizarCategoria(id: number, dados: CategoriaUpdateInput, actorId: number) {
  const { nome, ativo } = dados;
  try {
    return await runTransaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: number }>>`SELECT id FROM "Categoria" WHERE id = ${id} FOR UPDATE`;
      const atual = await tx.categoria.findUnique({ where: { id }, select: { id: true, ativo: true } });
      if (!atual) throw new AppError(404, 'backend.categorias.nao_encontrada');
      if (nome !== undefined) await exigirNomeUnico(tx, nome, id);
      if (ativo === false && atual.ativo) {
        const ativos = await tx.equipamento.count({ where: { categoriaId: id, ativo: true } });
        if (ativos > 0) throw new AppError(409, 'backend.categorias.desativar_com_equipamentos');
      }
      const atualizada = await tx.categoria.update({ where: { id }, data: { ...(nome !== undefined ? { nome } : {}), ...(ativo !== undefined ? { ativo } : {}) }, include: autoriaCategoriaInclude });
      await writeAuditLog(tx, actorId, 'UPDATE', 'Categoria', id, Object.keys(dados));
      return atualizada;
    });
  } catch (error) {
    if (isUniqueConflict(error)) throw new AppError(409, 'backend.categorias.nome_duplicado');
    throw error;
  }
}
