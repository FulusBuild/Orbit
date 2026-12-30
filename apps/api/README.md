# ORBIT API

Fastify API with Better Auth email/password registration, email verification, password recovery, current-user lookup and owner-scoped memory CRUD/search.

See [DEVELOPMENT.md](../../docs/DEVELOPMENT.md) for PostgreSQL roles, SMTP setup, Better Auth schema migration and local commands.

The API uses APP_DATABASE_URL as orbit_api and AUTH_DATABASE_URL as orbit_auth. The Better Auth CLI must use AUTH_MIGRATION_URL as orbit_migrator. Never run the service using migration or administrator credentials.

The memory endpoints are the first vertical slice. Imports, AI extraction, exports and account deletion are not implemented yet.
