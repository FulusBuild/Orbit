# ORBIT API

The Fastify API provides:
- Better Auth email/password registration, email verification, sign-in/out and password recovery.
- Authenticated current-user lookup.
- Owner-scoped memory creation, listing/search, editing, review and deletion.
- Pasted-text and supported document imports, import/source inspection and AI-processing consent controls.
- Confirmed-only Markdown/JSON exports and authenticated private downloads.
- Password-confirmed account deletion through a durable worker lifecycle.

See [development setup](../../docs/DEVELOPMENT.md) for PostgreSQL roles, environment variables, SMTP, Better Auth schema migration, queue provisioning and local commands.

The API uses separate credentials: `APP_DATABASE_URL` as `orbit_api`, `AUTH_DATABASE_URL` as `orbit_auth`, and the dedicated migration URL only for schema setup. Never run the API with database administrator or migration credentials.

ORBIT CI #579 ([run](https://github.com/FulusBuild/Orbit/actions/runs/52975082943)) passed the API build, upload validation and API lifecycle E2E against a fresh disposable PostgreSQL 17 database. The end-to-end coverage includes authentication, two-user memory ownership, import/upload processing, source inspection and deletion, confirmed-only export/download and purge, consent and account-deletion lifecycle behavior. The CI result does not validate a production deployment, the external deletion-ledger restore protocol, production object storage or a configured hosted-AI provider. ORBIT is not production-ready.
