# ORBIT Owner-Operated Product Model

**Status:** Product direction approved on 2 January 2027. This document defines the intended operating model; it does not claim that the standalone local product or a polished self-hosted release is implemented today.

## 1. Product decision

ORBIT's two primary operating modes are:

1. **Personal ORBIT** — runs on the owner's own device and keeps the local memory experience available without an ORBIT-operated server.
2. **Self-hosted ORBIT** — runs on infrastructure selected and controlled by the owner, who can access it from their other devices and compatible applications.

Both modes use the same ORBIT Core, canonical memory model and versioned vault format. They are two ways to operate one product, not separate products or competing data models.

A company-operated hosted service may be offered later as an optional convenience. It must not become a dependency for installing, opening, using, exporting or restoring a locally owned ORBIT vault.

## 2. Personal ORBIT

Personal ORBIT is the simplest owner-controlled experience:

- The owner installs and runs ORBIT on a supported personal device.
- The canonical local vault is stored in app-private or user-selected local storage.
- Core local memory tasks should work offline after the vault is available and unlocked.
- No ORBIT company account, company API, central database or company-operated server is required for local memory operations.
- The owner can export, back up and restore their vault using documented formats and procedures.
- Optional USB-C storage carries the same vault; it is not required to use Personal ORBIT.

Hosted AI, remote AI applications, cloud backup and remote synchronisation are optional network features. If used, the application must clearly identify what data leaves the device and which provider receives it. A local vault does not make an external AI provider local or private.

## 3. Self-hosted ORBIT

Self-hosted ORBIT runs on infrastructure the owner controls. That may be an existing computer, a home server/NAS, a small server or a hosting account chosen and paid for by the owner.

The owner controls:

- Where the server and its data are located.
- The domain and network exposure, if any.
- User accounts and access policy for that installation.
- Backup destinations, retention and restore procedures.
- When updates are installed and which release is deployed.
- Whether external AI providers or other network services are configured.

A self-hosted installation should be usable without registering with or calling an ORBIT-operated central service. Remote access is optional; local-network access should be possible where the deployment supports it. Public internet exposure requires TLS, secure authentication, updates, firewalling and a documented backup/recovery plan. A VPN or other owner-controlled private access method may be preferable to exposing an installation publicly.

Self-hosting does not mean zero cost or zero maintenance. Hardware, electricity, internet access, a domain or hosting account, backups and security updates may still cost money. The product should support modest installations and explain operational responsibilities honestly.

## 4. One Core, one vault, multiple places to run

Personal and Self-hosted ORBIT must share:

- The canonical ORBIT memory model and lifecycle semantics.
- The versioned Portable Context Format for application-neutral exchange.
- The ORBIT Vault container contract once implemented.
- Stable memory and vault identities, provenance and revision semantics.
- Permission and audit rules for connected applications.

Moving from Personal ORBIT to Self-hosted ORBIT, or back, must be an owner-controlled migration using documented export/restore or vault transfer. It must not require permission from an ORBIT company account or a proprietary cloud migration endpoint.

The exact sharing of code packages and storage adapters is an engineering decision. Do not force the current server-backed V1 into a local-first design before the local vault and migration path are proven.

## 5. Optional hosted service

A future ORBIT-operated service may reduce setup and maintenance for people who do not want to manage infrastructure. It is optional convenience, not the product's authority or sole home.

If offered, it must be clear whether the service can read user data, what is encrypted, how account deletion and backups work, and how users can leave with a complete usable copy. Do not describe current server-readable V1 data as end-to-end encrypted.

## 6. AI and connectivity boundaries

ORBIT memory ownership and AI processing are separate concerns:

- Local memory operations should not require internet.
- A locally run AI model may provide offline processing where supported hardware and model quality allow it; this is not a prerequisite for the first Personal ORBIT release.
- Hosted AI processing requires internet and sends selected content to the configured provider under explicit disclosure and consent.
- Remote ChatGPT, Claude, Gemini or other hosted services cannot directly read a USB drive or private home server merely because ORBIT is installed. A secure, owner-authorised network connection or deliberate context transfer is required.
- Revoking ORBIT access prevents future retrieval but cannot guarantee deletion of context already received by an external provider.

## 7. Current implementation boundary

The current V1 repository is a server-backed web/API/worker application using PostgreSQL and server-side processing. It is not yet the finished Personal ORBIT local application. Existing local development and container deployment support must not be confused with a tested, novice-friendly self-hosted product release.

The standalone local vault, offline memory operations, USB integration, end-to-end encryption, owner-managed device identity and robust multi-device synchronisation remain future work. The self-hosting experience also needs documented installation, upgrade, backup, restore, security and support procedures before it can be called production-ready.

Preserve the existing V1 foundation. Build and verify the local vault and owner-operated deployment path incrementally rather than rewriting the current application wholesale.

## 8. First release principles

- No mandatory ORBIT central server for Personal ORBIT or Self-hosted ORBIT.
- No mandatory ORBIT account for local-only Personal ORBIT use.
- No mandatory paid hosting, physical drive or external AI provider.
- Same canonical memory semantics across local, self-hosted and optional hosted operation.
- Owner-controlled export, backup, restore, update timing and migration.
- Safe defaults, plain-language setup and honest disclosure of maintenance requirements.
- No telemetry or remote control channel that silently transfers personal memory; any optional diagnostics must be transparent and minimise data.

## 9. Success criteria

A user can install Personal ORBIT and use local memories without contacting ORBIT infrastructure. Another user can install Self-hosted ORBIT on infrastructure they control and access it from authorised devices. Both can export, restore and move the same canonical context without depending on the ORBIT company remaining online.

