import assert from 'node:assert/strict';
import test from 'node:test';
import { GRADE_PADRAO } from '../src/config/gradeHoraria.js';
import { conferenciaSchema, gradeHorariaSchema } from '../src/schemas/index.js';

const manha = { id: 'manha', aulas: [{ inicio: '07:00', fim: '07:50' }, { inicio: '07:50', fim: '08:40' }] };
const noite = { id: 'noite', aulas: [{ inicio: '19:00', fim: '19:45' }] };
const aceita = (turnos: unknown) => gradeHorariaSchema.safeParse({ turnos }).success;

test('timetable: accepts the default one, breaks and shifts that are off', () => {
  assert.ok(aceita(GRADE_PADRAO.turnos));
  assert.ok(aceita([manha, noite]));
  assert.ok(aceita([noite]));
});

test('timetable: refuses what the deadline calculation could not use', () => {
  assert.equal(aceita([]), false, 'no shift');
  assert.equal(aceita([{ id: 'manha', aulas: [] }]), false, 'shift without lessons');
  assert.equal(aceita([noite, manha]), false, 'out of order');
  assert.equal(aceita([manha, manha]), false, 'repeated');
  assert.equal(aceita([{ id: 'manha', aulas: [{ inicio: '08:00', fim: '08:00' }] }]), false, 'no duration');
  assert.equal(aceita([{ id: 'manha', aulas: [{ inicio: '07:00', fim: '07:50' }, { inicio: '07:40', fim: '08:30' }] }]), false, 'overlap');
  assert.equal(aceita([{ id: 'manha', aulas: [{ inicio: '07:00', fim: '13:10' }] }, { id: 'tarde', aulas: [{ inicio: '13:00', fim: '13:50' }] }]), false, 'overlap between shifts');
  for (const inicio of ['7:00', '24:00', '07:60', '07:00:00', '']) assert.equal(aceita([{ id: 'manha', aulas: [{ inicio, fim: '23:59' }] }]), false, inicio);
  assert.equal(aceita([{ id: 'manha', aulas: Array.from({ length: 13 }, (_, i) => ({ inicio: `${String(i + 1).padStart(2, '0')}:00`, fim: `${String(i + 1).padStart(2, '0')}:50` })) }]), false, '13 lessons');
});

test('stock count: whole units, each model once', () => {
  const item = { equipamentoId: 1, esperado: 3, contado: 2 };
  const aceitaItens = (itens: unknown) => conferenciaSchema.safeParse({ itens }).success;
  assert.equal(conferenciaSchema.parse({ itens: [item] }).itens[0].corrigir, false);
  assert.ok(aceitaItens([{ ...item, contado: 0 }]));
  assert.equal(aceitaItens([]), false);
  assert.equal(aceitaItens([item, item]), false);
  assert.equal(aceitaItens([{ ...item, contado: -1 }]), false);
  assert.equal(aceitaItens([{ ...item, contado: 1.5 }]), false);
  assert.equal(aceitaItens([{ ...item, contado: '2' }]), false);
});
