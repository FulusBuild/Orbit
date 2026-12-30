# Tasks

Work in order. Do not mark a task complete without recording commands, results and known limitations.

## Product foundation
- [x] 0. Replace the local-model-only decision with hosted AI API extraction, provider-neutral adapter, server-side credentials, disclosure, cost controls and manual fallback.
- [x] 1. Define the V1 simplicity principles, first-run journey, four-section navigation and plain-language interaction model in `PRODUCT.md` and `PRODUCT_EXPERIENCE.md`.

## Engineering
- [ ] 2. Run the initial migration and RLS tests against a disposable PostgreSQL 17 database; inspect role attributes and grants; fix failures; lock dependency versions. **Current environment blocker:** no `psql`, PostgreSQL server or Docker executable was available in the previous hosted environment; verify again before claiming this remains current.
- [ ] 3. Update migrations and schema to current decisions: Better Auth in `authn` (role `orbit_auth`), origin/review status separation, suppression, source-passage dedupe, extraction stages, duplicates, conflicts, exports and deletion records.
- [ ] 4. Better Auth integration, SMTP recovery, provision `orbit.users` and identity mapping.
- [ ] 5. Fastify API: session, `withUser`, `/v1/me`, manual memory CRUD, source-passage memory creation and PostgreSQL full-text search.
- [ ] 6. Storage adapter, upload and paste, source lifecycle and file purge job.
- [ ] 7. pg-boss grants created by migration; worker establishes owner RLS context before reading rows; sandboxed parser child process.
- [ ] 8. Hosted AI extraction adapter, strict schema/provenance validation, provider timeout/retry policy, prompt-injection defenses, per-user quotas, global spend ceilings and manual fallback.
- [ ] 9. Review UI, bulk accept/reject, duplicate review and manual conflict management.
- [ ] 10. Confirmed-only Markdown/JSON export with idempotency and deletion-safe generation.
- [ ] 11. Memory/source/import/export/account deletion, backup/restore reconciliation and full acceptance suite.

## Product validation
- [ ] 12. Test first-use journey with people unfamiliar with knowledge-management tools. Observe whether they can import or create their first memory, review it, find it and export it without coaching.
- [ ] 13. Measure mobile usability, low-bandwidth behavior, extraction quality, latency and per-user AI cost before beta.
