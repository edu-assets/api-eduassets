import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import bcrypt from 'bcrypt';
import { after, before, test } from 'node:test';
import { app } from '../src/app.js';
import { authRouter } from '../src/routes/auth.js';
import { routes } from '../src/routes/index.js';
import { prisma } from '../src/lib/prisma.js';
import { setMailSenderForTests, type MailMessage } from '../src/lib/mailer.js';
import { GRADE_PADRAO, fimDoDiaEscolar } from '../src/config/gradeHoraria.js';
import { LIMITES_PROFESSOR } from '../src/config/limitesProfessor.js';
import { esquecerGradeForTests } from '../src/services/gradeHoraria.service.js';
import { anonimizarEmprestimosAntigos } from '../src/services/retencao.service.js';

/** Rules added in 2.0.0, over HTTP against a real database. */
const marker = `r2-${Date.now()}-${process.pid}`;
const senha = 'Synthetic-Release2-Password-01';
const origin = process.env.CORS_ORIGIN?.split(',')[0].trim() || 'http://127.0.0.1';
const MIN = 60_000;
const H = 60 * MIN;
const DIA = 24 * H;
const daqui = (ms: number) => new Date(Date.now() + ms).toISOString();

let server: Server;
let baseUrl: string;
let admin = '';
let editor = '';
let professor = '';
let categoriaId: number;
let responsavelId: number;
let professorResponsavelId: number;
let emails: MailMessage[] = [];

async function api(method: string, path: string, corpo?: unknown, cookie?: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'accept-language': 'pt-BR', origin, ...(cookie ? { cookie } : {}) },
    ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json() as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    cookie: response.headers.get('set-cookie')?.split(';', 1)[0] ?? '',
  };
}

async function entrar(login: string, password = senha) {
  return api('POST', '/auth/login', { login, password });
}

async function criarConta(papel: string, dados: { nivelAcesso: 'ADMINISTRADOR' | 'EDITOR'; responsavelId?: number }) {
  const login = `${papel}-${marker}@example.invalid`;
  await prisma.usuario.create({ data: { nome: `Synthetic ${papel}`, login, passwordHash: await bcrypt.hash(senha, 4), ...dados } });
  const sessao = await entrar(login);
  assert.equal(sessao.status, 200);
  return sessao.cookie;
}

let modelos = 0;
async function novoEquipamento(total: number) {
  modelos += 1;
  return prisma.equipamento.create({ data: { categoriaId, modelo: `Modelo ${modelos} ${marker}`, quantidadeTotal: total, quantidadeDisponivel: total } });
}
const estoque = (id: number) => prisma.equipamento.findUniqueOrThrow({
  where: { id }, select: { quantidadeTotal: true, quantidadeDisponivel: true, quantidadeQuebrada: true } });

async function emprestar(equipamentoId: number, quantidade: number, extra: Record<string, unknown> = {}, cookie = admin) {
  return api('POST', '/emprestimos', { solicitanteNome: 'Aluno Sintético', responsavelId, itens: [{ equipamentoId, quantidade }], ...extra }, cookie);
}
/** Mail is sent after the response in some flows. */
async function esperarEmail(filtro: (m: MailMessage) => boolean): Promise<MailMessage> {
  for (let i = 0; i < 100; i += 1) {
    const achado = emails.find(filtro);
    if (achado) return achado;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('email not sent');
}
const tokenDoEmail = (m: MailMessage) => /#redefinir-senha=([\w-]+)/.exec(m.text)![1];

before(async () => {
  categoriaId = (await prisma.categoria.create({ data: { nome: `Categoria ${marker}` } })).id;
  responsavelId = (await prisma.responsavel.create({ data: { nome: `Responsável ${marker}`, cargo: 'Coordenação' } })).id;
  professorResponsavelId = (await prisma.responsavel.create({ data: { nome: `Professor ${marker}`, cargo: 'Professor' } })).id;
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  setMailSenderForTests(async (message) => { emails.push(message); });
  admin = await criarConta('admin', { nivelAcesso: 'ADMINISTRADOR' });
  editor = await criarConta('editor', { nivelAcesso: 'EDITOR' });
  professor = await criarConta('professor', { nivelAcesso: 'EDITOR', responsavelId: professorResponsavelId });
});

after(async () => {
  setMailSenderForTests(null);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  const doTeste = { endsWith: marker };
  const equipamentos = { equipamento: { modelo: doTeste } };
  await prisma.ocorrencia.deleteMany({ where: equipamentos });
  const emprestimos = await prisma.itemEmprestimo.findMany({ where: equipamentos, select: { emprestimoId: true } });
  await prisma.itemEmprestimo.deleteMany({ where: equipamentos });
  await prisma.emprestimo.deleteMany({ where: { id: { in: emprestimos.map((i) => i.emprestimoId) } } });
  await prisma.conferencia.deleteMany({ where: { itens: { some: equipamentos } } });
  await prisma.equipamento.deleteMany({ where: { modelo: doTeste } });
  const usuarios = (await prisma.usuario.findMany({ where: { login: { endsWith: `${marker}@example.invalid` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: usuarios } } });
  await prisma.usuario.deleteMany({ where: { id: { in: usuarios } } });
  await prisma.responsavel.deleteMany({ where: { nome: doTeste } });
  await prisma.categoria.deleteMany({ where: { id: categoriaId } });
  await prisma.$disconnect();
});

test('a session sent as Bearer is refused; login needs a trusted Origin', async () => {
  const jwt = admin.split('=')[1];
  assert.equal((await fetch(`${baseUrl}/auth/me`, { headers: { authorization: `Bearer ${jwt}` } })).status, 401);
  const semOrigem = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'x@example.invalid', password: 'x' }) });
  assert.equal(semOrigem.status, 403);
});

test('invitation: no password works until the person chooses one, the link is single use', async () => {
  const login = `convidada-${marker}@example.invalid`;
  const criada = await api('POST', '/usuarios', { nome: 'Convidada', login, nivelAcesso: 'EDITOR' }, admin);
  assert.equal(criada.status, 201);
  assert.equal(criada.body.convitePendente, true);
  assert.equal(criada.body.conviteEnviado, true);
  assert.equal('passwordHash' in criada.body, false);
  assert.equal((await entrar(login, 'convite-pendente')).status, 401);

  const primeiro = tokenDoEmail(await esperarEmail((m) => m.to === login));
  emails = [];
  assert.deepEqual((await api('POST', `/usuarios/${criada.body.id}/convite`, {}, admin)).body, { conviteEnviado: true });
  const segundo = tokenDoEmail(await esperarEmail((m) => m.to === login));
  assert.equal((await api('POST', '/auth/senha/redefinir', { token: primeiro, senha })).status, 400, 'a new invitation cancels the old link');

  emails = [];
  assert.equal((await api('POST', '/auth/senha/redefinir', { token: segundo, senha })).status, 204);
  assert.equal((await entrar(login)).status, 200);
  assert.equal(emails.length, 0, 'the first password is not announced as a change');
  assert.equal((await api('POST', `/usuarios/${criada.body.id}/convite`, {}, admin)).body.erro, 'backend.usuarios.convite_nao_pendente');
  const lista = await api('GET', '/usuarios', undefined, admin);
  assert.equal(lista.body.find((u: { id: number }) => u.id === criada.body.id).convitePendente, false);
});

test('correcting the address of an invited person cancels the link sent to the wrong one', async () => {
  const errado = `errado-${marker}@example.invalid`;
  const certo = `certo-${marker}@example.invalid`;
  emails = [];
  const criada = await api('POST', '/usuarios', { nome: 'Endereço', login: errado, nivelAcesso: 'EDITOR' }, admin);
  const antigo = tokenDoEmail(await esperarEmail((m) => m.to === errado));
  const corrigida = await api('PATCH', `/usuarios/${criada.body.id}`, { login: certo }, admin);
  assert.equal(corrigida.body.conviteEnviado, true);
  assert.equal((await api('POST', '/auth/senha/redefinir', { token: antigo, senha })).status, 400);
  const novo = tokenDoEmail(await esperarEmail((m) => m.to === certo));
  assert.equal((await api('POST', '/auth/senha/redefinir', { token: novo, senha })).status, 204);

  // From here on it is a normal account: password reset and login change are announced to its owner.
  emails = [];
  assert.equal((await api('POST', `/usuarios/${criada.body.id}/password-reset`, { senha: `${senha}-x` }, admin)).status, 204);
  assert.match((await esperarEmail((m) => m.to === certo)).subject, /redefinida/);
  emails = [];
  await api('PATCH', `/usuarios/${criada.body.id}`, { login: `terceiro-${marker}@example.invalid` }, admin);
  const aviso = await esperarEmail((m) => m.to === certo);
  assert.match(aviso.subject, /login foi alterado/);
  assert.doesNotMatch(aviso.text, /redefinir-senha=/);
});

test('an invitation dies with a deactivation, and a recovery request renews it for 7 days', async () => {
  const login = `reativada-${marker}@example.invalid`;
  emails = [];
  const { body: { id } } = await api('POST', '/usuarios', { nome: 'Reativada', login, nivelAcesso: 'EDITOR' }, admin);
  const antigo = tokenDoEmail(await esperarEmail((m) => m.to === login));
  for (const ativo of [false, true]) assert.equal((await api('PATCH', `/usuarios/${id}`, { ativo }, admin)).status, 200);
  assert.equal((await api('POST', '/auth/senha/redefinir', { token: antigo, senha })).status, 400);

  emails = [];
  await api('POST', '/auth/senha/recuperar', { login });
  const novo = tokenDoEmail(await esperarEmail((m) => m.to === login));
  const { expiresAt } = await prisma.passwordResetToken.findFirstOrThrow({ where: { usuarioId: id } });
  assert.ok(expiresAt.getTime() > Date.now() + 6 * DIA);
  assert.equal((await api('POST', '/auth/senha/redefinir', { token: novo, senha })).status, 204);
});

test('teacher list: creates, reuses the person already registered and reports refused rows', async () => {
  const existente = await prisma.responsavel.create({ data: { nome: `Bia Lima ${marker}`, cargo: 'Professora' } });
  const pessoas = [
    { nome: `Ana Souza ${marker}`, login: `ana-${marker}@example.invalid` },
    { nome: `  bia  lima ${marker}`, login: `bia-${marker}@example.invalid` },
    { nome: `Professor ${marker}`, login: `outro-${marker}@example.invalid` },
    { nome: `Caio ${marker}`, login: `ana-${marker}@example.invalid` },
  ];
  const { status, body } = await api('POST', '/usuarios/lote', { pessoas }, admin);
  assert.equal(status, 200);
  assert.deepEqual(body.resultado.map((r: { erro: string | null }) => r.erro),
    [null, null, 'backend.usuarios.responsavel_com_conta', 'backend.geral.registro_duplicado']);
  assert.deepEqual(body.resultado.map((r: { conviteEnviado: boolean }) => r.conviteEnviado), [true, true, false, false]);
  const bia = await prisma.usuario.findUniqueOrThrow({ where: { id: body.resultado[1].usuarioId } });
  assert.equal(bia.responsavelId, existente.id);
  assert.equal(await prisma.responsavel.count({ where: { nome: `Caio ${marker}` } }), 0, 'a refused row leaves nothing behind');
  const repetida = await api('POST', '/usuarios/lote', { pessoas: pessoas.slice(0, 2) }, admin);
  assert.ok(repetida.body.resultado.every((r: { erro: string | null }) => r.erro !== null));
  assert.equal((await api('POST', '/usuarios/lote', { pessoas }, editor)).status, 403);
});

test('responsible people: no duplicates, no deactivation with pending loans, linked account reported', async () => {
  const duplicado = await api('POST', '/responsaveis', { nome: `RESPONSÁVEL  ${marker}`, cargo: 'X' }, admin);
  assert.equal(duplicado.body.erro, 'backend.responsaveis.nome_duplicado');
  const eq = await novoEquipamento(3);
  const emprestimo = await emprestar(eq.id, 1, { responsavelId: professorResponsavelId });
  const recusado = await api('PATCH', `/responsaveis/${professorResponsavelId}`, { ativo: false }, admin);
  assert.equal(recusado.body.erro, 'backend.responsaveis.desativar_em_uso');
  await api('PATCH', `/emprestimos/${emprestimo.body.id}/devolver`, {}, admin);
  const desativado = await api('PATCH', `/responsaveis/${professorResponsavelId}`, { ativo: false }, admin);
  assert.equal(desativado.status, 200);
  assert.equal(desativado.body.usuario.ativo, true);
  await api('PATCH', `/responsaveis/${professorResponsavelId}`, { ativo: true }, admin);
});

test('return with a problem opens a linked occurrence; write-off is admin only and lowers the total', async () => {
  const eq = await novoEquipamento(10);
  const emprestimo = await emprestar(eq.id, 4);
  const semExcesso = await api('PATCH', `/emprestimos/${emprestimo.body.id}/devolver`, {
    itens: [{ equipamentoId: eq.id, quantidade: 1 }],
    problemas: [1, 2].map((n) => ({ equipamentoId: eq.id, tipo: 'QUEBRADO', numero: `${n}`, problema: 'Tela', descricao: 'Trincada' })),
  }, admin);
  assert.equal(semExcesso.body.erro, 'backend.emprestimos.problema_excede_devolvido');
  assert.equal((await estoque(eq.id)).quantidadeDisponivel, 6, 'a refused return changes nothing');

  const devolvido = await api('PATCH', `/emprestimos/${emprestimo.body.id}/devolver`, {
    problemas: [{ equipamentoId: eq.id, tipo: 'QUEBRADO', numero: '07', problema: 'Tela', descricao: 'Trincada' }],
  }, admin);
  assert.equal(devolvido.status, 200);
  assert.deepEqual(await estoque(eq.id), { quantidadeTotal: 10, quantidadeDisponivel: 9, quantidadeQuebrada: 1 });
  const [ocorrencia] = devolvido.body.ocorrencias;
  const lista = await api('GET', '/ocorrencias', undefined, admin);
  assert.equal(lista.body.find((o: { id: number }) => o.id === ocorrencia.id).emprestimo.id, emprestimo.body.id);
  assert.equal((await api('PATCH', `/emprestimos/${emprestimo.body.id}/reabrir`, {}, admin)).body.erro, 'backend.emprestimos.reabrir_com_ocorrencia');

  const mesma = await api('POST', '/ocorrencias', { equipamentoId: eq.id, tipo: 'MANUTENCAO', problema: 'p', descricao: 'd', numeros: ['7'] }, admin);
  assert.equal(mesma.body.erro, 'backend.ocorrencias.numero_ja_aberto');
  assert.equal((await api('PATCH', `/ocorrencias/${ocorrencia.id}/resolver`, { medidasTomadas: 'x', desfecho: 'BAIXA' }, editor)).body.erro, 'backend.ocorrencias.baixa_somente_admin');
  assert.equal((await api('PATCH', `/ocorrencias/${ocorrencia.id}/resolver`, { medidasTomadas: 'Descartado', desfecho: 'BAIXA' }, admin)).status, 200);
  assert.deepEqual(await estoque(eq.id), { quantidadeTotal: 9, quantidadeDisponivel: 9, quantidadeQuebrada: 0 });
});

test('changing the type of an occurrence moves the unit on and off the shelf', async () => {
  const eq = await novoEquipamento(5);
  const { body: [ocorrencia] } = await api('POST', '/ocorrencias', { equipamentoId: eq.id, tipo: 'OBSERVACAO', problema: 'p', descricao: 'd', numeros: ['1'] }, admin);
  for (const [tipo, disponivel, quebrada] of [['QUEBRADO', 4, 1], ['MANUTENCAO', 4, 0], ['OBSERVACAO', 5, 0]] as const) {
    assert.equal((await api('PATCH', `/ocorrencias/${ocorrencia.id}`, { tipo }, admin)).status, 200, tipo);
    assert.deepEqual(await estoque(eq.id), { quantidadeTotal: 5, quantidadeDisponivel: disponivel, quantidadeQuebrada: quebrada }, tipo);
  }
});

test('a teacher can report something worse, never put the unit back on the shelf', async () => {
  const eq = await novoEquipamento(5);
  const { body: [ocorrencia] } = await api('POST', '/ocorrencias', { equipamentoId: eq.id, tipo: 'OBSERVACAO', problema: 'p', descricao: 'd', numeros: ['1'] }, professor);
  const editar = (corpo: object) => api('PATCH', `/ocorrencias/${ocorrencia.id}`, corpo, professor);
  assert.equal((await editar({ tipo: 'QUEBRADO' })).status, 200);
  assert.equal((await editar({ tipo: 'OBSERVACAO' })).body.erro, 'backend.ocorrencias.somente_equipe');
  assert.equal((await editar({ medidasTomadas: 'consertei' })).status, 403);
  assert.equal((await editar({ tipo: 'MANUTENCAO', descricao: 'e' })).status, 200);
  assert.deepEqual(await estoque(eq.id), { quantidadeTotal: 5, quantidadeDisponivel: 4, quantidadeQuebrada: 0 });
  assert.equal((await api('PATCH', `/ocorrencias/${ocorrencia.id}/resolver`, { medidasTomadas: 'ok' }, editor)).status, 200);
  assert.equal((await editar({ descricao: 'f' })).status, 403, 'resolved records are left to the staff');
});

test('loan corrections: who and pickup time; retroactive and reduction limits per role', async () => {
  const eq = await novoEquipamento(10);
  const emprestimo = await emprestar(eq.id, 3);
  const corrigido = await api('PATCH', `/emprestimos/${emprestimo.body.id}/dados`, { solicitanteNome: 'Outro Nome' }, admin);
  assert.equal(corrigido.status, 200);
  assert.equal(corrigido.body.solicitanteNome, 'Outro Nome');
  const auditoria = await prisma.auditLog.findFirstOrThrow({ where: { entity: 'Emprestimo', entityId: String(emprestimo.body.id) }, orderBy: { id: 'desc' } });
  assert.doesNotMatch(JSON.stringify(auditoria.detalhes), /Outro Nome|Aluno Sintético/, 'the audit never copies names');

  assert.equal((await emprestar(eq.id, 1, { dataRetirada: daqui(-8 * DIA) }, editor)).body.erro, 'backend.emprestimos.data_retirada_muito_antiga');
  assert.equal((await emprestar(eq.id, 1, { dataRetirada: daqui(-6 * DIA) }, editor)).status, 201);
  assert.equal((await emprestar(eq.id, 1, { dataRetirada: daqui(-60 * DIA) }, admin)).status, 201);

  await prisma.emprestimo.update({ where: { id: emprestimo.body.id }, data: { createdAt: new Date(Date.now() - 2 * DIA), dataRetirada: new Date(Date.now() - 2 * DIA) } });
  const reduzir = { itens: [{ equipamentoId: eq.id, quantidade: 1 }] };
  assert.equal((await api('PATCH', `/emprestimos/${emprestimo.body.id}`, reduzir, editor)).body.erro, 'backend.emprestimos.reducao_fora_do_prazo');
  assert.equal((await api('PATCH', `/emprestimos/${emprestimo.body.id}`, reduzir, admin)).status, 200);
});

test('schedule edit checks availability against the other reservations', async () => {
  const eq = await novoEquipamento(10);
  const reservar = (inicio: number, quantidade: number) => emprestar(eq.id, quantidade, { dataRetirada: daqui(inicio), dataPrevistaDevolucao: daqui(inicio + H) });
  const primeira = await reservar(2 * H, 8);
  const segunda = await reservar(5 * H, 8);
  assert.equal(segunda.status, 201);
  const mover = (inicio: number, quantidade: number) => api('PATCH', `/emprestimos/${segunda.body.id}/agendamento`, {
    dataRetirada: daqui(inicio), dataPrevistaDevolucao: daqui(inicio + H), itens: [{ equipamentoId: eq.id, quantidade }] }, admin);
  const choque = await mover(2.5 * H, 8);
  assert.equal(choque.status, 400);
  assert.equal(choque.body.itens[0].equipamentoId, eq.id, 'refused for lack of units, not for the payload');
  assert.equal((await mover(2.5 * H, 2)).status, 200, 'two units fit beside the other reservation');
  const movida = await mover(7 * H, 8);
  assert.equal(movida.status, 200);
  assert.equal((await estoque(eq.id)).quantidadeDisponivel, 10, 'a schedule never moves the shelf');
  assert.equal(primeira.status, 201);
});

/** Every route outside /auth and who gets past the permission checks. V visitor, P teacher, O operator, A administrator. */
const PERMISSOES = `
  GET /categorias VPOA | POST /categorias A | PATCH /categorias/:id A
  GET /equipamentos VPOA | POST /equipamentos A | PATCH /equipamentos/:id A
  GET /responsaveis POA | POST /responsaveis A | PATCH /responsaveis/:id A
  GET /usuarios A | POST /usuarios A | POST /usuarios/lote A | PATCH /usuarios/:id A | POST /usuarios/:id/convite A
  POST /usuarios/:id/password-reset A | POST /usuarios/:id/rfid-token A | DELETE /usuarios/:id/rfid-token A
  GET /emprestimos VPOA | POST /emprestimos POA | PATCH /emprestimos/:id POA | DELETE /emprestimos/:id POA
  PATCH /emprestimos/:id/dados POA | PATCH /emprestimos/:id/agendamento POA | PATCH /emprestimos/:id/prazo POA
  PATCH /emprestimos/:id/confirmar-retirada POA | PATCH /emprestimos/:id/resolver-expirado A
  PATCH /emprestimos/:id/devolver POA | PATCH /emprestimos/:id/reabrir POA
  GET /ocorrencias VPOA | POST /ocorrencias POA | PATCH /ocorrencias/:id POA | PATCH /ocorrencias/:id/resolver OA | DELETE /ocorrencias/:id A
  GET /notificacoes/push/config PA | PUT /notificacoes/push/inscricao PA | DELETE /notificacoes/push/inscricao PA | POST /notificacoes/push/teste PA
  GET /grade-horaria A | PUT /grade-horaria A | GET /conferencias OA | POST /conferencias OA | GET /auditoria A | GET /relatorios/uso OA
`.split(/[|\n]/).map((linha) => linha.trim()).filter(Boolean).map((linha) => linha.split(' '));

test('permissions: every route against visitor, teacher, operator and administrator', async () => {
  type Camada = { route?: { methods: Record<string, boolean> }; handle?: { stack?: Camada[] } };
  const contar = (pilha: Camada[]): number => pilha.reduce((n, c) => n + (c.route ? Object.keys(c.route.methods).length : contar(c.handle?.stack ?? [])), 0);
  assert.equal(PERMISSOES.length, contar(routes.stack as Camada[]) - contar(authRouter.stack as Camada[]), 'a route is missing from the table');

  // No record has this id and the body is empty: whoever is allowed gets 400/404 (or the list), and nothing changes.
  const papeis = { V: '', P: professor, O: editor, A: admin };
  for (const [metodo, rota, permitidos] of PERMISSOES) {
    for (const [papel, cookie] of Object.entries(papeis)) {
      const { status } = await api(metodo, rota.replace(':id', '2147483000'), metodo === 'GET' ? undefined : {}, cookie);
      const passou = status !== 401 && status !== 403;
      assert.equal(passou, permitidos.includes(papel), `${papel} ${metodo} ${rota}: ${status}`);
      assert.ok(status < 500 || rota.includes('/push/') || rota.includes('rfid') || rota === '/usuarios/lote', `${papel} ${metodo} ${rota}: ${status}`);
      if (!passou) assert.equal(status, papel === 'V' ? 401 : 403, `${papel} ${metodo} ${rota}`);
    }
  }
});

test('permissions: a teacher cannot touch a loan or an occurrence of someone else', async () => {
  const eq = await novoEquipamento(4);
  const { id } = (await emprestar(eq.id, 1)).body;
  const [ocorrencia] = (await api('POST', '/ocorrencias', { equipamentoId: eq.id, tipo: 'OBSERVACAO', problema: 'Tela', descricao: 'Sintético', numeros: ['1'] }, admin)).body;
  const alvos = [...PERMISSOES.filter(([, rota, quem]) => rota.startsWith('/emprestimos/:id') && quem.includes('P')).map(([metodo, rota]) => [metodo, rota.replace(':id', id)]),
    ['PATCH', `/ocorrencias/${ocorrencia.id}`]];
  assert.equal(alvos.length, 9);
  for (const [metodo, rota] of alvos) assert.equal((await api(metodo, rota, {}, professor)).status, 403, `${metodo} ${rota}`);
  assert.equal((await estoque(eq.id)).quantidadeDisponivel, 3);
});

test('a loan sent again after a lost answer is registered once', async () => {
  const eq = await novoEquipamento(5);
  const chaveEnvio = randomUUID();
  const [primeiro, junto] = await Promise.all([emprestar(eq.id, 2, { chaveEnvio }), emprestar(eq.id, 2, { chaveEnvio })]);
  const depois = await emprestar(eq.id, 2, { chaveEnvio });
  assert.deepEqual([primeiro.status, junto.status, depois.status], [201, 201, 201]);
  assert.deepEqual([junto.body.id, depois.body.id], [primeiro.body.id, primeiro.body.id]);
  assert.equal((await estoque(eq.id)).quantidadeDisponivel, 3);
  // Another account with the same key, or a refused attempt, is not answered from memory.
  assert.notEqual((await emprestar(eq.id, 1, { chaveEnvio }, editor)).body.id, primeiro.body.id);
  const recusada = randomUUID();
  assert.equal((await emprestar(eq.id, 5, { chaveEnvio: recusada })).status, 400);
  assert.equal((await emprestar(eq.id, 1, { chaveEnvio: recusada })).status, 201);
});

test('expired schedule: units that left after the reserved window still open a loan', async () => {
  const eq = await novoEquipamento(3);
  const inicio = new Date(Date.now() - 3 * H);
  const { id } = await prisma.emprestimo.create({ data: {
    solicitanteNome: 'Aluno Sintético', responsavelId, status: 'AGENDADO', dataRetirada: inicio, dataAgendada: inicio,
    dataPrevistaDevolucao: new Date(Date.now() - 2 * H), itens: { create: { equipamentoId: eq.id, quantidade: 2 } } } });
  const resolvido = await api('PATCH', `/emprestimos/${id}/resolver-expirado`,
    { resolucao: 'RETIRADO', nota: 'Levou depois do horário.', dataRetirada: daqui(-H) }, admin);
  assert.equal(resolvido.status, 200, JSON.stringify(resolvido.body));
  assert.deepEqual([resolvido.body.status, resolvido.body.dataPrevistaDevolucao], ['ABERTO', null]);
  assert.equal((await estoque(eq.id)).quantidadeDisponivel, 1);
});

test('teacher limits: units per model, same school day and number of reservations', async (t) => {
  const eq = await novoEquipamento(200);
  const capacidades = await api('GET', '/auth/session-capabilities');
  assert.deepEqual(capacidades.body.limitesProfessor, LIMITES_PROFESSOR);
  const amanha = fimDoDiaEscolar(Date.now(), GRADE_PADRAO) - 12 * H + DIA;
  const reservar = (inicio: number, duracao: number, quantidade = 1) => api('POST', '/emprestimos', {
    itens: [{ equipamentoId: eq.id, quantidade }], dataRetirada: new Date(inicio).toISOString(), dataPrevistaDevolucao: new Date(inicio + duracao).toISOString() }, professor);
  assert.equal((await reservar(amanha, H, LIMITES_PROFESSOR.unidadesPorModelo + 1)).body.erro, 'backend.emprestimos.limite_unidades');
  assert.equal((await reservar(amanha, DIA)).body.erro, 'backend.emprestimos.reserva_mesmo_dia');
  for (let i = 0; i < LIMITES_PROFESSOR.reservasFuturas; i += 1) assert.equal((await reservar(amanha + i * DIA, H)).status, 201, `reservation ${i + 1}`);
  assert.equal((await reservar(amanha + 6 * DIA, H)).body.erro, 'backend.emprestimos.limite_reservas');
  const agora = await api('POST', '/emprestimos', {
    itens: [{ equipamentoId: eq.id, quantidade: LIMITES_PROFESSOR.unidadesPorModelo + 1 }], dataPrevistaDevolucao: daqui(60_000) }, professor);
  assert.equal(agora.status, 400, 'the limit also holds for a loan taken right away');
  t.diagnostic('teacher limits verified');
});

test('stock count: records differences, corrects the total and refuses a stale count', async () => {
  const [a, b] = [await novoEquipamento(10), await novoEquipamento(5)];
  const emprestimo = await emprestar(a.id, 3);
  assert.equal(emprestimo.status, 201);
  const conferir = (itens: unknown[], cookie = admin) => api('POST', '/conferencias', { itens }, cookie);

  // Screen opened before the loan: the shelf has 7, not 10. Nothing is saved, not even for the model that matched.
  const velha = await conferir([{ equipamentoId: a.id, esperado: 10, contado: 9 }, { equipamentoId: b.id, esperado: 5, contado: 5 }]);
  assert.equal(velha.status, 409);
  assert.equal(velha.body.erro, 'backend.conferencias.estoque_mudou');
  assert.deepEqual(velha.body.itens, [{ equipamentoId: a.id, disponivel: 7 }]);
  assert.equal(await prisma.conferenciaItem.count({ where: { equipamentoId: { in: [a.id, b.id] } } }), 0);

  // An operator records the difference without touching the stock, and cannot correct it.
  const doOperador = await conferir([{ equipamentoId: a.id, esperado: 7, contado: 6 }], editor);
  assert.equal(doOperador.status, 201);
  assert.equal(doOperador.body.itens[0].totalDepois, null);
  assert.equal((await estoque(a.id)).quantidadeTotal, 10);
  assert.equal((await conferir([{ equipamentoId: a.id, esperado: 7, contado: 6, corrigir: true }], editor)).status, 403);

  // 6 on the shelf + 3 on loan.
  const corrigida = await conferir([{ equipamentoId: a.id, esperado: 7, contado: 6, corrigir: true }, { equipamentoId: b.id, esperado: 5, contado: 5 }]);
  assert.equal(corrigida.status, 201);
  assert.deepEqual(await estoque(a.id), { quantidadeTotal: 9, quantidadeDisponivel: 6, quantidadeQuebrada: 0 });
  assert.equal((await api('PATCH', `/emprestimos/${emprestimo.body.id}/devolver`, {}, admin)).status, 200);
  assert.deepEqual(await estoque(a.id), { quantidadeTotal: 9, quantidadeDisponivel: 9, quantidadeQuebrada: 0 });

  const lista = await api('GET', '/conferencias', undefined, editor);
  assert.equal(lista.status, 200);
  const salva = lista.body.itens.find((c: { id: number }) => c.id === corrigida.body.id);
  assert.deepEqual(salva.itens.find((i: { equipamentoId: number }) => i.equipamentoId === a.id),
    { equipamentoId: a.id, modelo: a.modelo, categoria: `Categoria ${marker}`, esperado: 7, contado: 6, totalAntes: 10, totalDepois: 9 });
  assert.equal(salva.criadoPor.nome, 'Synthetic admin');
  assert.equal((await api('GET', '/conferencias', undefined, professor)).status, 403);
  assert.equal((await api('POST', '/conferencias', { itens: [] }, professor)).status, 403);
  assert.equal((await api('GET', '/conferencias')).status, 401);
  assert.equal((await api('GET', '/conferencias?cursor=0', undefined, admin)).status, 400);
});

test('stock count: repairs a record that no longer adds up and never goes below what is reserved', async () => {
  const eq = await novoEquipamento(10);
  // Drift: 10 in total, 8 on the shelf, nothing anywhere else.
  await prisma.equipamento.update({ where: { id: eq.id }, data: { quantidadeDisponivel: 8 } });
  const corrigir = (esperado: number, contado: number) => api('POST', '/conferencias', { itens: [{ equipamentoId: eq.id, esperado, contado, corrigir: true }] }, admin);
  assert.equal((await corrigir(8, 8)).status, 201);
  assert.deepEqual(await estoque(eq.id), { quantidadeTotal: 8, quantidadeDisponivel: 8, quantidadeQuebrada: 0 });
  assert.equal((await emprestar(eq.id, 6, { dataRetirada: daqui(2 * H), dataPrevistaDevolucao: daqui(3 * H) })).status, 201);
  const abaixo = await corrigir(8, 5);
  assert.equal(abaixo.status, 409);
  assert.equal(abaixo.body.erro, 'backend.equipamentos.quantidade_reservada');
  assert.equal(abaixo.body.equipamentoId, eq.id);
  assert.equal((await corrigir(8, 6)).status, 201);
});

test('timetable: only an administrator edits it, and it takes effect right away', async () => {
  assert.equal((await api('GET', '/grade-horaria', undefined, editor)).status, 403);
  const original = await api('GET', '/grade-horaria', undefined, admin);
  assert.equal(original.status, 200);
  assert.deepEqual(original.body, { turnos: GRADE_PADRAO.turnos, padrao: GRADE_PADRAO.turnos, atualizadoEm: null, atualizadoPor: null });

  // A teacher's reservation two hours before the end of the night shift.
  const eq = await novoEquipamento(5);
  const doProfessor = { responsavelId: professorResponsavelId, status: 'AGENDADO' as const };
  await prisma.itemEmprestimo.deleteMany({ where: { emprestimo: doProfessor } });
  await prisma.emprestimo.deleteMany({ where: doProfessor });
  const noite = fimDoDiaEscolar(Date.now(), GRADE_PADRAO) + DIA;
  const reserva = () => api('POST', '/emprestimos', { itens: [{ equipamentoId: eq.id, quantidade: 1 }],
    dataRetirada: new Date(noite - 2 * H).toISOString(), dataPrevistaDevolucao: new Date(noite - H).toISOString() }, professor);
  assert.equal((await reserva()).status, 201);

  const semNoite = GRADE_PADRAO.turnos.filter((turno) => turno.id !== 'noite');
  const salvar = (corpo: unknown, cookie = admin) => api('PUT', '/grade-horaria', corpo, cookie);
  assert.equal((await salvar({ turnos: semNoite }, editor)).status, 403);
  assert.equal((await salvar({ turnos: [] })).status, 400);
  const aviso = await salvar({ turnos: semNoite });
  assert.equal(aviso.status, 409);
  assert.equal(aviso.body.erro, 'backend.grade.reservas_fora_da_grade');
  assert.ok(aviso.body.reservas >= 1, 'other test files may have reservations too');
  try {
    const salva = await salvar({ turnos: semNoite, confirmar: true });
    assert.equal(salva.status, 200);
    assert.deepEqual(salva.body.turnos, semNoite);
    assert.equal(salva.body.atualizadoPor.nome, 'Synthetic admin');
    assert.deepEqual((await api('GET', '/auth/session-capabilities')).body.gradeHoraria.turnos, semNoite);
    assert.equal(await prisma.emprestimo.count({ where: doProfessor }), 1, 'no reservation is cancelled');
    assert.equal((await reserva()).body.erro, 'backend.emprestimos.reserva_mesmo_dia');
    const auditoria = await api('GET', '/auditoria?entidade=GradeHoraria', undefined, admin);
    assert.equal(auditoria.body.itens[0].detalhes.depois.noite, null);
    // After a restart the saved one is read from the database.
    esquecerGradeForTests();
    assert.deepEqual((await api('GET', '/auth/session-capabilities')).body.gradeHoraria.turnos, semNoite);
  } finally {
    await prisma.gradeHoraria.deleteMany();
    esquecerGradeForTests();
  }
});

test('audit and usage report: content and access', async () => {
  const eq = await novoEquipamento(6);
  const emprestimo = await emprestar(eq.id, 2);
  await api('PATCH', `/emprestimos/${emprestimo.body.id}/devolver`, {}, admin);

  const auditoria = await api('GET', '/auditoria?entidade=Emprestimo&limit=2', undefined, admin);
  assert.equal(auditoria.status, 200);
  assert.equal(auditoria.body.itens.length, 2);
  assert.equal(auditoria.body.itens[0].acao, 'RETURN');
  assert.equal(auditoria.body.nomes.Equipamento[eq.id], eq.modelo);
  const seguinte = await api('GET', `/auditoria?entidade=Emprestimo&limit=2&cursor=${auditoria.body.proximoCursor}`, undefined, admin);
  assert.ok(seguinte.body.itens.every((i: { id: number }) => i.id < auditoria.body.proximoCursor));
  assert.equal((await api('GET', '/auditoria?limit=1000', undefined, admin)).status, 400);
  for (const cookie of [editor, professor]) assert.equal((await api('GET', '/auditoria', undefined, cookie)).status, 403);
  assert.equal((await api('GET', '/auditoria')).status, 401);

  const uso = (de: string, ate: string, cookie?: string) => api('GET', `/relatorios/uso?de=${encodeURIComponent(de)}&ate=${encodeURIComponent(ate)}`, undefined, cookie);
  const relatorio = await uso(daqui(-H), daqui(MIN), editor);
  assert.equal(relatorio.status, 200);
  assert.deepEqual(relatorio.body.porModelo.find((m: { equipamentoId: number }) => m.equipamentoId === eq.id),
    { equipamentoId: eq.id, modelo: eq.modelo, categoria: `Categoria ${marker}`, emprestimos: 1, unidades: 2, problemas: 0, baixas: 0 });
  assert.doesNotMatch(JSON.stringify(relatorio.body), /Aluno Sintético/);
  assert.equal((await uso(daqui(-400 * DIA), daqui(0), admin)).body.erro, 'backend.relatorios.periodo_invalido');
  assert.equal((await uso(daqui(-H), daqui(0), professor)).status, 403);
  assert.equal((await uso(daqui(-H), daqui(0))).status, 401);
});

test('name retention erases only closed loans older than the limit', async () => {
  const eq = await novoEquipamento(5);
  const responsavel = await prisma.responsavel.findUniqueOrThrow({ where: { id: responsavelId } });
  const criar = (solicitanteNome: string, status: 'DEVOLVIDO' | 'ABERTO', dias: number) => prisma.emprestimo.create({ data: {
    solicitanteNome, responsavelId, status, observacao: 'nota', dataRetirada: new Date(Date.now() - (dias + 1) * DIA),
    ...(status === 'DEVOLVIDO' ? { dataDevolucao: new Date(Date.now() - dias * DIA) } : {}), itens: { create: { equipamentoId: eq.id, quantidade: 1 } } } });
  const antigo = await criar('João Sintético', 'DEVOLVIDO', 400);
  const doResponsavel = await criar(responsavel.nome, 'DEVOLVIDO', 400);
  const recente = await criar('Maria Sintética', 'DEVOLVIDO', 100);
  const aberto = await criar('Pedro Sintético', 'ABERTO', 400);
  assert.equal(await anonimizarEmprestimosAntigos(0), 0);
  assert.ok(await anonimizarEmprestimosAntigos(12) >= 2);
  const ler = async (id: number) => { const e = await prisma.emprestimo.findUniqueOrThrow({ where: { id } }); return [e.solicitanteNome, e.observacao, e.anonimizadoEm !== null]; };
  assert.deepEqual(await ler(antigo.id), ['Aluno', null, true]);
  assert.deepEqual(await ler(doResponsavel.id), [responsavel.nome, null, true]);
  assert.deepEqual(await ler(recente.id), ['Maria Sintética', 'nota', false]);
  assert.deepEqual(await ler(aberto.id), ['Pedro Sintético', 'nota', false]);
});
