# ORBIT Product Experience & Simplicity Specification

**Status:** V1 experience baseline. This document translates the product vision into observable user journeys and interface behavior.

## Experience promise

ORBIT helps people keep important information from their digital lives in one place, find it later and take it with them. It should feel understandable without prior knowledge of AI or personal knowledge management.

The product should organise people's digital lives without requiring them to become organisers. Long term, ORBIT should feel like a personal memory device and system that a person owns and connects, not merely a website that stores information.

## Owner-operated experience (future direction)

On first launch, users should be able to choose a clear operating mode without being forced into a company account:

- **Personal ORBIT:** install and use a local vault on this device. Explain that local memory tasks work offline once the vault is available and unlocked.
- **Self-hosted ORBIT:** connect to an ORBIT server the user has installed and controls. Explain what that server stores and who administers it.

The same memories and vault must remain portable between the two modes. Do not make users understand databases, containers, DNS or cryptographic terminology to complete ordinary setup; advanced deployment instructions belong in a separate administrator guide. A managed ORBIT service may be offered later as an optional path, clearly distinguished from owner-operated use.

The finished experiences are not implemented in current V1. Current V1 is server-backed and requires its existing web/API/database deployment model.

## Design principles

1. **One clear next step:** each screen should make the primary action obvious.
2. **Plain language:** say “Memories”, “Import”, “Review” and “Export”, not “entities”, “ingestion”, “extraction pipeline” or “context graph”.
3. **User control:** AI suggests; the user decides. Show the source behind a suggestion.
4. **Progressive disclosure:** show essential information first; reveal technical detail only when useful.
5. **Low effort:** sensible defaults, bulk review and automatic grouping; no mandatory tagging or folder setup.
6. **Portable by default:** make export and deletion discoverable, not hidden.
7. **Mobile-first and resilient:** comfortable touch targets, responsive layouts, low data use and recoverable uploads.

## Long-term connected-app experience (future direction)

The eventual experience should make connecting ORBIT feel as simple as attaching a personal context container to a tool:

1. The user chooses a compatible application and selects Connect ORBIT.
2. ORBIT clearly identifies the application and explains what it is requesting.
3. The user grants access to an appropriate scope or selected context, rather than automatically sharing everything.
4. The application uses the approved context for the user's task.
5. The user can inspect, disconnect or revoke the application's access from ORBIT.

The interface should make it clear which application is connected, what it can access, why access was granted and how to stop it. Permission language must be understandable to ordinary users. No connector should imply that an application owns or permanently copies the user's entire ORBIT context.

This is a future experience direction only. The current V1 does not provide application connections or permission management for third-party clients.

## Long-term physical vault experience (future direction)

The approved product direction includes both Digital ORBIT and an optional physical USB-C ORBIT Drive. A user must be able to use ORBIT without purchasing hardware; connecting a drive should add portability, not unlock a different or more complete memory format.

The intended first-drive journey is:

1. The user connects a supported USB-C storage device.
2. The user opens ORBIT and chooses the vault through the operating system's supported file/storage picker.
3. ORBIT checks the vault's format and integrity, then asks the user to unlock it.
4. ORBIT opens a protected local working copy. The live application database does not run directly from removable storage.
5. The user can disconnect the drive and continue using the local vault offline.
6. When saving back to the drive, ORBIT checks the parent revision, writes and verifies a new generation, and reports success only after the commit is complete.
7. If the drive has a newer revision from another device, ORBIT must stop and offer a safe recovery/merge path rather than silently overwrite it.

Offline local-memory tasks should include reading, searching, browsing sources/provenance and manual creation/editing. Hosted AI extraction, encrypted cloud backup/synchronisation and compatible app connections are online extensions. The app must explain which features need internet access and must not silently transmit the vault when a connection returns.

The experience must handle denied permissions, unsupported filesystems, read-only/full media, unexpected removal, corruption, failed unlock and stale revisions with plain-language recovery instructions. Android, desktop and iOS/iPadOS access must be validated separately.

These are future design goals, not current V1 features. Current V1 is a web application backed by the ORBIT API and PostgreSQL; it does not provide an offline vault or physical-drive integration.

## First-time journey

### 1. Welcome
Headline: “Your digital life. Your context. Your control.”
Supporting text: “Keep important information from your documents and conversations organised, searchable and yours.”
Primary action: “Get started”.

### 2. Choose how to begin
Offer three equally understandable actions:
- Upload a file
- Paste text
- Create a memory

Do not ask the user to select an AI model, provider, prompt, category taxonomy or technical settings.

### 3. Explain processing and privacy
Before the first AI-assisted import, explain in plain language that ORBIT sends relevant extracted text to its AI service provider to suggest memories. Link to a concise explanation of what is sent, why, and the provider's applicable data handling. Do not imply that the service is end-to-end encrypted.

### 4. Show progress
Use human-readable V1 states: Uploaded, Processing, Ready for review and Failed. The database reserves a `partially_completed` value for future multi-stage handling, but the current worker does not emit it, so the V1 interface must not imply that partial completion is available. Explain failures and offer a retry or manual path. Never imply an import succeeded when only upload completed.

### 5. Review suggestions
Each candidate card shows:
- A concise memory statement.
- A human-readable category.
- A source label and “View source”.
- Clear Confirm, Edit and Reject actions.

Provide bulk confirm/reject only where the user can see exactly what is selected. Do not auto-confirm AI output.

### 6. First useful moment
After review, take the user to their saved memories. Show search prominently and a small confirmation such as “Your first memories are ready”. Avoid celebratory clutter or empty dashboard metrics.

## Main navigation

Four destinations:
- **Home:** search entry point, recent activity and review queue.
- **Memories:** saved information and simple category filters.
- **Import:** upload, paste or create.
- **Settings:** account details, AI-processing consent, sign-out and account deletion. Keep privacy information on the dedicated privacy page, and expose export and source/import data controls in Memories.

On narrow screens use a compact, persistent navigation pattern with labels. Do not hide essential actions behind a drawer.

## Memory presentation

Use readable cards or list rows, not dense tables. Show the memory first, category and review state second, source access nearby. Distinguish candidate, confirmed and rejected decisions visually and textually. Keep original origin separate from the later 'Edited by you' signal: an edit must not silently change a candidate into confirmed context. Rejected decisions remain visible to the owner and may be explicitly confirmed again. Make editing and deletion predictable.

When a source or import is deleted, explain that its original material and source links are removed. Remove only unreviewed, unedited candidate memories that depend solely on the deleted source; retain rejected decisions, confirmed memories and user-edited context without stale source links.

Suggested starter categories: Personal, Preferences, Goals, Knowledge, Decisions, Projects and Relationships. Categories are optional organisation aids, not required fields in the user's workflow.

## Search and recall

Place search where users can find it immediately. Accept ordinary words and phrases. Results should explain why an item matched where practical, show review state and provide source inspection. Empty results should offer useful next actions without implying information was deleted.

## Accessibility and inclusion

- Responsive from small phone widths upward.
- Semantic headings, labels and form controls.
- Full keyboard operation and visible focus.
- Screen-reader names for icon-only controls; avoid icon-only primary navigation.
- Sufficient contrast and scalable text.
- Touch targets suitable for mobile use.
- Avoid color as the only signal for status.
- Clear validation, loading, empty and error states.
- Minimise large assets and unnecessary network requests.

## V1 acceptance checks

A first-time participant unfamiliar with ORBIT should be able to, without coaching:
1. Explain in their own words what ORBIT is for after seeing the welcome screen.
2. Import a supported file or paste text.
3. Understand that AI processing is external and what it does.
4. Find a candidate, inspect its source, edit it and confirm it.
5. Search for the confirmed memory.
6. Export confirmed memories.
7. Find deletion and privacy controls.

Record observed confusion and task completion, not just subjective design approval.