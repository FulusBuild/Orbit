# Tasks

Work in order. Do not mark a task complete without recording commands, results and known limitations.

- [ ] 0. Run the initial migration and RLS tests against a disposable PostgreSQL 17 database; inspect role attributes and grants; fix failures; lock dependency versions. **Current environment blocker:** no `psql`, PostgreSQL server or Docker executable is available, so this task cannot yet be executed here.
- [ ] 1. Extraction spike on at least 50 real conversation exports/documents and at least 500 manually labelled memories, on low-cost hardware. Use `benchmarks/extraction/`; meet or explicitly revise the quality bar before building the rest.
  - [x] 1a. Define candidate JSON schema, provenance-aware extraction prompt, local runner and Android test instructions.
  - [ ] 1b. Run a 5-10-document non-sensitive pilot on the selected device and record memory, temperature, latency and failures.
  - [ ] 1c. Build the permissioned private corpus, split by document/thread, and label at least 500 gold memories.
  - [ ] 1d. Freeze configuration and run the held-out benchmark; human-adjudicate all candidates and report metrics/confidence intervals.
  - [ ] 1e. Separately label and measure exact/near-duplicate detection.
- [ ] 2. Update migrations and schema to current decisions: Better Auth in `authn` (role `orbit_auth`), origin/review status separation, suppression, source-passage dedupe, extraction stages, duplicates, conflicts, exports and deletion records.
- [ ] 3. Better Auth integration, SMTP recovery, provision `orbit.users` and identity mapping.
- [ ] 4. Fastify API: session, `withUser`, `/v1/me`, manual memory CRUD, source-passage memory creation and PostgreSQL full-text search.
- [ ] 5. Storage adapter, upload and paste, source lifecycle and file purge job.
- [ ] 6. pg-boss grants created by migration; worker establishes owner RLS context before reading rows; sandboxed parser child process.
- [ ] 7. Extraction pipeline with stage idempotency, local model, exact/near dedupe and suppression.
- [ ] 8. Review UI, bulk accept/reject, duplicate review and manual conflict management.
- [ ] 9. Confirmed-only Markdown/JSON export with idempotency and deletion-safe generation.
- [ ] 10. Memory/source/import/export/account deletion, backup/restore reconciliation and full acceptance suite.
