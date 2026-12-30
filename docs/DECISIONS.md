# Decisions (current; supersedes older architecture notes)

1. Better Auth, not Supabase Auth. Use an SMTP relay for verification and account recovery.
2. No embeddings or pgvector in V1. Use PostgreSQL full-text search and `pg_trgm` for near-duplicates.
3. No ZIP import in V1.
4. Automated candidate extraction requires a local model. Manual memory creation and creation from highlighted source passages are the fallback.
5. Memory `origin` is separate from review status. Origins: `stated`, `inferred`, `user_written`. Review statuses: `candidate`, `confirmed`, `rejected`, `deleted`.
6. Only confirmed memories are exportable, including confirmed user-written memories. The API and export worker enforce this, not only the UI.
7. Worker reads the trusted owner ID from the internal job payload, sets transaction-local RLS context, and only then reads the referenced user-owned row.
8. File parsing runs in a sandboxed child process with time, CPU and memory limits, restricted filesystem/network access and no database credentials.
9. pg-boss schema and queues are created or migrated by a controlled migration identity. Runtime API/worker roles receive only required queue grants and cannot create or migrate queue schema.
10. Extraction output is idempotent per import, chunk, extractor version and stage. Memory and source-passage dedupe keys are deterministic and database-enforced. Export requests use idempotency keys and request hashes.
11. Exact duplicates are suppressed. Near-duplicates use `pg_trgm` and require user review. V1 supports manual conflict marking; no silent merging or automatic conflict resolution.
12. Rejected and deleted memories must not reappear during reprocessing. Keep minimal suppression/tombstone records, preferably keyed HMACs rather than duplicate plaintext.
13. OAuth and MCP are deferred to a separate future architecture document.

## Deletion

- Memory deletion removes the active memory and source links, excludes it from search/export, and writes a suppression tombstone so exact re-extraction cannot recreate it. Reworded semantic equivalents are not guaranteed to be detected in V1; near-duplicate review remains available.
- Rejection is distinct from deletion. Rejected memories remain as review decisions but are not searchable/exportable and must be suppressed during reprocessing.
- Source deletion removes its original file, parsed text, passages/excerpts, metadata and source links. A memory with independent supporting sources may remain; a memory supported only by the deleted source is removed unless it was manually written and the user chooses to retain it.
- Import deletion removes its associated source material and pending processing work.
- Export deletion revokes download access and purges the generated file.
- Account deletion revokes sessions, blocks new work, purges active user data and files, and invalidates pending jobs.
- Backups have a proposed maximum 30-day retention. Restored backups must be reconciled against a durable deletion ledger before user traffic is enabled. Physical removal from immutable backups is not claimed to be immediate.

## Build order

The first engineering milestone is a local extraction benchmark on real conversation exports and documents using low-cost hardware. Do not build the wider application until the proposed quality bar is measured and either passed or revised with explicit evidence.
