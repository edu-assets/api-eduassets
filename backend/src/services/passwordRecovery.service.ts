import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import { prisma } from '../lib/prisma.js';
import { invalidarUsuarioSessao } from '../lib/sessionUserCache.js';
import { AppError } from '../errors/AppError.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { isMailConfigured, sendMail } from '../lib/mailer.js';
import { logger } from '../lib/logger.js';
import type { TransactionClient } from '../lib/prisma.js';
import { montarEmailAviso, montarEmailConvite, montarEmailRecuperacao, type AvisoConta, type Idioma } from '../lib/passwordRecoveryEmail.js';
import { getRuntimeConfig } from '../config/runtimeConfig.js';
import { normalizarLogin } from '../schemas/usuario.schema.js';

export const RESET_TOKEN_TTL_MINUTES = 30;
export const CONVITE_TTL_DIAS = 7;
export const CONVITE_TTL_MS = CONVITE_TTL_DIAS * 24 * 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LINK_INVALIDO = 'backend.auth.link_recuperacao_invalido';

export type { Idioma };

export function gerarResetToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashResetToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Public app origin used in the emailed link: APP_PUBLIC_URL, or the first CORS origin. */
export function getAppPublicUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.APP_PUBLIC_URL?.trim();
  const url = configured || getRuntimeConfig(env).corsOrigins[0];
  if (!url) throw new Error('Defina APP_PUBLIC_URL (ou CORS_ORIGIN) para gerar links de recuperação de senha.');
  return url.replace(/\/+$/, '');
}

export function montarLinkRecuperacao(token: string, appUrl: string = getAppPublicUrl()): string {
  // The token travels in the URL fragment, so it is never sent to servers, proxies or Referer headers.
  return `${appUrl}/#redefinir-senha=${token}`;
}

/** Optional public contact details shown in the email (SUPPORT_EMAIL is also used as Reply-To). */
export function getEmailContacts(env: NodeJS.ProcessEnv = process.env): { supportEmail?: string; siteUrl?: string } {
  const supportEmail = env.SUPPORT_EMAIL?.trim() || undefined;
  const siteUrl = env.PUBLIC_SITE_URL?.trim().replace(/\/+$/, '') || undefined;
  return { ...(supportEmail ? { supportEmail } : {}), ...(siteUrl ? { siteUrl } : {}) };
}

/** New single-use link to choose a password. Only the newest one is valid; long-expired links of anyone are dropped. */
export async function emitirLinkDeSenha(tx: TransactionClient, usuarioId: number, validadeMs: number): Promise<string> {
  const token = gerarResetToken();
  const agora = Date.now();
  await tx.passwordResetToken.deleteMany({
    where: { OR: [{ usuarioId }, { expiresAt: { lt: new Date(agora - 24 * 60 * 60 * 1000) } }] },
  });
  await tx.passwordResetToken.create({
    data: { usuarioId, tokenHash: hashResetToken(token), expiresAt: new Date(agora + validadeMs) },
  });
  return token;
}

/** Sends the invitation of a new account. Returns false instead of failing: the account exists and can be re-invited. */
export async function enviarConvite(usuario: { id: number; nome: string; login: string }, token: string, idioma: Idioma): Promise<boolean> {
  try {
    const appUrl = getAppPublicUrl();
    await sendMail({ to: usuario.login, ...montarEmailConvite({
      nome: usuario.nome, login: usuario.login, link: montarLinkRecuperacao(token, appUrl), idioma,
      solicitadoEm: new Date(), validadeDias: CONVITE_TTL_DIAS, appUrl, ...getEmailContacts(),
    }) });
    return true;
  } catch (error) {
    logger.error('Falha ao enviar convite de conta.', { usuarioId: usuario.id, error: error instanceof Error ? error.name : 'erro desconhecido' });
    return false;
  }
}

/** Tells the owner about a change to the account, after it is saved. Never delays or fails the request. */
export function avisarConta(usuario: { nome: string; login: string }, aviso: AvisoConta, idioma: Idioma): void {
  void (async () => {
    if (!isMailConfigured() || !EMAIL_PATTERN.test(usuario.login)) return;
    await sendMail({ to: usuario.login, ...montarEmailAviso({
      nome: usuario.nome, login: usuario.login, idioma, solicitadoEm: new Date(), appUrl: getAppPublicUrl(), ...getEmailContacts(),
    }, aviso) });
  })().catch((error: unknown) => {
    logger.error('Falha ao enviar aviso de alteração de conta.', { error: error instanceof Error ? error.name : 'erro desconhecido' });
  });
}

/**
 * Starts a self-service recovery. Never reveals whether the account exists: unknown, inactive or
 * non-email logins silently do nothing, and the HTTP layer answers identically before this runs.
 */
export async function solicitarRecuperacao(login: string, idioma: Idioma = 'pt'): Promise<boolean> {
  const normalizado = normalizarLogin(login);
  if (!EMAIL_PATTERN.test(normalizado)) return false;
  const usuario = await prisma.usuario.findFirst({
    where: { login: normalizado, ativo: true }, // stored normalized: exact match uses the unique index
    select: { id: true, nome: true, login: true, convitePendente: true },
  });
  if (!usuario) return false;

  const token = await prisma.$transaction(async (tx) => {
    const novo = await emitirLinkDeSenha(tx, usuario.id, usuario.convitePendente ? CONVITE_TTL_MS : RESET_TOKEN_TTL_MINUTES * 60 * 1000);
    await writeAuditLog(tx, usuario.id, 'PASSWORD_RESET_REQUEST', 'Usuario', usuario.id, []);
    return novo;
  });
  // The new link replaces the invitation, so it has to be one: same text, same 7 days.
  if (usuario.convitePendente) return enviarConvite(usuario, token, idioma);

  const appUrl = getAppPublicUrl();
  const conteudo = montarEmailRecuperacao({
    nome: usuario.nome,
    login: usuario.login,
    link: montarLinkRecuperacao(token, appUrl),
    idioma,
    solicitadoEm: new Date(),
    validadeMinutos: RESET_TOKEN_TTL_MINUTES,
    appUrl,
    ...getEmailContacts(),
  });
  await sendMail({ to: usuario.login, ...conteudo });
  return true;
}

/** Consumes a recovery token (single use) and sets the new password; all sessions are revoked. */
export async function redefinirSenhaComToken(token: string, senha: string, idioma: Idioma = 'pt'): Promise<void> {
  const tokenHash = hashResetToken(token);
  // Hash first so valid and invalid tokens take comparable time.
  const novoHash = await bcrypt.hash(senha, 12);
  const agora = new Date();
  let usuarioAlterado: number | null = null;
  const dono = await prisma.$transaction(async (tx) => {
    const registro = await tx.passwordResetToken.findUnique({
      where: { tokenHash },
      select: { id: true, usuarioId: true, usedAt: true, expiresAt: true, usuario: { select: { nome: true, login: true, ativo: true, convitePendente: true } } },
    });
    if (!registro || registro.usedAt || registro.expiresAt <= agora || !registro.usuario.ativo) {
      throw new AppError(400, LINK_INVALIDO);
    }
    const consumido = await tx.passwordResetToken.updateMany({ where: { id: registro.id, usedAt: null }, data: { usedAt: agora } });
    if (consumido.count !== 1) throw new AppError(400, LINK_INVALIDO);

    usuarioAlterado = registro.usuarioId;
    await tx.usuario.update({
      where: { id: registro.usuarioId },
      data: { passwordHash: novoHash, convitePendente: false, sessionVersion: { increment: 1 } },
    });
    await tx.passwordResetToken.deleteMany({ where: { usuarioId: registro.usuarioId, id: { not: registro.id } } });
    await tx.pushSubscription.deleteMany({ where: { usuarioId: registro.usuarioId } });
    await writeAuditLog(tx, registro.usuarioId, 'PASSWORD_RESET_SELF', 'Usuario', registro.usuarioId, ['passwordHash', 'sessionVersion']);
    return registro.usuario;
  }).finally(() => {
    if (usuarioAlterado !== null) invalidarUsuarioSessao(usuarioAlterado);
  });
  // The first password of an invited account is not a change worth a warning.
  if (!dono.convitePendente) avisarConta(dono, 'senha_alterada', idioma);
}
