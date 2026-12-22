import type { Prisma } from '@prisma/client';
import { anotarMudanca } from './changeFeed.js';

/**
 * What an audit entry may say about the values of a record: ids, quantities, dates, status and flags. Personal names
 * and free text (requester, notes, problem, description, login) must never be passed here: the privacy policy says
 * the audit does not copy them.
 */
export type ValorAuditoria = number | boolean | Date | null | undefined | string | Array<{ equipamentoId: number; quantidade: number }>;
export interface DetalhesAuditoria {
  antes?: Record<string, ValorAuditoria>;
  depois?: Record<string, ValorAuditoria>;
}

/** Items as the audit stores them: equipment id and quantity only. */
export function itensAuditoria(itens: Array<{ equipamentoId: number; quantidade: number }>) {
  return itens.map(({ equipamentoId, quantidade }) => ({ equipamentoId, quantidade }));
}

/**
 * Records who did what to which record: the changed field names and, optionally, `detalhes` (see DetalhesAuditoria).
 * Also reports the entity to the in-memory change feed (GET /sync/estado), which publishes it after commit.
 */
export async function writeAuditLog(
  tx: Prisma.TransactionClient,
  actorId: number,
  action: string,
  entity: string,
  entityId: number | string,
  changedFields: string[],
  detalhes?: DetalhesAuditoria,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      actorId,
      action,
      entity,
      entityId: String(entityId),
      changedFields,
      // JSON round trip: dates become ISO strings and undefined keys disappear.
      ...(detalhes ? { detalhes: JSON.parse(JSON.stringify(detalhes)) as Prisma.InputJsonValue } : {}),
    },
  });
  anotarMudanca(entity);
}
