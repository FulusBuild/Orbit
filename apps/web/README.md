# ORBIT Web

The Next.js web application provides the welcome and account flows, memory browsing/search, manual memory creation, candidate review, source inspection, pasted-text and supported-file imports, import progress/history, confirmed-memory exports and account/privacy controls.

The browser uses same-origin `/api/auth` and `/v1` routes. `apps/web/next.config.ts` proxies those routes to the API at `http://127.0.0.1:4000` during local development. Do not set `NEXT_PUBLIC_API_URL`: that would send browser requests directly to the API and bypass the same-origin proxy.

Run from the repository root after installing dependencies and completing the PostgreSQL/auth setup:

```sh
npm run dev:web
```

See [development setup](../../docs/DEVELOPMENT.md) for the complete environment and service startup instructions.

The API-level first-use acceptance journey is covered by `scripts/auth-e2e.mjs` and passed in ORBIT CI #803 ([run](https://github.com/FulusBuild/Orbit/actions/runs/53239410689)): signup and verification, processing disclosure, pasted-text import, suggestion review, source inspection, confirmation, search, JSON export/download, and source/export/import deletion. This does not yet exercise the journey through a real browser or establish that a first-time user can complete it without help. Moderated novice usability research, mobile/low-bandwidth evaluation and UI simplification remain open. Do not treat the current UI as production-ready.
