import { z } from 'zod';
import { nonNegativeInventoryCountSchema, positiveDatabaseIdSchema, positiveInventoryCountSchema } from './common.schema.js';

/** Model name: trimmed, inner runs of spaces collapsed (so duplicates compare cleanly). */
const modeloSchema = z.string().trim().min(1, 'Modelo é obrigatório.').max(150).transform((valor) => valor.replace(/\s+/g, ' '));

export const equipamentoCreateSchema = z.object({
  categoriaId: positiveDatabaseIdSchema,
  modelo: modeloSchema,
  quantidadeTotal: positiveInventoryCountSchema,
});

/**
 * Only name, state and total are edited by hand. Available and broken units follow loans and occurrences, so a client
 * that still sends them has those fields ignored.
 */
export const equipamentoUpdateSchema = z
  .object({
    modelo: modeloSchema.optional(),
    ativo: z.boolean().optional(),
    quantidadeTotal: nonNegativeInventoryCountSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Informe ao menos um campo para atualizar.',
  })
;

export type EquipamentoCreateSchemaInput = z.infer<typeof equipamentoCreateSchema>;
export type EquipamentoUpdateSchemaInput = z.infer<typeof equipamentoUpdateSchema>;
