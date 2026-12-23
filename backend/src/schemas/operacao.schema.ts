import { z } from 'zod';
import { nonNegativeInventoryCountSchema, positiveDatabaseIdSchema } from './common.schema.js';

const TURNOS = ['manha', 'tarde', 'noite'] as const;
const horario = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Horário inválido.');

/** Shifts that are on, in the order of the day; a shift that is off is simply absent. HH:MM compares as text. */
export const gradeHorariaSchema = z.object({
  turnos: z.array(z.object({
    id: z.enum(TURNOS),
    aulas: z.array(z.object({ inicio: horario, fim: horario }).strict()).min(1).max(12),
  }).strict()).min(1).max(TURNOS.length),
  /** Save even when teachers' reservations end up outside the school day. */
  confirmar: z.boolean().default(false),
}).strict().superRefine(({ turnos }, ctx) => {
  let anterior: string | null = null;
  let ordem = -1;
  turnos.forEach((turno, t) => {
    const posicao = TURNOS.indexOf(turno.id);
    if (posicao <= ordem) ctx.addIssue({ code: 'custom', path: ['turnos', t, 'id'], message: 'Turnos repetidos ou fora de ordem.' });
    ordem = posicao;
    turno.aulas.forEach((aula, a) => {
      const path = ['turnos', t, 'aulas', a];
      if (aula.inicio >= aula.fim) ctx.addIssue({ code: 'custom', path, message: 'A aula termina antes de começar.' });
      if (anterior !== null && aula.inicio < anterior) ctx.addIssue({ code: 'custom', path, message: 'A aula começa antes do fim da anterior.' });
      anterior = aula.fim;
    });
  });
});

export const conferenciaSchema = z.object({
  itens: z.array(z.object({
    equipamentoId: positiveDatabaseIdSchema,
    esperado: nonNegativeInventoryCountSchema,
    contado: nonNegativeInventoryCountSchema,
    corrigir: z.boolean().default(false),
  }).strict()).min(1).max(500)
    .refine((itens) => new Set(itens.map((item) => item.equipamentoId)).size === itens.length, 'Equipamento repetido.'),
}).strict();
