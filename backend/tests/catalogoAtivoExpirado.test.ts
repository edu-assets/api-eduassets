import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { categoriaUpdateSchema, emprestimoResolverExpiradoSchema, equipamentoUpdateSchema } from '../src/schemas/index.js';
import { AppError } from '../src/errors/AppError.js';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET ??= 'synthetic-catalog-test-secret-0123456789abcdef';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

type Modules = {
  prisma: typeof import('../src/lib/prisma.js')['prisma'];
  categorias: typeof import('../src/services/categoria.service.js');
  equipamentos: typeof import('../src/services/equipamento.service.js');
  emprestimos: typeof import('../src/services/emprestimo.service.js');
};
let m: Modules;
const restauracoes: Array<() => void> = [];

function substituir(alvo: object, chave: string, valor: unknown): void {
  const original = (alvo as Record<string, unknown>)[chave];
  Object.defineProperty(alvo, chave, { value: valor, configurable: true, writable: true, enumerable: true });
  restauracoes.push(() => { Object.defineProperty(alvo, chave, { value: original, configurable: true, writable: true, enumerable: true }); });
}

/** Transaction double: every model call is recorded; unlisted calls answer {} (or [] for findMany, 0 for count). */
function criarTx(respostas: Record<string, (args: Any) => unknown>) {
  const chamadas: Array<{ op: string; args: Any }> = [];
  const tx = new Proxy({}, {
    get(_alvo, modelo: string) {
      if (modelo === '$queryRaw') return async () => [];
      return new Proxy({}, {
        get(_m, metodo: string) {
          return async (args: Any) => {
            const op = `${modelo}.${metodo}`;
            chamadas.push({ op, args });
            const resposta = respostas[op];
            if (resposta) return resposta(args);
            if (metodo === 'findMany') return [];
            if (metodo === 'count') return 0;
            return {};
          };
        },
      });
    },
  });
  substituir(m.prisma, '$transaction', async (fn: Any) => fn(tx));
  return {
    uma(op: string) {
      const encontradas = chamadas.filter((c) => c.op === op);
      assert.equal(encontradas.length, 1, `expected exactly one ${op}`);
      return encontradas[0].args;
    },
    tem: (op: string) => chamadas.some((c) => c.op === op),
  };
}

before(async () => {
  const [{ prisma }, categorias, equipamentos, emprestimos] = await Promise.all([
    import('../src/lib/prisma.js'),
    import('../src/services/categoria.service.js'),
    import('../src/services/equipamento.service.js'),
    import('../src/services/emprestimo.service.js'),
  ]);
  m = { prisma, categorias, equipamentos, emprestimos };
});

afterEach(() => {
  while (restauracoes.length) restauracoes.pop()!();
});

const ACTOR = 5;
async function rejeitaCom(promessa: Promise<unknown>, status: number, chave: string) {
  await assert.rejects(promessa, (e: unknown) => e instanceof AppError && e.status === status && e.chaveI18n === chave);
}

describe('schemas', () => {
  it('equipment update takes a renamed model (spaces collapsed) and the active flag', () => {
    assert.deepEqual(equipamentoUpdateSchema.parse({ modelo: '  Positivo   T2072D ' }), { modelo: 'Positivo T2072D' });
    assert.deepEqual(equipamentoUpdateSchema.parse({ ativo: false }), { ativo: false });
    assert.equal(equipamentoUpdateSchema.safeParse({ modelo: '  ' }).success, false);
  });
  it('category update takes nome and/or ativo, at least one', () => {
    assert.deepEqual(categoriaUpdateSchema.parse({ ativo: false }), { ativo: false });
    assert.equal(categoriaUpdateSchema.safeParse({}).success, false);
  });
  it('resolving an expired schedule needs a note; RETIRADO also needs the pickup time', () => {
    assert.equal(emprestimoResolverExpiradoSchema.safeParse({ resolucao: 'NAO_RETIRADO', nota: 'ok' }).success, false);
    assert.equal(emprestimoResolverExpiradoSchema.safeParse({ resolucao: 'NAO_RETIRADO', nota: 'Professor faltou.' }).success, true);
    assert.equal(emprestimoResolverExpiradoSchema.safeParse({ resolucao: 'RETIRADO', nota: 'Levou sem confirmar.' }).success, false);
    assert.equal(emprestimoResolverExpiradoSchema.safeParse({
      resolucao: 'RETIRADO', nota: 'Levou sem confirmar.', dataRetirada: '2026-12-14T10:40:00-03:00',
    }).success, true);
  });
});

describe('normalizarNome', () => {
  it('ignores case and repeated or edge spaces', () => {
    assert.equal(m.equipamentos.normalizarNome('  Positivo   T2072D '), m.equipamentos.normalizarNome('positivo t2072d'));
  });
});

const EQ = { id: 3, categoriaId: 2, modelo: 'Positivo T2072D', ativo: true, quantidadeTotal: 10, quantidadeDisponivel: 10, quantidadeQuebrada: 0 };

describe('atualizarEquipamento: rename', () => {
  it('renames without touching stock and audits only modelo', async () => {
    const t = criarTx({ 'equipamento.findUnique': () => EQ, 'equipamento.findMany': () => [{ id: 3, modelo: EQ.modelo }] });
    await m.equipamentos.atualizarEquipamento(3, { modelo: 'Positivo T2072D (2024)' }, ACTOR);
    const data = t.uma('equipamento.update').data;
    assert.equal(data.modelo, 'Positivo T2072D (2024)');
    assert.equal(data.quantidadeTotal, undefined);
    assert.equal(t.tem('itemEmprestimo.aggregate'), false);
    assert.deepEqual(t.uma('auditLog.create').data.changedFields, ['modelo']);
  });
  it('409 when another model in the same category has the same name (case and spaces ignored)', async () => {
    const t = criarTx({ 'equipamento.findUnique': () => EQ, 'equipamento.findMany': () => [{ id: 3, modelo: EQ.modelo }, { id: 4, modelo: 'Positivo  Master' }] });
    await rejeitaCom(m.equipamentos.atualizarEquipamento(3, { modelo: 'positivo master' }, ACTOR), 409, 'backend.equipamentos.modelo_duplicado');
    assert.equal(t.tem('equipamento.update'), false);
  });
});

describe('atualizarEquipamento: deactivate', () => {
  it('deactivates when nothing is out, reserved or broken', async () => {
    const t = criarTx({ 'equipamento.findUnique': () => EQ });
    await m.equipamentos.atualizarEquipamento(3, { ativo: false }, ACTOR);
    assert.equal(t.uma('equipamento.update').data.ativo, false);
  });
  it('409 while units are out on an open loan', async () => {
    criarTx({
      'equipamento.findUnique': () => EQ,
      'itemEmprestimo.findMany': () => [{ quantidade: 2, quantidadeDevolvida: 1, emprestimo: { status: 'ABERTO' } }],
    });
    await rejeitaCom(m.equipamentos.atualizarEquipamento(3, { ativo: false }, ACTOR), 409, 'backend.equipamentos.desativar_em_uso');
  });
  it('allows it when the open loan already returned every unit of it', async () => {
    criarTx({
      'equipamento.findUnique': () => EQ,
      'itemEmprestimo.findMany': () => [{ quantidade: 2, quantidadeDevolvida: 2, emprestimo: { status: 'ABERTO' } }],
    });
    await m.equipamentos.atualizarEquipamento(3, { ativo: false }, ACTOR);
  });
  it('409 while a schedule (even an expired one) reserves it', async () => {
    criarTx({
      'equipamento.findUnique': () => EQ,
      'itemEmprestimo.findMany': () => [{ quantidade: 1, quantidadeDevolvida: 0, emprestimo: { status: 'AGENDADO' } }],
    });
    await rejeitaCom(m.equipamentos.atualizarEquipamento(3, { ativo: false }, ACTOR), 409, 'backend.equipamentos.desativar_em_uso');
  });
  it('409 while a QUEBRADO or MANUTENCAO occurrence is open', async () => {
    criarTx({ 'equipamento.findUnique': () => EQ, 'ocorrencia.count': () => 1 });
    await rejeitaCom(m.equipamentos.atualizarEquipamento(3, { ativo: false }, ACTOR), 409, 'backend.equipamentos.desativar_ocorrencias');
  });
  it('reactivation needs an active category', async () => {
    criarTx({ 'equipamento.findUnique': () => ({ ...EQ, ativo: false }), 'categoria.findUnique': () => ({ ativo: false }) });
    await rejeitaCom(m.equipamentos.atualizarEquipamento(3, { ativo: true }, ACTOR), 409, 'backend.equipamentos.categoria_inativa');
  });
});

describe('criarEquipamento', () => {
  it('409 in an inactive category', async () => {
    criarTx({ 'categoria.findUnique': () => ({ ativo: false }) });
    await rejeitaCom(m.equipamentos.criarEquipamento({ categoriaId: 2, modelo: 'X', quantidadeTotal: 1 }, ACTOR), 409, 'backend.equipamentos.categoria_inativa');
  });
  it('409 on a duplicate model name in the category', async () => {
    criarTx({ 'categoria.findUnique': () => ({ ativo: true }), 'equipamento.findMany': () => [{ id: 1, modelo: 'JBL Go 3' }] });
    await rejeitaCom(m.equipamentos.criarEquipamento({ categoriaId: 2, modelo: 'jbl go 3', quantidadeTotal: 1 }, ACTOR), 409, 'backend.equipamentos.modelo_duplicado');
  });
});

describe('atualizarCategoria: deactivate and duplicates', () => {
  it('409 while the category has active equipment', async () => {
    const t = criarTx({ 'categoria.findUnique': () => ({ id: 2, ativo: true }), 'equipamento.count': () => 1 });
    await rejeitaCom(m.categorias.atualizarCategoria(2, { ativo: false }, ACTOR), 409, 'backend.categorias.desativar_com_equipamentos');
    assert.equal(t.tem('categoria.update'), false);
  });
  it('deactivates when every equipment in it is inactive', async () => {
    const t = criarTx({ 'categoria.findUnique': () => ({ id: 2, ativo: true }) });
    await m.categorias.atualizarCategoria(2, { ativo: false }, ACTOR);
    assert.equal(t.uma('categoria.update').data.ativo, false);
  });
  it('409 on a rename that differs only in case', async () => {
    criarTx({ 'categoria.findUnique': () => ({ id: 2, ativo: true }), 'categoria.findMany': () => [{ id: 1, nome: 'Notebook' }, { id: 2, nome: 'Tablet' }] });
    await rejeitaCom(m.categorias.atualizarCategoria(2, { nome: 'notebook' }, ACTOR), 409, 'backend.categorias.nome_duplicado');
  });
});

describe('criarEmprestimo with inactive equipment', () => {
  it('409 before any loan write', async () => {
    const t = criarTx({ 'responsavel.findUnique': () => ({ ativo: true }), 'equipamento.count': () => 1 });
    await rejeitaCom(m.emprestimos.criarEmprestimo({ solicitanteNome: 'X', responsavelId: 2, itens: [{ equipamentoId: 3, quantidade: 1 }] }, { id: ACTOR, nivelAcesso: 'ADMINISTRADOR', professor: false }),
      409, 'backend.emprestimos.equipamento_inativo');
    assert.equal(t.tem('emprestimo.create'), false);
  });
});

describe('resolverAgendamentoExpirado', () => {
  const hora = (h: number) => new Date(Date.now() + h * 3_600_000);
  const expirado = () => ({
    id: 9, status: 'AGENDADO', dataAgendada: hora(-3), dataRetirada: hora(-3), dataPrevistaDevolucao: hora(-1),
    itens: [{ equipamentoId: 3, quantidade: 2, quantidadeDevolvida: 0 }],
  });

  it('NAO_RETIRADO closes it with the note and never touches stock', async () => {
    const t = criarTx({ 'emprestimo.findUnique': expirado, 'emprestimo.update': (a: Any) => ({ id: 9, ...a.data }) });
    const out: Any = await m.emprestimos.resolverAgendamentoExpirado(9, { resolucao: 'NAO_RETIRADO', nota: 'Professor faltou.' }, ACTOR);
    assert.equal(out.status, 'NAO_RETIRADO');
    assert.equal(out.notaResolucao, 'Professor faltou.');
    assert.equal(t.tem('equipamento.updateMany'), false);
  });
  it('RETIRADO opens it at the informed time and moves the units off the shelf', async () => {
    const retirada = hora(-2.5).toISOString();
    const t = criarTx({
      'emprestimo.findUnique': expirado,
      'equipamento.updateMany': () => ({ count: 1 }),
      'emprestimo.update': (a: Any) => ({ id: 9, ...a.data }),
    });
    const out: Any = await m.emprestimos.resolverAgendamentoExpirado(9, { resolucao: 'RETIRADO', nota: 'Levou sem confirmar.', dataRetirada: retirada }, ACTOR);
    assert.equal(out.status, 'ABERTO');
    assert.equal(out.dataRetirada.toISOString(), retirada);
    assert.ok(t.tem('equipamento.updateMany'));
  });
  it('RETIRADO after the window ended drops the old forecast, which would be before the pickup', async () => {
    criarTx({
      'emprestimo.findUnique': expirado, 'equipamento.updateMany': () => ({ count: 1 }), 'emprestimo.update': (a: Any) => ({ id: 9, ...a.data }),
    });
    const resolver = (h: number): Promise<Any> => m.emprestimos.resolverAgendamentoExpirado(9,
      { resolucao: 'RETIRADO', nota: 'Levou depois.', dataRetirada: hora(h).toISOString() }, ACTOR);
    assert.equal((await resolver(-0.5)).dataPrevistaDevolucao, null);
    assert.equal('dataPrevistaDevolucao' in await resolver(-2), false);
  });
  it('400 when the pickup time is in the future or long before the start', async () => {
    criarTx({ 'emprestimo.findUnique': expirado });
    await rejeitaCom(m.emprestimos.resolverAgendamentoExpirado(9, { resolucao: 'RETIRADO', nota: 'Levou.....', dataRetirada: hora(1).toISOString() }, ACTOR),
      400, 'backend.emprestimos.retirada_fora_do_periodo');
    await rejeitaCom(m.emprestimos.resolverAgendamentoExpirado(9, { resolucao: 'RETIRADO', nota: 'Levou.....', dataRetirada: hora(-5).toISOString() }, ACTOR),
      400, 'backend.emprestimos.retirada_fora_do_periodo');
  });
  it('409 when the window has not ended or it is not a schedule', async () => {
    criarTx({ 'emprestimo.findUnique': () => ({ ...expirado(), dataPrevistaDevolucao: hora(1) }) });
    await rejeitaCom(m.emprestimos.resolverAgendamentoExpirado(9, { resolucao: 'NAO_RETIRADO', nota: 'Professor faltou.' }, ACTOR), 409, 'backend.emprestimos.nao_expirado');
    criarTx({ 'emprestimo.findUnique': () => ({ ...expirado(), status: 'ABERTO' }) });
    await rejeitaCom(m.emprestimos.resolverAgendamentoExpirado(9, { resolucao: 'NAO_RETIRADO', nota: 'Professor faltou.' }, ACTOR), 409, 'backend.emprestimos.nao_expirado');
  });
});

describe('excluirEmprestimo', () => {
  it('keeps a schedule closed as não retirado (409 nao_excluivel)', async () => {
    criarTx({ 'emprestimo.findUnique': () => ({ id: 9, status: 'NAO_RETIRADO', itens: [] }) });
    await rejeitaCom(m.emprestimos.excluirEmprestimo(9, { id: ACTOR, nivelAcesso: 'ADMINISTRADOR' }), 409, 'backend.emprestimos.nao_excluivel');
  });
});
