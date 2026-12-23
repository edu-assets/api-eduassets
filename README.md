# eduAssets

<div align="center">
  <img src="assets/eduAssets_banner.webp" alt="eduAssets: school equipment inventory and loans" width="100%">
</div>

[Português](README_PT.md) · [Frontend](frontend.md) · [Backend](backend.md) · [Documentation repository](https://github.com/edu-assets/docs-eduassets) · [Security and recovery runbook](deploy/SECURITY-OPERATIONS.md)

> **Status: Official version 2.0.0.** I created eduAssets to manage school-equipment inventory and loans. I split the frontend, backend, documentation and site into their own repositories. In this README I describe the project as a whole; I keep the detailed guides and release history in the central documentation repository.

## Overview

The application supports equipment loans and returns, stock/history views, equipment occurrences, administrative CRUD, exports, and optional RFID login. Access levels include read-only Guest, Editor, and Administrator. I wrote the browser client in React, TypeScript, Tailwind CSS and Vite.

## Repository map

| Repository | Responsibility |
| --- | --- |
| [`edu-assets/app-eduassets`](https://github.com/edu-assets/app-eduassets) | Frontend application, login gate, in-app About/documentation modal, and Cloudflare Pages build. |
| [`edu-assets/api-eduassets`](https://github.com/edu-assets/api-eduassets) | Backend API, Prisma/PostgreSQL integration, optional RFID bridge, and deployment templates. This repository. |
| [`edu-assets/docs-eduassets`](https://github.com/edu-assets/docs-eduassets) | Canonical bilingual Markdown and PDF documentation shared by the projects. |
| [`edu-assets/site-eduAssets`](https://github.com/edu-assets/site-eduAssets) | Public portfolio and project overview site. |

## Runtime architecture

```text
Browser ── Cloudflare Pages (app.eduassets.tech)
   │ HTTPS API requests
   ▼
Cloudflare / Nginx ── Oracle Cloud VM
   │ loopback proxy
   ▼
Node.js / Express API ── PostgreSQL

Optional local RFID reader/bridge ── restricted backend RFID endpoints
```

The API is the security boundary. The browser application uses cookie-only sessions (`HttpOnly`, `SameSite=Lax`, `Secure` over production HTTPS, with the `__Host-` prefix) and never persists JWTs in `localStorage`; failure to confirm cookie-session capability fails closed. The session cookie is the only credential accepted (no Bearer tokens). Sign-in, password recovery and every mutation require a trusted `Origin`. Signing out ends one device or all of them, and administrator and teacher sessions end after a period of inactivity. Guest responses use minimized server-side allowlists, and write permissions are enforced in backend routes. The optional RFID flow is disabled or blocked in the public deployment by default.

This is the topology I run in production; I record how I set it up in the [Hosting Guide](https://github.com/edu-assets/docs-eduassets/blob/main/public/docs/Hosting.md).

## Local backend development

Requirements: Node.js **22.12 or newer**, npm, and a PostgreSQL database for local development.

```bash
npm ci --prefix backend
cp .env.example backend/.env
```

Set a disposable development `DATABASE_URL` and a unique `JWT_SECRET` of at least 32 random characters in `backend/.env`. Never use production credentials for local tests or commit an environment file. Apply migrations only to the intended development database, then run:

The runtime contract also validates `HOST`, `PORT`/`BACKEND_PORT`, `CORS_ORIGIN`, and `TRUST_PROXY`; `DIRECT_URL` is optional and falls back to `DATABASE_URL`. See `backend/.env.example` and `backend/src/config/runtimeConfig.ts` for names and semantics. Do not put actual values in documentation.

```bash
npm --prefix backend run migrate:deploy
npm run dev
```

Useful checks:

```bash
npm test
npm run build
npm run test:integration  # requires an isolated PostgreSQL test database
```

`npm run dev` and `npm run build` at the repository root target the backend only. Frontend setup and commands are in [frontend.md](frontend.md); backend details are in [backend.md](backend.md).

## Documentation and deployment

I keep the canonical bilingual guides in [`docs-eduassets`](https://github.com/edu-assets/docs-eduassets). The About modal has its catalog and renderer in the app repository and loads the central Markdown from a pinned commit; the bundled copies are a fallback. This repository's [security and recovery runbook](deploy/SECURITY-OPERATIONS.md) covers the administrator/RFID policy, origin restrictions, encrypted backup, and the dated local restore drill.

I use GitHub Actions to validate code and deployment templates; it does not deploy the frontend, restart the API, or reboot the VM. Ordinary documentation or frontend-only changes do not require an Oracle VM restart. Backend releases use the documented API deployment procedure and do not normally require a full VM reboot.

## License

MIT. See [LICENSE](LICENSE) for the authoritative text.
