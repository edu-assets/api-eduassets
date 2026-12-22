import type { NextFunction, Request, Response } from 'express';
import { verifyToken, AppJwtPayload } from '../lib/jwt.js';
import { clearSessionCookie, getSessionCookieToken } from '../lib/sessionCookie.js';
import { isTrustedOrigin } from './csrf.js';
import { obterUsuarioSessao } from '../lib/sessionUserCache.js';
import { limiteInatividade, registrarAtividade, sessaoInativa } from '../lib/adminActivity.js';
import { sessaoEncerrada } from '../lib/sessoesEncerradas.js';

declare global {
  namespace Express {
    interface Request {
      user?: AppJwtPayload & { nome?: string; responsavelId?: number | null };
    }
  }
}

/** Header sent by background refreshes so they never count as activity of the person. */
export const ATIVIDADE_HEADER = 'X-EduAssets-Atividade';
export const ATIVIDADE_PASSIVA = 'passiva';

/** Route-level switch: marks the request as passive regardless of the header (e.g. the sync polling endpoint). */
export function marcarPassivo(_req: Request, res: Response, next: NextFunction): void {
  res.locals.atividadePassiva = true;
  next();
}

/**
 * A passive request keeps every authentication check (user, active flag, sessionVersion, idle expiry) and only
 * skips renewing the idle timer. The header can therefore only shorten a session, never extend it.
 */
export function requisicaoPassiva(req: Request, res: Response): boolean {
  if (res.locals.atividadePassiva === true) return true;
  return req.get(ATIVIDADE_HEADER)?.trim().toLowerCase() === ATIVIDADE_PASSIVA;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getSessionCookieToken(req);

  if (!token) {
    res.status(401).json({ erro: 'backend.auth.autenticacao_necessaria' });
    return;
  }

  const isMutatingMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  if (isMutatingMethod && !isTrustedOrigin(req.get('origin'))) {
    res.status(403).json({ erro: 'backend.auth.origem_nao_permitida' });
    return;
  }

  let payload: AppJwtPayload;
  try {
    payload = verifyToken(token);
  } catch {
    clearSessionCookie(req, res);
    res.status(401).json({ erro: 'backend.auth.token_invalido' });
    return;
  }

  // Verifica se o usuário ainda existe e obtém o nível de acesso atual. Leituras usam o cache em
  // memória (sessionUserCache.ts) para não acordar o banco a cada polling; escritas sempre leem o banco.
  const usuario = await obterUsuarioSessao(payload.sub, { fresco: isMutatingMethod });

  if (!usuario) {
    clearSessionCookie(req, res);
    res.status(401).json({ erro: 'backend.auth.usuario_nao_existe' });
    return;
  }

  if (!usuario.ativo) {
    clearSessionCookie(req, res);
    res.status(401).json({ erro: 'backend.auth.usuario_inativo' });
    return;
  }

  if (payload.sessionVersion !== usuario.sessionVersion || await sessaoEncerrada(payload.jti)) {
    clearSessionCookie(req, res);
    res.status(401).json({ erro: 'backend.auth.token_invalido' });
    return;
  }

  const limite = limiteInatividade(usuario);
  if (limite !== null) {
    if (sessaoInativa(payload.jti, payload.iat, limite)) {
      clearSessionCookie(req, res);
      res.status(401).json({ erro: 'backend.auth.sessao_expirada', sessaoExpirada: true });
      return;
    }
    if (!requisicaoPassiva(req, res)) registrarAtividade(payload.jti);
  }

  // Armazena no req.user o sub e o nível de acesso fresco do banco
  req.user = {
    sub: usuario.id,
    nivelAcesso: usuario.nivelAcesso,
    sessionVersion: usuario.sessionVersion,
    nome: usuario.nome,
    responsavelId: usuario.responsavelId,
    jti: payload.jti,
    iat: payload.iat,
    exp: payload.exp,
  };

  next();
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  await requireAuth(req, res, () => {
    if (req.user?.nivelAcesso !== 'ADMINISTRADOR') {
      res.status(403).json({ erro: 'backend.auth.acesso_restrito_admin' });
      return;
    }
    next();
  });
}

/** Authenticate requests that carry a session cookie while retaining Guest Mode for anonymous reads. */
export async function optionalAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!getSessionCookieToken(req)) {
    next();
    return;
  }
  await requireAuth(req, res, next);
}
