import { GRADE_HORARIA, offsetDoFuso } from '../config/gradeHoraria.js';
import { prisma } from '../lib/prisma.js';
import type { RelatorioUsoQuery } from '../schemas/consulta.schema.js';

/** Returning a few minutes after the bell is not a delay worth reporting. */
const TOLERANCIA_ATRASO_MS = 10 * 60_000;

/** Usage of the equipment picked up in the period, plus occurrences opened in it. Counts and averages only. */
export async function relatorioDeUso({ de, ate }: RelatorioUsoQuery, agora: number = Date.now()) {
  const periodo = { gte: de, lte: ate };
  const [emprestimos, naoRetirados, ocorrencias] = await Promise.all([
    prisma.emprestimo.findMany({
      where: { status: { in: ['ABERTO', 'DEVOLVIDO'] }, dataRetirada: periodo },
      select: {
        status: true, dataRetirada: true, dataDevolucao: true, dataPrevistaDevolucao: true,
        responsavel: { select: { id: true, nome: true } },
        itens: { select: { quantidade: true, equipamento: { select: { id: true, modelo: true, categoria: { select: { nome: true } } } } } },
      },
    }),
    prisma.emprestimo.count({ where: { status: 'NAO_RETIRADO', dataAgendada: periodo } }),
    prisma.ocorrencia.findMany({
      where: { OR: [{ createdAt: periodo }, { desfecho: 'BAIXA', resolvidoEm: periodo }] },
      select: { tipo: true, desfecho: true, createdAt: true, resolvidoEm: true, equipamento: { select: { id: true, modelo: true, categoria: { select: { nome: true } } } } },
    }),
  ]);

  const modelos = new Map<number, { equipamentoId: number; modelo: string; categoria: string; emprestimos: number; unidades: number; problemas: number; baixas: number }>();
  const modelo = (e: { id: number; modelo: string; categoria: { nome: string } }) => {
    let linha = modelos.get(e.id);
    if (!linha) modelos.set(e.id, linha = { equipamentoId: e.id, modelo: e.modelo, categoria: e.categoria.nome, emprestimos: 0, unidades: 0, problemas: 0, baixas: 0 });
    return linha;
  };
  const responsaveis = new Map<number, { responsavelId: number; nome: string; emprestimos: number; unidades: number; atrasos: number }>();
  const porHora = new Map<number, number>();
  const totais = { emprestimos: emprestimos.length, unidades: 0, emUso: 0, atrasos: 0, naoRetirados, mediaMinutos: null as number | null };
  let duracao = 0;

  for (const e of emprestimos) {
    const unidades = e.itens.reduce((soma, i) => soma + i.quantidade, 0);
    const fim = e.dataDevolucao?.getTime() ?? agora;
    const atrasou = e.dataPrevistaDevolucao !== null && fim > e.dataPrevistaDevolucao.getTime() + TOLERANCIA_ATRASO_MS;
    totais.unidades += unidades;
    if (e.status === 'ABERTO') totais.emUso += 1;
    else duracao += fim - e.dataRetirada.getTime();
    if (atrasou) totais.atrasos += 1;

    // Two lines of the same model in one loan are still one loan of that model.
    for (const item of new Map(e.itens.map((i) => [i.equipamento.id, i.equipamento])).values()) modelo(item).emprestimos += 1;
    for (const item of e.itens) modelo(item.equipamento).unidades += item.quantidade;

    const r = responsaveis.get(e.responsavel.id) ?? { responsavelId: e.responsavel.id, nome: e.responsavel.nome, emprestimos: 0, unidades: 0, atrasos: 0 };
    r.emprestimos += 1;
    r.unidades += unidades;
    if (atrasou) r.atrasos += 1;
    responsaveis.set(r.responsavelId, r);

    const retirada = e.dataRetirada.getTime();
    const hora = new Date(retirada + offsetDoFuso(retirada, GRADE_HORARIA.fuso) * 60_000).getUTCHours();
    porHora.set(hora, (porHora.get(hora) ?? 0) + 1);
  }
  const devolvidos = totais.emprestimos - totais.emUso;
  if (devolvidos > 0) totais.mediaMinutos = Math.round(duracao / devolvidos / 60_000);

  const contagem = { observacoes: 0, manutencoes: 0, quebrados: 0, baixas: 0 };
  for (const o of ocorrencias) {
    if (o.createdAt >= de && o.createdAt <= ate) {
      contagem[o.tipo === 'OBSERVACAO' ? 'observacoes' : o.tipo === 'MANUTENCAO' ? 'manutencoes' : 'quebrados'] += 1;
      if (o.tipo !== 'OBSERVACAO') modelo(o.equipamento).problemas += 1;
    }
    if (o.desfecho === 'BAIXA' && o.resolvidoEm && o.resolvidoEm >= de && o.resolvidoEm <= ate) {
      contagem.baixas += 1;
      modelo(o.equipamento).baixas += 1;
    }
  }

  const maisUsados = (a: { unidades: number; emprestimos: number }, b: { unidades: number; emprestimos: number }) => b.unidades - a.unidades || b.emprestimos - a.emprestimos;
  return {
    de: de.toISOString(), ate: ate.toISOString(), totais, ocorrencias: contagem,
    porModelo: [...modelos.values()].sort(maisUsados),
    porResponsavel: [...responsaveis.values()].sort(maisUsados),
    porHora: [...porHora].map(([hora, quantidade]) => ({ hora, emprestimos: quantidade })).sort((a, b) => a.hora - b.hora),
  };
}
