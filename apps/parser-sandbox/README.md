# ORBIT parser sandbox

This service parses untrusted documents in a dedicated container. It has no database, queue, AI-provider or application credentials. It accepts only a base64 document plus a supported extension and returns bounded extracted text.

## Build

From the repository root:

```sh
docker build -f apps/parser-sandbox/Dockerfile -t orbit-parser-sandbox .
```

The build stage compiles the worker parser child and the worker's typed HTTP client. The runtime image contains the parser, its document dependencies, a small HTTP service and a small client used by the isolated-network smoke test.

## Network boundary

The parser must not share the API's database/queue network and must not have public egress. The worker connects to it only over a dedicated private network or an authenticated private service channel. In a container deployment, attach the worker and parser to a dedicated internal-only network. Do not attach PostgreSQL, AI provider gateways or unrelated services to that network.

For a container-to-container deployment, use a private service URL such as `http://orbit-parser:8080` on that internal network. Production environments must use HTTPS/mTLS at the service boundary and configure the worker with an HTTPS URL. The parser port must not be published publicly or to the host. Do not use host networking, host PID/IPC, privileged mode, Docker socket mounts or host filesystem mounts.

## Run with Docker

Use a random token of at least 32 characters. This local example creates the service on an internal network and deliberately does not publish its port to the host.

```sh
docker network create --internal orbit-parser
PARSER_SANDBOX_AUTH_TOKEN="$(openssl rand -hex 32)"
docker run -d --name orbit-parser \
  --network orbit-parser \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777 \
  --memory=384m --memory-swap=384m --cpus=1 --pids-limit=32 \
  --cap-drop=ALL --security-opt=no-new-privileges:true \
  --user 65532:65532 \
  --env NODE_ENV=production \
  --env PARSER_SANDBOX_AUTH_TOKEN="$PARSER_SANDBOX_AUTH_TOKEN" \
  orbit-parser-sandbox
```

For host-based local development, use a separate development-only proxy or run the worker in a container attached to `orbit-parser`. Do not weaken or publish the production parser network to make it reachable from the developer host.

## Worker configuration

Set these server-side on the worker:

```sh
PARSER_SANDBOX_URL=https://private-parser.internal
PARSER_SANDBOX_AUTH_TOKEN=<random-secret>
PARSER_SANDBOX_TIMEOUT_MS=45000
```

Production worker startup refuses to run without both URL and token, and refuses a non-HTTPS URL. When configured, the worker sends document bytes directly to the parser over the authenticated private channel; it does not write a copy into its own temp directory or fall back to the local child. Development and unit tests may omit the service and use the existing local parser child.

Keep the parser token in server-side secret configuration only. Never put it in job payloads, logs or browser-visible configuration.

## Endpoint and limits

- `GET /healthz`: minimal readiness response.
- `POST /v1/parse`: bearer-authenticated JSON containing `extension` and `fileBase64`; maximum input is 10 MiB. Extracted output is capped at 50,000 characters and schema-validated, with an optional PDF page count. API and worker configuration validation caps must not exceed these parser limits.
- One active parse per container; concurrent work receives a busy response.
- Per-request temp directory, wall-clock timeout, bounded stdout and generic parse errors. No source text or parser stderr is logged.

## Verification boundary

CI builds the real image, starts it on an internal-only network without a published port, and runs the compiled worker HTTP client from a separate unprivileged client container attached to that network. CI inspects the service container for non-root execution, read-only root, no host mounts, no added capabilities, no-new-privileges, cgroup CPU/memory/PID limits, bounded tmpfs and absence of application credentials. It probes public egress from both the parser and client, checks that the runtime image has no application checkout, environment file, secret mount or Docker socket, and verifies request-scoped temporary directories are removed after successful, malformed and client-aborted requests. The client also proves that an aborted upload does not leave the single-request parser service stuck.

Container-level cgroup resource limits apply to the whole parser service container, including its parse child. They are not per-document cgroup limits. This is meaningful isolation evidence, not proof against every kernel/container escape or resource-exhaustion scenario. CI verifies CPU throttling, PID-limit rejection and child cleanup, memory-cgroup OOM behavior in an isolated same-image container, and health of the actual parser service afterwards. The full worker-to-sandbox E2E also verifies success, timeout, unavailable-service failure and recovery; abrupt worker death while a real parser child is active; source deletion and consent revocation during parsing; request cancellation, child process-group termination and request-temp cleanup. These test only disposable CI infrastructure. Production database role/RLS inventory, backup-restore deletion reconciliation, backup-retention policy, production object storage and user usability research remain separate release gates.
