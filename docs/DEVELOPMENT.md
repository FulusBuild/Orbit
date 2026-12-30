# ORBIT development setup

This repository contains an initial web interface and a first Fastify API slice. The API supports Better Auth email/password authentication, /v1/me, and owner-scoped memory create/list/edit/reject/delete/search routes. It is not yet a complete import or AI extraction product.

## 1. Install dependencies

Use Node.js 22 or later and npm 10 or later.

```sh
npm install
```

## 2. Create PostgreSQL and apply application migrations

Create a disposable PostgreSQL 17 database named orbit. The first migration creates the runtime roles; the second aligns memory statuses, adds AI usage metadata and tightens auth-schema privileges.

```sh
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/orbit npm run db
```

The migration command requires a database administrator connection. Never use this URL as an application runtime credential.

## 3. Provision separate runtime credentials

The SQL migrations create orbit_api, orbit_auth, orbit_worker, orbit_owner and orbit_migrator as restricted roles. They are initially NOLOGIN.

Using an administrator connection, enable login only for processes that need it and set unique passwords interactively with psql's \\password command:

- orbit_api: application data API.
- orbit_auth: Better Auth runtime database access.
- orbit_migrator: Better Auth schema migrations only.
- orbit_worker: background worker, when deployed.

Do not give runtime roles superuser, BYPASSRLS, schema-owner or migration privileges. Keep orbit_owner NOLOGIN.

## 4. Configure environment

Copy .env.example to .env and apps/web/.env.example to apps/web/.env.local. Set real connection strings, an independent random AUTH_SECRET, the web origin and SMTP relay credentials.

APP_DATABASE_URL must connect as orbit_api. AUTH_DATABASE_URL must connect as orbit_auth. NEXT_PUBLIC_API_URL must point to the API origin. Never point either runtime database URL at the administrator or migration role.

## 5. Create the Better Auth schema

After the SQL migrations and role provisioning, apply Better Auth's schema using the dedicated migration credential:

```sh
npm run auth:migrate
```

The script reads AUTH_MIGRATION_URL from the root .env and temporarily uses it for the Better Auth CLI. Runtime auth traffic uses AUTH_DATABASE_URL. Better Auth is configured with UUID IDs so its user IDs match the UUID owner IDs in orbit.users.

## 6. Run the applications

In separate terminals:

```sh
npm run dev:api
npm run dev:web
```

The API listens on http://127.0.0.1:4000; the web application listens on http://localhost:3000.

## Current API endpoints

- GET /healthz: process health.
- /api/auth/*: Better Auth endpoints, including sign-up, sign-in, email verification and password recovery.
- GET /v1/me: authenticated account details.
- GET /v1/memories?q=&status=&limit=: authenticated memory search/list.
- POST /v1/memories: manually create a confirmed, user-written memory.
- PATCH /v1/memories/:id: edit, confirm or reject a memory.
- DELETE /v1/memories/:id: delete a memory and retain its suppression key.

The API derives the owner ID from the verified Better Auth session. It never accepts a user ID from request bodies. All memory queries run through the shared transaction-local RLS helper.

## Verification status

Do not consider the API or database security verified until PostgreSQL migrations and RLS tests have actually run, the Better Auth schema check succeeds, and the TypeScript builds and API integration tests pass. The current hosted editing environment does not have PostgreSQL, psql or Docker installed; this limitation must be rechecked in the environment used for testing.
