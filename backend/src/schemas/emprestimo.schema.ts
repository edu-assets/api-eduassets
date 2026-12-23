import { z } from 'zod';
import { MAX_DATABASE_INT, positiveDatabaseIdSchema, positiveInventoryCountSchema } from './common.schema.js';

export const itemEmprestimoSchema = z.object({
  equipamentoId: positiveDatabaseIdSchema,
  quantidade: positiveInventoryCountSchema,
});

export const emprestimoCreateSchema = z.object({
  solicitanteNome: z.string().trim().min(1, 'Nome do solicitante é obrigatório.').max(150),
  responsavelId: positiveDatabaseIdSchema,
  /** Beyond now + 5 min (server clock) the request creates a schedule (AGENDADO) instead of an immediate loan. */
  dataRetirada: z.string().max(40).datetime({ offset: true, message: 'Data inválida.' }).optional(),
  /** Expected return (end of the reserved window): required for schedules, optional for immediate loans. */
  dataPrevistaDevolucao: z.string().max(40).datetime({ offset: true }).nullish().transform((v) => v ?? undefined),
  observacao: z.string().max(2000).optional(),
  itens: z.array(itemEmprestimoSchema).min(1, 'É necessário informar ao menos um item.').max(100, 'O empréstimo pode conter no máximo 100 itens.'),
  /** Same value when the app repeats a request that got no answer: the loan is registered only once. */
  chaveEnvio: z.uuid().optional(),
});

/** PATCH /emprestimos/:id/prazo ("Estender"): the new expected return of an open loan. */
export const emprestimoPrazoSchema = z.object({
  dataPrevistaDevolucao: z.string().max(40).datetime({ offset: true }),
}).strict();

/** PATCH /emprestimos/:id/dados: corrects who asked, who answers for it and the note, without touching stock. */
export const emprestimoDadosSchema = z.object({
  solicitanteNome: z.string().trim().min(1, 'Nome do solicitante é obrigatório.').max(150).optional(),
  responsavelId: positiveDatabaseIdSchema.optional(),
  observacao: z.string().trim().max(2000).optional(),
}).strict().refine((dados) => Object.values(dados).some((valor) => valor !== undefined), {
  message: 'Informe ao menos um campo para atualizar.',
});

/** PATCH /emprestimos/:id/agendamento: the schedule's new window and items, all of them. */
export const emprestimoAgendamentoSchema = z.object({
  dataRetirada: z.string().max(40).datetime({ offset: true }),
  dataPrevistaDevolucao: z.string().max(40).datetime({ offset: true }),
  itens: z.array(itemEmprestimoSchema).min(1, 'É necessário informar ao menos um item.').max(100, 'O empréstimo pode conter no máximo 100 itens.'),
}).strict();

export const emprestimoUpdateItensSchema = z.object({
  itens: z.array(itemEmprestimoSchema).min(1, 'É necessário informar ao menos um item.').max(100, 'O empréstimo pode conter no máximo 100 itens.'),
});

export type ItemEmprestimoSchemaInput = z.infer<typeof itemEmprestimoSchema>;
export type EmprestimoCreateSchemaInput = z.infer<typeof emprestimoCreateSchema>;
export type EmprestimoUpdateItensSchemaInput = z.infer<typeof emprestimoUpdateItensSchema>;

const isoDateSchema = z.iso.date();
const isoDateTimeSchema = z.iso.datetime({ offset: true });

/**
 * A `de`/`ate` bound on dataRetirada. A plain AAAA-MM-DD is a whole UTC day (`de` from 00:00:00.000Z, `ate` up to
 * 23:59:59.999Z); clients that filter by a local calendar day send ISO 8601 date-times with an offset instead.
 */
function limiteDataRetirada(fimDoDia: boolean) {
  return z.string().max(40)
    .refine(
      (valor) => (isoDateSchema.safeParse(valor).success || isoDateTimeSchema.safeParse(valor).success) && !Number.isNaN(Date.parse(valor)),
      'Data inválida: use AAAA-MM-DD ou data e hora ISO 8601 com fuso.',
    )
    .transform((valor) => (isoDateSchema.safeParse(valor).success
      ? new Date(`${valor}T${fimDoDia ? '23:59:59.999' : '00:00:00.000'}Z`)
      : new Date(valor)));
}

/**
 * GET /emprestimos query. Without `paginado` an authenticated caller keeps the legacy full array (filters, if any,
 * still apply; limit/cursor are ignored as before). Guests are always paged and may not send `q`.
 */
export const emprestimoListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.coerce.number().int().positive().max(MAX_DATABASE_INT).optional(),
  paginado: z.enum(['1', 'true']).transform(() => true as const).optional(),
  /** ATIVO = ABERTO or AGENDADO. */
  status: z.enum(['AGENDADO', 'ABERTO', 'DEVOLVIDO', 'NAO_RETIRADO', 'ATIVO']).optional(),
  de: limiteDataRetirada(false).optional(),
  ate: limiteDataRetirada(true).optional(),
  /** Case-insensitive substring of solicitanteNome, responsavel.nome or an item's equipment modelo; blank = no filter. */
  q: z.string().max(100, 'A busca pode ter no máximo 100 caracteres.')
    .transform((valor) => valor.trim() || undefined)
    .optional(),
}).strict().refine((query) => !query.de || !query.ate || query.de.getTime() <= query.ate.getTime(), {
  message: 'A data inicial (de) deve ser anterior ou igual à data final (ate).',
  path: ['ate'],
});

export type EmprestimoListQuerySchemaInput = z.infer<typeof emprestimoListQuerySchema>;

/** Without itens every pending unit comes back (full return); with itens only those units do (partial return). */
export const emprestimoReturnSchema = z.object({
  dataDevolucao: z.string().max(40).datetime({ offset: true }).optional(),
  itens: z.array(itemEmprestimoSchema).min(1).max(100).optional(),
  /** Units that came back with a problem, one entry per unit: each opens an occurrence linked to the loan. */
  problemas: z.array(z.object({
    equipamentoId: positiveDatabaseIdSchema,
    tipo: z.enum(['OBSERVACAO', 'MANUTENCAO', 'QUEBRADO']),
    numero: z.string().trim().max(50).optional(),
    problema: z.string().trim().min(1, 'Problema é obrigatório.').max(100),
    descricao: z.string().trim().min(1, 'Descrição é obrigatória.').max(2000),
  }).strict()).min(1).max(100).optional(),
});

/** Undo a return. itens = the units that just came back (the undo of a partial return); omitted = the whole loan. */
export const emprestimoReopenSchema = z.object({
  itens: z.array(itemEmprestimoSchema).min(1).max(100).optional(),
}).default({}); // a bodyless PATCH (the original contract) still works

/** Settles an expired schedule: a note is always required; RETIRADO also needs the real pickup time. */
export const emprestimoResolverExpiradoSchema = z.object({
  resolucao: z.enum(['NAO_RETIRADO', 'RETIRADO']),
  nota: z.string().trim().min(5, 'Explique o que aconteceu (ao menos 5 caracteres).').max(500),
  dataRetirada: z.string().max(40).datetime({ offset: true }).optional(),
}).strict().refine((dados) => dados.resolucao !== 'RETIRADO' || dados.dataRetirada !== undefined, {
  message: 'Informe o horário real da retirada.',
  path: ['dataRetirada'],
});

export type EmprestimoReturnSchemaInput = z.infer<typeof emprestimoReturnSchema>;
