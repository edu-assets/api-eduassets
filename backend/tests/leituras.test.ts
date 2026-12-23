process.env.DATABASE_URL = "postgresql://ninguem:ninguem@127.0.0.1:9/nada"; // nothing listens there
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { criarLeituras, descartarLeituras, lerDaMemoria } from '../src/lib/leituras.js';
import { registrarMudancas } from '../src/lib/changeFeed.js';

const adiado = <T>() => {
  let resolver!: (valor: T) => void;
  const promessa = new Promise<T>((r) => { resolver = r; });
  return { promessa, resolver };
};

describe('lists kept in memory', () => {
  it('reads once for simultaneous and later requests, and again after a drop', async () => {
    const { ler, descartar } = criarLeituras();
    let leituras = 0;
    const carregar = async () => { leituras += 1; return leituras; };
    assert.deepEqual(await Promise.all([ler('a', carregar), ler('a', carregar)]), [1, 1]);
    assert.equal(await ler('a', carregar), 1);
    descartar();
    assert.equal(await ler('a', carregar), 2);
  });

  it('never keeps nor shares a read that started before a change', async () => {
    const { ler, descartar } = criarLeituras();
    const antiga = adiado<string>();
    const primeira = ler('a', () => antiga.promessa);
    descartar(); // the change commits while the old read is still running
    assert.equal(await ler('a', async () => 'nova'), 'nova');
    antiga.resolver('antiga');
    assert.equal(await primeira, 'antiga');
    assert.equal(await ler('a', async () => 'outra'), 'nova');
  });

  it('does not keep a failure', async () => {
    const { ler } = criarLeituras();
    await assert.rejects(ler('a', async () => { throw new Error('sem banco'); }), /sem banco/);
    assert.equal(await ler('a', async () => 'ok'), 'ok');
  });

  it('an old failure does not remove the newer read', async () => {
    const { ler, descartar } = criarLeituras();
    let falhar!: (erro: Error) => void;
    const primeira = ler('a', () => new Promise<string>((_, rejeitar) => { falhar = rejeitar; }));
    descartar();
    await ler('a', async () => 'nova');
    falhar(new Error('sem banco'));
    await assert.rejects(primeira);
    assert.equal(await ler('a', async () => 'outra'), 'nova');
  });

  it('expires and stays bounded', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const { ler, tamanho } = criarLeituras(1000, 3);
    for (const chave of ['a', 'b', 'c', 'd']) await ler(chave, async () => 1);
    assert.equal(tamanho(), 3);
    assert.equal(await ler('d', async () => 2), 1);
    t.mock.timers.tick(1000);
    assert.equal(await ler('d', async () => 2), 2);
  });

  it('a published change drops the lists, whatever the entity', async () => {
    descartarLeituras();
    await lerDaMemoria('teste', async () => 'antes');
    registrarMudancas(['Usuario']); // an account name appears in the authorship of every list
    assert.equal(await lerDaMemoria('teste', async () => 'depois'), 'depois');
    descartarLeituras();
  });
});

describe('transactions', () => {
  it('drop the lists even when they fail, whichever service starts them', async () => {
    const { prisma } = await import('../src/lib/prisma.js');
    descartarLeituras();
    await lerDaMemoria('teste', async () => 'antes');
    // No database here: the transaction cannot even start.
    await assert.rejects(prisma.$transaction(async () => undefined, { maxWait: 50 }));
    assert.equal(await lerDaMemoria('teste', async () => 'depois'), 'depois');
    descartarLeituras();
    await prisma.$disconnect();
  });
});
