# ORBIT Product (V1)

ORBIT is a user-controlled store of personal context, not a chatbot or general notes app. Its V1 loop is: sign in, import information, review and maintain memories, resolve duplicates/conflicts, and export confirmed context.

## Account

- Create an account, sign in/out, recover access by email, and delete the account.
- Better Auth is the authentication choice; account recovery uses an SMTP relay.

## Import

- Support pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports.
- ZIP is not supported in V1.
- Imports run in the background and show Uploaded, Processing, Ready for review, Partially completed or Failed status.
- Automated candidate extraction requires a local model.
- If extraction is unavailable or poor, users can create memories manually or from highlighted source passages.

## Memories

- Memories have content, category, origin, confidence, review status, timestamps and source provenance.
- Origins: `stated`, `inferred`, `user_written`.
- Review statuses: `candidate`, `confirmed`, `rejected`, `deleted`.
- Origin is independent of review status. An inferred memory is not confirmed merely because the model produced it.
- Users can create, edit, confirm, reject and delete memories, individually or in bulk where applicable.
- Users can inspect supporting source passages.
- Rejected/deleted memories must not silently reappear during reprocessing.

## Duplicates and conflicts

- Exact duplicates are prevented with deterministic keys.
- Near-duplicates are identified for user review, never silently merged.
- Users can manually mark and resolve conflicts. V1 does not automatically decide which conflicting fact is true.

## Export

- Markdown and JSON context packs.
- Only confirmed memories are exportable, including confirmed user-written memories.
- Export eligibility is enforced by the API and worker, not just the UI.
- Export requests are idempotent.

## Deletion and trust

- Users can delete memories, sources, imports, exports and accounts.
- Deletion covers active database records, original files, parsed text, passages/excerpts, generated exports and pending work.
- Backup retention and restore-time deletion reconciliation must be documented.
- V1 is server-readable, not end-to-end encrypted. State this plainly. No ads and no data sales.

## V1 non-goals

No chatbot, native mobile apps, MCP, OAuth server, knowledge graph, offline write sync, ZIP import, embeddings or pgvector.
