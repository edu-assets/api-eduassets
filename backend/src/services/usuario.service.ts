import bcrypt from 'bcrypt';
import { prisma } from '../lib/prisma.js';
import { invalidarUsuarioSessao } from '../lib/sessionUserCache.js';
import { AppError } from '../errors/AppError.js';
import { gerarRfidToken, hashRfidToken } from '../lib/rfidToken.js';
import { logger } from '../lib/logger.js';
import { assertRfidAllowedForAccount } from '../lib/rfidPolicy.js';
import { autorResumo, autorSelect } from '../lib/authorship.js';
import { normalizarLogin, type UsuarioCreateSchemaInput, type UsuarioUpdateSchemaInput } from '../schemas/usuario.schema.js';
import { isMailConfigured } from '../lib/mailer.js';
import { anotarMudanca } from '../lib/changeFeed.js';
import { normalizarNome } from './equipamento.service.js';
import { avisarConta, CONVITE_TTL_MS, emitirLinkDeSenha, enviarConvite, type Idioma } from './passwordRecovery.service.js';
import type { UsuarioLoteSchemaInput } from '../schemas/usuario.schema.js';
import type { Prisma } from '@prisma/client';

/** Not a bcrypt hash, so no password matches it until the person chooses one. */
const SEM_SENHA = 'convite-pendente';
const CONVITES_POR_VEZ = 5;

const RFID_BRIDGE_TIMEOUT_MS = 40000;
const RFID_BRIDGE_SECRET = process.env.RFID_BRIDGE_SECRET;
const RFID_BRIDGE_ENABLED = process.env.RFID_BRIDGE_ENABLED === 'true';

if (RFID_BRIDGE_ENABLED && !RFID_BRIDGE_SECRET) {
  throw new Error('RFID_BRIDGE_SECRET não definida no ambiente do backend com RFID_BRIDGE_ENABLED=true.');
}

function exigirEmail(): void {
  if (!isMailConfigured()) throw new AppError(503, 'backend.usuarios.convite_indisponivel');
}

function isUniqueConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'P2002';
}

async function writeAudit(tx: Prisma.TransactionClient, actorId: number, action: string, entityId: number, changedFields: string[]) {
  await tx.auditLog.create({
    data: { actorId, action, entity: 'Usuario', entityId: String(entityId), changedFields },
  });
}

/** A teacher link must name an existing responsible person (the unique index rejects a second account for it). */
async function exigirResponsavel(responsavelId: number | null | undefined): Promise<void> {
  if (responsavelId == null) return;
  const existe = await prisma.responsavel.findUnique({ where: { id: responsavelId }, select: { id: true } });
  if (!existe) throw new AppError(404, 'backend.responsaveis.nao_encontrado');
}

export async function listarUsuarios() {
  const usuarios = await prisma.usuario.findMany({
    orderBy: { nome: 'asc' },
    select: { id: true, nome: true, login: true, nivelAcesso: true, ativo: true, convitePendente: true, createdAt: true, rfidTokenHash: true,
      responsavel: { select: { id: true, nome: true } }, createdBy: autorSelect, updatedBy: autorSelect },
  });
  return usuarios.map((u) => ({
    id: u.id, nome: u.nome, login: u.login, nivelAcesso: u.nivelAcesso, ativo: u.ativo, convitePendente: u.convitePendente,
    responsavelId: u.responsavel?.id ?? null, responsavel: u.responsavel,
    createdAt: u.createdAt.toISOString(), possuiCartaoRfid: Boolean(u.rfidTokenHash),
    criadoPor: autorResumo(u.createdBy), atualizadoPor: autorResumo(u.updatedBy),
  }));
}

/** With `senha` the account is ready to use; without it the person is invited by email to choose one. */
export async function criarUsuario(dados: UsuarioCreateSchemaInput, actorId: number, idioma: Idioma = 'pt') {
  const convidar = dados.senha === undefined;
  if (convidar) exigirEmail();
  const login = normalizarLogin(dados.login);
  // Logins are stored normalized and LOWER(login) is unique in the database, so exact equality is enough here.
  const existente = await prisma.usuario.findFirst({ where: { login }, select: { id: true } });
  if (existente) throw new AppError(409, 'backend.geral.registro_duplicado');
  await exigirResponsavel(dados.responsavelId);
  const passwordHash = dados.senha === undefined ? SEM_SENHA : await bcrypt.hash(dados.senha, 12);
  let convite: string | null = null;
  try {
    const criado = await prisma.$transaction(async (tx) => {
      const usuario = await tx.usuario.create({
        data: { nome: dados.nome, login, passwordHash, convitePendente: convidar, nivelAcesso: dados.nivelAcesso, responsavelId: dados.responsavelId ?? null,
          createdById: actorId, updatedById: actorId },
        select: { id: true, nome: true, login: true, nivelAcesso: true, ativo: true, convitePendente: true, createdAt: true, responsavelId: true },
      });
      if (convidar) convite = await emitirLinkDeSenha(tx, usuario.id, CONVITE_TTL_MS);
      await writeAudit(tx, actorId, 'CREATE', usuario.id, ['nome', 'login', 'nivelAcesso', 'ativo', ...(usuario.responsavelId ? ['responsavelId'] : [])]);
      return { ...usuario, createdAt: usuario.createdAt.toISOString(), possuiCartaoRfid: false };
    });
    return convite === null ? criado : { ...criado, conviteEnviado: await enviarConvite(criado, convite, idioma) };
  } catch (error) {
    if (isUniqueConflict(error)) throw new AppError(409, 'backend.geral.registro_duplicado');
    throw error;
  }
}

/** New link for an account whose owner has not chosen a password yet; the previous link stops working. */
export async function reenviarConvite(id: number, actorId: number, idioma: Idioma): Promise<{ conviteEnviado: boolean }> {
  exigirEmail();
  const { usuario, convite } = await prisma.$transaction(async (tx) => {
    const usuario = await tx.usuario.findUnique({ where: { id }, select: { id: true, nome: true, login: true, ativo: true, convitePendente: true } });
    if (!usuario) throw new AppError(404, 'backend.usuarios.nao_encontrado');
    if (!usuario.convitePendente || !usuario.ativo) throw new AppError(409, 'backend.usuarios.convite_nao_pendente');
    const convite = await emitirLinkDeSenha(tx, id, CONVITE_TTL_MS);
    await writeAudit(tx, actorId, 'INVITE', id, []);
    return { usuario, convite };
  });
  return { conviteEnviado: await enviarConvite(usuario, convite, idioma) };
}

export interface ResultadoLote {
  nome: string;
  login: string;
  usuarioId: number | null;
  conviteEnviado: boolean;
  /** i18n key of the reason this row was not created. */
  erro: string | null;
}

/**
 * Teacher list. Rows are independent: a refused one does not undo the others. A person already registered is reused,
 * so running the same list again only reports who already has an account.
 */
export async function criarProfessores(dados: UsuarioLoteSchemaInput, actorId: number, idioma: Idioma): Promise<ResultadoLote[]> {
  exigirEmail();
  const resultado: ResultadoLote[] = [];
  const convites: Array<{ linha: ResultadoLote; usuario: { id: number; nome: string; login: string }; token: string }> = [];
  for (const { nome, login } of dados.pessoas) {
    const linha: ResultadoLote = { nome, login, usuarioId: null, conviteEnviado: false, erro: null };
    resultado.push(linha);
    try {
      const { usuario, token } = await prisma.$transaction((tx) => criarProfessor(tx, nome, login, actorId));
      linha.usuarioId = usuario.id;
      convites.push({ linha, usuario, token });
    } catch (error) {
      if (error instanceof AppError) linha.erro = error.chaveI18n;
      else if (isUniqueConflict(error)) linha.erro = 'backend.geral.registro_duplicado';
      else throw error;
    }
  }
  for (let i = 0; i < convites.length; i += CONVITES_POR_VEZ) {
    const vez = convites.slice(i, i + CONVITES_POR_VEZ);
    await Promise.all(vez.map(async ({ linha, usuario, token }) => { linha.conviteEnviado = await enviarConvite(usuario, token, idioma); }));
    // Mail server down: do not hold the request for every remaining timeout; the invitations can be sent again.
    if (vez.every(({ linha }) => !linha.conviteEnviado)) break;
  }
  return resultado;
}

async function criarProfessor(tx: Prisma.TransactionClient, nome: string, login: string, actorId: number) {
  if (await tx.usuario.findFirst({ where: { login }, select: { id: true } })) throw new AppError(409, 'backend.geral.registro_duplicado');
  const alvo = normalizarNome(nome);
  const existente = (await tx.responsavel.findMany({ select: { id: true, nome: true, ativo: true, usuario: { select: { id: true } } } }))
    .filter((r) => normalizarNome(r.nome) === alvo)
    .sort((a, b) => Number(b.ativo) - Number(a.ativo))[0];
  if (existente?.usuario) throw new AppError(409, 'backend.usuarios.responsavel_com_conta');
  if (existente && !existente.ativo) throw new AppError(409, 'backend.usuarios.responsavel_inativo');
  let responsavelId = existente?.id;
  if (responsavelId === undefined) {
    responsavelId = (await tx.responsavel.create({ data: { nome, cargo: 'Professor', criadoPorId: actorId } })).id;
    await tx.auditLog.create({ data: { actorId, action: 'CREATE', entity: 'Responsavel', entityId: String(responsavelId), changedFields: ['nome', 'cargo'] } });
    anotarMudanca('Responsavel');
  }
  const usuario = await tx.usuario.create({
    data: { nome, login, passwordHash: SEM_SENHA, convitePendente: true, nivelAcesso: 'EDITOR', responsavelId, createdById: actorId, updatedById: actorId },
    select: { id: true, nome: true, login: true },
  });
  await writeAudit(tx, actorId, 'CREATE', usuario.id, ['nome', 'login', 'nivelAcesso', 'ativo', 'responsavelId']);
  return { usuario, token: await emitirLinkDeSenha(tx, usuario.id, CONVITE_TTL_MS) };
}

export async function atualizarUsuario(id: number, { idioma = 'pt', ...dados }: UsuarioUpdateSchemaInput, actorId: number) {
  const data: Record<string, unknown> = { ...dados, updatedById: actorId };
  let loginAnterior: { nome: string; login: string } | null = null;
  let convite: string | null = null;
  if (dados.login !== undefined) data.login = normalizarLogin(dados.login);
  await exigirResponsavel(dados.responsavelId);
  try {
    const atualizado = await prisma.$transaction(async (tx) => {
      const changedFields = Object.keys(dados);
      const before = await tx.usuario.findUnique({ where: { id }, select: { nome: true, login: true, nivelAcesso: true, ativo: true, convitePendente: true } });
      if (!before) throw new AppError(404, 'backend.usuarios.nao_encontrado');
      const desativando = dados.ativo === false && before.ativo;
      const rebaixando = dados.nivelAcesso !== undefined && dados.nivelAcesso !== 'ADMINISTRADOR' && before.nivelAcesso === 'ADMINISTRADOR';
      if (id === actorId) {
        if (dados.ativo === false) throw new AppError(400, 'backend.usuarios.nao_pode_desativar_a_si_mesmo');
        if (rebaixando) throw new AppError(400, 'backend.usuarios.nao_pode_rebaixar_a_si_mesmo');
      }
      if (before.ativo && before.nivelAcesso === 'ADMINISTRADOR' && (desativando || rebaixando)) {
        const outrosAdmins = await tx.usuario.count({
          where: { nivelAcesso: 'ADMINISTRADOR', ativo: true, id: { not: id } },
        });
        if (outrosAdmins === 0) throw new AppError(409, 'backend.usuarios.ultimo_administrador');
      }
      if ((dados.nivelAcesso !== undefined && dados.nivelAcesso !== before.nivelAcesso) || (dados.ativo === false && before.ativo)) {
        data.sessionVersion = { increment: 1 };
        changedFields.push('sessionVersion');
      }
      const updated = await tx.usuario.update({
        where: { id }, data,
        select: { id: true, nome: true, login: true, nivelAcesso: true, ativo: true, convitePendente: true, updatedAt: true, rfidTokenHash: true, responsavelId: true },
      });
      // A link already sent must not work again if the account is reactivated later.
      if (desativando) await tx.passwordResetToken.deleteMany({ where: { usuarioId: id } });
      if (dados.login !== undefined && updated.login !== before.login) {
        // Links already sent went to the old address: they must not set the password of this account any more.
        await tx.passwordResetToken.deleteMany({ where: { usuarioId: id } });
        if (!before.convitePendente) loginAnterior = { nome: before.nome, login: before.login };
        else if (updated.ativo && isMailConfigured()) convite = await emitirLinkDeSenha(tx, id, CONVITE_TTL_MS);
      }
      await writeAudit(tx, actorId, 'UPDATE', id, changedFields);
      return { id: updated.id, nome: updated.nome, login: updated.login, nivelAcesso: updated.nivelAcesso, ativo: updated.ativo,
        convitePendente: updated.convitePendente, responsavelId: updated.responsavelId, updatedAt: updated.updatedAt.toISOString(), possuiCartaoRfid: Boolean(updated.rfidTokenHash) };
    }, { isolationLevel: 'Serializable' });
    if (loginAnterior) avisarConta(loginAnterior, 'login_alterado', idioma);
    return convite === null ? atualizado : { ...atualizado, conviteEnviado: await enviarConvite(atualizado, convite, idioma) };
  } catch (error) {
    if (isUniqueConflict(error)) throw new AppError(409, 'backend.geral.registro_duplicado');
    throw error;
  } finally {
    invalidarUsuarioSessao(id);
  }
}

export async function resetarSenhaUsuario(id: number, senha: string, actorId: number, idioma: Idioma = 'pt'): Promise<void> {
  const passwordHash = await bcrypt.hash(senha, 12);
  const usuario = await prisma.$transaction(async (tx) => {
    const alterado = await tx.usuario.update({
      where: { id }, data: { passwordHash, convitePendente: false, sessionVersion: { increment: 1 }, updatedById: actorId },
      select: { nome: true, login: true },
    });
    // A link already sent (invitation or recovery) must not undo the password the administrator just set.
    await tx.passwordResetToken.deleteMany({ where: { usuarioId: id } });
    await tx.pushSubscription.deleteMany({ where: { usuarioId: id } });
    await writeAudit(tx, actorId, 'PASSWORD_RESET', id, ['senha', 'sessionVersion']);
    return alterado;
  }).finally(() => invalidarUsuarioSessao(id));
  avisarConta(usuario, 'senha_redefinida_admin', idioma);
}

export async function provisionarCartaoRfid(id: number, actorId: number) {
  if (!RFID_BRIDGE_ENABLED) throw new AppError(503, 'backend.usuarios.rfid_indisponivel');
  const usuario = await prisma.usuario.findUnique({ where: { id }, select: { id: true, nome: true, nivelAcesso: true } });
  if (!usuario) throw new AppError(404, 'backend.usuarios.nao_encontrado');
  assertRfidAllowedForAccount(usuario.nivelAcesso);
  const tokenHex = gerarRfidToken();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), RFID_BRIDGE_TIMEOUT_MS);
  try {
    const bridgeResponse = await fetch('http://127.0.0.1:3001/provision', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RFID-Bridge-Secret': RFID_BRIDGE_SECRET ?? '' },
      body: JSON.stringify({ token: tokenHex }), signal: controller.signal,
    });
    if (!bridgeResponse.ok) throw new Error(`Bridge HTTP status: ${bridgeResponse.status}`);
    await prisma.$transaction(async (tx) => {
      await tx.usuario.update({ where: { id }, data: { rfidTokenHash: hashRfidToken(tokenHex), updatedById: actorId } });
      await writeAudit(tx, actorId, 'RFID_PROVISION', id, ['rfidTokenHash']);
    });
    return { message: 'Modo de gravação ativo com sucesso.', usuario: { id: usuario.id, nome: usuario.nome } };
  } catch (hardwareError) {
    logger.error('Falha ao contatar eduassets-rfid:', { error: hardwareError });
    const timedOut = hardwareError instanceof Error && hardwareError.name === 'AbortError';
    if (hardwareError instanceof AppError) throw hardwareError;
    throw new AppError(502, timedOut ? 'backend.usuarios.rfid_timeout' : 'backend.usuarios.rfid_hardware_indisponivel');
  } finally { clearTimeout(timeoutId); }
}

export async function revogarCartaoRfid(id: number, actorId: number) {
  await prisma.$transaction(async (tx) => {
    await tx.usuario.update({ where: { id }, data: { rfidTokenHash: null, updatedById: actorId } });
    await writeAudit(tx, actorId, 'RFID_REVOKE', id, ['rfidTokenHash']);
  });
}
