# ORBIT container deployment preparation

**Status:** runtime images and CI smoke checks are prepared. This is not a complete deployment recipe and does not certify ORBIT as production-ready. No cloud resources, production database or deployment secrets are created by these files.

## 1. Build targets

The root `Dockerfile` provides three non-root runtime targets:

- `api`: Fastify API, listening on port 4000.
- `worker`: background worker; it exposes no public port.
- `web`: Next.js web application, listening on port 3000.

Build from the repository root:

```sh
docker build --target api -t orbit-api .
docker build --target worker -t orbit-worker .
docker build --target web \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com \
  -t orbit-web .
```

The web API URL is public browser configuration and is embedded into the web build. It is not a secret. Replace the example with the real HTTPS API origin before building the web image. Rebuild the web image whenever that public API origin changes.

The images run as the unprivileged `node` user. The API image includes a `/healthz` health check; the web image checks its root page. The worker has no HTTP health endpoint, so its health should be monitored through container process state and job/queue recovery rather than a fake HTTP probe.

The CI workflow builds all three images, checks their non-root execution and smoke-tests API and web startup. That CI runner currently validates its native architecture only. It does not prove an Oracle Ampere/ARM64 runtime build; build and verify the images on the actual target architecture before deployment.

## 2. Runtime configuration

Supply secrets through the deployment platform's protected environment/secret mechanism. Do not commit a production `.env`, add secrets as Docker build arguments, or include them in an image.

API runtime settings include:

- `NODE_ENV=production`
- `API_HOST=0.0.0.0` (the container image sets this default)
- `APP_DATABASE_URL`, `AUTH_DATABASE_URL`, and `QUEUE_DATABASE_URL`, each using its restricted runtime role.
- `AUTH_SECRET` with at least 32 unpredictable characters.
- `AUTH_BASE_URL` set to the public HTTPS API origin.
- `WEB_ORIGIN` set to the exact public HTTPS web origin.
- Valid `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM` values for verification and password-reset email.
- `ORBIT_STORAGE_DIR` set to the shared persistent storage mount.

Worker settings include `WORKER_DATABASE_URL`, `QUEUE_DATABASE_URL`, the same `ORBIT_STORAGE_DIR`, and the parser URL/token described below. If hosted AI is not yet approved, explicitly set `AI_PROCESSING_ENABLED=false` and do not supply an AI key.

The API and worker must mount the same private persistent storage volume at the same container path. The web container must not mount that volume. PostgreSQL must stay on a private network with no public port. Do not use the included local `docker-compose.yml` as a production stack: it starts only a disposable development PostgreSQL service with a development password.

## 3. Parser isolation is mandatory

The parser is a separate trust domain. In `NODE_ENV=production`, the worker refuses to start unless both `PARSER_SANDBOX_URL` and `PARSER_SANDBOX_AUTH_TOKEN` are configured; the URL must use HTTPS and the token must contain at least 32 characters. Do not change production mode to development to bypass this guard.

The parser image is built separately:

```sh
docker build -f apps/parser-sandbox/Dockerfile -t orbit-parser-sandbox .
```

Its deployment must preserve the controls documented in [PARSER_SANDBOX.md](PARSER_SANDBOX.md): dedicated internal-only network, no public ingress, no database/queue/storage/AI credentials, non-root UID/GID 65532, read-only root filesystem, bounded tmpfs, CPU/memory/PID limits, dropped capabilities and `no-new-privileges`.

The worker must reach the parser over authenticated HTTPS (preferably mTLS). The parser must not share the application's database network. A TLS service boundary/gateway and its certificate trust/rotation process must be designed and verified before a production Compose/orchestration file is added. A plain HTTP connection or a shared all-services network is not an acceptable production shortcut.

## 4. Database bootstrap is a separate operator task

Do not run database migrations automatically on every API or worker startup. The repository separates the database administrator, schema migrator and runtime roles:

1. Provision a fresh PostgreSQL 17 database named `orbit`.
2. Use the administrator connection only for numbered migrations and the documented role/security setup.
3. Set strong login passwords for the restricted migration and runtime roles.
4. Run the Better Auth and pg-boss schema migration/provisioning scripts with the dedicated `orbit_migrator` connection.
5. Verify the runtime grants and execute the read-only security inventory against the actual deployment database before accepting user data.

The migration scripts currently refer to the database name `orbit`. In particular, the auth/queue migration scripts temporarily grant database-level CREATE to `orbit_migrator` and revoke it during cleanup. Review their output and verify the privilege was revoked. Never give the API or worker administrator/migrator credentials.

## 5. Release gates not solved by container images

Container packaging is only one deployment prerequisite. Before treating a live instance as production or accepting sensitive personal data, the remaining work includes:

- Deploy and verify the parser's private HTTPS/mTLS channel, network isolation and effective resource limits.
- Replace the local-file adapter with approved private production object storage and test owner-only access and deletion of object versions.
- Implement the external deletion-ledger restore reconciliation, test restoration from pre-deletion backups and approve/publish the backup-retention policy.
- Run the database role/RLS/grant inventory against the actual deployed database; CI evidence from a disposable database is not a substitute.
- Configure and test real email delivery, HTTPS origins, secrets, monitoring and backup alerts.
- Keep hosted AI disabled until a provider, privacy/data terms, current pricing, disclosure and global spend limit have been reviewed and approved.
- Complete the planned first-use usability study with non-technical users, including mobile and low-bandwidth conditions.

Until these gates are completed and verified, describe any Oracle deployment as a private staging/pilot environment, not a production-ready service. See [TASKS.md](TASKS.md), [ARCHITECTURE.md](ARCHITECTURE.md), [DATABASE_SECURITY_INVENTORY.md](DATABASE_SECURITY_INVENTORY.md) and [PARSER_SANDBOX.md](PARSER_SANDBOX.md).
