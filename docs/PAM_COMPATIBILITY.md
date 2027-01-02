# PAM compatibility prototype

**Status:** Experimental research adapter on a non-main branch. It does not change ORBIT's canonical storage, export format, database, or live integrations.

## Purpose

Evaluate whether ORBIT Portable Context Format V1 can be represented in Portable AI Memory (PAM) v1.0 without silently changing trust, provenance, or ownership semantics.

PAM is an independent interchange specification, not an ORBIT dependency or an industry-wide adoption guarantee. The prototype targets the published v1.0 schema and documentation:

- Specification: https://portable-ai-memory.org/spec/v1.0/
- Main JSON Schema: https://github.com/portable-ai-memory/portable-ai-memory/blob/master/schemas/portable-ai-memory.schema.json
- Project repository and licence details: https://github.com/portable-ai-memory/portable-ai-memory

PAM's specification is published under CC BY 4.0; its JSON Schema and reference implementation are published under Apache 2.0. ORBIT does not vendor PAM source code or schema in this prototype.

## What the adapter does

The optional TypeScript adapter module `packages/context/src/pam-v1.ts` converts an ORBIT Portable Context V1 snapshot to a PAM v1.0 memory-store document. It is available only through the dedicated `@orbit/context/pam-v1` subpath; the canonical `@orbit/context` package entrypoint does not export or load PAM code. The production API and worker use the canonical entrypoint, while the research sample imports the adapter subpath directly.

- It requires `snapshotScope: "all_confirmed"` before creating PAM's `export_type: "full"`. ORBIT V1 can represent user-selected subsets, while PAM defines a full export as the complete memory store. Callers must not use this adapter for ORBIT's `selected` export mode; the explicit scope declaration is a guard against labelling a partial selection as a complete store.
- It accepts an opaque, separately supplied owner ID. Callers must not pass ORBIT's internal account ID, an email address, or an authentication identifier.
- It exports confirmed memories only. Candidate and rejected memories are counted and skipped; they are never represented as active PAM memories.
- It preserves ORBIT memory IDs.
- It computes PAM v1.0 SHA-256 content hashes using the specification's trim, lowercase, NFC and whitespace-collapse procedure. A content hash is a deduplication hint, not proof of semantic identity.
- It maps Preferences, Goals, Projects and Relationships to PAM's preference, goal, project and relationship types.
- It maps Personal, Knowledge and Decisions to PAM custom types (`orbit_personal`, `orbit_knowledge`, `orbit_decision`) because the ORBIT categories are broader or semantically different from the closest PAM built-in types. The original ORBIT category is also preserved in `metadata.orbit.category`.
- It maps inferred → llm_inference and user_written → manual. It deliberately leaves PAM extraction_method unset for stated memories because ORBIT's "stated" means source-supported, not necessarily typed directly by the user.
- It carries ORBIT origin, review status, verification/edit timestamps, and source references under `metadata.orbit`. Source content and credentials are not exported.
- It maps duplicate relationships to reciprocal `related_to` edges and conflicts to reciprocal `contradicts` edges. The exact ORBIT kind, open/resolved status and resolution timestamp are preserved in each involved memory's `metadata.orbit.relationships`.

## Known semantic gaps

1. PAM has no direct equivalent of ORBIT's distinction between stated/inferred/user_written and candidate/confirmed/rejected. The adapter preserves these values as ORBIT-specific metadata. Only confirmed records are exported.
2. ORBIT's Portable Context V1 format can contain either all confirmed memories or a user-selected subset, but PAM's `export_type` has no selected-snapshot value. The adapter therefore accepts only an explicitly declared `all_confirmed` snapshot and rejects other scope values. It cannot independently prove that the caller supplied every confirmed memory; callers must derive this declaration from ORBIT's export selection, not from user input or guesswork.
3. PAM relationships require `created_at`; ORBIT's current relationship record has no creation timestamp. The prototype uses the export timestamp as the relation's observation/creation timestamp. The original ORBIT relationship status and `resolvedAt` remain intact in metadata. This timestamp is an approximation, not the historical creation time.
4. ORBIT's confidence value has no decay history. The adapter maps it to PAM `confidence.initial` only and does not invent `current` or a decay model. `lastVerifiedAt` maps to `last_reinforced` and is also preserved exactly in ORBIT metadata.
5. The ORBIT Portable Context V1 snapshot does not contain the account's internal user ID or a stable external owner identifier. A caller must supply an opaque, stable owner ID. A future production design must create and persist such an identifier without reusing the internal account ID.
6. The prototype omits PAM's optional RFC 8785 integrity block and signature. It does not claim cryptographic integrity or authenticity. Add these only with a vetted RFC 8785 implementation and a separately designed key lifecycle.
7. ORBIT source references are historical pointers. A recipient does not receive source documents or passage text and may not be able to resolve the references outside ORBIT.
8. PAM custom types are syntactically supported but the ORBIT-prefixed custom values are not registered in PAM's public type registry. Other consumers may treat them as opaque categories.

## Validation boundary

The adapter's Zod schema validates the PAM v1.0 document shape emitted by ORBIT. The tests cover memory filtering, category/origin mapping, IDs, metadata preservation, relation conversion and content hashing.

This is not a claim that the entire PAM specification, conversation format, embeddings format, signature format, incremental export protocol, DID flow, or all upstream schema edge cases have been implemented. No PAM import path, database write, MCP endpoint, OAuth server, external application registration, or network sharing is part of this experiment.

## Run the sample

From the repository root:

```sh
npm run test:context
npm run build:context
node scripts/pam-convert-sample.mjs > /tmp/orbit-pam-memory-store.json
```

The converter writes the PAM JSON document to stdout and a count summary to stderr. Build output is kept separate from the redirected JSON so the saved file remains valid JSON. The checked-in input is synthetic and contains confirmed, candidate and rejected examples. The command writes no database records and does not contact a remote service. Run `npm run context:pam:sample` without redirection to print the sample and its build output in the terminal.

## Decision gate

CI now includes a step to validate the generated sample with the official PAM Python SDK 1.0.0, including its schema and deep-consistency checks. Do not adopt PAM as ORBIT's canonical format on the basis of this prototype alone. Before adoption, test import and round-trip behaviour with a separate consumer, define and persist a stable opaque owner identifier, and agree how ORBIT-specific provenance/review metadata should survive non-ORBIT round trips. Keep ORBIT Portable Context V1 as the canonical current export until those checks pass.
