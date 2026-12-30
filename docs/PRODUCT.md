# ORBIT Product (V1)

ORBIT is a personal digital memory and context management platform. It helps people preserve important information scattered across their digital lives, organise it, find it later and carry it into other tools. It is not a chatbot, a general-purpose notes app or a cloud drive.

The product promise is: **Your digital life. Your context. Your control.**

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
- **Settings:** account, privacy, security, exports and data controls.

Navigation must work well on small phone screens. Avoid dashboard clutter, technical jargon and nested menus.

## Memories

A memory is a concise piece of information the user may want to find or reuse later. It includes content, category, origin, confidence where applicable, review status, timestamps and source provenance.

- Origins: `stated`, `inferred`, `user_written`.
- Review statuses: `candidate`, `confirmed`, `rejected`, `deleted`.
- Origin and review status are independent.
- Users can create, edit, confirm, reject and delete memories individually or in bulk where appropriate.
- Users can inspect the original supporting passage and source.
- Categories are helpful defaults, not mandatory filing work: Personal, Preferences, Goals, Knowledge, Decisions, Projects and Relationships. Users should not have to choose a category during import.

## Import and AI

V1 supports pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports. ZIP is not supported.

Imports run in the background and show understandable states: Uploaded, Processing, Ready for review, Partially completed or Failed.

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

## V1 non-goals

No chatbot, native mobile apps, MCP, OAuth server, knowledge graph, offline write sync, ZIP import, embeddings/pgvector, social features or complex automation.
