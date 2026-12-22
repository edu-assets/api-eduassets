import { z } from 'zod';
import { positiveDatabaseIdSchema } from './common.schema.js';

export const normalizarLogin = (login: string): string => login.trim().toLowerCase();

export const senhaForte = (senha: string): boolean =>
  Buffer.byteLength(senha, 'utf8') <= 72 && senha.length >= 12 && /[a-z]/.test(senha) && /[A-Z]/.test(senha) && /\d/.test(senha) && /[^A-Za-z0-9]/.test(senha);

const loginEmailSchema = z.string().trim().min(1, 'Login é obrigatório.').max(200)
  .email('O login deve ser um e-mail válido.').transform(normalizarLogin);
const idiomaSchema = z.enum(['pt', 'en']);
const passwordSchema = z.string().refine(senhaForte, 'A senha deve ter 12 ou mais caracteres fortes e no máximo 72 bytes em UTF-8.');

export const usuarioCreateSchema = z.object({
  nome: z.string().trim().min(1, 'Nome é obrigatório.').max(150),
  login: loginEmailSchema,
  /** Without a password the person gets an invitation by email and chooses their own. */
  senha: passwordSchema.optional(),
  nivelAcesso: z.enum(['ADMINISTRADOR', 'EDITOR'], {
    message: 'Nível de acesso deve ser ADMINISTRADOR ou EDITOR.',
  }),
  /** Teacher account: the responsible person this login lends as (null = operator). */
  responsavelId: positiveDatabaseIdSchema.nullable().optional(),
  idioma: idiomaSchema.optional(),
}).strict();

export const usuarioConviteSchema = z.object({ idioma: idiomaSchema.optional() }).strict().default({});

/** Teacher list: each row becomes a responsible person with a linked, invited account. */
export const LIMITE_LOTE = 60;
export const usuarioLoteSchema = z.object({
  pessoas: z.array(z.object({
    nome: z.string().trim().min(1, 'Nome é obrigatório.').max(150),
    login: loginEmailSchema,
  }).strict()).min(1).max(LIMITE_LOTE),
  idioma: idiomaSchema.optional(),
}).strict();

export const usuarioUpdateSchema = z.object({
  nome: z.string().trim().min(1).max(150).optional(),
  login: loginEmailSchema.optional(),
  nivelAcesso: z.enum(['ADMINISTRADOR', 'EDITOR']).optional(),
  ativo: z.boolean().optional(),
  responsavelId: positiveDatabaseIdSchema.nullable().optional(),
  idioma: idiomaSchema.optional(),
}).strict().refine(({ idioma: _idioma, ...value }) => Object.keys(value).length > 0, 'Informe ao menos um campo para atualizar.');

export const usuarioPasswordResetSchema = z.object({ senha: passwordSchema, idioma: idiomaSchema.optional() }).strict();

export type UsuarioCreateSchemaInput = z.infer<typeof usuarioCreateSchema>;
export type UsuarioLoteSchemaInput = z.infer<typeof usuarioLoteSchema>;
export type UsuarioUpdateSchemaInput = z.infer<typeof usuarioUpdateSchema>;
