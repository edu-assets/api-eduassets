import type { Request, Response } from 'express';
import { criarLeituras } from '../lib/leituras.js';
import { publicLoan } from '../lib/publicDto.js';
import * as emprestimosService from '../services/emprestimo.service.js';
import { dispararNotificacao } from '../services/notificacao.service.js';
import { emprestimoListQuerySchema } from '../schemas/emprestimo.schema.js';
import { emprestimosVisiveis, responsavelDoProfessor, semNomesDeAgendamentos, semNomesParaProfessor } from '../lib/professor.js';

function responderQueryInvalida(res: Response, detalhes: Array<{ campo: string; mensagem: string }>): void {
  res.status(400).json({ erro: 'backend.validacao.dados_invalidos', detalhes });
}

/**
 * GET /emprestimos
 * - Authenticated, no `paginado`: full array (legacy). Optional status/de/ate/q filters; limit/cursor ignored.
 * - Authenticated, `paginado=1`: { items, nextCursor, limit }, newest dataRetirada first, filters applied.
 * - Guest: always { items, nextCursor, limit } of masked loans; status/de/ate/limit/cursor only, `q` is rejected.
 * - Teacher account: as authenticated, but other people's loans are masked and `q` matches equipment only.
 */
export async function listar(req: Request, res: Response): Promise<void> {
  const query = emprestimoListQuerySchema.safeParse(req.query);
  if (!query.success) {
    responderQueryInvalida(res, query.error.issues.map((issue) => ({ campo: issue.path.join('.'), mensagem: issue.message })));
    return;
  }
  const { paginado, limit, cursor, status, de, ate, q } = query.data;
  if (req.user) {
    const filtros = { status, de, ate, q, qSomenteEquipamento: responsavelDoProfessor(req.user) !== null };
    if (!paginado) {
      res.json(emprestimosVisiveis(req.user, await emprestimosService.listarEmprestimos(filtros)));
      return;
    }
    const page = await emprestimosService.listarPaginaEmprestimos({ filtros, limit, cursor });
    res.json({ items: emprestimosVisiveis(req.user, page.items), nextCursor: page.nextCursor, limit });
    return;
  }
  // Text search matches personal names (borrower, responsible person), which Guest Mode never sees.
  if (req.query.q !== undefined) {
    responderQueryInvalida(res, [{ campo: 'q', mensagem: 'A busca por texto exige autenticação.' }]);
    return;
  }
  const page = await emprestimosService.listarPaginaPublicaEmprestimos({ filtros: { status, de, ate }, limit, cursor });
  res.json({ items: page.items.map(publicLoan), nextCursor: page.nextCursor, limit });
}

/** The caller as the loan rules see it. */
function ator(req: Request): emprestimosService.AtorEmprestimo {
  return { id: req.user!.sub, nivelAcesso: req.user!.nivelAcesso, professor: responsavelDoProfessor(req.user) !== null };
}

/**
 * Answers already given, by attempt. When the network drops the answer the person sends again, and gets the loan that
 * was registered instead of a second one. Refused attempts are not kept.
 * shortcut: in memory, so a restart between the two sends forgets it; a table if the API ever has more than one process.
 */
const envios = criarLeituras(10 * 60_000, 200);

export async function criar(req: Request, res: Response): Promise<void> {
  const { chaveEnvio, ...dados } = req.body;
  const registrar = () => registrarEmprestimo(req, dados);
  res.status(201).json(await (chaveEnvio ? envios.ler(`${req.user!.sub}:${chaveEnvio}`, registrar) : registrar()));
}

async function registrarEmprestimo(req: Request, dados: emprestimosService.EmprestimoCreateInput) {
  const criado = await emprestimosService.criarEmprestimo(dados, ator(req));
  // Post-commit and fire-and-forget: push delivery can never delay or fail the request.
  dispararNotificacao({
    tipo: criado.status === 'AGENDADO' ? 'AGENDAMENTO_CRIADO' : 'EMPRESTIMO_CRIADO',
    autorId: req.user!.sub,
    entidadeId: criado.id,
    solicitanteNome: criado.solicitanteNome,
    itens: criado.itens.map((item) => ({ equipamentoId: item.equipamentoId, quantidade: item.quantidade })),
  });
  return criado;
}

export async function atualizarItens(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  const atualizado = await emprestimosService.atualizarItensEmprestimo(id, req.body.itens, ator(req));
  res.json(atualizado);
}

/** PATCH /emprestimos/:id/dados: requester, responsible person and note (teacher accounts: note only). */
export async function corrigirDados(req: Request, res: Response): Promise<void> {
  res.json(await emprestimosService.corrigirDadosEmprestimo(Number(req.params.id), req.body, ator(req)));
}

/** PATCH /emprestimos/:id/agendamento: new window and items of a schedule, before its pickup. */
export async function alterarAgendamento(req: Request, res: Response): Promise<void> {
  res.json(await emprestimosService.alterarAgendamento(Number(req.params.id), req.body, ator(req)));
}

/** PATCH /emprestimos/:id/prazo: new expected return of an open loan (teacher accounts: same school day). */
export async function alterarPrazo(req: Request, res: Response): Promise<void> {
  res.json(await emprestimosService.alterarPrazoEmprestimo(Number(req.params.id), req.body.dataPrevistaDevolucao, req.user!.sub, {
    prazoNoDiaEscolar: responsavelDoProfessor(req.user) !== null,
  }));
}

/** PATCH /emprestimos/:id/resolver-expirado: settles a schedule whose window ended (Não retirado / Retirado). */
export async function resolverExpirado(req: Request, res: Response): Promise<void> {
  const resolvido = await emprestimosService.resolverAgendamentoExpirado(Number(req.params.id), req.body, req.user!.sub);
  res.json(resolvido);
}

/** PATCH /emprestimos/:id/confirmar-retirada (no body): a schedule's units leave the shelf now. */
export async function confirmarRetirada(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  const confirmado = await emprestimosService.confirmarRetirada(id, req.user!.sub)
    .catch((error: unknown) => { throw semNomesParaProfessor(req.user, error); });
  dispararNotificacao({
    tipo: 'EMPRESTIMO_CRIADO',
    autorId: req.user!.sub,
    entidadeId: confirmado.id,
    solicitanteNome: confirmado.solicitanteNome,
    itens: confirmado.itens.map((item) => ({ equipamentoId: item.equipamentoId, quantidade: item.quantidade })),
  });
  res.json(confirmado);
}

/** DELETE /emprestimos/:id: schedules (AGENDADO) and open loans (ABERTO, EDITOR limited to 24h). */
export async function excluir(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  await emprestimosService.excluirEmprestimo(id, { id: req.user!.sub, nivelAcesso: req.user!.nivelAcesso });
  res.status(204).send();
}

/**
 * PATCH /emprestimos/:id/reabrir: undo a return (EDITOR: own return, 10 min; ADMINISTRADOR: any time). Optional
 * body itens = the units that just came back (undo of a partial return); without it the whole loan is out again.
 */
export async function reabrir(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  res.json(await emprestimosService.reabrirEmprestimo(id, { id: req.user!.sub, nivelAcesso: req.user!.nivelAcesso }, req.body?.itens));
}

export async function devolver(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  // Optional itens = partial return. The response carries devolvidosAgora (what came back in this call).
  const devolvido = await emprestimosService.devolverEmprestimo(id, req.body.dataDevolucao, req.user!.sub, req.body.itens, req.body.problemas);
  for (const ocorrencia of devolvido.ocorrencias) {
    dispararNotificacao({
      tipo: 'OCORRENCIA_REGISTRADA', autorId: req.user!.sub, entidadeId: ocorrencia.id,
      itens: [{ equipamentoId: ocorrencia.equipamentoId, quantidade: 1 }], tipoOcorrencia: ocorrencia.tipo,
    });
  }
  dispararNotificacao({
    tipo: 'DEVOLUCAO_REGISTRADA',
    autorId: req.user!.sub,
    entidadeId: devolvido.id,
    solicitanteNome: devolvido.solicitanteNome,
    itens: devolvido.devolvidosAgora,
  });
  res.json({ ...devolvido, ocorrencias: semNomesDeAgendamentos(req.user, devolvido.ocorrencias) });
}
