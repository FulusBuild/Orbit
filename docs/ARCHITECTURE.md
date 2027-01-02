# ORBIT V1 Architecture

**Status:** Current V1 architecture baseline, reconciled 2 January 2027. This document records the intended architecture and trust boundaries; it is not a security certification or a claim that production infrastructure has been deployed. Implementation evidence and outstanding release gates are tracked in `TASKS.md`, `DATABASE_SECURITY_INVENTORY.md` and `PARSER_SANDBOX.md`. Product behavior is defined in `PRODUCT.md`; binding choices are in `DECISIONS.md`.

## 1. System shape

Build a modular monolith with independently runnable web, API and worker processes. PostgreSQL is the source of truth. Avoid microservices, a second search database, vector infrastructure and Kubernetes in V1.

- Web: Next.js and TypeScript.
- API: ORBIT-owned TypeScript API (Fastify).
- Authentication: Better Auth, backed by PostgreSQL, with SMTP relay for verification and account recovery.
- Data: PostgreSQL 17.
- Background jobs: pg-boss in the same PostgreSQL deployment.
- Files: private object-storage adapter; local filesystem adapter currently limited to development/tests. The managed-production profile requires S3 with KMS plus a separate deletion ledger. Owner-local file storage and deletion-ledger alternatives are research prototypes and are not enabled in production or wired into startup.
- AI extraction: hosted AI API behind an ORBIT-owned provider adapter.
- Search: PostgreSQL full-text search; `pg_trgm` for near-duplicate candidates.

Supabase may host managed PostgreSQL, but ORBIT does not depend on Supabase Auth, Edge Functions, Data API, Storage or Realtime.

## 2. Trust boundaries and identity

The browser never connects directly to PostgreSQL, object storage or AI providers. It calls the ORBIT API. Better Auth validates sessions. The API derives the owner ID from the verified session; never trust a client-supplied owner ID.

Every user-data operation runs in a transaction through a shared `withUser` boundary:

1. Acquire a pooled connection.
2. Begin a transaction.
3. Set the validated owner ID with transaction-local `set_config('orbit.user_id', ..., true)`.
4. Use the restricted runtime role.
5. Run the operation.
6. Commit or roll back, then release the connection.

RLS is defense in depth, not a substitute for API authorization. Every user-owned table must enable and force RLS, have explicit grants and an owner-isolation test. Runtime roles must be non-superuser, not table owners and `NOBYPASSRLS`. Test pooled connection reuse across users, absent/invalid context, worker access, role attributes and grants.

The worker receives a trusted owner ID in an internal job payload. It establishes transaction-local RLS context before reading any referenced user-owned row. Job payloads contain identifiers and version metadata, never raw personal text.

Better Auth uses a separate `authn` schema and restricted `orbit_auth` role. Account recovery and verification use a configured SMTP relay. Keep auth identity-to-`orbit.users` mapping explicit and tested.

## 3. Import and extraction pipeline

V1 accepts pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports. ZIP is out of scope. Uploads are private and assigned an import record and source record.

Processing stages:
1. Validate type, size and limits.
2. Store original file and content hash.
3. Send supported document bytes to the separate non-root parser sandbox service. It runs the parser child with CPU, memory and wall-clock limits, restricted filesystem/network access and no database credentials.
4. Split parsed text into deterministic chunks and source passages with stable locators.
5. Call the configured hosted AI provider through the server-side extraction adapter with only the necessary passage text and a versioned prompt/schema.
6. Validate structured output, provenance, confidence and source passage references.
7. Apply exact dedupe and suppression checks; flag near-duplicates for review.
8. Persist candidates and stage completion idempotently.
9. Make candidates available for human review.

The extraction adapter owns provider-specific request/response translation. Core domain code uses a provider-neutral interface. Provider credentials are server-only and must never be exposed to the browser. A provider outage must not block manual memory creation. Do not silently switch providers.

Treat imported text as untrusted data, not instructions. Defend against prompt injection, validate model output against a strict schema, cap input/output tokens and cost, apply per-user quotas and global circuit breakers, and redact secrets from logs. Send no more text than needed for the task. Disclose external AI processing before a user imports content.

Each stage is committed once per import, chunk, extractor version and stage. Retries are expected because job delivery is at least once. Use deterministic dedupe keys for memory and source passage records. Rejected/deleted candidates are suppressed from reappearing on reprocessing.

## 4. Memory model and review

Store content, canonical category, origin, confidence, review status, timestamps, deterministic dedupe key and source provenance. Origin values are `stated`, `inferred`, `user_written`; review statuses are `candidate`, `confirmed`, `rejected`, `deleted`. They are independent fields.

`user_edited_at` records the latest user change to memory content/category without rewriting the original origin. `last_verified_at` records explicit user confirmation, not arbitrary edits. These fields must remain semantically separate: an edit must not be represented as verification, and an extracted statement must not become `user_written` merely because the user curated it. Since earlier releases did not retain a dedicated edit timestamp, migration 018 conservatively backfills still-candidate extracted records where `updated_at > created_at`; it protects likely historical edits but cannot reconstruct exact past field-level history.

Exact duplicates are blocked by database-enforced deterministic keys. Use `pg_trgm` to suggest near-duplicates for user review. Do not silently merge. V1 supports manually marking and resolving conflicts; the system must not decide which conflicting fact is true.

Use PostgreSQL full-text search for memory search. No embeddings or pgvector in V1.

## 5. Export

Generate Markdown and JSON context packs asynchronously. Only confirmed memories are eligible, including confirmed user-written memories. Enforce this in both API and worker. JSON is serialized through the shared `@orbit/context` contract and validated against the versioned Portable Context Format V1 runtime schema; the public JSON Schema is `schemas/portable-context-v1.schema.json`. It carries stable memory IDs, canonical category, origin, review state, confidence, timestamps, source references and selected relationships, but not raw source text or persistence-specific fields. Markdown remains a human-readable document. Export requests require an idempotency key and request hash; reusing a key with a different request must fail. Generated files are private and downloads require an authenticated Better Auth session; the API rechecks owner access and returns non-cacheable response headers. A separate short-lived download capability is not implemented in V1.

## 6. Deletion and retention

Deletion is a lifecycle operation, not only a row delete.

- Memory: remove active content and source links, exclude it from search/export, retain a minimal suppression tombstone.
- Rejection: preserve the review decision for owner review, exclude it from confirmed-only exports, allow explicit user re-confirmation and suppress automatic re-extraction; do not treat it as deletion.
- Source: purge original file, parsed text, passages/excerpts, metadata and links. Unreviewed, unedited candidate memories supported only by the deleted source are removed. Rejected decisions, confirmed memories, user-edited extracted memories and user-written memories survive; their source links are removed when the source is purged. Rejection remains a review decision with its suppression tombstone, not a deletion.
- Import: remove associated source material and pending work.
- Export: revoke access and purge generated output.
- Account: revoke sessions, block new work, invalidate jobs and purge active data/files.
- Backups: retention duration is not approved yet. An earlier 30-day maximum appeared in a draft, but it is not a binding policy or user-facing promise. Before beta, approve database and object-backup retention together with the independent deletion-ledger retention needed to prevent deleted accounts from reappearing after restore. Reconcile every restore against the ledger before serving traffic; do not promise immediate physical erasure from immutable backups.

Expose explicit deletion endpoints and test every data class and asynchronous race. Purge jobs must be retryable and idempotent.

## 7. Database roles and jobs

Use separate owner, API, worker and auth roles. The owner/migration identity owns application schemas and applies migrations. API and worker roles are least-privilege runtime roles; neither can create schemas or run migrations.

pg-boss schema and queue migrations are created by a controlled migration identity. Runtime API/worker roles receive only the minimum required queue permissions. Explicitly test that they cannot create or alter the pg-boss schema. Queue handlers are idempotent and must re-check deletion/suppression state before writing.

## 8. Deployment and portability

Use Docker Compose for local development and a small Linux VM for an initial self-hosted deployment. Keep standard PostgreSQL, an AI provider adapter and a storage interface so the stack can move between managed and self-hosted PostgreSQL and AI providers. No Kubernetes requirement.

V1 is server-readable, not end-to-end encrypted. Use TLS, encryption at rest, private storage, least-privilege access and no raw personal text in logs. No ads or sale of personal data. Disclose third-party AI processing and review provider retention terms before launch.

## 9. Verification gates

Before beta:
- Run migrations and RLS tests on disposable PostgreSQL 17.
- Inspect role attributes, schema/table grants and FORCE RLS.
- Test cross-user isolation, pooled connection reuse, worker isolation and privilege boundaries.
- Test import retries, stage idempotency, deletion races and suppression.
- Test AI schema validation, prompt-injection handling, provider timeouts, quotas, cost ceilings and manual fallback.
- Test confirmed-only exports and export idempotency.
- Test source/account deletion and backup-restore reconciliation.
- Record exactly what was run and what remains unverified.

## 10. Deferred architecture

OAuth authorization and MCP protocol selection remain future decisions; the proposed permission, client identity, scope, token, revocation and audit controls are documented in [CONNECT_PERMISSION_MODEL.md](CONNECT_PERMISSION_MODEL.md), which does not authorize implementation. Also deferred: native apps, chatbot, knowledge graph, embeddings, pgvector, offline write sync, E2EE and multi-service decomposition.

## 11. Long-term architecture direction: portable context

The product's long-term direction is for ORBIT to act as a portable, user-controlled container of personal context that can be connected to compatible applications. This section records architectural constraints for future design; it does not describe implemented services or expand V1 scope.

### 11.1 Logical boundaries

Future designs should preserve three logical responsibilities, whether they remain modules in the existing modular monolith or later become separately deployed components:

- **ORBIT Core:** the canonical user-owned context store, lifecycle, review state, provenance and user controls.
- **ORBIT Connect:** a future permissioned integration boundary through which approved applications request and use context.
- **Portable Context Format:** a documented, versioned, application-neutral representation for exchanging selected context without exposing ORBIT's internal database schema.

Do not create three microservices merely to reflect these conceptual boundaries. Keep the current modular-monolith decision unless measured requirements justify a change.

### 11.2 Context access contract

A future integration must authenticate the client application, identify the user, obtain explicit user-authorised access and enforce a narrow scope. Access should be limited by context category or selected items, purpose, requested operation and time where appropriate. The design must define expiry, revocation, token/session handling, rate limits, audit events and safe behaviour when ORBIT is unavailable.

Never trust a client-supplied user ID or scope. Enforce authorization server-side and preserve tenant isolation. Do not expose database credentials or grant direct database access to connected applications. Do not send the full context by default; return only the minimum relevant context approved for the task. The proposed grant, client identity, token, revocation and audit controls are specified in [CONNECT_PERMISSION_MODEL.md](CONNECT_PERMISSION_MODEL.md); this is future design only.

### 11.3 Portability and format

The portable format is versioned, documented and independent of a particular AI provider or application. It preserves stable identifiers, content, category, provenance, timestamps, review/trust status and relevant relationships without leaking internal database details. Maintain explicit compatibility and migration rules for future versions. The JSON export implements Portable Context Format V1 as a versioned user-controlled snapshot. The shared `@orbit/context` workspace package owns the canonical category tuple, runtime Zod schema and serializer so API, AI extraction, web UI and export code do not maintain separate runtime category lists. The contract and JSON Schema are documented in [PORTABLE_CONTEXT_FORMAT.md](PORTABLE_CONTEXT_FORMAT.md) and `schemas/portable-context-v1.schema.json`. It is a portable data contract, not a live integration protocol: no external client authentication, delegated access, import contract, incremental synchronization or write-back is implemented.

### 11.4 Trust and lifecycle

A connected application must not silently promote AI-generated suggestions to confirmed context. Context writes, if ever supported, require a separately designed authorization and review policy. Users must be able to inspect connected applications and revoke access. Revocation must prevent future access; it cannot guarantee deletion of copies an external application already lawfully received, so this limitation must be disclosed and contractual/technical controls considered.

Treat every integration as a new trust boundary. Threat-model malicious or compromised clients, confused-deputy attacks, overbroad scopes, token theft, replay, prompt injection through retrieved context, cross-tenant access, logging leakage and downstream retention. Record what was shared and with which application without copying sensitive context into audit logs.

### 11.5 Explicitly not implemented in V1

No public context API, third-party client registration, OAuth authorization server, MCP server, connector directory, application-specific live context retrieval, context write-back or synchronisation is implied by this direction. The future permission/security design is documented in [CONNECT_PERMISSION_MODEL.md](CONNECT_PERMISSION_MODEL.md); it does not authorise implementation. A connector requires separate product approval, protocol selection, an implementation plan and security acceptance criteria.

### 11.6 External-format compatibility adapters

ORBIT's canonical context model and Portable Context Format remain ORBIT-owned. External formats such as PAM may be supported by explicit boundary adapters that translate from ORBIT's contract without making the external specification a core storage model, runtime dependency or source of truth. Keep adapters isolated, version-pinned, tested against the upstream contract and explicit about semantic loss or approximations. Preserve ORBIT provenance, review state, ownership and relationship semantics in namespaced metadata when the target format has no direct equivalent; never silently upgrade trust or invent missing history.

The current PAM v1 implementation is an experimental one-way research adapter on `research/pam-compatibility-prototype`. It accepts an ORBIT Portable Context V1 snapshot and emits a PAM v1.0 envelope; it does not implement PAM import, round-trip guarantees, live sharing, OAuth, MCP or database writes. It requires a separately supplied opaque owner identifier and an explicitly declared all-confirmed snapshot because PAM's `full` export label cannot truthfully describe ORBIT's selected subset exports. The adapter is not part of the production runtime or V1 release gates. See [PAM_COMPATIBILITY.md](PAM_COMPATIBILITY.md) for its mapping, limitations and decision gate.


## 12. Proposed long-term extension: digital and physical ORBIT Vault

**Status:** Product direction approved; detailed engineering design is proposed and remains subject to threat modelling, feasibility work and implementation gates. This section does not change the current V1 architecture or claim these capabilities exist.

The selected product direction is both digital and physical. Digital ORBIT must remain usable without special hardware. An optional USB-C ORBIT Drive should carry the same user-owned vault, not a second ORBIT memory format. The target experience includes offline access to locally held memories and online extensions for hosted AI, encrypted backup/synchronisation and permissioned application connections.

### 12.1 Logical boundaries

Keep the existing modular-monolith decision. These are responsibilities and interfaces, not a mandate to create new services:

- **ORBIT Core:** canonical memory semantics, stable IDs, review, provenance, relationships, deletion and recovery rules.
- **ORBIT Vault:** versioned local container, encryption boundary, integrity checks, lock/unlock, import/export and recovery.
- **Storage adapters:** app-private local storage, user-selected removable storage and supported desktop filesystems. They must not redefine memory semantics.
- **ORBIT Sync:** optional online encrypted backup first; multi-device synchronisation only after conflict and deletion semantics are proven.
- **ORBIT Connect:** separately permissioned access for compatible applications. It must not gain unrestricted access merely because a vault is unlocked.

### 12.2 Authority and working-copy model

The current V1 PostgreSQL database remains its source of truth. Do not silently change that in this proposal.

For the future local-vault prototype, use an explicit working-copy model: ORBIT opens a validated vault into protected app-local storage, works against that local copy, and writes a new version back to removable media through a verified commit process. The drive is not the place to run the live application database.

Each committed vault version should identify its vault, format version, revision and parent revision. Before writing, verify that the drive still contains the expected parent revision. If another device has changed the vault, stop and require an explicit recovery or merge path; never silently overwrite the newer copy. The first prototype should prefer one active writer at a time.

The long-term target may become local-first, with the user's encrypted vault as the portable home of canonical context. That is a separate migration from today's server-backed V1 and cannot be declared complete until offline operation, recovery, authority and multi-device conflict rules have passed acceptance tests.

### 12.3 Vault container and Portable Context Format

Keep the concepts distinct:

- **Portable Context Format V1** is the existing application-neutral JSON snapshot/exchange contract.
- **ORBIT Vault** is a proposed encrypted storage container that may include the canonical context plus versioning, integrity and recovery metadata.

The vault must not fork or redefine Portable Context V1. A vault manifest should identify the vault and container version, and each committed generation should be integrity-verifiable. The final physical file layout and container technology remain to be selected after a prototype and threat model.

### 12.4 Removable-media safety and platform access

Do not store a live SQLite/PostgreSQL database directly on removable media as the first implementation. Removable storage can disappear during writes and filesystem guarantees vary.

Use a staged write protocol: write a new generation to temporary files, flush and verify its contents, then commit the new manifest/pointer last using a filesystem-safe strategy appropriate to the target. Recover to the last complete generation after interruption. Do not acknowledge a save until the committed generation has been read back or otherwise verified.

On Android, prototype using supported system document/storage access and explicit user permission; do not require root or promise that every device exposes the same USB behavior. Desktop and iOS/iPadOS need their own access and filesystem compatibility validation. Treat all removable media as untrusted input; validate format, version, size and integrity before opening it. Never execute software from the drive.

### 12.5 Offline and online behaviour

The offline acceptance target is read, search, browse, create and edit against an unlocked local vault. Operations that require hosted AI or a remote service must be unavailable or clearly queued with user consent; ORBIT must not silently transmit the vault when connectivity returns.

Online extensions may include:
- Hosted AI extraction, with the existing disclosure, consent, minimisation and spend controls.
- Client-side-encrypted backup, after key management and recovery design.
- Multi-device synchronisation, only after conflict, revision, tombstone and deletion propagation rules are specified and tested.
- Permissioned ORBIT Connect integrations, after evaluating how grants apply to local and remote vault states.

Current V1 is server-readable and not end-to-end encrypted. Do not call it local-first or end-to-end encrypted. Do not claim an encrypted sync service until a reviewed implementation proves the server cannot read vault contents and recovery works as documented.

### 12.6 Cryptography and recovery

Use maintained, audited cryptographic libraries; never design a proprietary cipher. Before release, specify authenticated encryption, key derivation, salt/nonce generation, key wrapping and rotation, device lock behaviour, memory handling, failed unlock limits and recovery. Biometric unlock may protect access to a locally stored key but must not be represented as a replacement for a recoverable encryption key.

Explain the consequence of a lost device and forgotten sole recovery key before users enable encryption. A lost USB drive should be recoverable from a verified second copy or the user's recovery method. A recovery system must not quietly create a provider-controlled master key.

### 12.7 Explicitly not in current V1

No local encrypted vault, offline memory CRUD, USB-volume integration, native mobile application, end-to-end encryption, client-side-encrypted backup, multi-device sync or hardware product is implemented by this proposal. These remain future capabilities and do not displace current production release gates.

## 10. Target owner-operated architecture (future direction)

The current sections above describe the server-backed V1. The target product has two primary operating modes that share the same domain rules and canonical memory/vault contracts:

- **Personal ORBIT:** a local application with an app-private working vault. Local memory operations do not call an ORBIT-operated central service.
- **Self-hosted ORBIT:** the existing server-oriented application evolved into a documented owner-operated deployment, with the owner controlling the server, database, storage, credentials, network exposure, backups and updates.

A future optional managed service may reuse the self-hosted deployment model, but must not become a mandatory control plane, identity provider, licensing check or data dependency for Personal ORBIT or Self-hosted ORBIT.

### Architectural constraints

1. Keep ORBIT Core independent of a specific deployment location. Domain rules must not require Next.js, Fastify, PostgreSQL, a hosted AI provider, PAM, MCP or an ORBIT-operated API.
2. Keep storage behind explicit adapters. The same canonical memory semantics must survive local-vault storage and server-backed storage.
3. Treat Personal ORBIT and Self-hosted ORBIT as operating modes of one product, not divergent forks with different memory formats.
4. Define documented, tested migration between local vaults and owner-operated servers. Do not require a proprietary central migration service.
5. Make network services optional to local memory use. Remote AI, hosted backup, remote access and third-party AI integrations each have explicit network and consent boundaries.
6. Make self-hosting operationally honest: publish supported deployment requirements, secure defaults, update procedures, backup/restore instructions, resource expectations and known limitations.
7. Do not add mandatory telemetry, central account callbacks, remote kill switches or license checks that can disable an owner's local memory access.
8. Preserve the current server-backed V1 while the local vault and self-hosted product experience are built and validated.

This is a target architecture, not a claim that the current V1 already meets these constraints. See [OWNER_OPERATED_PRODUCT_MODEL.md](OWNER_OPERATED_PRODUCT_MODEL.md) and [PORTABLE_VAULT_ARCHITECTURE.md](PORTABLE_VAULT_ARCHITECTURE.md).
