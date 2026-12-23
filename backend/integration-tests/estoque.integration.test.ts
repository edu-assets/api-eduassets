import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AppError } from '../src/errors/AppError.js';
import { prisma } from '../src/lib/prisma.js';
import * as conferencias from '../src/services/conferencia.service.js';
import * as emprestimos from '../src/services/emprestimo.service.js';
import * as equipamentos from '../src/services/equipamento.service.js';
import * as ocorrencias from '../src/services/ocorrencia.service.js';

/**
 * Random days at the counter against a real database: loans, partial returns, undos, repairs, write-offs, counts and
 * schedules, several at the same time. Whatever is accepted or refused, the stock must add up after every round.
 */
const marker = `estoque-${Date.now()}-${process.pid}`;
const RODADAS = 120;
const SIMULTANEAS = 3;
const MIN = 60_000;

let ator: emprestimos.AtorEmprestimo;
let responsavelId: number;
let categoriaId: number;
let ids: number[] = [];

/** Repeatable: the seed is in the failure message. */
function sorteador(semente: number) {
  let estado = semente;
  return (limite: number): number => {
    estado = (Math.imul(estado, 1664525) + 1013904223) >>> 0;
    return Math.floor((estado / 2 ** 32) * limite);
  };
}

before(async () => {
  categoriaId = (await prisma.categoria.create({ data: { nome: `Categoria ${marker}` } })).id;
  responsavelId = (await prisma.responsavel.create({ data: { nome: `Responsável ${marker}`, cargo: 'Coordenação' } })).id;
  const usuario = await prisma.usuario.create({
    data: { nome: 'Synthetic estoque', login: `${marker}@example.invalid`, passwordHash: 'sem-senha', nivelAcesso: 'ADMINISTRADOR' },
  });
  ator = { id: usuario.id, nivelAcesso: 'ADMINISTRADOR', professor: false };
  for (const total of [4, 8, 12]) {
    ids.push((await equipamentos.criarEquipamento({ categoriaId, modelo: `Modelo ${total} ${marker}`, quantidadeTotal: total }, ator.id)).id);
  }
});

after(async () => {
  const doTeste = { equipamentoId: { in: ids } };
  await prisma.ocorrencia.deleteMany({ where: doTeste });
  await prisma.itemEmprestimo.deleteMany({ where: doTeste });
  await prisma.emprestimo.deleteMany({ where: { responsavelId } });
  await prisma.conferencia.deleteMany({ where: { itens: { some: doTeste } } });
  await prisma.equipamento.deleteMany({ where: { id: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { actorId: ator.id } });
  await prisma.usuario.deleteMany({ where: { id: ator.id } });
  await prisma.responsavel.deleteMany({ where: { id: responsavelId } });
  await prisma.categoria.deleteMany({ where: { id: categoriaId } });
  await prisma.$disconnect();
});

async function conferirContas(onde: string): Promise<void> {
  for (const eq of await prisma.equipamento.findMany({ where: { id: { in: ids } } })) {
    const itens = await prisma.itemEmprestimo.findMany({ where: { equipamentoId: eq.id }, include: { emprestimo: true } });
    const abertas = await prisma.ocorrencia.findMany({ where: { equipamentoId: eq.id, status: 'ABERTO' } });
    const emUso = itens.filter((i) => i.emprestimo.status === 'ABERTO').reduce((soma, i) => soma + i.quantidade - i.quantidadeDevolvida, 0);
    const manutencao = abertas.filter((o) => o.tipo === 'MANUTENCAO').length;
    const quebradas = abertas.filter((o) => o.tipo === 'QUEBRADO').length;
    const conta = { total: eq.quantidadeTotal, prateleira: eq.quantidadeDisponivel, emUso, manutencao, quebradas };
    assert.ok(eq.quantidadeDisponivel >= 0, `${onde}: prateleira negativa ${JSON.stringify(conta)}`);
    assert.equal(eq.quantidadeQuebrada, quebradas, `${onde}: quebradas ${JSON.stringify(conta)}`);
    assert.equal(eq.quantidadeDisponivel + emUso + manutencao + quebradas, eq.quantidadeTotal, `${onde}: ${JSON.stringify(conta)}`);
    assert.ok(itens.every((i) => i.quantidadeDevolvida >= 0 && i.quantidadeDevolvida <= i.quantidade), `${onde}: devolvida fora do limite`);
  }
}

test('the stock adds up after any sequence of simultaneous operations', { timeout: 120_000 }, async () => {
  const semente = Date.now() % 1_000_000;
  const n = sorteador(semente);
  const escolher = <T>(lista: T[]): T | undefined => lista[n(lista.length)];
  const aceitas = new Map<string, number>();
  const texto = { problema: 'Tela', descricao: 'Sintético' };

  for (let rodada = 1; rodada <= RODADAS; rodada += 1) {
    const existentes = await prisma.emprestimo.findMany({ where: { responsavelId }, include: { itens: true } });
    const abertos = existentes.filter((e) => e.status === 'ABERTO');
    const registradas = await prisma.ocorrencia.findMany({ where: { equipamentoId: { in: ids } } });
    const estoque = await prisma.equipamento.findMany({ where: { id: { in: ids } } });
    const itens = () => ids.filter(() => n(2)).concat(ids[n(ids.length)]).map((equipamentoId) => ({ equipamentoId, quantidade: 1 + n(4) }));
    const pedido = { solicitanteNome: 'Aluno', responsavelId };
    const daqui = (minutos: number) => new Date(Date.now() + minutos * MIN).toISOString();
    const tipo = () => (['OBSERVACAO', 'MANUTENCAO', 'QUEBRADO'] as const)[n(3)];

    const operacoes: Record<string, () => Promise<unknown> | undefined> = {
      emprestar: () => emprestimos.criarEmprestimo({ ...pedido, itens: itens(), dataPrevistaDevolucao: n(2) ? daqui(60) : null }, ator),
      agendar: () => emprestimos.criarEmprestimo({ ...pedido, itens: itens(), dataRetirada: daqui(10), dataPrevistaDevolucao: daqui(70) }, ator),
      confirmar: () => {
        const alvo = escolher(existentes.filter((e) => e.status === 'AGENDADO'));
        return alvo && emprestimos.confirmarRetirada(alvo.id, ator.id);
      },
      editar: () => { const alvo = escolher(abertos); return alvo && emprestimos.atualizarItensEmprestimo(alvo.id, itens(), ator); },
      devolver: () => {
        const alvo = escolher(abertos);
        const item = alvo && escolher(alvo.itens);
        if (!alvo || !item) return undefined;
        const parcial = n(2) ? [{ equipamentoId: item.equipamentoId, quantidade: 1 + n(item.quantidade) }] : undefined;
        const problemas = n(3) === 0 ? [{ equipamentoId: item.equipamentoId, tipo: tipo(), ...texto }] : [];
        return emprestimos.devolverEmprestimo(alvo.id, undefined, ator.id, parcial, problemas);
      },
      reabrir: () => { const alvo = escolher(existentes.filter((e) => e.status === 'DEVOLVIDO')); return alvo && emprestimos.reabrirEmprestimo(alvo.id, ator); },
      excluir: () => { const alvo = escolher(existentes); return alvo && emprestimos.excluirEmprestimo(alvo.id, ator); },
      ocorrencia: () => ocorrencias.criarOcorrencias({ equipamentoId: escolher(ids)!, tipo: tipo(), ...texto, numeros: n(2) ? [''] : ['', ''] }, ator.id),
      mudarTipo: () => { const alvo = escolher(registradas); return alvo && ocorrencias.atualizarOcorrencia(alvo.id, { tipo: tipo() }, ator.id); },
      resolver: () => { const alvo = escolher(registradas); return alvo && ocorrencias.resolverOcorrencia(alvo.id, 'Feito', ator, n(4) ? 'CONSERTADO' : 'BAIXA'); },
      excluirOcorrencia: () => { const alvo = escolher(registradas); return alvo && ocorrencias.excluirOcorrencia(alvo.id, ator.id); },
      total: () => { const alvo = escolher(estoque)!; return equipamentos.atualizarEquipamento(alvo.id, { quantidadeTotal: Math.max(1, alvo.quantidadeTotal + n(5) - 2) }, ator.id); },
      contar: () => {
        const alvo = escolher(estoque)!;
        const contado = Math.max(0, alvo.quantidadeDisponivel + n(3) - 1);
        return conferencias.registrarConferencia([{ equipamentoId: alvo.id, esperado: alvo.quantidadeDisponivel, contado, corrigir: true }], ator);
      },
    };

    const nomes = Array.from({ length: SIMULTANEAS }, () => escolher(Object.keys(operacoes))!);
    const onde = `semente ${semente}, rodada ${rodada} (${nomes.join(' + ')})`;
    await Promise.all(nomes.map(async (nome) => {
      try {
        if (await operacoes[nome]() !== undefined || nome.startsWith('excluir')) aceitas.set(nome, (aceitas.get(nome) ?? 0) + 1);
      } catch (error) {
        // Refusals are part of the day; anything else (constraint, deadlock) is a bug.
        assert.ok(error instanceof AppError, `${onde}: ${nome} falhou com ${error instanceof Error ? `${error.name} ${(error as { code?: string }).code ?? ''}` : error}`);
      }
    }));
    await conferirContas(onde);
  }
  // The sequence is only worth something if most kinds of operation went through at least once.
  assert.ok(aceitas.size >= 9, `poucas operações aceitas: ${JSON.stringify([...aceitas])}`);
});
