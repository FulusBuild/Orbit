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

The API and its feature slices are still under development. ORBIT CI #284 passed end-to-end signup, verification, sign-in/out, recovery, session-expiry, rate-limit and core two-user memory-route tests. Import/upload lifecycle, origin/CSRF coverage for other mutating route groups, export and account-deletion tests remain outstanding. Do not treat the API as production-ready.
