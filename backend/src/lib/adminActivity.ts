/**
 * Idle timeout of administrator and teacher sessions. Per-process activity cache. Missing cache state fails closed for tokens older
 * than the idle window; a restart therefore cannot revive an old session.
 * Deployments with multiple replicas still require shared state and are not
 * supported for these sessions until that infrastructure is configured.
 */
export const INATIVIDADE_ADMIN_MS = 30 * 60 * 1000;
/** Teacher accounts are used on shared classroom devices. */
export const INATIVIDADE_PROFESSOR_MS = 60 * 60 * 1000;
const MAIOR_INATIVIDADE_MS = Math.max(INATIVIDADE_ADMIN_MS, INATIVIDADE_PROFESSOR_MS);
const MAX_ACTIVITY_ENTRIES = 10_000;
const ultimaAtividade = new Map<string, number>();

function podarAtividadeAgora(now: number): void {
  for (const [jti, timestamp] of ultimaAtividade) {
    if (now - timestamp >= MAIOR_INATIVIDADE_MS) ultimaAtividade.delete(jti);
  }
  if (ultimaAtividade.size <= MAX_ACTIVITY_ENTRIES) return;
  const maisAntigos = [...ultimaAtividade.entries()]
    .sort(([, a], [, b]) => a - b)
    .slice(0, ultimaAtividade.size - MAX_ACTIVITY_ENTRIES);
  for (const [jti] of maisAntigos) ultimaAtividade.delete(jti);
}

/** Idle limit of an account, or null when its sessions only end with the token (operators). */
export function limiteInatividade(usuario: { nivelAcesso: string; responsavelId: number | null }): number | null {
  if (usuario.nivelAcesso === 'ADMINISTRADOR') return INATIVIDADE_ADMIN_MS;
  return usuario.responsavelId === null ? null : INATIVIDADE_PROFESSOR_MS;
}

export function registrarAtividade(jti: string): void {
  const now = Date.now();
  podarAtividadeAgora(now);
  ultimaAtividade.set(jti, now);
}

export function sessaoInativa(jti: string, issuedAt: number | undefined, limiteMs: number): boolean {
  const ultima = ultimaAtividade.get(jti);
  const referencia = ultima ?? (issuedAt === undefined ? Number.NEGATIVE_INFINITY : issuedAt * 1000);
  return Date.now() - referencia >= limiteMs;
}
