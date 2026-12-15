import { z } from 'zod';

const nomeSchema = z.string().trim().min(1, 'Nome é obrigatório.').max(100).transform((valor) => valor.replace(/\s+/g, ' '));

export const categoriaCreateSchema = z.object({
  nome: nomeSchema,
});

export const categoriaUpdateSchema = z.object({
  nome: nomeSchema.optional(),
  ativo: z.boolean().optional(),
}).strict().refine((data) => data.nome !== undefined || data.ativo !== undefined, {
  message: 'Informe ao menos um campo para atualizar.',
});

export type CategoriaUpdateInput = z.infer<typeof categoriaUpdateSchema>;
export type CategoriaCreateInput = z.infer<typeof categoriaCreateSchema>;
