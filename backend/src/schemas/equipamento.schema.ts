import { z } from 'zod';
import { nonNegativeInventoryCountSchema, positiveDatabaseIdSchema, positiveInventoryCountSchema } from './common.schema.js';

/** Model name: trimmed, inner runs of spaces collapsed (so duplicates compare cleanly). */
const modeloSchema = z.string().trim().min(1, 'Modelo é obrigatório.').max(150).transform((valor) => valor.replace(/\s+/g, ' '));

export const equipamentoCreateSchema = z.object({
  categoriaId: positiveDatabaseIdSchema,
  modelo: modeloSchema,
  quantidadeTotal: positiveInventoryCountSchema,
});

export const equipamentoUpdateSchema = z
  .object({
    modelo: modeloSchema.optional(),
    ativo: z.boolean().optional(),
    quantidadeTotal: nonNegativeInventoryCountSchema.optional(),
    quantidadeDisponivel: nonNegativeInventoryCountSchema.optional(),
    quantidadeQuebrada: nonNegativeInventoryCountSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Informe ao menos um campo para atualizar.',
  })
  .refine(
    (data) => {
      if (
        data.quantidadeTotal !== undefined &&
        data.quantidadeDisponivel !== undefined &&
        data.quantidadeQuebrada !== undefined
      ) {
        return data.quantidadeDisponivel + data.quantidadeQuebrada <= data.quantidadeTotal;
      }
      return true;
    },
    {
      message: 'A soma de Disponível e Quebrado não pode ultrapassar o Total.',
      path: ['quantidadeDisponivel'],
    }
  );

export type EquipamentoCreateSchemaInput = z.infer<typeof equipamentoCreateSchema>;
export type EquipamentoUpdateSchemaInput = z.infer<typeof equipamentoUpdateSchema>;
