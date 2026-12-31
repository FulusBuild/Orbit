# ORBIT Connect: Permission Model

**Status:** Future architecture design, not an implemented API or V1 release gate. It defines the security model a future connector must satisfy before ORBIT shares context with another application. It does not select OAuth, MCP or a specific vendor protocol.

## 1. Security objective

ORBIT remains the canonical store of a user's personal context. A connected application is an untrusted external client that may request a narrowly scoped, user-approved context snapshot for a stated task.

A client may access only the context, for the user, purpose, operation and time that ORBIT explicitly authorised. It must not widen that authority, impersonate another user, persist access after revocation or directly access ORBIT's database.

ORBIT must fail closed if identity, consent, scope, user session, grant state or policy cannot be verified.

## 2. Actors and trust boundaries

- **User:** owns the canonical context and approves, reviews and revokes access.
- **ORBIT Core:** authenticates the user, evaluates consent and context lifecycle state, and serves canonical records.
- **Connected client:** an independently identified application requesting context. It is not trusted merely because it presents a client ID.
- **Future ORBIT Connect boundary:** validates client identity, user authority, grant state, purpose and scope before each access.
- **External provider/client infrastructure:** may log, cache, process or retain context after disclosure. ORBIT cannot assume it can erase those copies.

A client identity must be bound to an approved registration and verifiable authentication method. Do not accept an arbitrary client name or a client-supplied user ID as proof of identity or ownership.

## 3. Permission grant model

A grant should bind at least:

| Dimension | Required meaning |
|---|---|
| Grant ID | Random, unguessable, server-generated identifier. |
| User | Authenticated ORBIT user who approved the grant. |
| Client | Registered, authenticated application identity. |
| Scope | Explicit selection of allowed context categories and/or stable memory IDs. |
| Purpose | User-visible reason for access, understandable at approval time. |
| Operations | Read-only retrieval in the first connector release. |
| Issued time | Server-generated grant creation timestamp. |
| Expiry | Mandatory bounded expiry; no indefinite bearer grants. |
| Status | Pending, active, revoked or expired. |
| Consent record | Versioned disclosure and evidence of affirmative approval. |

The server derives the user identity from the verified ORBIT session or a securely bound authorization code/token exchange. It derives the client identity from authenticated client credentials. Never trust the client to assert the user or expand its own scope.

### 3.1 Scope dimensions

A permission must be constrained along multiple dimensions, not represented by a broad read-all permission:

- **Context selection:** selected memory IDs and/or approved canonical categories.
- **Review state:** confirmed context only in the first read-only connector. Candidate/rejected items are excluded by default.
- **Purpose:** a short user-visible purpose associated with the request.
- **Operation:** read-only retrieval initially; no edit, delete, confirm or write-back.
- **Time:** grant expiry and short-lived access tokens.
- **Limits:** per-client/per-user request rates, response size and concurrent requests.

Effective permission is the intersection of the user's active grant, authenticated client identity, requested operation, current context state and ORBIT's server policy. A client request cannot broaden a grant by adding IDs, categories, purposes or operations.

### 3.2 Default-deny and least privilege

- No access exists before affirmative user approval.
- No grant is all-context by default.
- Prefer selected memories for a one-off task; category access is a convenience that still requires explicit review.
- Confirmed context only for the first read-only connector.
- A missing, expired, revoked, malformed or ambiguous grant is denied.
- A new category or operation does not become allowed merely because the schema adds it.
- A client must not receive hidden personal context, source text or metadata unrelated to the task.

## 4. User approval experience

Before granting access, the user must see the verified application name and identity; what it wants to read; which categories or selected memories will be shared; the stated purpose; what it will not be allowed to do; when access expires; and that the receiving application may retain information it has already received, even after revocation.

Approval requires a deliberate affirmative action. Preselected broad permissions, dark patterns, bundled consent and silent grant renewal are not acceptable.

Users need a connection-management screen showing active, pending, expired and revoked grants with client identity, scope, purpose, creation/expiry time and recent access activity. Revocation must be easy to find and immediate for future server-side authorization decisions.

## 5. Token and request security

The final token format is a separate implementation decision. Regardless of protocol:

- Use high-entropy, unguessable, short-lived access credentials.
- Bind credentials to the intended client and grant; validate audience and issuer.
- Do not put access tokens in URLs, browser local storage, analytics events or application logs.
- Store only hashes of opaque refresh/token secrets where feasible; protect signing keys and client secrets separately from database content.
- Rotate refresh credentials on use, detect replay, and revoke the grant/session family on suspected reuse.
- Apply strict issuer, audience, expiry, not-before, signature, client and grant checks.
- Use PKCE or an equivalent code-interception defense for public clients if an authorization-code flow is selected.
- Require authenticated client credentials appropriate to client type; public clients must not pretend to hold confidential secrets.
- Enforce TLS, CSRF protections for browser-bound authorization flows, exact redirect URI matching and state/nonce validation where the selected protocol requires them.
- Prevent confused-deputy attacks by checking the same authenticated client identity across authorization, token exchange and every context request.

Do not implement a protocol merely because it is popular. Evaluate OAuth/OIDC and MCP only against actual trust and interoperability requirements. Protocol selection does not replace ORBIT's application-level consent and scope enforcement.

## 6. Retrieval contract

The first connector should be read-only and return a bounded snapshot conforming to Portable Context Format V1 or a separately versioned response derived from it.

For every retrieval request, ORBIT must authenticate the client; authenticate or securely resolve the user-bound grant; verify the grant is active and not expired or revoked; verify the client matches the grant; validate operation, purpose and scope; intersect requested context with currently confirmed, extant context allowed by the grant; exclude deleted, rejected, unreviewed, suppressed or otherwise ineligible data; serialize only the minimum allowed context; record a content-free access event with grant/client IDs, timestamp, outcome, operation, scope summary and non-sensitive counts; and return a bounded response with a request/correlation ID.

A client may not query the database, use arbitrary SQL, enumerate users, search another user's records or supply a raw user ID as an ownership selector. All data access runs through ORBIT's established owner-scoped database boundary and server-side authorization.

## 7. Revocation, expiry and downstream retention

Revocation and expiry must invalidate future retrieval immediately at the authorization layer. Caches and derived access tokens must be short-lived and checked against current grant state or a bounded revocation mechanism; long-lived self-contained tokens that remain valid after revocation are not acceptable.

ORBIT should mark the grant revoked with a server-generated timestamp and actor; invalidate associated refresh credentials and grant-bound sessions; reject future requests, including requests using a previously issued but unexpired token; emit a durable audit event without copying context content; and show the user that future access is stopped.

ORBIT cannot technically guarantee deletion of context already delivered to an external application. The user-facing consent screen and connection settings must state this plainly. Future contracts should require the client to disclose retention, use context only for the stated purpose, protect it and delete it when no longer needed; those commitments are not equivalent to technical erasure guarantees.

## 8. Audit and operational controls

Audit records should capture grant creation/approval/revocation/expiry; verified client registration; grant ID and user ID in access-controlled audit storage; time, operation, purpose code, outcome and request ID; scope summary and item count without recording memory content; and failed authentication, invalid scope, replay detection and rate limiting.

Do not write raw memory text, full source passages, access tokens, client secrets or sensitive context into logs, traces or analytics.

Add per-user and per-client rate limits, response-size limits, abuse detection, anomaly alerts, client suspension and a global connector kill switch. Define safe behavior during ORBIT downtime, database errors and audit-store outages. A retrieval must not succeed if required authorization or revocation checks cannot be completed.

## 9. Threat model and required mitigations

| Threat | Required mitigation |
|---|---|
| Stolen token | Short expiry, client/grant binding, rotation, secure storage, replay detection and revocation. |
| Client impersonation | Verified client registration and authenticated identity at each protocol boundary. |
| User-ID substitution | Resolve user from verified session/grant; never accept client-selected owner IDs. |
| Scope escalation | Server-side intersection of requested and approved scope; strict schemas; default deny. |
| Confused deputy | Bind client, grant, user, purpose and audience consistently across each request. |
| Cross-tenant access | Owner-scoped database transactions, forced RLS and adversarial tenant-isolation tests. |
| Replay | Nonce/state/PKCE where applicable, single-use authorization codes, token rotation and replay detection. |
| Prompt injection in context | Treat context as untrusted data; return source/trust metadata; never execute content as connector instructions. |
| Over-sharing | Confirmed-only default, field minimisation, selection scopes, response-size caps and user-visible disclosure. |
| Logging leakage | Content-free audit records, secret redaction and automated log inspection tests. |
| Compromised client | Narrow grant, expiry, rate limits, visible access history, client suspension and immediate revocation. |
| Retention beyond revocation | Explicit disclosure, client contractual controls and transparent limits on ORBIT's ability to erase prior disclosures. |
| Audit unavailability | Fail closed when durable authorization/audit requirements cannot be satisfied. |

## 10. Future write-back boundary

Write-back is excluded from the first connector and requires a new decision. A future write must not directly mutate confirmed context. It would require a separate operation scope, source/client provenance, pending-review state, content validation, idempotency, conflict detection, rollback/undo semantics, audit trail and explicit user confirmation. A connected client must never be able to confirm, reject or delete context merely by holding read permission.

## 11. Acceptance criteria before any connector release

A connector is not releasable until automated tests and a security review prove that:

- an unapproved client cannot read any context;
- client A cannot use client B's grant or token;
- user A cannot read user B's context even with a valid client identity;
- a client cannot add categories or memory IDs beyond its grant;
- a grant cannot read candidate, rejected, deleted or suppressed context;
- expired and revoked grants are denied even with previously issued tokens;
- token rotation, replay detection, code interception and CSRF protections work for the chosen flow;
- malicious client payloads, malformed scopes and confused-deputy attempts fail closed;
- rate limits and maximum response sizes are enforced;
- audit events exist for success, denial, revocation and expiry without including memory content;
- logs, traces and error reports contain no tokens, secrets, raw context or source passages;
- user-facing disclosure explains scope, expiry and downstream retention limits;
- revocation stops future server retrieval and the product does not claim to erase copies already received;
- database access remains behind ORBIT's authorization and RLS boundaries;
- an independent security review and a real consumer interoperability test are complete.

## 12. Explicit non-goals

This model does not authorize a public connector API, OAuth server, MCP server, app directory, third-party client credentials, background sync, bidirectional sync or write-back in current V1. Those require explicit product approval, protocol selection, implementation planning and a separate verification gate.
