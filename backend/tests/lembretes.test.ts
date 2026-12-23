import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { criarLembretes, lembretesDosEmprestimos, turnoEncerrado, type EmprestimoAgenda } from '../src/lib/lembretes.js';
import { GRADE_PADRAO, type GradeHoraria } from '../src/config/gradeHoraria.js';
import type { LembretePush } from '../src/services/notificacao.service.js';

const MIN = 60_000;
/** Tuesday 22/12/2026, 08:40 at the school (UTC-3). */
const DEVOLVER = Date.parse('2026-12-22T11:40:00Z');
const emprestimo = (extra: Partial<EmprestimoAgenda> = {}): EmprestimoAgenda => ({
  id: 5, responsavelId: 7, status: 'ABERTO', criadoEm: DEVOLVER - 50 * MIN, retirada: DEVOLVER - 50 * MIN,
  inicio: null, prevista: DEVOLVER, itens: [{ nome: 'Tablet', quantidade: 2 }], ...extra,
});

const gradePadrao = async () => GRADE_PADRAO;

function relogio(agenda: EmprestimoAgenda[], grade: () => Promise<GradeHoraria> = gradePadrao) {
  const enviados: string[] = [];
  let cargas = 0;
  const lembretes = criarLembretes(async () => { cargas += 1; return agenda; }, async (push: LembretePush) => { enviados.push(push.tipo); }, grade);
  return { ...lembretes, enviados, cargas: () => cargas };
}

describe('lembretes', () => {
  it('tells the teacher 10 min before and at the deadline, once each, reading the database once', async () => {
    const r = relogio([emprestimo()]);
    for (let t = DEVOLVER - 20 * MIN; t <= DEVOLVER + 20 * MIN; t += MIN / 2) await r.verificar(t);
    assert.deepEqual(r.enviados, ['DEVOLUCAO_PROXIMA', 'DEVOLUCAO_ATRASADA']);
    assert.equal(r.cargas(), 1, 'the clock never queries the database on its own');
    r.marcarMudanca();
    await r.verificar(DEVOLVER + 21 * MIN);
    assert.equal(r.cargas(), 2);
  });

  it('after a restart sends what is up to 5 min late and drops the rest', async () => {
    const recente = relogio([emprestimo()]);
    await recente.verificar(DEVOLVER + 4 * MIN);
    assert.deepEqual(recente.enviados, ['DEVOLUCAO_ATRASADA']);
    const antigo = relogio([emprestimo()]);
    await antigo.verificar(DEVOLVER + 6 * MIN);
    assert.deepEqual(antigo.enviados, []);
  });

  it('a new deadline gets its own reminder; a loan shorter than the notice skips "due soon"', async () => {
    const agenda = [emprestimo()];
    const r = relogio(agenda);
    await r.verificar(DEVOLVER - 10 * MIN);
    agenda[0] = emprestimo({ prevista: DEVOLVER + 50 * MIN });
    r.marcarMudanca();
    await r.verificar(DEVOLVER);
    await r.verificar(DEVOLVER + 40 * MIN);
    assert.deepEqual(r.enviados, ['DEVOLUCAO_PROXIMA', 'DEVOLUCAO_PROXIMA']);
    const curto = lembretesDosEmprestimos([emprestimo({ criadoEm: DEVOLVER - 8 * MIN, retirada: DEVOLVER - 8 * MIN })]);
    assert.deepEqual(curto.map(({ push }) => push.tipo), ['DEVOLUCAO_ATRASADA']);
  });

  it('announces a reservation 15 min before it starts, and nothing about its return', () => {
    const [lembrete, ...resto] = lembretesDosEmprestimos([emprestimo({ status: 'AGENDADO', inicio: DEVOLVER, criadoEm: DEVOLVER - 60 * MIN, prevista: DEVOLVER + 50 * MIN })]);
    assert.equal(lembrete.quando, DEVOLVER - 15 * MIN);
    assert.deepEqual(resto, []);
  });

  it('sums up the shift on weekdays only, and only when something is still out', async () => {
    const fimDaManha = Date.parse('2026-12-22T15:20:00Z');
    assert.equal(turnoEncerrado(fimDaManha, GRADE_PADRAO)?.turno, 'manha');
    assert.equal(turnoEncerrado(fimDaManha - 1, GRADE_PADRAO), null);
    assert.equal(turnoEncerrado(Date.parse('2026-12-26T15:20:00Z'), GRADE_PADRAO), null, 'Saturday');
    assert.equal(turnoEncerrado(Date.parse('2026-12-23T01:40:00Z'), GRADE_PADRAO)?.turno, 'noite', '22:40 is still Tuesday at the school');
    const semNada = relogio([]);
    await semNada.verificar(fimDaManha);
    assert.deepEqual(semNada.enviados, []);
    const comUso = relogio([emprestimo({ prevista: null })]);
    await comUso.verificar(fimDaManha);
    await comUso.verificar(fimDaManha + MIN);
    assert.deepEqual(comUso.enviados, ['RESUMO_TURNO']);
  });

  it('the shift summary follows an edited timetable', async () => {
    const manhaCurta: GradeHoraria = { ...GRADE_PADRAO, turnos: [{ id: 'manha', aulas: [{ inicio: '07:00', fim: '11:00' }] }] };
    const r = relogio([emprestimo({ prevista: null })], async () => manhaCurta);
    await r.verificar(Date.parse('2026-12-22T14:00:00Z'));
    assert.deepEqual(r.enviados, ['RESUMO_TURNO']);
  });

  it('a reminder that could not be sent is tried again, and does not hold the others', async () => {
    let falhar = true;
    const enviados: number[] = [];
    const l = criarLembretes(async () => [emprestimo({ id: 5 }), emprestimo({ id: 6 })], async (push) => {
      if (push.tipo === 'RESUMO_TURNO') return;
      if (falhar && push.emprestimoId === 5) throw new Error('sem banco');
      enviados.push(push.emprestimoId);
    }, gradePadrao);
    await assert.rejects(l.verificar(DEVOLVER));
    assert.deepEqual(enviados, [6]);
    falhar = false;
    await l.verificar(DEVOLVER + MIN / 2);
    await l.verificar(DEVOLVER + MIN);
    assert.deepEqual(enviados, [6, 5]);
  });

  it('tries the read again after a failure', async () => {
    let falhar = true;
    const l = criarLembretes(async () => { if (falhar) throw new Error('sem banco'); return []; }, async () => undefined, gradePadrao);
    await assert.rejects(l.verificar(DEVOLVER));
    falhar = false;
    await l.verificar(DEVOLVER);
  });
});
