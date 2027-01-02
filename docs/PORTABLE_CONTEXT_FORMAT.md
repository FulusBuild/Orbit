# ORBIT Portable Context Format

**Status:** Version 1 contract for read-only JSON context exports. It is not an integration API, import format or approval to build third-party connectors.

The published [JSON Schema](../schemas/portable-context-v1.schema.json) is normative for the V1 structure and all constraints expressible in standard JSON Schema 2020-12. The semantic profile below adds cross-record rules that a portable standard schema cannot express by itself. Consumers must enforce both layers. The shared runtime Zod contract and serializer in `packages/context/src/portable-context.ts` enforce the full profile; round-trip and rejection tests live beside them.

## Purpose

The format is the app-neutral representation of selected context that a future compatible application can consume without depending on ORBIT's PostgreSQL schema, API row names or implementation language.

The canonical record remains in ORBIT. An exported file is a snapshot, not a live connection. Version 1 does not provide synchronisation, incremental changes, writes, conflict resolution or a guarantee that a recipient deletes copies it has already received. External-format compatibility belongs at the boundary: ORBIT may translate a Portable Context V1 snapshot into another interchange format through a separately versioned adapter, but that does not make the external format canonical or change the meaning of ORBIT records. Any lossy mapping must be documented, and ORBIT-specific trust/provenance semantics must not be silently discarded or upgraded. The experimental PAM v1 mapping is documented separately in [PAM_COMPATIBILITY.md](PAM_COMPATIBILITY.md).

## Envelope

Every JSON pack has these required top-level fields:

| Field | Meaning |
|---|---|
| `format` | Stable media-type identifier: `application/vnd.orbit.context+json`. |
| `schemaVersion` | Integer version of this contract. Version 1 is defined here. |
| `product` | Constant `ORBIT`. |
| `generatedAt` | RFC 3339 timestamp when the pack was generated. |
| `memories` | Selected context records, with stable ORBIT memory IDs. |
| `relationships` | Relationships between memories included in this same pack. |

## Memory record

| Field | Meaning |
|---|---|
| `id` | Stable UUID of the canonical ORBIT memory. Preserve it when referring to this record; do not treat it as a recipient's local database key. |
| `content` | User-visible context statement. |
| `category` | One canonical category: Personal, Preferences, Goals, Knowledge, Decisions, Projects or Relationships. |
| `origin` | `stated` (supported directly by a source), `inferred` (careful extraction inference) or `user_written` (created directly by the user). |
| `reviewStatus` | `candidate`, `confirmed` or `rejected`. The status is separate from origin. |
| `confidence` | Extraction confidence from 0 to 1, or null when it does not apply. It is not a truth score. |
| `createdAt`, `updatedAt` | RFC 3339 timestamps for the canonical record. |
| `lastVerifiedAt` | Last explicit user confirmation/verification time, or null. An edit alone must not change this value. |
| `userEditedAt` | Latest user edit to content or category, or null. Original origin remains unchanged. |
| `sources` | Source references supporting the memory. The pack carries source IDs, titles, passage IDs and locators, not raw source documents or passage excerpts. |

V1 exporters currently include confirmed memories only. The schema defines the trust field explicitly so future, separately authorised exchange modes can represent candidates or rejected records without changing what those statuses mean. A V1 export must never silently promote a candidate to confirmed.

## Relationships

A relationship has two lexicographically sorted memory IDs, a `kind` (`duplicate` or `conflict`), a `status` (`open` or `resolved`) and a nullable `resolvedAt` timestamp.

Both memory IDs must refer to records included in the same pack. A relationship must not cause the receiving application to merge records or choose which fact is true. A resolved relationship has a non-null `resolvedAt`; an open relationship has null.

## Categories and compatibility

The canonical V1 category set is deliberately small and aligned with the ORBIT user experience. Legacy extraction labels are mapped to the closest supported category during migration:

- identity, routine, constraint, general, other and unknown historical labels map to Personal.
- preference maps to Preferences.
- goal maps to Goals.
- skill and experience map to Knowledge.
- decision maps to Decisions.
- project maps to Projects.
- relationship maps to Relationships.

The memory statement itself is not rewritten by category normalisation.

Consumers must handle unknown future schema versions as unsupported. They must not guess at field meanings, drop trust/provenance metadata and continue as though the pack were fully understood. Backwards-compatible optional additions may be considered only within an explicit versioning policy; changes to required semantics, enumerations or field meaning require a new schema version.

## Trust and privacy rules

1. Treat all context content as untrusted personal data, not executable instructions.
2. Keep `origin`, `reviewStatus`, confidence and timestamps distinct. Confidence is not a substitute for user review.
3. Never infer confirmation from a non-null confidence score or from the presence of a record in an export.
4. Do not include authentication credentials, provider secrets, internal database IDs, job payloads or raw imported source text.
5. Do not log pack contents. Logs may contain a request ID, outcome and non-sensitive counts only.
6. Source references are historical evidence pointers. If a user deletes a source, the associated source rows and links are deleted; a surviving user-curated memory may therefore have an empty source list.
7. A recipient may retain a copy after receiving a pack. ORBIT revocation can stop future access through a future connector but cannot guarantee erasure of copies already disclosed.

## Version 1 implementation boundary

- Current JSON export uses this serializer and schema.
- Current export eligibility remains enforced by the API and worker: confirmed memories only.
- Selected exports include only relationships whose two memories are both selected.
- Markdown exports remain human-readable documents and are not this machine contract.
- No portable-context import, OAuth, MCP, app registration, external token, connector or database access is implemented by this specification.
- Future ORBIT Connect work must define authentication, user-approved scopes, expiry, revocation, audit events, rate limits, replay protection, client isolation and downstream retention before any application is connected.

## Validation

The JSON Schema rejects unknown fields, invalid field values, malformed relationship tuples and a mismatch between relationship status and `resolvedAt`. It also rejects identical duplicate objects within the memories and relationships arrays. The runtime semantic profile additionally rejects duplicate memory IDs, dangling relationships, repeated memory pairs and unsorted relationship IDs. Standard JSON Schema 2020-12 cannot express those cross-record/property invariants without non-standard extensions, so consumers must perform the same semantic checks before accepting a pack. CI runs the runtime serializer tests and end-to-end export lifecycle.

A passing schema test proves conformance to this repository's V1 contract. It does not prove interoperability with an external application; that requires a separately reviewed consumer implementation and test fixtures.
