import { Router } from 'express';
import { requireAuth } from '../middlewares/auth.js';
import { recusarOperador } from '../lib/professor.js';
import { validateBody } from '../middlewares/validate.js';
import { pushNotificationsRateLimiter } from '../middlewares/rateLimit.js';
import { pushInscricaoSchema, pushRemocaoSchema } from '../schemas/notificacao.schema.js';
import * as notificacoesController from '../controllers/notificacoes.controller.js';

export const notificacoesRouter = Router();

// Administrators and teachers (reminders of their own loans); operators have nothing to be notified about.
const requirePush = [requireAuth, recusarOperador];

notificacoesRouter.get('/push/config', requirePush, notificacoesController.config);
notificacoesRouter.put(
  '/push/inscricao',
  requirePush,
  pushNotificationsRateLimiter,
  validateBody(pushInscricaoSchema),
  notificacoesController.salvarInscricao
);
notificacoesRouter.delete(
  '/push/inscricao',
  requirePush,
  pushNotificationsRateLimiter,
  validateBody(pushRemocaoSchema),
  notificacoesController.removerInscricao
);
notificacoesRouter.post(
  '/push/teste',
  requirePush,
  pushNotificationsRateLimiter,
  notificacoesController.enviarTeste
);
