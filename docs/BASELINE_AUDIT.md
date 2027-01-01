# Starter baseline audit

Date: 2026-12-30

> **Historical snapshot — superseded.** This audit records the starter repository and hosted execution environment as they stood on 30 December 2026. Its schema-gap and test-gap observations are historical, not the current implementation or verification status. Use [TASKS.md](TASKS.md), [ARCHITECTURE.md](ARCHITECTURE.md) and the latest CI run for current status. The benchmark notes below are historical experiment records; the local-model benchmark is now parked optional research, not a V1 gate.

## Environment checks

- Node.js: v22.16.0 available.
- npm: 10.9.2 available.
- Python 3 available.
- `psql`, `postgres`, `initdb` and `docker` are not available in the hosted execution environment.
- Therefore `scripts/db.sh` could not be run. No claim is made that migration `001_init.sql` or `db/tests/rls.sql` passes.
- No local model runtime (`ollama`, `llama-cli`, `llama-server` or `llamafile`) is installed in the hosted execution environment.
- Hosted execution environment reports 3 CPU cores and approximately 5.8 GiB RAM. This is not evidence about the user's target device.

## Static schema mismatches against current decisions

The existing `001_init.sql` is a starter migration and does not yet implement the current schema requirements:

1. Memory origin uses `user`, not `user_written`.
2. Memory review status uses `pending_review` and `archived`, rather than the current `candidate`, `confirmed`, `rejected`, `deleted` vocabulary.
3. Memory dedupe key is a hash of original text and is not a versioned normalization key.
4. Source passages have a uniqueness constraint on `(source_id, content_hash)` but no explicit owner-scoped deterministic `dedupe_key`.
5. `import_stages` lacks an explicit stage column, so it cannot enforce one commit per import, chunk, extractor version and stage.
6. Duplicate and conflict data are combined in `memory_conflicts`; the current design calls for separate duplicate and conflict records and review states.
7. Export records have an idempotency key but no request hash for detecting key reuse with different request content.
8. There is no complete source/import/export/account deletion job and purge model.
9. `pg_trgm` is not enabled and no near-duplicate index exists.
10. The starter RLS test does not yet verify worker isolation, pooled-connection reuse, role attributes or explicit grants.
11. pg-boss is not yet installed or provisioned. Runtime queue permissions have not been tested.

Do not patch these into an already-applied migration. First establish whether migration 001 has been applied anywhere that matters. If it has, add numbered migrations. If it has not, revise the initial migration only after the PostgreSQL test environment is available.

## Work completed in this starter pass

- Added the extraction benchmark protocol and deterministic human-adjudicated scorer.
- Added synthetic JSONL examples only; no real user data was added.
- Added a constrained candidate schema, a provenance-aware extraction prompt, local llama.cpp HTTP runner and Android/Termux setup notes.
- Verified the runner against a local mocked HTTP server, including candidate formatting, source-passage attribution, metadata output and processing-success reporting. **This was a harness test only; no LLM inference was performed.**
- Compiled the runner with Python.
- Updated the build task list to distinguish harness preparation from the still-pending real-device pilot and held-out benchmark.

## Remaining blockers

- A disposable PostgreSQL 17 instance is required to execute the migration and RLS tests.
- A real, permissioned corpus and human-labelled expected memories are required for extraction evaluation.
- The Android pilot must be run on the actual phone. The hosted environment cannot run the device workload, and the model has not yet been downloaded or evaluated.
- Production model choice remains open pending measured accuracy, latency, memory, thermal behavior and license review.
