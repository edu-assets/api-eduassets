import { Router } from 'express';
import { optionalAuth, requireAdmin, requireAuth } from '../middlewares/auth.js';
import { validateBody, requireIntParam } from '../middlewares/validate.js';
import { exigirEmprestimoDoProfessor, preencherEmprestimoDoProfessor } from '../lib/professor.js';
import { emprestimoCreateSchema, emprestimoUpdateItensSchema, emprestimoReturnSchema, emprestimoReopenSchema, emprestimoResolverExpiradoSchema, emprestimoPrazoSchema, emprestimoDadosSchema, emprestimoAgendamentoSchema } from '../schemas/index.js';
import * as emprestimosController from '../controllers/emprestimos.controller.js';

export const emprestimosRouter = Router();

emprestimosRouter.get('/', optionalAuth, emprestimosController.listar);
emprestimosRouter.post(
  '/',
  requireAuth,
  preencherEmprestimoDoProfessor,
  validateBody(emprestimoCreateSchema),
  emprestimosController.criar
);
emprestimosRouter.patch(
  '/:id',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
  validateBody(emprestimoUpdateItensSchema),
  emprestimosController.atualizarItens
);
emprestimosRouter.patch(
  '/:id/dados',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
  validateBody(emprestimoDadosSchema),
  emprestimosController.corrigirDados
);

emprestimosRouter.patch(
  '/:id/agendamento',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
  validateBody(emprestimoAgendamentoSchema),
  emprestimosController.alterarAgendamento
);

emprestimosRouter.patch(
  '/:id/prazo',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
  validateBody(emprestimoPrazoSchema),
  emprestimosController.alterarPrazo
);
emprestimosRouter.patch(
  '/:id/confirmar-retirada',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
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
  exigirEmprestimoDoProfessor,
  emprestimosController.excluir
);
emprestimosRouter.patch(
  '/:id/devolver',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
  validateBody(emprestimoReturnSchema),
  emprestimosController.devolver
);
emprestimosRouter.patch(
  '/:id/reabrir',
  requireAuth,
  requireIntParam('id'),
  exigirEmprestimoDoProfessor,
  validateBody(emprestimoReopenSchema),
  emprestimosController.reabrir
);
