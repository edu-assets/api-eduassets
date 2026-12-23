# Frontend

## English

I maintain the browser application in [`edu-assets/app-eduassets`](https://github.com/edu-assets/app-eduassets), not in this backend repository. It contains the login gate, role-aware UI, equipment/inventory workflows, settings, About panel, and documentation modal. I wrote the UI in React, TypeScript and Tailwind CSS, built with Vite.

From a clone of `app-eduassets`:

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run dev
```

Production builds use the public `VITE_API_BASE_URL` setting for the API. The documentation reader loads Markdown from a docs commit pinned in `src/core/docs/docsService.ts`; there is no `VITE_DOCS_BASE_URL`. Bundled Markdown is used only when the remote request fails or returns a non-success response. Never put secrets in `VITE_*` variables. I keep the canonical bilingual documents in [`docs-eduassets`](https://github.com/edu-assets/docs-eduassets), under `public/docs/`.

The frontend is deployed independently through its Cloudflare Pages pipeline. Frontend-only changes do not require a pull, rebuild, or restart on the Oracle API VM.

## Português

Mantenho a aplicação de navegador em [`edu-assets/app-eduassets`](https://github.com/edu-assets/app-eduassets), não neste repositório do backend. Ela contém a tela de login, a interface por nível de acesso, os fluxos de equipamento/inventário, configurações, painel Sobre e modal de documentação. Escrevi a interface em React, TypeScript e Tailwind CSS, com build do Vite.

Em um clone de `app-eduassets`:

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run dev
```

Builds de produção usam a variável pública `VITE_API_BASE_URL` para indicar a API. O leitor carrega o Markdown de um commit da documentação fixado em `src/core/docs/docsService.ts`; não existe `VITE_DOCS_BASE_URL`. Os Markdown incluídos no frontend só são usados se a requisição remota falhar ou retornar resposta sem sucesso. Nunca coloque segredos em variáveis `VITE_*`. Mantenho a documentação bilíngue canônica em [`docs-eduassets`](https://github.com/edu-assets/docs-eduassets), em `public/docs/`.

O frontend é implantado separadamente pelo pipeline Cloudflare Pages. Alterações somente do frontend não exigem pull, rebuild ou reinício da VM Oracle da API.
