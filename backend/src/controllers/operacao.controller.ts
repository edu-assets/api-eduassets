import type { Request, Response } from 'express';
import { AppError } from '../errors/AppError.js';
import { conferenciasQuerySchema } from '../schemas/consulta.schema.js';
import { listarConferencias, registrarConferencia } from '../services/conferencia.service.js';
import { obterGradeParaEdicao, salvarGrade } from '../services/gradeHoraria.service.js';

export async function verGrade(_req: Request, res: Response): Promise<void> {
  res.json(await obterGradeParaEdicao());
}

export async function editarGrade(req: Request, res: Response): Promise<void> {
  res.json(await salvarGrade(req.body.turnos, req.body.confirmar, req.user!.sub));
}

export async function conferencias(req: Request, res: Response): Promise<void> {
  const consulta = conferenciasQuerySchema.safeParse(req.query);
  if (!consulta.success) throw new AppError(400, 'backend.validacao.dados_invalidos');
  res.json(await listarConferencias(consulta.data.cursor));
}

export async function conferir(req: Request, res: Response): Promise<void> {
  res.status(201).json(await registrarConferencia(req.body.itens, { id: req.user!.sub, nivelAcesso: req.user!.nivelAcesso }));
}
