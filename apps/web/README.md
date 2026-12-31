# ORBIT Web

The Next.js web application provides the welcome and account flows, memory browsing/search, manual memory creation, candidate review, source inspection, pasted-text and supported-file imports, import progress/history, confirmed-memory exports and account/privacy controls.

Set `NEXT_PUBLIC_API_URL=http://localhost:4000` in `.env.local` (see `.env.example`). Run from the repository root after installing dependencies and completing the PostgreSQL/auth setup:

```sh
npm run dev:web
```

See [development setup](../../docs/DEVELOPMENT.md) for the complete environment and service startup instructions.

The interface is still being tested and simplified. The full first-use acceptance journey and usability evaluation have not yet passed. Do not treat the current UI as production-ready.
