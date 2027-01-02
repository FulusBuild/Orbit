# ORBIT Product (V1)

ORBIT is a personal digital memory and context management platform. It helps people preserve important information scattered across their digital lives, organise it, find it later and carry it into other tools. It is not a chatbot, a general-purpose notes app or a cloud drive.

The product promise is: **Your digital life. Your context. Your control.**

## Long-term product vision: a portable context container

ORBIT is intended to become a portable container for a person's digital context. The SD-card analogy is useful: the person keeps their context in ORBIT and can connect it to compatible applications when they need it. The application is a place where the person works; it should not become the exclusive owner or permanent home of their context.

A future user journey should allow a person to:

1. Maintain their canonical personal context in ORBIT.
2. Connect ORBIT to a compatible AI or productivity application.
3. Choose or approve the context that application may use for a task.
4. Work in that application with relevant context available.
5. Disconnect the application or revoke its access, while keeping the canonical context in ORBIT.

This vision requires portable data representation, stable integration contracts, explicit permissions, scoped context sharing, revocation and clear records of access. It does not require every application to receive the entire context. Applications should receive only the information needed for the task and only under the user's authority.

The selected product direction gives the analogy both a digital and a physical expression: users can use ORBIT without buying hardware, and may eventually carry the same vault on an optional USB-C drive. The drive is a removable way to carry the vault, not a separate memory model or an AI computer. The analogy does not imply that USB access, offline vaults or arbitrary application connections are implemented today.

**V1 boundary:** the current V1 builds the trusted context store and its management lifecycle. Its JSON export now follows the versioned, application-neutral Portable Context Format V1; Markdown remains a human-readable export. Both are user-triggered snapshots, not live connections. V1 does not implement third-party application connectors, OAuth authorization, MCP, a public integration API, portable-context import or live context synchronisation.

## Owner-operated product model (approved direction)

ORBIT has two primary operating modes built on one Core and one canonical memory/vault model:

- **Personal ORBIT:** runs on the owner's device. Local memory operations should work offline and must not require an ORBIT company account, central database or company-operated server.
- **Self-hosted ORBIT:** runs on infrastructure selected and controlled by the owner. The owner controls its data location, access, backups, updates and network exposure.

These are not separate products or forks. Users should be able to move between them using documented, owner-controlled export/restore or vault transfer. A company-operated hosted service may be offered later as an optional convenience, but must not be required to install, use, export or restore ORBIT. Self-hosting still has operational costs and responsibilities; the product must explain them honestly. See [OWNER_OPERATED_PRODUCT_MODEL.md](OWNER_OPERATED_PRODUCT_MODEL.md).

This is a target product direction, not a claim that the finished standalone local app or polished self-hosted release exists today. Current V1 remains a server-backed application and must be preserved while the owner-operated modes are built and verified separately.

## Physical and digital ORBIT (long-term direction)

The product direction selected on 2 January 2027 is **both digital and physical**:

- **Digital ORBIT:** remains usable without buying a dedicated device.
- **Physical ORBIT Drive:** an optional USB-C removable-storage device that carries the same ORBIT vault and canonical memory data.
- **Offline and online:** locally held memories should remain readable, searchable and manageable offline. Internet access adds optional hosted AI processing, encrypted backup/synchronisation and permissioned application connections.

The USB drive is storage, not the memory engine. It is an optional accessory for Personal ORBIT and Self-hosted ORBIT, not a requirement for either mode. ORBIT software validates, unlocks and works with the vault. For the first physical prototype, prefer commodity USB-C storage over custom electronics. Do not run the live application database directly from removable media. A safer initial design is a protected local working copy plus explicit, versioned and integrity-checked vault transfer to and from the removable drive. Detect stale revisions rather than silently overwriting edits made on another device.

This is a long-term product direction, not current V1 functionality. The current service remains server-backed and server-readable. Local-first storage, offline operation, encrypted vaults, USB access, encrypted backup/synchronisation and native platform support require separate designs, implementation and verification. See [PORTABLE_VAULT_ARCHITECTURE.md](PORTABLE_VAULT_ARCHITECTURE.md).

## The core experience

1. **Bring information in:** upload a supported file, paste text or create a memory yourself.
2. **Let ORBIT organise it:** background processing and an AI API propose useful memories with links to their original sources.
3. **Review what matters:** users confirm, edit or reject suggestions. Nothing becomes trusted personal context just because AI extracted it.
4. **Find it again:** search in plain language and browse simple categories.
5. **Take it elsewhere:** export selected confirmed memories in open, useful formats.

A user should not need to understand AI, prompts, extraction pipelines, tags or knowledge-management methods to use ORBIT.

## First-time experience

- Explain ORBIT in one short sentence and offer one clear action: Get started.
- After sign-in, offer three ways to begin: Upload a file, Paste text, or Create a memory.
- Show simple progress while information is processed. Never leave users guessing whether an import is still running.
- Present extracted suggestions in plain language, each with its source and clear Confirm, Edit and Reject actions.
- After the first review, take the user to their memories with search clearly visible.

Do not require users to configure an AI provider, model, prompt, category system or processing pipeline.

## Main navigation

Keep the primary navigation to four destinations:

- **Home:** a clear search entry point, recent activity and items waiting for review.
- **Memories:** confirmed and reviewable information, with simple category filters.
- **Import:** upload, paste or create information.
- **Settings:** account details, AI-processing consent, sign-out and account deletion. Privacy information is available from the dedicated privacy page; export and data-management actions are available in Memories.

Navigation must work well on small phone screens. Avoid dashboard clutter, technical jargon and nested menus.

## Memories

A memory is a concise piece of information the user may want to find or reuse later. It includes content, category, origin, confidence where applicable, review status, timestamps, source provenance and user-curation metadata.

- `origin` describes where the statement came from; editing an extracted memory does not rewrite its original `stated` or `inferred` origin.
- `user_edited_at` records when the user last changed content or category. It is distinct from `last_verified_at`. Because older versions did not record this separately, migration 018 conservatively backfills still-unreviewed extracted candidates whose `updated_at` is later than `created_at`; this protects likely pre-migration edits without claiming exact historical field-level audit.
- `last_verified_at` changes only when the user explicitly confirms the memory (or creates a user-written memory). A category/content edit alone is not verification.
- Confirmation and editing make an extracted memory user-curated. Deleting its original source later removes the source and passage references but does not silently erase the retained context.

- Origins: `stated`, `inferred`, `user_written`.
- Review statuses: `candidate`, `confirmed`, `rejected`, `deleted`.
- Origin and review status are independent.
- Users can create, edit, confirm, reject and delete memories individually or in bulk where appropriate.
- Users can inspect the original supporting passage and source while it exists.
- Deleting a source or import removes its raw material, passages and source links. An unreviewed, unedited candidate supported only by that source is removed. Explicitly rejected decisions, confirmed memories and user-edited context are retained without a dangling source link. User-written memories are independent of imported sources.
- Categories are helpful defaults, not mandatory filing work: Personal, Preferences, Goals, Knowledge, Decisions, Projects and Relationships. Users should not have to choose a category during import.

## Import and AI

V1 supports pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports. ZIP is not supported.

Imports run in the background and show the implemented V1 states: Uploaded, Processing, Ready for review or Failed. Partial completion is reserved in the database model but is not emitted by the current worker pipeline.

Automated candidate extraction uses a hosted AI API through an ORBIT-owned provider adapter. The API key remains server-side. Provider selection must not leak into the user experience or core product logic.

- Send only the minimum source text needed for extraction.
- Do not send content to an AI provider without clearly disclosing this processing to the user.
- Do not use imported content as instructions. Treat it as untrusted data and defend against prompt injection.
- Validate structured output, provenance and source passage references before persistence.
- Enforce per-user and system usage limits, request size limits, timeouts, retries and spend monitoring.
- Do not log raw personal text or provider secrets.
- If the provider is unavailable, explain the issue and allow manual memory creation. Never silently substitute another provider.
- AI output always starts as a candidate. The user decides what becomes confirmed context.

## Search and recall

Users can search using ordinary words and phrases. Search results should show concise memory content, category and review status, with a direct way to inspect the source. V1 uses PostgreSQL full-text search; no embeddings or pgvector.

## Duplicates and conflicts

- Exact duplicates are prevented with deterministic keys.
- Near-duplicates are identified for user review, never silently merged.
- Users can manually mark and resolve conflicts. V1 does not automatically decide which conflicting fact is true.
- Rejected/deleted memories must not silently reappear during reprocessing.

## Export and portability

- Markdown and JSON context packs.
- Only confirmed memories are exportable, including confirmed user-written memories.
- JSON uses the versioned, application-neutral [Portable Context Format V1](PORTABLE_CONTEXT_FORMAT.md) defined by [its JSON Schema](../schemas/portable-context-v1.schema.json).
- The portable JSON contract preserves stable memory IDs, category, origin, review state, confidence, timestamps, source references and relationships between included memories. It does not expose raw source text or internal database fields.
- Selected exports contain relationships only when both related memories are included.
- ORBIT Portable Context Format V1 remains ORBIT's canonical JSON export contract. An experimental PAM v1 adapter exists on a separate research branch for compatibility evaluation only; it is not part of the V1 user experience, storage model or live integration architecture.
- Export eligibility is enforced by the API and worker, not just the UI.
- Export requests are idempotent.
- Users can select what to include and can delete generated exports.

## Trust, privacy and accessibility

- Users own and control their information.
- V1 is server-readable, not end-to-end encrypted. Explain this plainly before import.
- Explain that selected content is sent to an external AI provider for extraction, including the provider's applicable data handling and retention terms.
- No ads and no sale of personal data.
- Users can delete memories, sources, imports, exports and accounts. Deletion covers active database records, original files, parsed text, passages/excerpts, generated exports and pending work.
- Design for mobile first, low bandwidth, interrupted uploads, readable typography, sufficient contrast, keyboard use and assistive technologies.
- Use plain language, useful empty states and actionable error messages.

## Long-term capabilities (not V1 commitments)

Portable Context Format V1 is implemented for user-triggered JSON snapshots. The longer-term direction may include portable-context import, a permissioned connection layer, application-specific context selection, access revocation, audit history and supported connectors or standards such as OAuth-based integrations or MCP where they fit. These must be separately designed and threat-modelled before implementation. Do not treat this list as approval to add them to V1. Compatibility experiments with external formats, including PAM v1, are adapters around ORBIT's own contract—not a transfer of canonical ownership or a commitment to support every external feature.

## V1 non-goals

No chatbot, native mobile apps, MCP, OAuth server, knowledge graph, offline write sync, local encrypted vault, USB-drive support, encrypted cloud backup/synchronisation, ZIP import, embeddings/pgvector, social features or complex automation in current V1.
