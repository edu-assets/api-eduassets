import type { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';

/**
 * Sessions ended by "Sair" on one device. A session is a signed token, so ending only that one means remembering its
 * `jti` until the token expires. The table survives restarts; requests check the in-memory copy, so polling never
 * wakes the database. Assumes a single API process, like adminActivity.ts and sessionUserCache.ts.
 */
const encerradas = new Map<string, number>();
let carga: Promise<void> | null = null;

async function carregar(): Promise<void> {
  const linhas = await prisma.sessaoEncerrada.findMany({ where: { expiraEm: { gt: new Date() } } });
  for (const { jti, expiraEm } of linhas) encerradas.set(jti, expiraEm.getTime());
}

/** Fails closed: when the table cannot be read the request fails (503) and the next one tries again. */
export async function sessaoEncerrada(jti: string): Promise<boolean> {
  carga ??= carregar().catch((error: unknown) => { carga = null; throw error; });
  await carga;
  return encerradas.has(jti);
}

export async function encerrarSessao(tx: Prisma.TransactionClient, jti: string, expiraEm: Date): Promise<void> {
  await tx.sessaoEncerrada.upsert({ where: { jti }, create: { jti, expiraEm }, update: {} });
}

/** Call after the transaction of encerrarSessao commits. */
export function lembrarSessaoEncerrada(jti: string, expiraEm: Date): void {
  const agora = Date.now();
  for (const [antiga, expira] of encerradas) if (expira <= agora) encerradas.delete(antiga);
  encerradas.set(jti, expiraEm.getTime());
}

export async function limparSessoesVencidas(): Promise<void> {
  await prisma.sessaoEncerrada.deleteMany({ where: { expiraEm: { lt: new Date() } } });
}
