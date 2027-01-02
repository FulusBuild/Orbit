# Decisions (current; supersedes older architecture notes)

1. Better Auth, not Supabase Auth. Use an SMTP relay for verification and account recovery.
2. No embeddings or pgvector in V1. Use PostgreSQL full-text search and `pg_trgm` for near-duplicates.
3. No ZIP import in V1.
4. Automated candidate extraction uses a hosted AI API through an ORBIT-owned, provider-neutral server-side adapter. No local model requirement in V1. Manual memory creation and creation from highlighted source passages remain available if AI is unavailable.
5. AI provider credentials remain server-side. Imported text is untrusted input, not instructions. Validate structured output and provenance; enforce request limits, per-user quotas, cost ceilings, timeouts and monitoring.
6. Disclose external AI processing and the provider's applicable data handling/retention terms before users import content. Send only the minimum text required. Do not log raw personal text.
7. Memory `origin` is separate from review status. Origins: `stated`, `inferred`, `user_written`. Review statuses: `candidate`, `confirmed`, `rejected`, `deleted`.
8. Only confirmed memories are exportable, including confirmed user-written memories. The API and export worker enforce this, not only the UI.
9. Worker reads the trusted owner ID from the internal job payload, sets transaction-local RLS context, and only then reads the referenced user-owned row.
10. File parsing runs in a sandboxed child process with time, CPU and memory limits, restricted filesystem/network access and no database credentials.
11. pg-boss schema and queues are created or migrated by a controlled migration identity. Runtime API/worker roles receive only required queue grants and cannot create or migrate queue schema.
12. Extraction output is idempotent per import, chunk, extractor version and stage. Memory and source-passage dedupe keys are deterministic and database-enforced. Export requests use idempotency keys and request hashes.
13. Exact duplicates are suppressed. Near-duplicates use `pg_trgm` and require user review. V1 supports manual conflict marking; no silent merging or automatic conflict resolution.
14. Rejected and deleted memories must not reappear during reprocessing. Keep minimal suppression/tombstone records, preferably keyed HMACs rather than duplicate plaintext.
15. OAuth and MCP implementation are deferred. The future connector permission/security model is documented in [CONNECT_PERMISSION_MODEL.md](CONNECT_PERMISSION_MODEL.md); protocol selection and implementation require a separate decision.
16. ORBIT is designed for ordinary users: plain language, mobile-first layouts, a short first-run journey and no requirement to understand AI or knowledge-management concepts.
17. Do not build, train or operate an ORBIT-owned mini model for the current product. Use an existing hosted AI provider through the provider-neutral adapter. The local-model extraction benchmark is parked as an optional experiment, is not a V1 gate and must not delay the core product. Revisit local inference only after a separate explicit product and cost decision.
18. Long-term product direction: ORBIT is the user's portable, canonical container of personal context. Compatible applications may access context only through a future explicit, permissioned integration model. Context ownership remains with the user and ORBIT; an integration must not imply unrestricted access or exclusive application ownership.
19. Keep the live portable-context integration layer outside the current V1 delivery scope. The JSON export implements Portable Context Format V1, but it remains a user-triggered snapshot rather than a live connection. Do not introduce OAuth authorization, MCP, public connector APIs, third-party client credentials, portable-context import or live synchronisation without a separate architecture and security review.
20. Design future portability around a documented, versioned and application-neutral context representation, scoped access, consent, revocation, expiry, auditability and data minimisation. Do not couple the canonical context model to one AI provider or application.
21. Preserve original memory origin separately from later user curation. Content/category edits set `user_edited_at`; they do not change `origin` or `last_verified_at`. Only explicit confirmation/verification (and initial user-written creation) records `last_verified_at`. Because older versions lacked a dedicated edit timestamp, migration 018 conservatively backfills likely edited, still-candidate extracted records from `updated_at`; exact historical edit details cannot be reconstructed.
22. When a user deletes a source/import, remove its raw content, passages and source links. Remove an extracted memory only when it is still an unreviewed candidate, is unedited and depends solely on the deleted source. Retain rejected decisions (and their suppression tombstones), confirmed or user-edited context, but remove now-unavailable source references. User-written memories are independent of imported source deletion.

## Deletion

- Memory deletion removes the active memory and source links, excludes it from search/export, and writes a suppression tombstone so exact re-extraction cannot recreate it. Reworded semantic equivalents are not guaranteed to be detected in V1; near-duplicate review remains available.
- Rejection is distinct from deletion. Rejected memories remain visible to their owner as review decisions, are excluded from confirmed-only exports, are suppressed during reprocessing and can be deliberately confirmed again by the user.
- Source deletion removes its original file, parsed text, passages/excerpts, metadata and source links. Unreviewed, unedited candidate memories supported only by that source are removed. Rejected decisions, confirmed memories, user-edited extracted context and user-written memories remain, but their source links are removed when the source is purged.
- Import deletion removes its associated source material and pending processing work.
- Export deletion revokes download access and purges the generated file.
- Account deletion revokes sessions, blocks new work, purges active user data and files, and invalidates pending jobs.
- Backup retention is not approved yet. An earlier 30-day maximum in a draft is not a binding policy or user-facing promise. Before beta, approve database and object-backup retention together with an independent deletion-ledger retention period that prevents deleted accounts from reappearing after restore. Restored backups must be reconciled against that ledger before user traffic is enabled; physical removal from immutable backups is not claimed to be immediate.


## Storage and deletion ledger

23. Use Amazon S3 general-purpose buckets for production private source/export objects. Enable versioning, Block Public Access, BucketOwnerEnforced ownership, TLS-only access and customer-managed SSE-KMS encryption. Keep local storage for development/tests. API and worker roles must be distinct and least-privileged; the adapter checks the account-deletion marker using an exact-prefix ListObjectsV2 request. Routine worker recovery is receipt-driven from the database and purges the UUID owner prefix; it does not enumerate permanent marker versions. Grant ListBucketVersions only for UUID owner prefixes, while retaining marker-prefix ListBucket solely for the exact deletion-fence check. Deletion removes every object version and delete marker.

24. Store account-deletion intents in a separate S3 bucket in a dedicated security/backup AWS account, outside the database and private-object backup restore domain. Use a compare-and-swap head, immutable sequential event objects, deterministic event IDs, a SHA-256 hash chain and HMAC integrity. The API commits the intent before destructive identity/data deletion. The worker can complete an interrupted pending append and reconcile missing database jobs; a separate restore identity remains read-only. Enable S3 Object Lock in COMPLIANCE mode, but do not provision the bucket or choose a retention duration until the backup-retention/RPO/RTO policy is approved. The ledger retention must be at least the maximum restorable database/object backup age, and application/worker roles must never delete ledger objects or change retention.

25. ORBIT owns its canonical personal-context model and its versioned Portable Context Format. External standards and formats may be supported through replaceable import/export adapters, but must not become the canonical ORBIT data model or a mandatory runtime dependency merely because an adapter exists. If an external standard changes or disappears, ORBIT's core memory store and user experience must remain usable.
26. PAM v1 support is currently an experimental, one-way compatibility adapter on a research branch. It does not change the canonical ORBIT format, production storage, V1 scope or live integration surface. Do not promote it to a supported product capability, implement PAM import/round-trip or make it a required dependency without independent interoperability testing and a separate product, architecture and security decision.

## Build order

Build the smallest complete user journey first: account, first import/paste/manual entry, background processing, review, search and confirmed-only export. Keep extraction provider-neutral and manual creation available. Validate security, privacy, usability and cost at each milestone.


## Approved product direction (2 January 2027)

27. ORBIT must support both a digital-only experience and an optional physical ORBIT Drive. Users must not need to buy hardware to use ORBIT. The physical device should carry the same ORBIT vault and canonical memory semantics, not a separate product format.
28. The target experience must support offline access to locally held memories and online extensions. Reading, searching and local memory management should not depend on internet availability once a supported vault is present and unlocked. Hosted AI processing, encrypted backup/synchronisation and third-party application connections are online capabilities and require separate user disclosure/permission as appropriate.

## Provisional engineering guardrails for the vault direction

These guardrails constrain future design but do not authorise implementation or replace a detailed architecture/security review:

- Keep the current server-backed V1 intact while the local vault is designed and proven separately. Current V1 is server-readable and is not end-to-end encrypted.
- Keep one canonical ORBIT memory model. The vault container is distinct from Portable Context Format V1, which remains the existing JSON snapshot/exchange contract.
- Do not run the live application database directly from removable USB storage. Prefer a protected local working copy and explicit, versioned, integrity-checked writes back to the drive.
- Use commodity USB-C storage for the first physical prototype. Do not design custom hardware unless testing proves it provides a meaningful benefit.
- Do not build multi-writer synchronisation until revision, conflict, deletion/tombstone, interrupted-write and recovery semantics are specified and tested.
- Do not invent cryptography. Select maintained, audited primitives and complete a threat model, key-management and recovery design before claiming an encrypted vault.
- Keep the existing modular-monolith architecture unless measured needs justify a different deployment shape.
- See [PORTABLE_VAULT_ARCHITECTURE.md](PORTABLE_VAULT_ARCHITECTURE.md) for the proposal and staged acceptance gates.

## Approved owner-operated product direction (2 January 2027)

29. ORBIT's two primary operating modes are Personal ORBIT (runs on the owner's device) and Self-hosted ORBIT (runs on infrastructure the owner controls). They share one ORBIT Core, canonical memory model and vault format; they are not separate products or data-model forks.
30. Neither Personal ORBIT nor Self-hosted ORBIT may require an ORBIT-operated central server for local memory access, installation, export or restore. A company-operated hosted service may exist later only as an optional convenience.
31. Personal ORBIT's target local-memory experience must work offline once a supported vault is available and unlocked. Remote AI, cloud backup, remote access and hosted integrations are optional network capabilities with explicit disclosure and permission.
32. Owners must control the location of their self-hosted data, access policy, backups, updates and network exposure. Self-hosting requirements and ongoing costs must be documented honestly; it is not represented as zero-cost or maintenance-free.
33. The current V1 remains server-backed. These decisions establish product and architecture constraints for future work; they do not claim that standalone Personal ORBIT, offline operations or a polished self-hosted release is implemented.

## Owner-operated engineering guardrails

- Preserve the current server-backed V1 while proving the local vault separately.
- Keep Core/domain semantics independent from deployment location and external service availability.
- Do not introduce mandatory central account callbacks, telemetry, licensing checks or remote kill switches that can disable local memory access.
- Require documented, tested owner-controlled migration between Personal ORBIT and Self-hosted ORBIT.
- Treat any company-hosted deployment as optional and removable, not as the authority for canonical memory ownership.
- See [OWNER_OPERATED_PRODUCT_MODEL.md](OWNER_OPERATED_PRODUCT_MODEL.md).

## Owner-operated deployment rules

- Personal ORBIT and Self-hosted ORBIT are the two primary product modes; an ORBIT-company-hosted service is optional. They must not acquire a mandatory central-service dependency.
- The current server-backed V1 and its managed-production profile remain intact. An owner-operated deployment profile must be explicit, documented and separately tested. Never bypass production safeguards by setting `NODE_ENV=development` or by silently omitting required storage, deletion, parser or authentication controls.
- The first self-hosted target is proposed as a private single-owner installation on a modest Linux host with Docker Compose. This is a target for implementation and testing, not a supported release claim.
- Owner-local private-file storage and a local deletion ledger require their own security, durability, concurrency, backup and isolated-restore acceptance. The local filesystem adapter remains development/test only; a PostgreSQL deletion-ledger prototype on a dedicated database has been added for research but is not wired into API/worker startup. The existing S3 deletion ledger remains the managed-production implementation.
- A local deletion ledger is not equivalent to an independently administered S3 Object Lock ledger. The deployment documentation must state the different failure and compromise boundaries and require a separately protected ledger backup.
- Owner-operated authentication must use a first-owner, one-time bootstrap and closed registration by default if SMTP is not configured. Do not globally disable email verification or open public sign-up to make local installation work.
- The current pinned Better Auth 1.7.32 supports `emailAndPassword.disableSignUp` and `databaseHooks.user.create.before`. Implement owner bootstrap with a central, database-backed single-use claim in the user-creation hook; a hidden/disabled signup form is not an authorization boundary. The owner-operated exception to email verification must remain profile-scoped, and managed V1 behavior must not change.
- Hosted AI remains optional and disabled by default. Basic manual memory operations must not require a model provider or external ORBIT service.
- Parser isolation remains mandatory for imported documents. A self-hosted Compose profile must provide a private authenticated TLS boundary and preserve resource/filesystem/network limits; it must not connect an untrusted parser directly to application credentials.
- A Compose stack is not accepted as self-hosted-ready until clean-install, restart, deletion, backup, isolated-restore, deletion-replay and blocked-egress tests pass.
