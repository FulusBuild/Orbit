# Tasks and delivery status

Work in order. Do not mark a verification task complete without recording the exact command, result and limitation. Code being present is not the same as passing its tests.

## Product foundation

- [x] 0. Replace the local-model-only decision with hosted AI API extraction, a provider-neutral adapter, server-side credentials, disclosure, cost controls and manual fallback.
- [x] 1. Define the V1 simplicity principles, first-run journey, four-section navigation and plain-language interaction model in `PRODUCT.md` and `PRODUCT_EXPERIENCE.md`.
- [x] 1a. Explicitly defer building or training an ORBIT-owned mini model. The local-model benchmark is parked, optional and not a V1 delivery gate.

## Implemented code slices (tests still need to run)

- [x] A. Initial Next.js experience, sign-up/sign-in/password reset screens, Better Auth server configuration, SMTP wiring and user-scoped API session flow.
- [x] B. Manual memory create/list/search/edit/confirm/reject/delete APIs and UI; transaction-local `withUser` helper; per-tenant RLS design and tests.
- [x] C. Hosted AI adapter with prompt-injection-aware extraction prompt, strict response schema, provenance validation, timeout handling and unit tests.
- [x] D. Pasted-text import with explicit consent, idempotency hash, source passages, background extraction, usage reservations, import history and source inspection.
- [x] E. Source/import deletion paths that cancel work and remove unsupported AI-derived memories.
- [x] F. Candidate review UI, bulk confirmation/rejection and source provenance links.
- [x] G. Private local export storage, confirmed-only Markdown/JSON generation, idempotency, authenticated downloads and export purge flow.
- [x] H. Per-user AI request/token limits, global request/input-token ceilings, operator kill switch, database circuit breaker and model-price-based global daily spend ceiling.
- [x] I. User control for revoking hosted AI processing consent; service and worker check that consent before processing.
- [x] J. Single-file uploads for TXT, Markdown, text-based PDF, DOCX and JSON; private source storage, parser child, passage persistence, upload consent, durable source purge queue and UI progress.
- [x] K. Password-confirmed Better Auth account deletion with a durable deletion job, private-file cleanup and worker cascade deletion of ORBIT-owned data.

These implementation markers record that code has been added to the development branch. They do not record successful execution.

## Engineering verification and remaining implementation

- [x] 2a. Run all numbered migrations against a fresh disposable PostgreSQL 17 database, then run `db/tests/rls.sql` and `db/tests/grants.sql`. ORBIT CI #327 (31 Dec 2026, commit `a06545a6da6a860939b122a89eb31eb6019a0550`) passed the full migration, RLS and role/grant checks, including the account-deletion cascade regression.
- [x] 2b. Complete the full database security inventory and real pooled-connection isolation test. ORBIT CI #265 passed the complete catalog inventory and two-user pooled RLS test. ORBIT CI #327 then passed the extended max-one-connection regression proving `orbit.account_deleting` is cleared after transaction completion and cannot leak into a later user's reused backend.
- [x] 3a. Run `npm run test:db`, `npm run test:ai`, `npm run test:storage`, `npm run test:worker`, and the storage/API/worker/web builds. ORBIT CI #327 passed all package tests, parser-child tests and API/worker/web builds.
- [x] 3b. Commit the root npm lockfile, use `npm ci` in CI and verify the deterministic install. Commit `95c566a` added `package-lock.json` and changed CI to `npm ci --no-audit --no-fund`; ORBIT CI run #261 (31 Dec 2026) passed.
- [x] 4a. Verify Better Auth schema migration with the restricted migrator and run Better Auth `check schema` using runtime credentials. Both passed in GitHub Actions ORBIT CI run #256.
- [x] 4b. Test signup, email verification, unverified-login denial, sign-in, sign-out, password recovery, session expiry, session revocation after reset and authentication rate limits end to end. The disposable-CI SMTP/API harness in `scripts/auth-e2e.mjs` passed again in ORBIT CI #327 (31 Dec 2026).
- [x] 5a. Verify core memory API behavior with two real users: manual create/update/delete, owner-scoped full-text search, exact duplicate handling, tenant-scoped deduplication, cross-user read/update/delete denial, and rejection of untrusted origins on create/update/delete/bulk mutation. `scripts/auth-e2e.mjs` passed in ORBIT CI #327; pooled RLS isolation is covered by #265 and the GUC-reset regression in #327.
- [x] 5b. Extend route-level integration coverage to the mutating import, upload, source, export, memory, consent and Better Auth endpoints. The E2E suite asserts hostile-origin requests are rejected before side effects for file/text imports, upload, source/import deletion, export create/delete, AI-consent revocation, all memory mutation routes and account deletion. ORBIT CI #327 passed.
- [x] 6. Run upload integration tests for extension/signature and UTF-8 validation, exact and over-limit size boundaries, duplicate/conflicting idempotency keys, failed storage-write cleanup, and source-purge recovery after worker restart. `scripts/auth-e2e.mjs` passed in ORBIT CI #327.
- [ ] 7. Harden the parser child with an OS/container sandbox that enforces filesystem and network restrictions and real CPU/memory limits. Current Node heap limit and timeout are defense-in-depth, not a complete sandbox. ZIP remains out of scope.
- [x] 8a. Verify pg-boss schema migration, queue provisioning, restricted runtime grants and a live queue send/delete smoke test. These passed in GitHub Actions ORBIT CI run #256.
- [ ] 8b. Test retry/backoff, duplicate delivery, worker restart recovery, cancellation races and deletion while provider calls are in flight.
- [x] 9a. Surface owner-scoped near-duplicate hints for candidate memories using the existing PostgreSQL trigram index. Candidate cards show up to three similar saved/reviewable memories and explicitly state that ORBIT keeps them separate. The E2E regression proves a candidate's similar confirmed memory is returned without auto-confirming or merging either record. ORBIT CI #333 passed.
- [ ] 9b. Add user-managed conflict records and review/resolve controls using `orbit.memory_conflicts`. The user, not ORBIT, must decide what is true; no automatic canonical choice or merge.
- [x] 10. Verify confirmed-only export eligibility, request-hash idempotency and conflict handling, generated private files, owner-only downloads, asynchronous delete/purge and inaccessible deleted exports. `scripts/auth-e2e.mjs` passed in ORBIT CI #327.
- [x] 11a. Verify the core account-deletion path end to end: Better Auth session revocation, the durable deletion job, removal of the ORBIT user row and dependent memories/tombstones, and private-file purge. The regression now covers both the root-delete BEFORE trigger and the memory DELETE trigger. `scripts/auth-e2e.mjs` and `db/tests/rls.sql` passed in ORBIT CI #327.
- [ ] 11b. Complete account-deletion lifecycle hardening: queued-job invalidation, deletion while extraction/provider work is in flight, overlapping worker races, deliberate failure/retry recovery, backup-restore deletion reconciliation, and a defined/published backup-retention policy before beta.
- [ ] 12. Add end-to-end acceptance tests for the first-use journey: signup, create/import, review, source inspection, search, export and deletion.
- [ ] 13. Validate the first-use flow with people unfamiliar with technical or knowledge-management tools. Measure mobile usability, low-bandwidth behavior, extraction quality, latency and cost.

## Current blockers and release gates

- The latest successful full ORBIT CI run is #333 on 31 Dec 2026 at commit `221e709b3069db3049661f1b9113cfe997e2b712`. Against a fresh disposable PostgreSQL 17 database it passed all numbered migrations, RLS and grants, full database security inventory, pooled tenant-context isolation including account-deletion GUC reset, Better Auth schema verification, the expanded auth/memory/import/upload/export/account-deletion E2E suite, the near-duplicate API regression, pg-boss runtime permissions, package tests, parser-child tests and API/worker/web builds. It validates the disposable CI database only; it does not prove that a separately deployed database has identical roles, memberships, ownership, grants or RLS policies. Run the read-only inventory against each real deployment before accepting user data or enabling hosted AI.
- A hosted AI provider has not been selected or configured. Hosted AI remains disabled until the operator supplies the model endpoint, provider identity and policies, model token rates and a global spend cap.
- Authentication, memory mutation, route-origin enforcement, import/upload lifecycle, source-purge restart recovery, export generation/download/purge and the core account-deletion path pass end-to-end in CI #327. Near-duplicate hints now pass CI #333; manual conflict management is still outstanding. Full OS-level parser sandboxing, worker/provider race and retry testing, backup/restore deletion reconciliation, backup retention and first-use usability research also remain outstanding.
- The local-model benchmark under `benchmarks/extraction/` is a parked experiment only. It is not part of the active V1 build plan and does not block the hosted-AI path.
- The branch is not merged into `main`, deployed or connected to production data.

## Required sequence

Continue with the workflow:

**Inventory → Trace → Inspect → Prove → Classify → Fix → Test → Cross-check → CI → Record**

Never weaken RLS, authorization, schema constraints or tests to make a build green. Do not enable hosted AI or deploy to production until the provider disclosure, price inputs, daily spend cap, database isolation and deletion controls have been verified.
