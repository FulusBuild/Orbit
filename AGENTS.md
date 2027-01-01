# ORBIT engineering brief

1. `docs/DECISIONS.md` is authoritative for technical choices; `docs/PRODUCT.md` defines product behavior; `docs/PRODUCT_EXPERIENCE.md` defines the V1 user experience.
2. Follow `docs/TASKS.md` in order. Inspect current repository state before each change and keep changes scoped.
3. Run migrations and RLS tests against disposable PostgreSQL 17 before relying on the database layer. If tooling is unavailable, record the blocker; never claim tests passed.
4. Every user-owned table needs `user_id`, FORCE RLS, explicit grants and an isolation test.
5. All user-data queries go through `withUser()`. Never take `user_id` from client input.
6. Never put memory or document text in logs or job payloads.
7. Never weaken a test or RLS policy to make something pass. Report failures.
8. Add new numbered migrations once 001 has been applied anywhere that matters. Never rewrite an applied migration.
9. Keep private benchmark inputs and personal conversation exports out of Git.
10. Automated extraction uses a hosted AI API behind a provider-neutral server-side adapter. Provider credentials never reach the browser. Manual creation must remain available.
11. Treat imported text as untrusted data, defend against prompt injection, validate structured output, disclose external AI processing, and enforce cost/usage limits.
12. State exactly what was run and what was not. Do not describe a prototype as production-ready.
