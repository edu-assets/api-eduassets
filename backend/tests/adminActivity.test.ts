import assert from 'node:assert/strict';
import test from 'node:test';
import { INATIVIDADE_ADMIN_MS, INATIVIDADE_PROFESSOR_MS, limiteInatividade, registrarAtividade, sessaoInativa } from '../src/lib/adminActivity.js';

test('admin inactivity expires at 30 minutes and does not revive without cache state', () => {
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  try {
    const jti = 'test-jti-' + now;
    const issuedAt = Math.floor(now / 1000);
    assert.equal(sessaoInativa(jti, issuedAt, INATIVIDADE_ADMIN_MS), false);
    registrarAtividade(jti);
    now += 30 * 60 * 1000 - 1;
    assert.equal(sessaoInativa(jti, issuedAt, INATIVIDADE_ADMIN_MS), false);
    now += 1;
    assert.equal(sessaoInativa(jti, issuedAt, INATIVIDADE_ADMIN_MS), true);
    // Rechecking the same JTI remains expired; the failed check cannot erase state.
    assert.equal(sessaoInativa(jti, issuedAt, INATIVIDADE_ADMIN_MS), true);
    // With process-local state lost, an old token fails closed using iat.
    assert.equal(sessaoInativa('lost-cache-jti', issuedAt, INATIVIDADE_ADMIN_MS), true);
  } finally {
    Date.now = originalNow;
  }
});

test('admin session without iat or cache state fails closed', () => {
  assert.equal(sessaoInativa('missing-iat-' + Math.random(), undefined, INATIVIDADE_ADMIN_MS), true);
});

test('each account type has its own idle limit; operators have none', () => {
  assert.equal(limiteInatividade({ nivelAcesso: 'ADMINISTRADOR', responsavelId: null }), INATIVIDADE_ADMIN_MS);
  assert.equal(limiteInatividade({ nivelAcesso: 'ADMINISTRADOR', responsavelId: 3 }), INATIVIDADE_ADMIN_MS);
  assert.equal(limiteInatividade({ nivelAcesso: 'EDITOR', responsavelId: 3 }), INATIVIDADE_PROFESSOR_MS);
  assert.equal(limiteInatividade({ nivelAcesso: 'EDITOR', responsavelId: null }), null);
});
