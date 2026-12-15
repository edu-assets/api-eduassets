import { Router } from 'express';
import { optionalAuth, requireAdmin, requireAuth } from '../middlewares/auth.js';
import { validateBody, requireIntParam } from '../middlewares/validate.js';
import { emprestimoCreateSchema, emprestimoUpdateItensSchema, emprestimoReturnSchema, emprestimoReopenSchema, emprestimoResolverExpiradoSchema } from '../schemas/index.js';
import * as emprestimosController from '../controllers/emprestimos.controller.js';

export const emprestimosRouter = Router();

emprestimosRouter.get('/', optionalAuth, emprestimosController.listar);
emprestimosRouter.post(
  '/',
  requireAuth,
  validateBody(emprestimoCreateSchema),
  emprestimosController.criar
);
emprestimosRouter.patch(
  '/:id',
  requireAuth,
  requireIntParam('id'),
  validateBody(emprestimoUpdateItensSchema),
  emprestimosController.atualizarItens
);
emprestimosRouter.patch(
  '/:id/confirmar-retirada',
  requireAuth,
  requireIntParam('id'),
  emprestimosController.confirmarRetirada
);
emprestimosRouter.patch(
  '/:id/resolver-expirado',
  // Decision of 14/12: only administrators resolve an expired schedule.
  requireAdmin,
  requireIntParam('id'),
  validateBody(emprestimoResolverExpiradoSchema),
  emprestimosController.resolverExpirado
);
// requireAuth applies the same cookie-mode Origin check to DELETE as to PATCH/POST.
emprestimosRouter.delete(
  '/:id',
  requireAuth,
  requireIntParam('id'),
  emprestimosController.excluir
);
emprestimosRouter.patch(
  '/:id/devolver',
  requireAuth,
  requireIntParam('id'),
  validateBody(emprestimoReturnSchema),
  emprestimosController.devolver
);
emprestimosRouter.patch(
  '/:id/reabrir',
  requireAuth,
  requireIntParam('id'),
  validateBody(emprestimoReopenSchema),
  emprestimosController.reabrir
);