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

- [ ] 2. Run every numbered migration against a fresh disposable PostgreSQL 17 database. Run `db/tests/rls.sql` and `db/tests/grants.sql`. Inspect role attributes, FORCE RLS, schema/table/column grants, and pooled connection reuse. Record the logs.
- [ ] 3. Run `npm run test:db`, `npm run test:ai`, `npm run test:storage`, and the full API/worker/web builds. Review all TypeScript errors and test failures. Commit a lockfile after a successful dependency installation.
- [ ] 4. Verify Better Auth schema migration and `check schema` with separate migration/runtime roles. Test signup, email verification, sign-in, sign-out, password recovery, session expiry and rate limits end to end.
- [ ] 5. Verify actual API route behavior, CSRF/origin protection, session ownership, full-text search, duplicate suppression and pooled RLS isolation with two real users.
- [ ] 6. Run upload integration tests for type/magic validation, size boundaries, duplicate idempotency keys, failed storage writes and cleanup. Confirm source purge recovery after worker restarts.
- [ ] 7. Harden the parser child with an OS/container sandbox that enforces filesystem and network restrictions and real CPU/memory limits. Current Node heap limit and timeout are defense-in-depth, not a complete sandbox. ZIP remains out of scope.
- [ ] 8. Verify queue migrations and pg-boss grants with live PostgreSQL. Test retries, duplicate delivery, worker restart recovery, cancellation races and deletion while provider calls are in flight.
- [ ] 9. Review near-duplicate suggestions and manually managed memory conflicts in the product UI. Do not auto-merge or decide which conflicting fact is true.
- [ ] 10. Add service-level tests proving confirmed-only export eligibility, request-hash idempotency, deletion-safe file generation, private download access and purge recovery.
- [ ] 11. Verify account deletion end to end, including Better Auth session revocation, queued-job invalidation, source/export file purge, failure/retry recovery and races with active workers. Implement backup-restore deletion reconciliation and define/publish backup retention before beta.
- [ ] 12. Add end-to-end acceptance tests for the first-use journey: signup, create/import, review, source inspection, search, export and deletion.
- [ ] 13. Validate the first-use flow with people unfamiliar with technical or knowledge-management tools. Measure mobile usability, low-bandwidth behavior, extraction quality, latency and cost.

## Current blockers and release gates

- The current editing environment has Node.js/npm but no PostgreSQL client/server or Docker executable, so database migration/RLS execution cannot be claimed here.
- GitHub Actions was present, but recent runs observed during implementation were queued. No CI success is recorded yet.
- A provider has not been selected or configured. Hosted AI remains disabled until the operator supplies the model endpoint, provider identity and policies, model token rates and a global spend cap.
- File upload and parser code are present but remain unverified; full OS-level parser sandboxing and backup/restore deletion reconciliation remain unimplemented. Account deletion code has been added but also remains unverified.
- The branch is not merged into `main`, deployed or connected to production data.

## Required sequence

Continue with the workflow:

**Inventory → Trace → Inspect → Prove → Classify → Fix → Test → Cross-check → CI → Record**

Never weaken RLS, authorization, schema constraints or tests to make a build green. Do not enable hosted AI or deploy to production until the provider disclosure, price inputs, daily spend cap, database isolation and deletion controls have been verified.
