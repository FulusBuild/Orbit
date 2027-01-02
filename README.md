# ORBIT

**Your digital life. Your context. Your control.**

ORBIT is a user-controlled personal context platform. It helps people collect and organise useful information from their digital lives, then carry that context into compatible applications. Think of it like an SD card for personal context: the context belongs to the person, not to any one AI app. The current V1 builds the trusted context store and management experience; portable application connections are the long-term direction.

## What ORBIT does

- Import pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports.
- Suggest useful memories with links back to their source passages.
- Let people create memories themselves and confirm, edit or reject AI suggestions.
- Search memories using PostgreSQL full-text search.
- Export confirmed memories as Markdown or JSON.
- Delete memories, imports, sources, exports and accounts through explicit user controls.

ORBIT is designed for everyday users. People should not need to understand prompts, models, tags or knowledge-management systems to use it.

## Long-term vision: portable personal context

ORBIT's long-term purpose is to be a portable, user-owned home for personal context. The approved product direction has both a digital form that works without special hardware and an optional physical USB-C ORBIT Drive carrying the same vault. The target experience includes offline access to locally held memories; internet access adds optional hosted AI processing, encrypted backup/synchronisation and permissioned connections to compatible applications. See [the portable context vision](docs/PORTABLE_CONTEXT_VISION.md), the [owner-operated product model](docs/OWNER_OPERATED_PRODUCT_MODEL.md) and the [proposed ORBIT Vault architecture](docs/PORTABLE_VAULT_ARCHITECTURE.md).

This is a product direction, not a claim that a physical drive, local-first vault, offline access, self-hosted product experience, encrypted sync, application connectors, an API standard, OAuth or MCP are implemented today. Current V1 remains server-backed and focused on creating, reviewing, managing, searching and exporting reliable context. The repository also contains an experimental PAM v1 compatibility adapter on the separate `research/pam-compatibility-prototype` branch (draft PR #11). It translates ORBIT's Portable Context V1 snapshots for interoperability evaluation; it does not replace ORBIT's format, add PAM as a runtime dependency, or enable live integrations.

## Owner-operated product direction

The two primary target operating modes are **Personal ORBIT**, which runs locally on the owner's device, and **Self-hosted ORBIT**, which runs on infrastructure the owner controls. Both must use the same ORBIT Core and canonical memory/vault format. Neither should require an ORBIT-operated central server or mandatory ORBIT account for local-only use. A company-hosted service may be offered later as an optional convenience, not as a dependency. The current V1 remains a server-backed web/API/worker application; it is not yet the finished standalone Personal ORBIT or polished self-hosted product. See [the owner-operated product model](docs/OWNER_OPERATED_PRODUCT_MODEL.md), the [owner-operated readiness audit](docs/OWNER_OPERATED_READINESS_AUDIT.md) and the [minimum self-hosted installation design](docs/SELF_HOSTED_INSTALL_DESIGN.md) for the verified gaps and implementation gates.

## Product and AI direction

Automated extraction uses an existing hosted AI provider through an ORBIT-owned, provider-neutral server-side adapter. ORBIT stores the user's memories in its own PostgreSQL database; the AI provider is used for processing, not as the memory store. Provider credentials remain server-side, external processing requires user disclosure and consent, and usage/cost limits guard the service.

We are not building or training an ORBIT-owned mini model for the current product. The local-model benchmark in `benchmarks/extraction/` is parked optional research, not a V1 milestone or release gate. Manual memory creation remains available when AI processing is unavailable.

## Current technical shape

- Web: Next.js and TypeScript.
- API: Fastify and TypeScript.
- Authentication: Better Auth with a dedicated PostgreSQL schema and SMTP email delivery.
- Data: PostgreSQL 17 with owner-scoped row-level security.
- Background work: pg-boss and a separately runnable worker.
- Files: local filesystem adapter for development/tests; production validation currently requires private S3 storage with a customer-managed KMS key plus a separate S3 deletion ledger. S3-compatible integration is tested in CI, but live AWS/KMS/Object Lock conformance and a production-safe owner-local filesystem profile remain outstanding.
- Search: PostgreSQL full-text search and `pg_trgm` duplicate suggestions.

The app is a modular monolith, not a collection of microservices.

## Development status

ORBIT is actively under development. The production worker code requires a private, bearer-authenticated parser service and fails closed when it is not configured; the production service deployment, private network and secret provisioning have not yet been completed. Development and tests may use the local parser child. CI builds the dedicated non-root container and verifies its authentication, filesystem/network boundaries, effective cgroup v2 limits, CPU/PID/memory-pressure behavior, cancellation cleanup and recovery. The worker-through-sandbox success, timeout and unavailable-service paths, worker restart/recovery, in-flight source deletion and AI-consent cancellation have also been exercised in CI. The current branch includes memory curation/provenance fixes and the versioned Portable Context Format V1 JSON snapshot contract; it does not implement a local vault, offline memory operations, USB-drive access, end-to-end encryption, encrypted backup/synchronisation, third-party connectors, OAuth, MCP, portable-context import or live synchronisation. Production deployment of the private parser service, external deletion-ledger/backup-restore reconciliation, an approved backup-retention policy, production object storage, a configured hosted AI provider and novice first-use usability research remain open. ORBIT is not production-ready.

The latest completed PAM adapter implementation verification is ORBIT CI #829 on 2 January 2027 at code commit `84b019c77560bd60d2b5672a6de362214b962fa1` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53253958334)); all workflow jobs passed, including validation of the sample with the official PAM Python SDK 1.0.0. Subsequent commits on the research branch reconcile project documentation. They are not covered by CI #829 and require a completed branch-head CI result before the updated branch can be described as fully verified. The current integrated `main` head is `cc3aca78c523a419b886f2ade42920af2719d4d9`, and ORBIT CI #814 passed all workflow steps on that exact commit ([run](https://github.com/FulusBuild/Orbit/actions/runs/53244505761)), including database/RLS checks, S3-compatible storage and local restore rehearsals, parser sandbox checks, API lifecycle E2E, production image builds and non-root/private web-to-API routing. This verifies the current `main` code in disposable CI, not a production deployment. CI does not validate live AWS resources, production object storage, a deployed parser service, approved backup retention, or configured hosted AI operations. See [the task and verification record](docs/TASKS.md), [the portable format](docs/PORTABLE_CONTEXT_FORMAT.md), [the PAM compatibility experiment](docs/PAM_COMPATIBILITY.md), [the connector security model](docs/CONNECT_PERMISSION_MODEL.md), [the parser sandbox contract](docs/PARSER_SANDBOX.md) and [development setup](docs/DEVELOPMENT.md). ORBIT is not production-ready.

## Getting started

Requirements: Node.js 22.16 or later, npm 10 or later, and PostgreSQL 17.

1. Install dependencies from the repository root:

   ```sh
   npm ci
   ```

2. Start a fresh, disposable PostgreSQL 17 database using a locally installed server or a PostgreSQL container you configure.

   **Important:** the checked-in root `docker-compose.yml` does not provide PostgreSQL. It contains only optional SeaweedFS services for S3-compatible storage tests under the `s3-test` profile.

3. Copy `.env.example` to `.env`, configure the separate database roles and credentials, then apply the numbered migrations:

   ```sh
   DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/orbit npm run db
   ```

4. Complete the restricted Better Auth and pg-boss schema/queue setup, configure the web environment and start the API, worker and web app using the instructions in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

Do not use a production database for local setup or tests.

## Read in this order

1. [AGENTS.md](AGENTS.md): engineering rules and security boundaries.
2. [docs/DECISIONS.md](docs/DECISIONS.md): current binding technical decisions.
3. [docs/PRODUCT.md](docs/PRODUCT.md): product behavior and V1 scope.
4. [docs/PRODUCT_EXPERIENCE.md](docs/PRODUCT_EXPERIENCE.md): user journeys and interface principles.
5. [docs/PORTABLE_CONTEXT_VISION.md](docs/PORTABLE_CONTEXT_VISION.md): long-term portability and interoperability vision.
6. [docs/OWNER_OPERATED_PRODUCT_MODEL.md](docs/OWNER_OPERATED_PRODUCT_MODEL.md): Personal ORBIT, Self-hosted ORBIT and the no-mandatory-central-server principle.
7. [docs/OWNER_OPERATED_READINESS_AUDIT.md](docs/OWNER_OPERATED_READINESS_AUDIT.md): static audit of current self-hosting dependencies and Personal ORBIT gaps.
8. [docs/PORTABLE_VAULT_ARCHITECTURE.md](docs/PORTABLE_VAULT_ARCHITECTURE.md): proposed digital/physical vault, offline and online architecture and staged roadmap.
9. [docs/PORTABLE_CONTEXT_FORMAT.md](docs/PORTABLE_CONTEXT_FORMAT.md): versioned JSON exchange contract and compatibility rules.
10. [docs/CONNECT_PERMISSION_MODEL.md](docs/CONNECT_PERMISSION_MODEL.md): future connector permission and security design.
11. [docs/TASKS.md](docs/TASKS.md): delivery status, verification and remaining work.
12. [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): local setup and commands.
13. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): V1 architecture and long-term portable-context constraints.
14. [docs/PAM_COMPATIBILITY.md](docs/PAM_COMPATIBILITY.md): experimental adapter scope and semantic limits.


## Deployment preparation

ORBIT includes non-root API, worker and web container targets. The web container proxies browser requests to the API over a private service network; the API is not intended to be publicly exposed. See [container deployment preparation](docs/CONTAINER_DEPLOYMENT.md). These images do not provision cloud resources or make ORBIT production-ready.
