# Tasks and delivery status

Work in order. Do not mark a verification task complete without recording the exact command, result and limitation. Code being present is not the same as passing its tests.

## Product foundation

- [x] 0. Replace the local-model-only decision with hosted AI API extraction, a provider-neutral adapter, server-side credentials, disclosure, cost controls and manual fallback.
- [x] 1. Define the V1 simplicity principles, first-run journey, four-section navigation and plain-language interaction model in `PRODUCT.md` and `PRODUCT_EXPERIENCE.md`.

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
- [x] K. Password-confirmed Better Auth account deletion with a durable deletion job, private-file cleanup and worker cascade deletion of ORBIT-owned data.
- [x] J. Single-file uploads for TXT, Markdown, text-based PDF, DOCX and JSON; private source storage, parser child, passage persistence, upload consent, durable source purge queue and UI progress.

These implementation markers record that code has been added to the development branch. They do not record successful execution.

## Engineering verification and remaining implementation

- [x] 2a. Run all numbered migrations against a fresh disposable PostgreSQL 17 database, then run `db/tests/rls.sql` and `db/tests/grants.sql`. GitHub Actions ORBIT CI run #256 (31 Dec 2026) passed migrations, RLS and the explicit role/grant boundary assertions.
- [ ] 2b. Complete a separate security inventory of every role attribute, every user-owned table's FORCE RLS status, all schema/table/column grants and pooled-connection reuse. The passing SQL assertions cover important least-privilege cases but are not a substitute for this full inventory.
- [x] 3a. Run `npm run test:db`, `npm run test:ai`, `npm run test:storage`, `npm run test:worker`, and the storage/API/worker/web builds. All passed in GitHub Actions ORBIT CI run #256 (31 Dec 2026).
- [ ] 3b. Generate and commit the root npm lockfile, then change CI from `npm install` to `npm ci` and verify a clean lockfile-based install. No root lockfile is currently committed.
- [x] 4a. Verify Better Auth schema migration with the restricted migrator and run Better Auth `check schema` using runtime credentials. Both passed in GitHub Actions ORBIT CI run #256.
- [ ] 4b. Test signup, email verification, sign-in, sign-out, password recovery, session expiry and rate limits end to end.
- [ ] 5. Verify actual API route behavior, CSRF/origin protection, session ownership, full-text search, duplicate suppression and pooled RLS isolation with two real users.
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

- The latest GitHub Actions ORBIT CI run #256 passed on 31 December 2026 against disposable PostgreSQL 17. The local editing environment still has no PostgreSQL client/server or Docker executable; database verification was performed in CI.
- A root npm lockfile is not committed. CI currently uses `npm install`, not a deterministic `npm ci` install.
- A provider has not been selected or configured. Hosted AI remains disabled until the operator supplies the model endpoint, provider identity and policies, model token rates and a global spend cap.
- The worker parser-child unit tests passed, but end-to-end file-upload validation and lifecycle tests remain outstanding. Full OS-level parser sandboxing and backup/restore deletion reconciliation are unimplemented. Account deletion code has not passed an end-to-end test.
- The branch is not merged into `main`, deployed or connected to production data.

## Required sequence

Continue with the workflow:

**Inventory → Trace → Inspect → Prove → Classify → Fix → Test → Cross-check → CI → Record**

Never weaken RLS, authorization, schema constraints or tests to make a build green. Do not enable hosted AI or deploy to production until the provider disclosure, price inputs, daily spend cap, database isolation and deletion controls have been verified.
