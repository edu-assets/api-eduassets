import type { Request, Response } from 'express';
import { publicOccurrence } from '../lib/publicDto.js';
import * as ocorrenciasService from '../services/ocorrencia.service.js';
import { dispararNotificacao } from '../services/notificacao.service.js';
import { ocorrenciasVisiveis, responsavelDoProfessor, semNomesDeAgendamentos } from '../lib/professor.js';

export async function listar(req: Request, res: Response): Promise<void> {
  if (req.user) {
    res.json(ocorrenciasVisiveis(req.user, await ocorrenciasService.listarOcorrencias()));
    return;
  }
  // Guests never load authorship; the allowlist projection is applied on top.
  res.json((await ocorrenciasService.listarOcorrenciasPublicas()).map(publicOccurrence));
}

export async function criar(req: Request, res: Response): Promise<void> {
  const criadas = await ocorrenciasService.criarOcorrencias(req.body, req.user!.sub);
  // One notification per request, however many patrimony numbers it carried (they are never sent).
  const primeira = criadas[0];
  if (primeira) {
    dispararNotificacao({
      tipo: 'OCORRENCIA_REGISTRADA',
      autorId: req.user!.sub,
      entidadeId: primeira.id,
      itens: [{ equipamentoId: primeira.equipamentoId, quantidade: criadas.length }],
      tipoOcorrencia: primeira.tipo,
    });
  }
  res.status(201).json(semNomesDeAgendamentos(req.user, criadas));
}

export async function atualizar(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  const atualizada = await ocorrenciasService.atualizarOcorrencia(id, req.body, req.user!.sub, responsavelDoProfessor(req.user) !== null);
  res.json(semNomesDeAgendamentos(req.user, ocorrenciasVisiveis(req.user, [atualizada]) as [typeof atualizada])[0]);
}

export async function resolver(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  const { medidasTomadas, desfecho } = req.body;
  const resolvida = await ocorrenciasService.resolverOcorrencia(id, medidasTomadas, { id: req.user!.sub, nivelAcesso: req.user!.nivelAcesso }, desfecho);
  res.json(resolvida);
}

export async function excluir(req: Request, res: Response): Promise<void> {
  const id = Number(req.params.id);
  await ocorrenciasService.excluirOcorrencia(id, req.user!.sub);
  res.status(204).send();
}
