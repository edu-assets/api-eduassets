import { Router } from 'express';
import { authRouter } from './auth.js';
import { categoriasRouter } from './categorias.js';
import { equipamentosRouter } from './equipamentos.js';
import { responsaveisRouter } from './responsaveis.js';
import { usuariosRouter } from './usuarios.js';
import { emprestimosRouter } from './emprestimos.js';
import { ocorrenciasRouter } from './ocorrencias.js';
import { notificacoesRouter } from './notificacoes.js';

import { requireAdmin, requireAuth } from '../middlewares/auth.js';
import { validateBody } from '../middlewares/validate.js';
import { conferenciaSchema, gradeHorariaSchema } from '../schemas/index.js';
import { bloquearProfessor } from '../lib/professor.js';
import * as operacaoController from '../controllers/operacao.controller.js';
import * as consultasController from '../controllers/consultas.controller.js';

export const routes = Router();

routes.use('/auth', authRouter);
routes.use('/categorias', categoriasRouter);
routes.use('/equipamentos', equipamentosRouter);
routes.use('/responsaveis', responsaveisRouter);
routes.use('/usuarios', usuariosRouter);
routes.use('/emprestimos', emprestimosRouter);
routes.use('/ocorrencias', ocorrenciasRouter);
routes.use('/notificacoes', notificacoesRouter);
routes.get('/grade-horaria', requireAdmin, operacaoController.verGrade);
routes.put('/grade-horaria', requireAdmin, validateBody(gradeHorariaSchema), operacaoController.editarGrade);
routes.get('/conferencias', requireAuth, bloquearProfessor, operacaoController.conferencias);
routes.post('/conferencias', requireAuth, bloquearProfessor, validateBody(conferenciaSchema), operacaoController.conferir);
routes.get('/auditoria', requireAdmin, consultasController.auditoria);
routes.get('/relatorios/uso', requireAuth, bloquearProfessor, consultasController.usoDosEquipamentos);
