import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'express';
import { AppError } from '../src/errors/AppError.js';
import { GRADE_PADRAO, fimDoDiaEscolar } from '../src/config/gradeHoraria.js';
import {
  bloquearProfessor,
  emprestimoDeOutro,
  emprestimosVisiveis,
  ocorrenciasVisiveis,
  preencherEmprestimoDoProfessor,
  responsavelDoProfessor,
  semNomesParaProfessor,
} from '../src/lib/professor.js';
import { condicoesFiltroEmprestimos, planejarRetirada } from '../src/services/emprestimo.service.js';
import { emprestimoPrazoSchema, usuarioCreateSchema, usuarioUpdateSchema } from '../src/schemas/index.js';

type Usuario = NonNullable<Request['user']>;
const usuario = (extra: Partial<Usuario>): Usuario =>
  ({ sub: 7, nivelAcesso: 'EDITOR', sessionVersion: 0, jti: 'j', nome: 'Prof. Ana', responsavelId: null, ...extra });
const professor = usuario({ responsavelId: 3 });

const emprestimo = (extra: Record<string, unknown>) => ({
  id: 1, status: 'ABERTO', solicitanteNome: 'Aluno Bruno', responsavelId: 9, responsavel: { id: 9, nome: 'Prof. Carla' },
  observacao: '8º A', dataRetirada: new Date('2026-12-16T13:00:00Z'), dataAgendada: null, dataDevolucao: null,
  dataPrevistaDevolucao: new Date('2026-12-16T15:00:00Z'), createdAt: new Date('2026-12-16T13:00:00Z'),
  criadoPorId: 2, itens: [], ...extra,
}) as any;

test('teacher = EDITOR with a responsible-person link; admins and operators are not teachers', () => {
  assert.equal(responsavelDoProfessor(professor), 3);
  assert.equal(responsavelDoProfessor(usuario({})), null);
  assert.equal(responsavelDoProfessor(usuario({ nivelAcesso: 'ADMINISTRADOR', responsavelId: 3 })), null);
  assert.equal(responsavelDoProfessor(undefined), null);
});

test('school day ends at the last lesson in school local time', () => {
  // 10:00 in São Paulo (UTC-3): the night shift's last lesson ends at 22:40 local = 01:40Z next day.
  assert.equal(new Date(fimDoDiaEscolar(Date.parse('2026-12-16T13:00:00Z'), GRADE_PADRAO)).toISOString(), '2026-12-17T01:40:00.000Z');
  // 23:30 local still belongs to the same local day, whose school day is already over.
  assert.equal(new Date(fimDoDiaEscolar(Date.parse('2026-12-17T02:30:00Z'), GRADE_PADRAO)).toISOString(), '2026-12-17T01:40:00.000Z');
  // Every lesson ends after it starts and the shifts are in order.
  const aulas = GRADE_PADRAO.turnos.flatMap((turno) => turno.aulas);
  for (const [i, aula] of aulas.entries()) {
    assert.ok(aula.inicio < aula.fim);
    if (i > 0) assert.ok(aulas[i - 1].fim <= aula.inicio);
  }
});

test('teacher immediate loan needs a forecast inside the school day; schedules are unchanged', () => {
  const agora = Date.parse('2026-12-16T13:00:00Z');
  const limite = fimDoDiaEscolar(agora, GRADE_PADRAO);
  const erro = (chave: string) => (e: unknown) => e instanceof AppError && e.chaveI18n === chave;
  assert.throws(() => planejarRetirada(undefined, undefined, agora, limite), erro('backend.emprestimos.devolucao_prevista_obrigatoria'));
  assert.throws(() => planejarRetirada(undefined, '2026-12-17T02:00:00Z', agora, limite), erro('backend.emprestimos.devolucao_prevista_alem_do_dia'));
  assert.equal(planejarRetirada(undefined, '2026-12-16T14:40:00Z', agora, limite).agendado, false);
  // Without the limit (staff), an open-ended immediate loan is still allowed.
  assert.equal(planejarRetirada(undefined, undefined, agora).dataPrevistaDevolucao, null);
  // A schedule may still span days for a teacher.
  assert.equal(planejarRetirada('2026-12-17T13:00:00Z', '2026-12-18T13:00:00Z', agora, limite).agendado, true);
});

test("another person's loan is masked for a teacher and never reads as overdue", () => {
  const futuro = emprestimoDeOutro(emprestimo({}), Date.parse('2026-12-16T14:00:00Z'));
  assert.equal(futuro.solicitanteNome, 'Convidado');
  assert.equal(futuro.responsavel, null);
  assert.equal(futuro.responsavelId, null);
  assert.equal(futuro.observacao, null);
  assert.equal(futuro.dataPrevistaDevolucao?.toISOString(), '2026-12-16T15:00:00.000Z');
  assert.equal('criadoPorId' in futuro, false);
  assert.equal(emprestimoDeOutro(emprestimo({}), Date.parse('2026-12-16T16:00:00Z')).dataPrevistaDevolucao, null);
  // A schedule keeps its window.
  assert.ok(emprestimoDeOutro(emprestimo({ status: 'AGENDADO' }), Date.parse('2026-12-16T16:00:00Z')).dataPrevistaDevolucao);
});

test('loan and occurrence lists: own records in full, others masked, staff unchanged', () => {
  const lista = [emprestimo({ id: 1, responsavelId: 3 }), emprestimo({ id: 2 })];
  const visto = emprestimosVisiveis(professor, lista);
  assert.equal(visto[0], lista[0]);
  assert.equal(visto[1].solicitanteNome, 'Convidado');
  assert.equal(emprestimosVisiveis(usuario({}), lista), lista);

  const ocorrencias = [
    { id: 1, criadoPorId: 7, descricao: 'Tela trincada', equipamento: null },
    { id: 2, criadoPorId: 2, descricao: 'Aluno X derrubou', equipamento: null },
  ] as any[];
  const vistas = ocorrenciasVisiveis(professor, ocorrencias) as any[];
  assert.equal(vistas[0], ocorrencias[0]);
  assert.equal(vistas[1].descricao, '');
  assert.equal(ocorrenciasVisiveis(usuario({}), ocorrencias), ocorrencias);

  // The linked loan shows only while it is the teacher's.
  const comEmprestimo = (id: number) => ({ id: 3, criadoPorId: 7, equipamento: null, emprestimo: { id: 5, solicitanteNome: 'Aluno Bruno', responsavel: { id, nome: 'R' } } }) as any;
  assert.equal((ocorrenciasVisiveis(professor, [comEmprestimo(3)]) as any[])[0].emprestimo.id, 5);
  assert.equal((ocorrenciasVisiveis(professor, [comEmprestimo(9)]) as any[])[0].emprestimo, null);
});

test('teacher search matches equipment only', () => {
  const [condicao] = condicoesFiltroEmprestimos({ q: 'Ana', qSomenteEquipamento: true });
  assert.deepEqual(condicao, { itens: { some: { equipamento: { modelo: { contains: 'Ana', mode: 'insensitive' } } } } });
  assert.ok('OR' in condicoesFiltroEmprestimos({ q: 'Ana' })[0]);
});

test('teacher loan body gets the own link and name, whatever the client sent', () => {
  const req = { user: professor, body: { responsavelId: 9, solicitanteNome: 'Outro', itens: [] } } as unknown as Request;
  let chamou = false;
  preencherEmprestimoDoProfessor(req, {} as any, () => { chamou = true; });
  assert.ok(chamou);
  assert.deepEqual(req.body, { responsavelId: 3, solicitanteNome: 'Prof. Ana', itens: [] });

  const staff = { user: usuario({}), body: { responsavelId: 9, solicitanteNome: 'Outro' } } as unknown as Request;
  preencherEmprestimoDoProfessor(staff, {} as any, () => {});
  assert.deepEqual(staff.body, { responsavelId: 9, solicitanteNome: 'Outro' });
});

test('staff-only actions refuse teachers', () => {
  assert.throws(() => bloquearProfessor({ user: professor } as Request, {} as any, () => {}),
    (e: unknown) => e instanceof AppError && e.status === 403);
  let chamou = false;
  bloquearProfessor({ user: usuario({}) } as Request, {} as any, () => { chamou = true; });
  assert.ok(chamou);
});

test('pickup conflict details drop borrower names for a teacher', () => {
  const erro = new AppError(409, 'backend.emprestimos.unidades_nao_devolvidas', {
    itens: [], emprestimosPendentes: [{ id: 5, solicitanteNome: 'Aluno Bruno', dataPrevistaDevolucao: null }],
  });
  const filtrado = semNomesParaProfessor(professor, erro) as AppError;
  assert.deepEqual(filtrado.extra?.emprestimosPendentes, [{ id: 5, dataPrevistaDevolucao: null }]);
  assert.equal(semNomesParaProfessor(usuario({}), erro), erro);
});

test('user and deadline schemas', () => {
  const base = { nome: 'Ana', login: 'ana@escola.example', senha: 'Senha-Forte-123', nivelAcesso: 'EDITOR' };
  assert.equal(usuarioCreateSchema.parse({ ...base, responsavelId: 3 }).responsavelId, 3);
  assert.equal(usuarioUpdateSchema.parse({ responsavelId: null }).responsavelId, null);
  assert.equal(usuarioUpdateSchema.safeParse({ responsavelId: 0 }).success, false);
  assert.equal(emprestimoPrazoSchema.safeParse({ dataPrevistaDevolucao: '2026-12-16T15:00:00-03:00' }).success, true);
  assert.equal(emprestimoPrazoSchema.safeParse({}).success, false);
});
