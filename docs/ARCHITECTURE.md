# ORBIT V1 Architecture

**Status:** Current architecture baseline, 30 December 2026. This document describes the intended design, not an implemented or security-certified system. Product behavior is defined in `PRODUCT.md`; binding choices are in `DECISIONS.md`.

## 1. System shape

Build a modular monolith with independently runnable web, API and worker processes. Keep one PostgreSQL database as the source of truth. Avoid microservices, a second search database, vector infrastructure and Kubernetes in V1.

- Web: Next.js and TypeScript.
- API: ORBIT-owned TypeScript API (Fastify).
- Authentication: Better Auth, backed by PostgreSQL, with SMTP relay for verification and account recovery.
- Data: PostgreSQL 17.
- Background jobs: pg-boss in the same PostgreSQL deployment.
- Files: private object-storage adapter; local persistent storage for development/self-hosting.
- Extraction: local model adapter, selected only after the benchmark.
- Search: PostgreSQL full-text search; `pg_trgm` for near-duplicate candidates.

Supabase may host managed PostgreSQL, but ORBIT does not depend on Supabase Auth, Edge Functions, Data API, Storage or Realtime.

## 2. Trust boundaries and identity

The browser never connects directly to PostgreSQL or object storage. It calls the ORBIT API. Better Auth validates sessions. The API derives the owner ID from the verified session; never trust a client-supplied owner ID.

Every user-data operation runs in a transaction through a shared `withUser` boundary:

1. Acquire a pooled connection.
2. Begin a transaction.
3. Set the validated owner ID with transaction-local `set_config('orbit.user_id', ..., true)`.
4. Set/use the restricted runtime role as designed for the deployment.
5. Run the operation.
6. Commit or roll back, then release the connection.

RLS is defense in depth, not a substitute for API authorization. Every user-owned table must enable and force RLS, have explicit grants and an owner-isolation test. Runtime roles must be non-superuser, not table owners and `NOBYPASSRLS`. Test pooled connection reuse across different users, absent/invalid context, worker access, role attributes and grants.

The worker receives a trusted owner ID in an internal job payload. It establishes transaction-local RLS context before reading any referenced user-owned row. Job payloads contain identifiers and version metadata, never raw personal text.

Better Auth uses a separate `authn` schema and restricted `orbit_auth` role. Account recovery and verification use a configured SMTP relay. Keep auth identity-to-`orbit.users` mapping explicit and tested.

## 3. Import and extraction pipeline

V1 accepts pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports. ZIP is out of scope. Uploads are private and assigned an import record and source record.

Processing stages:
1. Validate type, size and limits.
2. Store original file and content hash.
3. Parse text in a sandboxed child process with CPU, memory and wall-clock limits, restricted filesystem/network access and no database credentials.
4. Split parsed text into deterministic chunks and source passages with stable locators.
5. Run a local model to propose structured memory candidates.
6. Validate schema, provenance, confidence and source passage references.
7. Apply exact dedupe and suppression checks; flag near-duplicates for review.
8. Persist candidates and stage completion idempotently.
9. Make candidates available for human review.

If no suitable local model is available, users can manually create memories or create them from highlighted source passages. The product must not silently switch to a hosted model.

Each stage is committed once per import, chunk, extractor version and stage. Retries are expected because job delivery is at least once. Use deterministic dedupe keys for memory and source passage records. Rejected/deleted candidates are suppressed from reappearing on reprocessing.

## 4. Memory model and review

Store content, category, origin, confidence, review status, timestamps, deterministic dedupe key and source provenance. Origin values are `stated`, `inferred`, `user_written`; review statuses are `candidate`, `confirmed`, `rejected`, `deleted`. They are independent fields.

Exact duplicates are blocked by database-enforced deterministic keys. Use `pg_trgm` to suggest near-duplicates for user review. Do not silently merge. V1 supports manually marking and resolving conflicts; the system must not decide which conflicting fact is true.

Use PostgreSQL full-text search for memory search. No embeddings or pgvector in V1.

## 5. Export

Generate Markdown and JSON context packs asynchronously. Only confirmed memories are eligible, including confirmed user-written memories. Enforce this in both API and worker. Export requests require an idempotency key and request hash; reusing a key with a different request must fail. Generated files are private and downloads use short-lived access capabilities.

## 6. Deletion and retention

Deletion is a lifecycle operation, not only a row delete.

- Memory: remove active content and source links, exclude it from search/export, retain a minimal suppression tombstone.
- Rejection: preserve the review decision and suppress re-extraction; do not treat it as deletion.
- Source: purge original file, parsed text, passages/excerpts, metadata and links. Memories with other independent support may remain. A memory supported only by the deleted source is removed unless it was manually written and the user elects to retain it.
- Import: remove associated source material and pending work.
- Export: revoke access and purge generated output.
- Account: revoke sessions, block new work, invalidate jobs and purge active data/files.
- Backups: proposed maximum retention is 30 days. Maintain a durable deletion ledger and reconcile restored backups against it before serving traffic. Do not promise immediate erasure from immutable backups.

Expose explicit deletion endpoints and test every data class and asynchronous race. Purge jobs must be retryable and idempotent.

## 7. Database roles and jobs

Use separate owner, API, worker and auth roles. The owner/migration identity owns application schemas and applies migrations. API and worker roles are least-privilege runtime roles; neither can create schemas or run migrations.

pg-boss schema and queue migrations are created by a controlled migration identity. Runtime API/worker roles receive only the minimum required queue permissions. Explicitly test that they cannot create or alter the pg-boss schema. Queue handlers are idempotent and must re-check deletion/suppression state before writing.

## 8. Deployment and portability

Use Docker Compose for local development and a small Linux VM for an initial self-hosted deployment. Keep standard PostgreSQL, a local model adapter and a storage interface so the stack can move between a managed PostgreSQL host and self-hosted PostgreSQL. No Kubernetes requirement.

V1 is server-readable, not end-to-end encrypted. State that clearly. Use TLS, encryption at rest, private storage, least-privilege access, no raw personal text in logs and no third-party model processing by default. No ads or sale of personal data.

## 9. Verification gates

Before application implementation:
- Run migration and RLS tests on disposable PostgreSQL 17.
- Inspect role attributes, schema/table grants and FORCE RLS.
- Benchmark local extraction on at least 50 independent exports/documents and 500 manually labelled memories.
- Record model, quantization, runtime, hardware, memory, latency, failures and quality confidence intervals.
- Meet or explicitly revise the proposed quality thresholds in `benchmarks/extraction/README.md`.

Before beta:
- Test cross-user isolation, pooled connection reuse, worker isolation and privilege boundaries.
- Test import retries, stage idempotency, deletion races and suppression.
- Test confirmed-only exports and export idempotency.
- Test source/account deletion and backup-restore reconciliation.
- Record exactly what was run and what remains unverified.

## 10. Deferred architecture

OAuth authorization server and MCP adapter belong in a separate future architecture document. Also deferred: native apps, chatbot, knowledge graph, embeddings, pgvector, offline write sync, E2EE and multi-service decomposition.
