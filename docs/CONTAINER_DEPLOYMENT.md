# ORBIT container deployment preparation

**Status:** non-root API, worker and web images are provided and CI-smoke-tested. This is packaging readiness, not a production deployment or a production-readiness certification. No cloud resources, production database, or deployment secrets are created by these files.

## 1. Image targets

The root `Dockerfile` builds the workspaces once and emits three targets:

- `api`: Fastify API, listening on port 4000 inside its private network.
- `worker`: background queue and lifecycle worker; no public port.
- `web`: Next.js application, listening on port 3000.

Build from the repository root:

```sh
docker build --target api -t orbit-api .
docker build --target worker -t orbit-worker .
docker build --target web \
  --build-arg ORBIT_API_INTERNAL_URL=http://orbit-api:4000 \
  -t orbit-web .
```

The web image uses a server-side Next.js rewrite for both `/api/auth/*` and `/v1/*`. `ORBIT_API_INTERNAL_URL` is the private origin that the Next.js server contacts. It is not a `NEXT_PUBLIC_*` value, is not placed in browser JavaScript and must not be a public API URL. For separate containers, use the private service DNS name and port, for example `http://orbit-api:4000`. The default `http://127.0.0.1:4000` is appropriate only when the API process shares the web container's network namespace/host. Rebuild the web image when the internal API service address changes.

**Expose only the web service publicly.** Keep port 4000 on a private container network; do not publish it to the internet. The browser calls the web origin, and Next.js forwards requests to the API over the private network. PostgreSQL and the worker also remain private. The worker has no public listener.

Images run as the unprivileged `node` user. The API image has a `/healthz` health check; the web image checks its root page. The worker has no HTTP health endpoint, so monitor its process, queue recovery and job health rather than adding a fake HTTP probe.

The CI workflow builds all three images, verifies the non-root user, verifies the worker refuses production startup without its required parser configuration, and starts API and web containers on a private Docker network. It checks the web-to-API rewrite through the web origin. The CI runner validates its native architecture only; build and verify on the actual deployment architecture before rollout.

## 2. Runtime environment

Supply secrets through the deployment platform's secret manager or protected environment injection. Do not commit a production `.env`, add secrets as Docker build arguments, or bake credentials into an image.

### API container

Set:

- `NODE_ENV=production`
- `API_HOST=0.0.0.0` (the image default)
- `APP_DATABASE_URL`, `AUTH_DATABASE_URL`, and `QUEUE_DATABASE_URL`, each using its restricted runtime database role.
- `AUTH_SECRET` with at least 32 unpredictable characters.
- `AUTH_BASE_URL` and `WEB_ORIGIN` to the public HTTPS web origin, for example `https://orbit.example.com`. Auth routes are served at that origin and proxied privately to the API; verification/reset links must therefore resolve on the public web origin.
- Complete `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM` values for verification and password-reset mail.
- `AI_PROCESSING_ENABLED=false` until a provider, data terms, pricing, disclosure and global spend limit have been approved.

### Worker container

Set `WORKER_DATABASE_URL` and `QUEUE_DATABASE_URL` using their restricted roles. Configure the same storage and deletion-ledger resources as the API. Production startup also requires both `PARSER_SANDBOX_URL` and `PARSER_SANDBOX_AUTH_TOKEN`; the worker refuses to start without them. Keep hosted AI disabled until it has a separate explicit approval.

### Private S3 and deletion ledger

Production configuration requires:

- `ORBIT_STORAGE_DRIVER=s3`, `ORBIT_S3_BUCKET`, `ORBIT_S3_REGION`, and `ORBIT_S3_KMS_KEY_ID`.
- A different `ORBIT_DELETION_LEDGER_BUCKET`, `ORBIT_DELETION_LEDGER_REGION`, `ORBIT_DELETION_LEDGER_KMS_KEY_ID`, and `ORBIT_DELETION_LEDGER_HMAC_KEY`.
- The ledger HMAC key must be canonical base64 encoding at least 32 random bytes. Generate one with `openssl rand -base64 32` and store it in a protected secret manager, separately from AWS credentials.
- Prefer an AWS workload/task role with narrowly scoped permissions. Static access keys are supported only when workload identity is unavailable; never commit them or pass them as image build arguments.
- Leave `ORBIT_S3_ENDPOINT_URL` and `ORBIT_DELETION_LEDGER_ENDPOINT_URL` unset for AWS S3. Custom endpoints must use HTTPS in production.

The user-data bucket and the independent deletion-ledger bucket are separate trust domains. The ledger is intended to live in a separate security/backup account. Do not reuse one bucket for both. The Terraform modules define relevant resources and role policies, but have not been applied to AWS or independently verified against live IAM.

## 3. Parser isolation is mandatory

The parser is a separate trust domain. In production, the worker refuses to start unless both `PARSER_SANDBOX_URL` and `PARSER_SANDBOX_AUTH_TOKEN` are configured; the URL must use HTTPS and the token must contain at least 32 characters.

Build the parser image separately:

```sh
docker build -f apps/parser-sandbox/Dockerfile -t orbit-parser-sandbox .
```

Its deployment must preserve the controls in [PARSER_SANDBOX.md](PARSER_SANDBOX.md): dedicated internal-only network, no public ingress, no database/queue/storage/AI credentials, non-root UID/GID 65532, read-only root filesystem, bounded tmpfs, CPU/memory/PID limits, dropped capabilities and `no-new-privileges`.

The worker must reach the parser over authenticated HTTPS (preferably mTLS). The parser must not share the application's database network. A TLS service boundary/gateway and its certificate trust/rotation process must be designed and verified before production deployment. Plain HTTP or a shared all-services network is not an acceptable shortcut.

## 4. Database bootstrap is a separate operator task

Do not run database migrations automatically on every API or worker startup.

1. Provision a fresh PostgreSQL 17 database named `orbit`.
2. Use the administrator connection only for numbered migrations and documented role/security setup.
3. Set strong login passwords for restricted migration and runtime roles.
4. Run Better Auth and pg-boss schema migrations with the dedicated `orbit_migrator` connection.
5. Verify runtime grants and execute the read-only security inventory against the actual deployment database before accepting user data.

The migration scripts currently refer to the database name `orbit`. Review their output and verify temporary migration privileges are revoked. Never give the API or worker administrator/migrator credentials. PostgreSQL must stay on a private network with no public port.

## 5. Local S3 test services

The root `docker-compose.yml` now contains only optional SeaweedFS services for local S3-compatible tests, behind the `s3-test` profile. It does not create PostgreSQL and is not a production application stack.

```sh
docker compose --profile s3-test up -d
```

The services bind to loopback-only ports 8333 and 8334. They use disposable local credentials and volumes for tests. Do not reuse these credentials or local buckets in production.

## 6. Release gates not solved by container images

Packaging does not complete deployment readiness. Before treating a live instance as production or accepting sensitive personal data, the remaining work includes:

- Deploy and verify the parser's private HTTPS/mTLS channel, network isolation and effective resource limits.
- Provision private production S3 storage, the separate security-account deletion ledger, IAM roles and KMS keys. Verify effective permissions, object-version deletion and owner-only access.
- Approve and publish backup frequency, retention, recovery-point and recovery-time objectives, and ledger retention. The ledger Terraform module configures S3 Object Lock in COMPLIANCE mode. That retention is intentionally difficult or impossible to shorten before expiry; **do not apply Terraform until the retention and break-glass policy has been formally approved**.
- Restore a real pre-deletion backup into an isolated staging environment, verify target identity/fencing, and reconcile every ledger event before allowing the restored service to accept traffic.
- Run the database role/RLS/grant inventory against the actual deployment database. CI evidence from a disposable database is not a substitute.
- Configure and test email delivery, HTTPS origins, protected secrets, monitoring, and backup alerts.
- Keep hosted AI disabled until provider privacy/data terms, current pricing, disclosure, explicit user consent and a global daily spend cap have been approved.
- Complete the planned first-use usability study with non-technical users, including mobile and low-bandwidth conditions.

Until these gates are completed and verified, describe a live instance as staging or private pilot, not production-ready. See [TASKS.md](TASKS.md), [ARCHITECTURE.md](ARCHITECTURE.md), [DATABASE_SECURITY_INVENTORY.md](DATABASE_SECURITY_INVENTORY.md), [PRIVATE_STORAGE_AND_DELETION_LEDGER.md](PRIVATE_STORAGE_AND_DELETION_LEDGER.md) and [PARSER_SANDBOX.md](PARSER_SANDBOX.md).
