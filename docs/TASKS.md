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

- [x] 2a. Run all numbered migrations against a fresh disposable PostgreSQL 17 database, then run `db/tests/rls.sql` and `db/tests/grants.sql`. GitHub Actions ORBIT CI run #256 (31 Dec 2026) passed migrations, RLS and the explicit role/grant boundary assertions.
- [x] 2b. Complete the full database security inventory and real pooled-connection isolation test. GitHub Actions ORBIT CI run #265 passed on 31 Dec 2026 at commit `07f745f9e830a1866ec94e5567829787834f139c`. The run checked role attributes/memberships, database/schema/table/column/function/type/default ACLs, all 15 tenant tables' ownership and FORCE RLS, RLS policies, schema separation, the API root-delete boundary, and same-backend reuse across two users.
- [x] 3a. Run `npm run test:db`, `npm run test:ai`, `npm run test:storage`, `npm run test:worker`, and the storage/API/worker/web builds. All passed in GitHub Actions ORBIT CI run #256 (31 Dec 2026); run #265 also completed successfully.
- [x] 3b. Commit the root npm lockfile, use `npm ci` in CI and verify the deterministic install. Commit `95c566a` added `package-lock.json` and changed CI to `npm ci --no-audit --no-fund`; ORBIT CI run #261 (31 Dec 2026) passed.
- [x] 4a. Verify Better Auth schema migration with the restricted migrator and run Better Auth `check schema` using runtime credentials. Both passed in GitHub Actions ORBIT CI run #256.
- [x] 4b. Test signup, email verification, unverified-login denial, sign-in, sign-out, password recovery, session expiry, session revocation after reset and authentication rate limits end to end. The disposable-CI SMTP/API harness in `scripts/auth-e2e.mjs` passed in ORBIT CI #284 (31 Dec 2026).
- [x] 5a. Verify core memory API behavior with two real users: manual create/update/delete, owner-scoped full-text search, exact duplicate handling, tenant-scoped deduplication, cross-user read/update/delete denial, and rejection of an untrusted write origin. `scripts/auth-e2e.mjs` passed in ORBIT CI #284 (31 Dec 2026). Pooled RLS context isolation is separately verified in #265.
- [ ] 5b. Extend route-level integration coverage to imports, uploads, source deletion, exports and every remaining mutating route's origin/CSRF boundary. Do not infer coverage of those routes from the memory-route suite.
- [ ] 6. Run upload integration tests for type/magic validation, size boundaries, duplicate idempotency keys, failed storage writes and cleanup. Confirm source purge recovery after worker restarts.
- [ ] 7. Harden the parser child with an OS/container sandbox that enforces filesystem and network restrictions and real CPU/memory limits. Current Node heap limit and timeout are defense-in-depth, not a complete sandbox. ZIP remains out of scope.
- [x] 8a. Verify pg-boss schema migration, queue provisioning, restricted runtime grants and a live queue send/delete smoke test. These passed in GitHub Actions ORBIT CI run #256.
- [ ] 8b. Test retry/backoff, duplicate delivery, worker restart recovery, cancellation races and deletion while provider calls are in flight.
- [ ] 9. Review near-duplicate suggestions and manually managed memory conflicts in the product UI. Do not auto-merge or decide which conflicting fact is true.
- [ ] 10. Add service-level tests proving confirmed-only export eligibility, request-hash idempotency, deletion-safe file generation, private download access and purge recovery.
- [ ] 11. Verify account deletion end to end, including Better Auth session revocation, queued-job invalidation, source/export file purge, failure/retry recovery and races with active workers. Implement backup-restore deletion reconciliation and define/publish backup retention before beta.
- [ ] 12. Add end-to-end acceptance tests for the first-use journey: signup, create/import, review, source inspection, search, export and deletion.
- [ ] 13. Validate the first-use flow with people unfamiliar with technical or knowledge-management tools. Measure mobile usability, low-bandwidth behavior, extraction quality, latency and cost.

## Current blockers and release gates

- The latest recorded successful full ORBIT CI run is #284 on 31 Dec 2026 at commit `479bd2a01128b386769974191cd94abfde529346`. Against a disposable PostgreSQL 17 database it passed migrations, role/grant and catalog security inventory, pooled RLS isolation, Better Auth schema verification, the auth and two-user memory-route E2E suite, pg-boss runtime permissions, package tests, parser-child tests and API/worker/web builds. It does not prove that a separately deployed database has identical roles, memberships, ownership, grants or RLS policies; run the read-only inventory against each real deployment before accepting user data or enabling hosted AI.
- A hosted AI provider has not been selected or configured. Hosted AI remains disabled until the operator supplies the model endpoint, provider identity and policies, model token rates and a global spend cap.
- Authentication and the core memory routes now have end-to-end coverage in CI. Import/upload validation and lifecycle tests, broader route-origin checks, full OS-level parser sandboxing, backup/restore deletion reconciliation and end-to-end account-deletion verification remain outstanding.
- The local-model benchmark under `benchmarks/extraction/` is a parked experiment only. It is not part of the active V1 build plan and does not block the hosted-AI path.
- The branch is not merged into `main`, deployed or connected to production data.

## Required sequence

Continue with the workflow:

**Inventory → Trace → Inspect → Prove → Classify → Fix → Test → Cross-check → CI → Record**

Never weaken RLS, authorization, schema constraints or tests to make a build green. Do not enable hosted AI or deploy to production until the provider disclosure, price inputs, daily spend cap, database isolation and deletion controls have been verified.
