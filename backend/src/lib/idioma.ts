import type { Request } from 'express';
import type { Idioma } from './passwordRecoveryEmail.js';

/** Language of the emails a request causes: the one the app sent, else the browser's. */
export function idiomaDaRequisicao(req: Request): Idioma {
  const pedido = (req.body as { idioma?: unknown } | undefined)?.idioma;
  if (pedido === 'pt' || pedido === 'en') return pedido;
  return req.acceptsLanguages('pt', 'en') === 'en' ? 'en' : 'pt';
}
