# ORBIT database security inventory

<escape>**Status: Historical baseline, not the current branch inventory.**</escape> This report records the `product/core-experience-api-ai` inspection below. Do not use its table count or CI checkpoint as evidence for the active infrastructure branch. The current executable inventory is `db/tests/security_inventory.sql`; it classifies 15 tenant-owned tables plus the two global/system tables `ai_global_usage` and `deletion_ledger_checkpoint` (17 tables total) and verifies the worker-only checkpoint privileges. Regenerate this report after any schema change and before deployment.

**Branch inspected:** product/core-experience-api-ai  
**Inspection baseline:** commit 95c566aa82ddba8f7eb3f3b73a197dae333676d5  
**Database target:** PostgreSQL 17  
**Historical verification status:** Passed in GitHub Actions ORBIT CI run #265 on 31 Dec 2026 at commit 07f745f. The run used a disposable PostgreSQL 17 database; it does not verify the active infrastructure branch.

## Role boundaries

| Role | Purpose | Intended boundary |
| --- | --- | --- |
| **orbit_owner** | Owns the application schema and its tables | NOLOGIN; no elevated role attributes; not used by application processes |
| **orbit_api** | User-facing application database access | Runtime login; tenant access only through forced RLS; no authn or pgboss schema access |
| **orbit_worker** | Background processing and deletion | Runtime login; tenant access through forced RLS; narrow global metadata recovery policies |
| **orbit_auth** | Better Auth runtime database access | Runtime login; authn schema only; no application-data access |
| **orbit_migrator** | Controlled Better Auth and pg-boss migrations | Separate migration credential; temporary database CREATE during migration only; not a runtime role |
| **orbit_queue** | pg-boss runtime operations | Runtime login; pgboss schema only; no queue schema creation or migration-record writes |

The role inventory reports superuser, inheritance, role/database creation, login, replication, connection limit, validity and RLS-bypass attributes. It also reports role memberships and their ADMIN, INHERIT and SET options. An unexpected membership involving an ORBIT role fails the inventory because it can silently widen effective permissions.

All six roles are expected to be non-superuser, NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS. orbit_owner must remain NOLOGIN. Runtime roles may have LOGIN in a deployment, but must not acquire other elevated attributes.

## Application table classification

There are currently 16 tables in the orbit schema. Fifteen contain user-owned data and must have both ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY. ai_global_usage is the single intentional global service-control table.

| Table | Classification | Expected access notes |
| --- | --- | --- |
| users | User-owned root row | API creates/reads; worker deletes only after durable deletion and file purge |
| imports | User-owned | Worker updates limited lifecycle status/error fields |
| sources | User-owned | Source metadata and opaque private-storage key |
| source_passages | User-owned | Worker inserts parsed passages |
| memories | User-owned | API manages; worker inserts extracted candidates |
| memory_sources | User-owned | Owner-scoped provenance links |
| memory_conflicts | User-owned | Owner-scoped review relationships |
| memory_tombstones | User-owned | Suppression records; API cannot update/delete them |
| import_stages | User-owned | Idempotent processing-stage records |
| exports | User-owned | Worker can recover export metadata; generated content remains private |
| ai_usage | User-owned | Worker records usage and reconciles cost |
| ai_processing_consents | User-owned | API records/revokes user consent |
| processing_attempts | User-owned | Worker can recover IDs and task metadata |
| file_purges | User-owned | Worker can recover opaque purge metadata |
| account_deletion_jobs | User-linked lifecycle metadata | Worker recovers global job state; API can only submit/update its pending request |
| ai_global_usage | Global service-control state | No tenant RLS; API reads availability and worker updates counters/circuit-breaker state |

Every user-owned table is expected to be owned by orbit_owner and have the tenant ownership column user_id. The users root table uses id as its ownership column. Each table must have an API RLS policy and a worker RLS policy. The inventory checks the current table count and classification so an added table cannot silently avoid review.

## Narrow worker recovery exceptions

The following user-linked tables grant the worker global visibility to limited operational metadata so a durable job can be recovered after a process or queue handoff failure:

- **processing_attempts:** row IDs, owner ID, import ID, stage/version, status and metadata-only payload containing source/passage IDs.
- **exports:** export request selection IDs, status and opaque storage key.
- **file_purges:** owner ID, opaque storage key, reason and retry status.
- **account_deletion_jobs:** owner ID and deletion lifecycle status/retry information.

These are explicit RLS policies, not a bypass of RLS. They must never contain source passage text, memory content or raw imported personal text.

## Schema and credential separation

- **orbit:** owned by orbit_owner. orbit_api and orbit_worker receive application-schema usage. Auth and queue roles do not.
- **authn:** owned by orbit_owner. orbit_auth receives runtime usage/CRUD. orbit_migrator receives migration privileges. API and worker roles do not receive schema usage.
- **pgboss:** owned by orbit_migrator. orbit_queue receives runtime access. It may read migration metadata but cannot write it and may update only required heartbeat columns on the version table.
- API/worker application-data credentials are distinct from orbit_queue credentials. Application roles must not use the pg-boss schema directly.

The CI inventory prints database, schema, relation, sequence, explicit column, function/procedure, type/domain and default privileges. It reports PUBLIC grants explicitly. It is a catalog inspection, not a substitute for reviewing any new permission found in its output.

## Concrete privilege correction

The original 001_init migration granted broad CRUD privileges to orbit_api on the initial application tables. Migration 010 grants orbit_worker DELETE on orbit.users so the worker can finish account deletion after private files are purged. It did not revoke the API's inherited DELETE grant on that root row.

That meant an API process with the database credential could delete orbit.users directly and cascade-delete application data outside the durable deletion lifecycle. Migration 011_restrict_api_user_delete.sql now explicitly revokes DELETE on orbit.users from orbit_api. The grants test and security inventory assert this restriction. The worker retains the DELETE permission required for the final deletion step.

## Executable coverage

- **db/tests/grants.sql:** checks the explicitly designed schema, table and column privilege boundaries, including the API/worker account deletion boundary.
- **db/tests/security_inventory.sql:** reports role attributes and memberships, database/schema/table/column/function/type/default ACLs, table owners, tenant ownership columns, RLS flags and every orbit RLS policy. It fails when an expected role/table/policy/schema boundary changes.
- **packages/db/src/pooled-rls.integration.test.ts:** uses the API runtime credential and a pool with max=1. It verifies that two users reuse the same physical PostgreSQL backend, each sees only their own memory rows, and transaction-local owner context is absent after commit and rollback.
- **.github/workflows/ci.yml:** runs the inventory and pooled connection test against disposable PostgreSQL 17 after migrations and runtime role provisioning.

Run locally against a fresh disposable PostgreSQL database:

    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/tests/grants.sql
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/tests/security_inventory.sql
    APP_DATABASE_URL="$APP_DATABASE_URL" DATABASE_URL="$DATABASE_URL" npm run test:db:pool

A passing CI run verifies only its disposable database. It does not prove a separately deployed environment has identical role memberships, ownership, grants, policies or login attributes. Run the read-only inventory against each deployment database before enabling hosted AI or accepting user data.

## Completion gate

Engineering task 2b passed in ORBIT CI run #265 on 31 Dec 2026. The successful run executed the migrations, RLS tests, grants assertions, complete catalog inventory and real pooled-connection test, followed by the existing queue smoke test, package tests and application builds. The run's database was disposable PostgreSQL 17. This does not certify a separately deployed database: execute the read-only catalog inventory against every deployment environment and investigate any difference before enabling hosted AI or accepting personal data. Never weaken RLS or the assertions merely to obtain a green run.
