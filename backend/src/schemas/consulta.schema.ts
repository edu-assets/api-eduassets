import { z } from 'zod';
import { MAX_DATABASE_INT } from './common.schema.js';

const inteiro = (max: number) => z.string().regex(/^\d{1,10}$/).transform(Number).pipe(z.number().int().min(1).max(max));
const instante = z.string().datetime({ offset: true }).transform((valor) => new Date(valor));
const DIA_MS = 24 * 60 * 60 * 1000;
/** A school year plus a leap day of slack for time zones. */
export const LIMITE_RELATORIO_DIAS = 367;

export const ENTIDADES_AUDITORIA = ['Emprestimo', 'Ocorrencia', 'Equipamento', 'Categoria', 'Responsavel', 'Usuario', 'GradeHoraria', 'Conferencia'] as const;

export const auditoriaQuerySchema = z.object({
  cursor: inteiro(MAX_DATABASE_INT).optional(),
  limit: inteiro(100).optional(),
  entidade: z.enum(ENTIDADES_AUDITORIA).optional(),
  ator: inteiro(MAX_DATABASE_INT).optional(),
  de: instante.optional(),
  ate: instante.optional(),
}).strict();

export const conferenciasQuerySchema = z.object({ cursor: inteiro(MAX_DATABASE_INT).optional() }).strict();

export const relatorioUsoQuerySchema = z.object({ de: instante, ate: instante }).strict()
  .refine(({ de, ate }) => ate > de && ate.getTime() - de.getTime() <= LIMITE_RELATORIO_DIAS * DIA_MS);

export type AuditoriaQuery = z.infer<typeof auditoriaQuerySchema>;
export type RelatorioUsoQuery = z.infer<typeof relatorioUsoQuerySchema>;
