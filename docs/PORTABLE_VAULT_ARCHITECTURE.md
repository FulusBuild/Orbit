# ORBIT Vault: Digital, Physical, Offline and Online Architecture

**Status:** Product direction approved on 2 January 2027. Engineering architecture is a proposal for review, not an implemented design or security certification. Current V1 scope and release gates remain in [TASKS.md](TASKS.md).

## 1. Product decision

ORBIT must have both forms:

- **Digital ORBIT:** usable without buying special hardware.
- **Physical ORBIT Drive:** an optional USB-C removable-storage device that carries the same ORBIT vault and canonical memory records.

Connectivity must also support both modes:

- **Offline:** users can access locally held memories on a supported, unlocked device.
- **Online:** optional hosted AI processing, encrypted backup/synchronisation and permissioned application connections extend the experience.

The drive is an access and portability medium, not the memory engine. The product must not require the user to purchase hardware, keep a USB device continuously connected or depend on one AI provider.

## 2. Preserve the existing product while evolving it

Current V1 is a server-backed web application. PostgreSQL is its current source of truth; the service is server-readable and is not end-to-end encrypted. It currently does not provide a local encrypted vault, offline memory operations, USB-drive integration, encrypted cloud backup/synchronisation or native mobile applications.

Do not rewrite or replace that foundation merely to pursue the hardware idea. First complete the independent audit, verify reported issues, protect the existing memory lifecycle and add a tested restore path for ORBIT's own Portable Context Format. Build and prove the vault separately before deciding how existing users and server data migrate.

## 3. Logical architecture

Keep the current modular-monolith deployment choice. These are logical responsibilities, not an instruction to create microservices.

### ORBIT Core

Owns canonical memory meaning and lifecycle: stable IDs, content, category, provenance, review decisions, relationships, verification/edit timestamps, deletion and restore rules. Storage location must not redefine these semantics.

### ORBIT Vault

A versioned local container for the user's portable memory, with a manifest, revision information, integrity metadata, encryption boundary and recovery data. It is a container around canonical ORBIT records, not a replacement memory model.

### Digital client

The ORBIT application manages the user's unlocked working copy, provides offline memory operations and mediates access to local files and removable volumes. The interface should explain which functions need internet access.

### Storage adapters

Adapters provide access to app-private local storage, user-selected USB storage and supported desktop filesystems. An adapter handles filesystem and device behaviour; it does not own memory rules.

### ORBIT Sync

An optional online service. Begin with encrypted backup and verified restore. Multi-device bidirectional synchronisation is a separate later capability with a separately specified conflict/deletion model.

### ORBIT Connect

A separately permissioned boundary for compatible AI and productivity applications. Being connected to a vault must not give an application unrestricted access to all memories. Existing user consent, scope, expiry, audit and revocation requirements still apply.

## 4. The first removable-storage model

Do **not** run the live application database directly from a USB drive in the first prototype. Removable media can be disconnected during writes and filesystem durability guarantees vary.

Use an explicit working-copy and versioned-transfer approach:

1. The user connects a supported drive and chooses the vault through the operating system's supported storage/file picker.
2. ORBIT validates the vault format, version, size and integrity before offering to unlock it.
3. ORBIT opens the vault into protected app-local working storage.
4. The user can disconnect the drive and continue using the unlocked local vault offline.
5. To save back, ORBIT checks that the drive still contains the expected parent revision.
6. ORBIT writes a new generation, flushes and verifies the data, then commits the new manifest/pointer using a filesystem-safe protocol.
7. ORBIT reports success only after the new committed generation is verified.

Each generation should identify the vault, container version, revision and parent revision. If the drive contains a newer or unrelated revision, ORBIT must stop and provide a safe recovery/merge path rather than overwriting it. The first prototype should prefer one active writer at a time. Never silently merge or discard conflicting edits.

The exact file layout and filesystem requirements remain open until an actual prototype has been tested.

## 5. Offline and online behaviour

### Offline baseline

The target offline experience includes:
- Unlocking an available local vault.
- Reading, browsing and searching stored memories.
- Inspecting available provenance and relationships.
- Creating and editing manual memories.
- Reviewing candidates already present in the vault.
- Exporting, closing, reopening and restoring supported vault data.

Offline mode does not mean every AI or cloud feature works without internet. Hosted extraction, remote backup, multi-device sync and remote application integrations require connectivity.

If an operation needs a remote service, explain that requirement. Do not silently upload the vault when connectivity returns. Any queued remote operation must retain its user consent and show its pending state.

### Online extensions

- Hosted AI extraction through the existing provider-neutral adapter, with clear disclosure, data minimisation, consent and spend controls.
- Client-side-encrypted backup and recovery.
- Multi-device sync after conflict and deletion semantics are proven.
- Permissioned ORBIT Connect access for compatible applications.

A connected application should receive only the user's approved context for the stated purpose. Revocation stops future ORBIT access but cannot guarantee deletion of copies already received by that application.

## 6. Vault format versus Portable Context Format

Keep these contracts separate:

- **Portable Context Format V1** remains ORBIT's existing application-neutral JSON snapshot/exchange contract.
- **ORBIT Vault** is a proposed storage container that may wrap canonical context records and additional manifest, revision, integrity, encryption and recovery metadata.

The vault must not silently fork, replace or redefine Portable Context V1. The container format needs its own explicit versioning and migration policy. Do not expose internal database fields, authentication credentials, provider secrets or raw imported source text by default.

## 7. Encryption, keys and recovery

The USB device itself is not a security boundary. An unencrypted drive can be read by anyone who obtains it.

Before a production vault is released, specify and review:
- Authenticated encryption using maintained, audited cryptographic libraries.
- Password-based key derivation with reviewed parameters, random salt and safe nonce handling.
- Data-key wrapping, rotation and secure key storage on supported devices.
- Lock/unlock lifecycle, idle locking, failed-unlock handling and protection of plaintext while in use.
- Integrity verification and safe failure on corrupted or tampered vaults.
- Recovery when a drive is lost, a device is replaced or the user forgets a password.
- Backup retention and the consequences of losing the only usable decryption key.

Do not invent a proprietary cipher. Biometric unlock may protect access to a locally held key but is not, by itself, a backup or recovery strategy. Do not promise that encryption protects memory while an authorised application has decrypted it or after the user shares context with an external AI service.

The migration from server-readable V1 to an end-to-end encrypted vault requires a separate key-management design, threat model, staged user migration and deletion/backup analysis.

## 8. Platform constraints

- **Android:** begin with supported system storage/document-picker APIs and explicit user permission. Do not require root. Test real device and filesystem combinations, including permission revocation and device removal.
- **Desktop:** use ordinary filesystem access through a supported desktop application or user-selected vault directory.
- **iOS/iPadOS:** evaluate Files/document-provider and external-drive access separately. Do not assume Android USB behaviour or complete feature parity.

Treat removable media as untrusted input. Validate every vault before opening it. Do not execute code from the drive. Handle denied access, unsupported filesystems, read-only/full media, unexpected removal, corruption and stale versions with actionable recovery guidance.

## 9. Synchronisation and deletion safety

Copying a file is not multi-device sync. Before implementing bidirectional sync, define:
- Stable record IDs, vault revisioning and a durable change journal.
- Concurrent edit detection and user-visible conflict handling.
- Tombstone propagation and rules preventing deleted/rejected records from returning.
- Clock-skew-safe ordering; wall-clock time alone is not a concurrency protocol.
- Idempotent upload/download and recovery after partial transfer.
- Device revocation, backup retention and restore validation.
- Behaviour when two disconnected devices edit the same vault.

Until those rules are implemented and tested, prefer explicit one-writer vault transfers. A stale copy must never silently overwrite a newer vault or resurrect deleted memories.

## 10. Staged roadmap and exit gates

### Phase 0 — Protect the current foundation
- Complete the independent repository audit.
- Verify audit findings against the actual code and classify severity.
- Fix confirmed correctness, provenance and reliability defects.
- Implement and test restore of ORBIT's own Portable Context Format V1.
- Keep the current V1 release gates and security boundaries intact.

**Exit gate:** portable context can be validated and restored without losing stable IDs, review state, provenance or supported relationships.

### Phase 1 — Standalone local vault
- Specify the vault manifest, versioning, revision and generation-write protocol.
- Complete the threat model and encryption/key/recovery design.
- Build local create, unlock, lock, read, write, integrity-check, export and restore operations.
- Prove offline reading, searching and manual memory management.
- Test crash/restart, interrupted writes, corrupted files and stale revisions.

**Exit gate:** a vault can be created, unlocked, edited, closed, reopened, exported and restored offline, with verified integrity and recovery behaviour.

### Phase 2 — Commodity USB-C prototype
- Add a removable-storage adapter to the proven vault.
- Validate Android storage picker behaviour and representative hardware/filesystems.
- Validate desktop support; investigate iOS/iPadOS separately.
- Test unexpected unplugging, low/full storage, read-only media, permission loss, corruption and stale revisions.
- Prove safe verified writes back to the drive.

**Exit gate:** the same vault can move between supported devices without silent corruption or lost acknowledged writes.

### Phase 3 — Encrypted backup
- Implement client-side encryption and key/recovery workflows.
- Back up and restore a vault to a remote service without exposing plaintext to that service.
- Approve backup retention and deletion behaviour.

**Exit gate:** device loss and interrupted backup are recoverable under the documented key and backup policy.

### Phase 4 — Multi-device synchronisation
- Add a change journal and deterministic revision semantics.
- Implement conflict resolution, deletion/tombstone propagation and device revocation.
- Test concurrent offline edits and partial transfers.

**Exit gate:** sync does not silently overwrite changes or resurrect deleted/rejected memories.

### Phase 5 — ORBIT Connect
- Re-evaluate the existing permission model against local and remote vault states.
- Prototype one read-only connector with explicit selection, purpose, expiry, audit and revocation.
- Test least privilege and cross-user isolation.

**Exit gate:** an independent application can use approved context without becoming its owner.

### Phase 6 — Purpose-built hardware (optional)
- Evaluate secure elements, physical lock controls, device identity and status indicators only if real usage demonstrates a need.
- Compare security, durability, cost, repairability and supply-chain risk against commodity USB-C storage.

**Exit gate:** custom hardware offers a proven benefit that ordinary removable storage cannot deliver economically or reliably.

## 11. Explicit non-goals for the first prototype

- Custom flash controller or proprietary storage hardware.
- An AI model running on the USB drive.
- A proprietary cryptographic algorithm.
- A live database operated directly from removable media.
- Automatic bidirectional sync without a conflict and recovery model.
- A public connector ecosystem before one narrow integration is secure.
- Splitting the modular monolith into microservices solely to match these logical boundaries.

## 12. Product success criteria

ORBIT's progress should be judged by user outcomes:

1. A person can use ORBIT without buying hardware.
2. Locally held memories remain accessible offline on supported devices.
3. The same vault can be moved between supported devices without provider lock-in.
4. Removing or losing a drive does not destroy the only copy when the user has a verified backup/recovery method.
5. AI providers and connected applications do not own the canonical memory.
6. Users can inspect, correct, export, restore and delete memories.
7. Users understand where their memory is stored, what is encrypted, what requires internet and what has been shared.

The physical ORBIT Drive is a tangible access and portability option. It is not the only reason ORBIT should be valuable.

## 13. Owner-operated product modes

The approved product focus is **Personal ORBIT** and **Self-hosted ORBIT**. The optional physical drive described above is an accessory to these modes, not a third operating mode.

### Personal ORBIT

A local application runs on the owner's device and uses an app-private or user-selected local vault. Local memory operations must not depend on an ORBIT company server, central account service or internet connection. The owner can optionally move or back up the same vault using removable storage or another owner-selected destination.

### Self-hosted ORBIT

An owner-operated server runs on infrastructure chosen by the user. The owner controls the deployment, storage, credentials, access policy, updates, backups and network exposure. It should be possible to use the service on a local network without registering with or calling an ORBIT-operated central service. Remote access is optional and must be secured and documented.

### Shared foundation and constraints

- Both modes use the same ORBIT Core, canonical memory semantics and ORBIT Vault format.
- Migration between modes is owner-controlled and must preserve stable IDs, provenance, review state, revisions, relationships and deletion state.
- A future company-hosted service may be an optional managed deployment, not a required control plane or the canonical home of user memory.
- No mandatory company account callback, telemetry, licence check or remote kill switch may disable local memory access.
- Hosted AI and remote AI applications remain external services. The user must be told what context is sent and to whom.
- Self-hosting has real operational requirements and may have costs; publish supported deployment requirements, security updates, backup/restore procedures and limitations.

### Implementation boundary

The current V1 is a server-backed web/API/worker application. Its existing deployment and local development facilities do not prove that a standalone Personal ORBIT application or novice-friendly self-hosted release is complete. Preserve V1, prove the local vault separately, and evolve the server deployment with clean-install, update, security and restore tests. The owner-operated roadmap is tracked in [TASKS.md](TASKS.md) and the product contract in [OWNER_OPERATED_PRODUCT_MODEL.md](OWNER_OPERATED_PRODUCT_MODEL.md).
