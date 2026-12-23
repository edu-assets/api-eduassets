import bcrypt from 'bcrypt';
import { prisma } from '../lib/prisma.js';
import { invalidarUsuarioSessao } from '../lib/sessionUserCache.js';
import { signToken } from '../lib/jwt.js';
import { AppError } from '../errors/AppError.js';
import { hashRfidToken, safeCompareSecrets } from '../lib/rfidToken.js';
import { publicarLoginRfid } from '../lib/rfidBridge.js';
import { logger } from '../lib/logger.js';
import { writeAuditLog } from '../lib/auditLog.js';
import { assertRfidAllowedForAccount } from '../lib/rfidPolicy.js';
import { encerrarSessao, lembrarSessaoEncerrada } from '../lib/sessoesEncerradas.js';
import { avisarConta, type Idioma } from './passwordRecovery.service.js';

const RFID_BRIDGE_SECRET = process.env.RFID_BRIDGE_SECRET;
// Random per-process dummy hash prevents account existence from skipping bcrypt work.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'eduAssets-dummy-' + require('node:crypto').randomBytes(32).toString('hex'),
  12
);

function ehLoopback(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
}

/** Shared by login and obterPerfil so both return the same user shape. */
async function obterSenhaAlteradaEm(usuarioId: number): Promise<string | null> {
  const ultimaTroca = await prisma.auditLog.findFirst({
    where: {
      entity: 'Usuario',
      entityId: String(usuarioId),
      action: { in: ['PASSWORD_CHANGE', 'PASSWORD_RESET', 'PASSWORD_RESET_SELF'] },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return ultimaTroca ? ultimaTroca.createdAt.toISOString() : null;
}

export async function login(loginStr: string, password: string) {
  const loginNormalizado = loginStr.trim().toLowerCase();
  const usuario = await prisma.usuario.findFirst({
    // Logins are always stored normalized (normalizarLogin, seedConfig), so exact equality uses the unique index.
    where: { login: loginNormalizado },
  });
  if (!usuario) {
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    throw new AppError(401, 'backend.auth.credenciais_invalidas');
  }

  const hashValido = typeof usuario.passwordHash === 'string' && usuario.passwordHash.startsWith('$2');
  if (!hashValido) logger.warn('Hash de senha inválida encontrado durante autenticação.');

  let senhaValida = false;
  try {
    senhaValida = await bcrypt.compare(password, hashValido ? usuario.passwordHash : DUMMY_PASSWORD_HASH);
  } catch (error) {
    logger.error('Falha ao validar hash de senha durante autenticação.', { error });
    throw new AppError(401, 'backend.auth.credenciais_invalidas');
  }

  if (!senhaValida) {
    throw new AppError(401, 'backend.auth.credenciais_invalidas');
  }

  if (!usuario.ativo) {
    throw new AppError(401, 'backend.auth.credenciais_invalidas');
  }

  const token = signToken({ sub: usuario.id, nivelAcesso: usuario.nivelAcesso, sessionVersion: usuario.sessionVersion });

  const senhaAlteradaEm = await obterSenhaAlteradaEm(usuario.id);

  return {
    token,
    user: {
      id: usuario.id,
      nome: usuario.nome,
      login: usuario.login,
      nivelAcesso: usuario.nivelAcesso,
      responsavelId: usuario.responsavelId,
      senhaAlteradaEm,
    },
  };
}

export async function obterPerfil(usuarioId: number) {
  const usuario = await prisma.usuario.findUnique({ where: { id: usuarioId } });
  if (!usuario) {
    throw new AppError(401, 'backend.auth.usuario_nao_existe');
  }

  const senhaAlteradaEm = await obterSenhaAlteradaEm(usuario.id);

  return {
    id: usuario.id,
    nome: usuario.nome,
    login: usuario.login,
    nivelAcesso: usuario.nivelAcesso,
    responsavelId: usuario.responsavelId,
    senhaAlteradaEm,
  };
}

export async function alterarSenha(usuarioId: number, senhaAtual: string, novaSenha: string, idioma: Idioma = 'pt') {
  const usuario = await prisma.usuario.findUnique({ where: { id: usuarioId } });
  if (!usuario) {
    throw new AppError(401, 'backend.auth.usuario_nao_existe');
  }

  const senhaValida = await bcrypt.compare(senhaAtual, usuario.passwordHash);
  if (!senhaValida) {
    throw new AppError(422, 'backend.auth.senha_atual_incorreta');
  }

  const novoHash = await bcrypt.hash(novaSenha, 12);
  const updated = await prisma.$transaction(async (tx) => {
    const changed = await tx.usuario.update({
      where: { id: usuario.id },
      data: { passwordHash: novoHash, sessionVersion: { increment: 1 } },
      select: { id: true, nivelAcesso: true, sessionVersion: true },
    });
    // A recovery link already sent must not undo the password just chosen.
    await tx.passwordResetToken.deleteMany({ where: { usuarioId: usuario.id } });
    await tx.pushSubscription.deleteMany({ where: { usuarioId: usuario.id } });
    await writeAuditLog(tx, usuario.id, 'PASSWORD_CHANGE', 'Usuario', usuario.id, ['passwordHash', 'sessionVersion']);
    return changed;
  }).finally(() => invalidarUsuarioSessao(usuario.id));
  avisarConta(usuario, 'senha_alterada', idioma);
  // Reissue only the current session at the new version; other sessions are revoked.
  return signToken({ sub: updated.id, nivelAcesso: updated.nivelAcesso, sessionVersion: updated.sessionVersion });
}

/** Ends only the session of this device; the others keep working. */
export async function logout(usuarioId: number, sessao: { jti: string; exp: number }): Promise<void> {
  const expiraEm = new Date(sessao.exp * 1000);
  await prisma.$transaction(async (tx) => {
    await encerrarSessao(tx, sessao.jti, expiraEm);
    await writeAuditLog(tx, usuarioId, 'LOGOUT', 'Usuario', usuarioId, []);
  });
  lembrarSessaoEncerrada(sessao.jti, expiraEm);
}

/** "Sair de todos os aparelhos": revokes every session and stops notifications everywhere. */
export async function logoutTodos(usuarioId: number): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.usuario.update({
      where: { id: usuarioId },
      data: { sessionVersion: { increment: 1 } },
    });
    await tx.pushSubscription.deleteMany({ where: { usuarioId } });
    await writeAuditLog(tx, usuarioId, 'LOGOUT_ALL', 'Usuario', usuarioId, ['sessionVersion']);
  }).finally(() => invalidarUsuarioSessao(usuarioId));
}

export async function loginRfid(
  tokenHex: string,
  remoteAddress: string | undefined,
  bridgeSecretHeader: string | undefined
) {
  if (!ehLoopback(remoteAddress)) {
    throw new AppError(403, 'backend.auth.origem_nao_permitida');
  }

  if (!safeCompareSecrets(bridgeSecretHeader, RFID_BRIDGE_SECRET)) {
    throw new AppError(401, 'backend.auth.nao_autorizado');
  }

  const hash = hashRfidToken(tokenHex);
  const usuario = await prisma.usuario.findUnique({ where: { rfidTokenHash: hash } });
  if (!usuario) {
    throw new AppError(401, 'backend.auth.cartao_nao_reconhecido');
  }

  if (!usuario.ativo) {
    throw new AppError(401, 'backend.auth.cartao_nao_reconhecido');
  }
  assertRfidAllowedForAccount(usuario.nivelAcesso);

  const jwtToken = signToken({ sub: usuario.id, nivelAcesso: usuario.nivelAcesso, sessionVersion: usuario.sessionVersion });

  publicarLoginRfid({ token: jwtToken });
}
