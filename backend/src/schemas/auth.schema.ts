import { z } from 'zod';
import { senhaForte } from './usuario.schema.js';

const senhaAte72Bytes = (senha: string): boolean => Buffer.byteLength(senha, 'utf8') <= 72;

export const loginSchema = z.object({
  login: z.string().trim().toLowerCase().min(1, 'Login é obrigatório.').max(200),
  password: z.string().min(1, 'Senha é obrigatória.').max(200).refine(senhaAte72Bytes, 'A senha deve ter no máximo 72 bytes em UTF-8.'),
});

export const alterarSenhaSchema = z.object({
  senhaAtual: z.string().min(1, 'Informe a senha atual.').max(200).refine(senhaAte72Bytes, 'A senha deve ter no máximo 72 bytes em UTF-8.'),
  novaSenha: z.string().max(200).refine(senhaForte, 'A senha deve ter 12 ou mais caracteres fortes e no máximo 72 bytes em UTF-8.'),
  idioma: z.enum(['pt', 'en']).optional(),
}).refine((d) => d.novaSenha !== d.senhaAtual, {
  path: ['novaSenha'],
  message: 'A nova senha deve ser diferente da senha atual.',
});

/** `todos` signs the account out everywhere; without it only this session ends. A bodyless POST still works. */
export const logoutSchema = z.object({ todos: z.boolean().optional() }).default({});

export const rfidScanSchema = z.object({
  token: z.string().trim().regex(/^[0-9a-f]{32}$/i, 'Token de cartão inválido.'),
});

export const rfidSessionSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Código de sessão RFID inválido.'),
});

export const solicitarRecuperacaoSchema = z.object({
  login: z.string().trim().toLowerCase().min(1, 'Informe o e-mail.').max(200),
  idioma: z.enum(['pt', 'en']).optional(),
}).strict();

export const redefinirSenhaTokenSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Link de recuperação inválido.'),
  senha: z.string().max(200).refine(senhaForte, 'A senha deve ter 12 ou mais caracteres fortes e no máximo 72 bytes em UTF-8.'),
  idioma: z.enum(['pt', 'en']).optional(),
}).strict();

export type LoginInput = z.infer<typeof loginSchema>;
export type AlterarSenhaInput = z.infer<typeof alterarSenhaSchema>;
export type RfidScanInput = z.infer<typeof rfidScanSchema>;
export type RfidSessionInput = z.infer<typeof rfidSessionSchema>;
