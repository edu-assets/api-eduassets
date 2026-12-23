import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import bcrypt from 'bcrypt';
import { after, before, test } from 'node:test';
import { app } from '../src/app.js';
import { descartarLeituras } from '../src/lib/leituras.js';
import { prisma } from '../src/lib/prisma.js';

/** The lists served from memory (lib/leituras.ts), over HTTP against a real database: cost, freshness and visibility. */
const marker = `mem-${Date.now()}-${process.pid}`;
const senha = 'Synthetic-Leituras-Password-01';
const origin = process.env.CORS_ORIGIN?.split(',')[0].trim() || 'http://127.0.0.1';
/** What the app asks for when an administrator opens it, and again after a loan changes. */
const ABERTURA = ['/equipamentos', '/emprestimos?status=ATIVO', '/emprestimos?paginado=1&limit=50', '/ocorrencias', '/responsaveis'];

let server: Server;
let baseUrl: string;
let admin = '';
let professor = '';
let categoriaId: number;
let equipamentoId: number;
let responsavelId: number;
let professorResponsavelId: number;
let consultas = 0;

async function api(method: string, path: string, corpo?: unknown, cookie?: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) },
    ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json() as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    cookie: response.headers.get('set-cookie')?.split(';', 1)[0] ?? '',
  };
}

async function criarConta(papel: string, dados: { nivelAcesso: 'ADMINISTRADOR' | 'EDITOR'; responsavelId?: number }) {
  const login = `${papel}-${marker}@example.invalid`;
  await prisma.usuario.create({ data: { nome: `Synthetic ${papel}`, login, passwordHash: await bcrypt.hash(senha, 4), ...dados } });
  const sessao = await api('POST', '/auth/login', { login, password: senha });
  assert.equal(sessao.status, 200);
  return sessao.cookie;
}

const emprestar = (solicitanteNome: string, quantidade = 1) =>
  api('POST', '/emprestimos', { solicitanteNome, responsavelId, itens: [{ equipamentoId, quantidade }] }, admin);

/** Queries sent while `fazer` runs. Events arrive just after the answer, so they are given a moment. */
async function contar(fazer: () => Promise<unknown>): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  consultas = 0;
  await fazer();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return consultas;
}

const abrirApp = (cookie = admin) => Promise.all(ABERTURA.map(async (rota) => {
  const resposta = await api('GET', rota, undefined, cookie);
  assert.equal(resposta.status, 200, rota);
  return resposta.body;
}));

before(async () => {
  (prisma as unknown as { $on(evento: 'query', ouvinte: () => void): void }).$on('query', () => { consultas += 1; });
  categoriaId = (await prisma.categoria.create({ data: { nome: `Categoria ${marker}` } })).id;
  responsavelId = (await prisma.responsavel.create({ data: { nome: `Responsável ${marker}`, cargo: 'Coordenação' } })).id;
  professorResponsavelId = (await prisma.responsavel.create({ data: { nome: `Professor ${marker}`, cargo: 'Professor' } })).id;
  equipamentoId = (await prisma.equipamento.create({ data: { categoriaId, modelo: `Modelo ${marker}`, quantidadeTotal: 30, quantidadeDisponivel: 30 } })).id;
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  admin = await criarConta('admin', { nivelAcesso: 'ADMINISTRADOR' });
  professor = await criarConta('professor', { nivelAcesso: 'EDITOR', responsavelId: professorResponsavelId });
  assert.equal((await emprestar(`Primeiro ${marker}`)).status, 201);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  const emprestimos = await prisma.itemEmprestimo.findMany({ where: { equipamentoId }, select: { emprestimoId: true } });
  await prisma.itemEmprestimo.deleteMany({ where: { equipamentoId } });
  await prisma.emprestimo.deleteMany({ where: { id: { in: emprestimos.map((i) => i.emprestimoId) } } });
  await prisma.equipamento.deleteMany({ where: { id: equipamentoId } });
  const usuarios = (await prisma.usuario.findMany({ where: { login: { endsWith: `${marker}@example.invalid` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: usuarios } } });
  await prisma.usuario.deleteMany({ where: { id: { in: usuarios } } });
  await prisma.responsavel.deleteMany({ where: { id: { in: [responsavelId, professorResponsavelId] } } });
  await prisma.categoria.deleteMany({ where: { id: categoriaId } });
  await prisma.$disconnect();
});

test('opening the app costs no query once the lists are in memory, however many tabs open', async (t) => {
  descartarLeituras();
  const fria = await contar(abrirApp);
  const quente = await contar(() => Promise.all(Array.from({ length: 10 }, () => abrirApp())));
  t.diagnostic(`queries: first opening ${fria}, ten more tabs ${quente}`);
  assert.ok(fria > 0);
  assert.equal(quente, 0);
});

test('after a loan, ten tabs reloading at once share one read', async (t) => {
  await abrirApp();
  const gravar = await contar(async () => { assert.equal((await emprestar(`Segundo ${marker}`)).status, 201); });
  const uma = await contar(abrirApp);
  assert.equal((await emprestar(`Terceiro ${marker}`)).status, 201);
  const dez = await contar(() => Promise.all(Array.from({ length: 10 }, () => abrirApp())));
  t.diagnostic(`queries: saving a loan ${gravar}, one tab reloading ${uma}, ten tabs reloading ${dez}`);
  // Not an exact match: other test files change the same database meanwhile.
  assert.ok(dez < uma * 2, `${dez} queries for ten tabs, ${uma} for one`);
});

test('whoever saved reads the new data at once, on every list', async () => {
  for (let i = 0; i < 5; i += 1) {
    const antes = (await abrirApp())[0].find((e: { id: number }) => e.id === equipamentoId).quantidadeDisponivel;
    const criado = await emprestar(`Rodada ${i} ${marker}`);
    assert.equal(criado.status, 201);
    const [equipamentos, ativos, pagina] = await abrirApp();
    assert.equal(equipamentos.find((e: { id: number }) => e.id === equipamentoId).quantidadeDisponivel, antes - 1);
    assert.ok(ativos.some((e: { id: number }) => e.id === criado.body.id));
    assert.ok(pagina.items.some((e: { id: number }) => e.id === criado.body.id));
    assert.equal((await api('PATCH', `/emprestimos/${criado.body.id}/devolver`, {}, admin)).status, 200);
    const [depois, ativosDepois] = await abrirApp();
    assert.equal(depois.find((e: { id: number }) => e.id === equipamentoId).quantidadeDisponivel, antes);
    assert.ok(!ativosDepois.some((e: { id: number }) => e.id === criado.body.id));
  }
});

test('lists in memory still hide names from teachers and guests', async () => {
  descartarLeituras();
  const completo = JSON.stringify(await abrirApp(admin)); // fills the memory with the full rows
  assert.ok(completo.includes(`Primeiro ${marker}`));
  for (const rota of ABERTURA.slice(0, 4)) {
    const doProfessor = JSON.stringify((await api('GET', rota, undefined, professor)).body);
    assert.ok(!doProfessor.includes(`Primeiro ${marker}`), `teacher ${rota}`);
    const doVisitante = JSON.stringify((await api('GET', rota)).body);
    assert.ok(!doVisitante.includes(`Primeiro ${marker}`), `guest ${rota}`);
    assert.ok(!doVisitante.includes('Synthetic admin'), `guest authorship ${rota}`);
  }
  assert.equal((await api('GET', '/responsaveis')).status, 401);
  // And the administrator still gets the full rows afterwards.
  assert.equal(JSON.stringify(await abrirApp(admin)), completo);
});

test('renaming the account changes the authorship shown in the lists', async () => {
  await abrirApp();
  const eu = await prisma.usuario.findFirstOrThrow({ where: { login: `admin-${marker}@example.invalid` } });
  const novo = `Renomeado ${marker}`;
  assert.equal((await api('PATCH', `/usuarios/${eu.id}`, { nome: novo }, admin)).status, 200);
  assert.ok(JSON.stringify((await abrirApp())[1]).includes(novo));
});

test('browsers keep the CORS permission instead of asking before every request', async () => {
  const resposta = await fetch(`${baseUrl}/emprestimos?status=ATIVO`, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-eduassets-atividade' },
  });
  assert.equal(resposta.status, 204);
  assert.ok(Number(resposta.headers.get('access-control-max-age')) >= 7_200);
});
