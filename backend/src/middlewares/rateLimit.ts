import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { verifyToken } from '../lib/jwt.js';
import { getSessionCookieToken } from '../lib/sessionCookie.js';

/**
 * The whole school leaves through one address, so people with a session are counted by account; only visitors share
 * the address quota. The signature is checked: an invented cookie does not buy a new quota.
 */
function contaOuEndereco(req: Request): string {
  const token = getSessionCookieToken(req);
  if (token) {
    try {
      return `user:${verifyToken(token).sub}`;
    } catch {
      // Expired or forged: counted by address.
    }
  }
  return ipKeyGenerator(req.ip ?? '');
}

export const globalRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1200,
  keyGenerator: contaOuEndereco,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_requisicoes' },
});

/**
 * GET /sync/estado polling, every 30 s per tab plus focus/push triggers: its own quota, so it can't starve real
 * operations.
 */
export const syncRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 900,
  keyGenerator: contaOuEndereco,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_requisicoes' },
});

export const changePasswordRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => req.user ? `user:${req.user.sub}` : ipKeyGenerator(req.ip ?? ''),
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_tentativas_senha' },
});

export const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  // Hash the normalized identifier so the in-memory limiter never retains raw email/login values.
  keyGenerator: (req) => {
    const login = typeof req.body?.login === 'string' ? req.body.login.trim().toLowerCase() : '';
    const loginHash = createHash('sha256').update(login).digest('hex');
    return `ip:${ipKeyGenerator(req.ip ?? '')}:login:${loginHash}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_tentativas_login' },
});

/** Coarse per-IP backstop; per-account limiting above avoids locking out an entire NAT after 10 attempts. */
export const loginIpRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_tentativas_login' },
});

/**
 * Wrong passwords per account, whatever the IP: changing address does not buy more attempts. Successful logins do not
 * count, and open sessions are unaffected.
 */
export const loginAccountRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const login = typeof req.body?.login === 'string' ? req.body.login.trim().toLowerCase() : '';
    return `account:${createHash('sha256').update(login).digest('hex')}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_tentativas_login' },
});

/** Recovery emails: per IP, plus per account so one address cannot be flooded with messages. */
export const passwordRecoveryIpRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_solicitacoes_recuperacao' },
});

export const passwordRecoveryAccountRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  keyGenerator: (req) => {
    const login = typeof req.body?.login === 'string' ? req.body.login.trim().toLowerCase() : '';
    return `recovery:${createHash('sha256').update(login).digest('hex')}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_solicitacoes_recuperacao' },
});

// Successes do not count: a whole staff room may accept its invitations behind one school address.
export const passwordResetRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_tentativas_senha' },
});

export const rfidLoginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_tentativas_rfid' },
});

export const rfidProvisionRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `admin:${req.user?.sub ?? 'unknown'}:ip:${ipKeyGenerator(req.ip ?? '')}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_provisionamentos_rfid' },
});

/** Invitations send email: per administrator. */
export const conviteRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => `convite:${req.user!.sub}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.seguranca.muitas_requisicoes' },
});

/** Push subscription changes and test sends: per account, so a shared IP does not share the budget. */
export const pushNotificationsRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => req.user ? `user:${req.user.sub}` : ipKeyGenerator(req.ip ?? ''),
  standardHeaders: true,
  legacyHeaders: false,
  message: { erro: 'backend.notificacoes.muitas_requisicoes' },
});
