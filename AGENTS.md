# Brief for ChatGPT

You are continuing ORBIT from this base.

1. DECISIONS.md overrides PRODUCT.md, which overrides ARCHITECTURE.md (old rev 0.1).
2. Work through docs/TASKS.md in order, one task per change.
3. First run scripts/db.sh against a disposable PostgreSQL 17 database and fix anything that fails. If PostgreSQL tooling is unavailable, record the blocker; do not claim the migration or tests passed.
4. Every user-owned table needs user_id, FORCE RLS, explicit grants and an isolation test.
5. All user-data queries go through withUser(). Never take user_id from client input.
6. Never put memory or document text in logs or job payloads.
7. Never weaken a test or RLS policy to make something pass. Report it instead.
8. Add new numbered migrations once 001 has been applied anywhere that matters. Never rewrite an applied migration.
9. Keep private benchmark inputs and personal conversation exports out of Git.
10. Do not select a local model until the extraction benchmark records quality and hardware results.
11. State what you ran and what you did not.
