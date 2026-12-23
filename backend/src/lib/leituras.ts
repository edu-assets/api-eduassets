/**
 * In-memory copies of the lists every screen shows (equipment, active loans, occurrences...).
 *
 * Why: every open tab reloads these lists after any change, and each one costs up to eight queries. Kept here, the
 * database is read once per change, however many tabs are open, and a quiet period lets the Neon compute sleep.
 *
 * Safety:
 * - Display only. Stock, deadlines and permissions are always checked in the database, inside the transaction.
 * - Everything is dropped when a transaction ends (lib/prisma.ts) and when a change is published (lib/changeFeed.ts).
 * - A read that started before a drop is never stored nor shared with later requests.
 * - Entries hold the full rows: callers must apply the visibility rules on the way out and never change the rows.
 * - Data changed outside the API (SQL editor) shows up within TTL_LEITURAS_MS.
 *
 * Assumes a single API process, like changeFeed.ts and sessionUserCache.ts.
 */
export const TTL_LEITURAS_MS = 5 * 60_000;
/** Bounds the memory: page size and status come from the client, so the number of variations does too. */
export const MAX_LEITURAS = 20;

export function criarLeituras(ttlMs = TTL_LEITURAS_MS, maximo = MAX_LEITURAS) {
  const entradas = new Map<string, { dados: Promise<unknown>; expiraEm: number }>();

  /** Requests that arrive while the list is being read wait for the same read. */
  function ler<T>(chave: string, carregar: () => Promise<T>): Promise<T> {
    const atual = entradas.get(chave);
    if (atual && atual.expiraEm > Date.now()) return atual.dados as Promise<T>;
    const entrada = { dados: carregar(), expiraEm: Date.now() + ttlMs };
    entradas.delete(chave); // re-inserted at the end: the oldest entry is the first to go
    entradas.set(chave, entrada);
    if (entradas.size > maximo) entradas.delete(entradas.keys().next().value!);
    // A failed read is not kept. The caller still gets the error through `dados`.
    entrada.dados.catch(() => { if (entradas.get(chave) === entrada) entradas.delete(chave); });
    return entrada.dados;
  }

  return { ler, descartar: () => entradas.clear(), tamanho: () => entradas.size };
}

const leituras = criarLeituras();
export const lerDaMemoria = leituras.ler;
export const descartarLeituras = leituras.descartar;
