# eduAssets

<div align="center">
  <img src="assets/eduAssets_banner.webp" alt="eduAssets: inventário e empréstimos de equipamentos escolares" width="100%">
</div>

[README em inglês](README.md) · [Frontend](frontend.md) · [Backend](backend.md) · [Repositório de documentação](https://github.com/edu-assets/docs-eduassets) · [Runbook de segurança e recuperação](deploy/SEGURANCA-E-OPERACOES.md)

> **Status: Versão oficial 2.1.0.** Criei o eduAssets para controlar o inventário e o empréstimo de equipamentos escolares. Separei frontend, backend, documentação e site em repositórios próprios. Neste README apresento o projeto como um todo; mantenho os guias detalhados e o histórico de versões no repositório central de documentação.

## Visão geral

A aplicação oferece empréstimos e devoluções de equipamentos, consultas de estoque/histórico, ocorrências, CRUD administrativo, exportações e login RFID opcional. Os níveis de acesso incluem Convidado somente leitura, Editor e Administrador. Escrevi o cliente em React, TypeScript, Tailwind CSS e Vite.

## Mapa dos repositórios

| Repositório | Responsabilidade |
| --- | --- |
| [`edu-assets/app-eduassets`](https://github.com/edu-assets/app-eduassets) | Aplicação frontend, tela inicial de login, painel Sobre/modal de documentação e build do Cloudflare Pages. |
| [`edu-assets/api-eduassets`](https://github.com/edu-assets/api-eduassets) | API backend, integração Prisma/PostgreSQL, bridge RFID opcional e templates de implantação. Este repositório. |
| [`edu-assets/docs-eduassets`](https://github.com/edu-assets/docs-eduassets) | Documentação canônica bilíngue em Markdown e PDF, compartilhada entre os projetos. |
| [`edu-assets/site-eduAssets`](https://github.com/edu-assets/site-eduAssets) | Site público do portfólio e visão geral do projeto. |

## Arquitetura de execução

```text
Navegador ── Cloudflare Pages (app.eduassets.tech)
   │ chamadas HTTPS à API
   ▼
Cloudflare / Nginx ── Oracle Cloud VM
   │ proxy de loopback
   ▼
API Node.js / Express ── PostgreSQL

Leitor/bridge RFID local opcional ── endpoints RFID restritos do backend
```

A API é a fronteira de segurança. O app no navegador usa sessões exclusivamente por cookie (`HttpOnly`, `SameSite=Lax`, `Secure` em HTTPS de produção e prefixo `__Host-`) e nunca persiste JWT em `localStorage`; se não confirmar suporte à sessão por cookie, o login falha fechado. O cookie de sessão é a única credencial aceita (sem token Bearer). Entrar, recuperar a senha e toda alteração exigem `Origin` confiável. Sair encerra um aparelho ou todos, e as sessões de administrador e de professor terminam depois de um tempo sem uso. Respostas de Convidado usam allowlists minimizadas no servidor, e as permissões de escrita são aplicadas nas rotas do backend. O fluxo RFID opcional fica desabilitado ou bloqueado na implantação pública por padrão.

Essa é a topologia que uso em produção; registro como a configurei no [Guia de Hospedagem](https://github.com/edu-assets/docs-eduassets/blob/main/public/docs/Hospedagem.md).

## Desenvolvimento local do backend

Requisitos: Node.js **22.12 ou mais recente**, npm e um banco PostgreSQL para desenvolvimento local.

```bash
npm ci --prefix backend
cp .env.example backend/.env
```

Defina em `backend/.env` uma `DATABASE_URL` de desenvolvimento descartável e um `JWT_SECRET` exclusivo com pelo menos 32 caracteres aleatórios. Nunca use credenciais de produção em testes locais nem faça commit de arquivos de ambiente. Aplique migrations somente ao banco de desenvolvimento pretendido e execute:
O runtime também valida `HOST`, `PORT`/`BACKEND_PORT`, `CORS_ORIGIN` e `TRUST_PROXY`; `DIRECT_URL` é opcional e usa `DATABASE_URL` como fallback. Consulte `backend/.env.example` e `backend/src/config/runtimeConfig.ts` para nomes e semântica. Não inclua valores reais na documentação.

```bash
npm --prefix backend run migrate:deploy
npm run dev
```

Verificações úteis:

```bash
npm test
npm run build
npm run test:integration  # exige banco PostgreSQL isolado para testes
```

`npm run dev` e `npm run build` na raiz deste repositório atuam somente no backend. A configuração e os comandos do frontend estão em [frontend.md](frontend.md); os detalhes do backend, em [backend.md](backend.md).

## Documentação e implantação

Mantenho os guias bilíngues canônicos em [`docs-eduassets`](https://github.com/edu-assets/docs-eduassets). O modal Sobre tem o catálogo e o renderizador no repositório do app e carrega o Markdown central de um commit fixado; as cópias incluídas no frontend servem de fallback. O [runbook de segurança e recuperação](deploy/SEGURANCA-E-OPERACOES.md) deste repositório cobre política de Administradores/RFID, restrição de origem, backups criptografados e o exercício local de restauração datado.

Uso o GitHub Actions para validar o código e os templates de implantação; ele não publica o frontend, não reinicia a API e não reinicia a VM. Alterações somente de documentação ou frontend não exigem reinicialização da VM Oracle. Releases do backend seguem o procedimento documentado de atualização da API e normalmente não exigem reboot completo da VM.

## Licença

MIT. Consulte [LICENSE](LICENSE) para o texto oficial.
