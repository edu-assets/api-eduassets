import type { Request, Response } from 'express';
import { AppError } from '../errors/AppError.js';
import { auditoriaQuerySchema, relatorioUsoQuerySchema } from '../schemas/consulta.schema.js';
import { listarAuditoria } from '../services/auditoria.service.js';
import { relatorioDeUso } from '../services/relatorio.service.js';

export async function auditoria(req: Request, res: Response): Promise<void> {
  const filtros = auditoriaQuerySchema.safeParse(req.query);
  if (!filtros.success) throw new AppError(400, 'backend.validacao.dados_invalidos');
  res.json(await listarAuditoria(filtros.data));
}

export async function usoDosEquipamentos(req: Request, res: Response): Promise<void> {
  const periodo = relatorioUsoQuerySchema.safeParse(req.query);
  if (!periodo.success) throw new AppError(400, 'backend.relatorios.periodo_invalido');
  res.json(await relatorioDeUso(periodo.data));
}
