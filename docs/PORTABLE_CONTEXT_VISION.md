# ORBIT Portable Context Vision

**Status:** Long-term product vision. This document does not expand the current V1 implementation scope.

## The idea

ORBIT is intended to work like an SD card for a person's digital context.

An SD card carries a person's files between compatible devices. ORBIT should carry a person's useful context between compatible applications. The user maintains their context in ORBIT, then connects it to an application when they need that application to understand relevant parts of their background, preferences, knowledge or ongoing work.

The simple promise is:

**Your context belongs to you. Take it to the applications you choose.**

ORBIT is not meant to become another destination where users must do all their work. It should be the place where their canonical personal context is maintained, while other applications are places where that context can be used.

The selected direction gives the SD-card analogy a physical expression as well as a digital one: a person can use Digital ORBIT without buying hardware and may eventually carry the same vault on an optional USB-C ORBIT Drive. The analogy remains about portability, ownership and user choice; it does not imply that a USB device, offline vault or arbitrary application connector is already implemented.

## Digital and physical form

ORBIT should be available as software first, with optional physical storage:

- Digital ORBIT provides the full memory experience without requiring a special device.
- An ORBIT Drive is an optional removable USB-C device carrying the same versioned vault, not a separate memory system.
- The vault should be usable offline on a supported, unlocked device for local reading, search and memory management.
- Internet access should extend the experience with optional AI processing, encrypted backup/synchronisation and permissioned app connections; it should not be required just to access locally held memories.

The physical drive is storage, not the brain. ORBIT software performs memory retrieval, validation, encryption and user interaction. A first prototype should use commodity USB-C storage and a protected local working copy, rather than running a live database directly on a removable drive.

This is the approved product direction, not current functionality. The current V1 remains server-backed and server-readable. Encrypted local vaults, USB access, offline memory operations, encrypted backup/synchronisation and platform-specific applications need separate engineering and security validation. See [PORTABLE_VAULT_ARCHITECTURE.md](PORTABLE_VAULT_ARCHITECTURE.md).

## Owner-operated use

The two primary operating modes are Personal ORBIT and Self-hosted ORBIT. Personal ORBIT runs on the owner's device; Self-hosted ORBIT runs on infrastructure the owner controls. Both share one ORBIT Core, canonical memory model and vault format. Neither requires an ORBIT-operated central server for local memory use. A company-hosted service may be an optional convenience later, never the authority that owns or unlocks the user's canonical context. See [OWNER_OPERATED_PRODUCT_MODEL.md](OWNER_OPERATED_PRODUCT_MODEL.md) for the operating model and its implementation boundaries.

This is a product direction, not current implementation status. Current V1 remains server-backed; a finished standalone local application, offline vault and polished self-hosted release are future work.

## What counts as personal context?

Depending on what the user chooses to save, context may include:

- Personal background and stable preferences.
- Goals, plans and decisions.
- Projects and work history.
- Knowledge and important facts.
- Relationships and relevant people/context.
- Source-backed information collected from documents and conversations.
- User-authored information and AI suggestions that the user has reviewed.

Context is not all equally trustworthy. ORBIT must preserve provenance and review state so an application can distinguish confirmed information from unreviewed suggestions.

## The intended user experience

1. The user builds and maintains their context in ORBIT.
2. The user opens a compatible application.
3. The user chooses to connect ORBIT.
4. ORBIT explains which application is requesting access and what it wants to use.
5. The user approves an appropriate scope or selected context.
6. The application uses the permitted context for the user's task.
7. The user can inspect the connection and revoke access.
8. The canonical context remains in ORBIT and can be connected to another compatible application.

The goal is to avoid repeatedly explaining the same background and preferences to every tool. The user should not have to manually rebuild or maintain separate copies as their primary context store in each application.

## Core principles

### 1. User ownership

The user's context is not owned by an AI provider, connector or client application. ORBIT is the user's chosen home for maintaining the canonical context.

### 2. Portability

Context should be represented in a documented, versioned format that is not tied to one application, AI model or provider.

### 3. Interoperability

Compatible applications should be able to request and use context through a stable integration contract. Compatibility must be built; it should never be implied where no connector exists.

### 4. Explicit, scoped permission

Connecting an application must not automatically grant access to everything. The user should be able to approve the minimum context and operations needed for a task.

### 5. Revocation and transparency

Users should be able to see which applications have access, understand the scope and revoke future access. ORBIT must clearly explain that revocation cannot necessarily erase copies an external application already received.

### 6. Context integrity

Applications must not silently turn suggestions into confirmed personal facts. Provenance, source information and review/trust status should travel with context where relevant.

### 7. Data minimisation

Only send the context necessary for the approved task. Avoid putting sensitive context into integration logs, analytics or job payloads.

### 8. Application independence

ORBIT must not become dependent on a single AI application or provider. Provider adapters and application connectors should remain replaceable.

### 9. Canonical ownership and replaceable adapters

ORBIT must own the meaning, lifecycle and canonical representation of its personal context. External standards are languages ORBIT may choose to speak—not authorities that define ORBIT's identity or control its internal memory model. Support them through explicit, replaceable adapters. An adapter must preserve ORBIT-specific trust and provenance semantics where possible and clearly document any information it cannot represent. If a standard changes, loses adoption or disappears, ORBIT Core and the user's canonical context must remain usable.

This is the architectural meaning of the SD-card analogy: the user's context remains portable and under the user's control across applications and formats. Interoperability expands the places ORBIT can work; it does not relocate ownership of the context.

## Conceptual product boundaries

These are logical responsibilities, not a requirement to split the current modular monolith into separate services.

- **ORBIT Core:** canonical personal context, user management, review, provenance, search, lifecycle and deletion.
- **ORBIT Connect:** a future permissioned boundary for compatible applications to request approved context.
- **Portable Context Format:** a versioned, application-neutral representation used to exchange selected context.

## V1 versus the long-term vision

### Current V1

V1 focuses on building a reliable context foundation:

- Collect information through manual entry, pasted text and supported file imports.
- Suggest memories with provenance.
- Let users review, confirm, edit and reject suggestions.
- Search and manage memories.
- Export confirmed context as Markdown and JSON.
- Provide user controls for privacy, consent and deletion.

V1 does not include a third-party application connection layer. JSON exports now use the versioned [Portable Context Format V1](PORTABLE_CONTEXT_FORMAT.md), with a published JSON Schema and runtime validation. This makes the data representation application-neutral; it does not by itself create a connector, import/synchronization protocol or live connection. The attach-and-use experience remains future work.

### Future capabilities requiring separate approval

- Portable context import and interoperability testing with independently implemented consumers.
- Third-party application registration and authentication.
- Scoped context permissions and user-facing consent.
- Context retrieval for connected applications.
- Connection management, expiry, revocation and access history.
- Standards evaluation, including OAuth-based authorization and MCP where appropriate.
- Carefully governed context write-back, if there is a demonstrated need.

These capabilities are not current V1 commitments or release gates. They require separate product decisions, architecture, threat modelling, implementation plans and acceptance tests.

## Security questions that future integrations must answer

Before a connector is released, its design must answer:

- How is the client application identified and authenticated?
- How does ORBIT verify the user's authority to grant access?
- Can access be restricted by category, selected memory, purpose and duration?
- How are credentials stored, rotated, expired and revoked?
- How are replay, token theft, confused-deputy and cross-tenant attacks prevented?
- How does ORBIT avoid returning unreviewed or unsupported context unintentionally?
- What does the application retain after receiving context, and what can ORBIT realistically revoke?
- How are failures, rate limits and service outages communicated?
- What audit information is recorded without copying personal content into logs?

No connected application should receive direct database access or be trusted with a client-supplied user identity or authorization scope.

## Success looks like

A person can maintain their context once in ORBIT, connect it to different compatible applications when useful, control what each application can access, and leave an application without losing the canonical context they have built.

The applications may change. The user's context remains theirs.

The experimental [PAM compatibility adapter](PAM_COMPATIBILITY.md) is one research example of this approach. It tests translation from ORBIT Portable Context V1 to an external format while keeping ORBIT's format canonical. It is not a production connector or a decision to adopt PAM as ORBIT's core architecture.


## The offline and online promise

Offline use should cover the core local-memory tasks: unlock an available vault, read and search memories, browse provenance, create and edit manual memories, and export or restore supported vault data. Hosted AI extraction, encrypted cloud backup and third-party integrations are online extensions. Any deferred remote operation must be visible to the user and must not silently upload the vault when connectivity returns.

Multi-device synchronisation is harder than copying a file. ORBIT must detect stale revisions, preserve deletion tombstones and provenance, and prevent old backups from resurrecting deleted or rejected memories. The first USB prototype should use one active writer at a time and explicit, verified vault transfers. Automatic multi-writer sync comes later, after conflict and recovery rules are tested.
