# ORBIT parser sandbox

This service parses one untrusted document at a time in a dedicated container. It has no database, queue, AI-provider or application credentials. It accepts only a base64 document plus a supported extension and returns bounded extracted text.

## Build

From the repository root:

```sh
docker build -f apps/parser-sandbox/Dockerfile -t orbit-parser-sandbox .
```

The build stage compiles the existing parser child. The runtime image contains only the parser executable, its document parsing dependencies and the small HTTP adapter.

## Run with Docker

Create a dedicated internal network and run the container with resource and privilege boundaries. Use a randomly generated token of at least 32 characters; the example below is for a local development environment only.

```sh
docker network create --internal orbit-parser
PARSER_SANDBOX_AUTH_TOKEN="$(openssl rand -hex 32)"
docker run -d --name orbit-parser \
  --network orbit-parser \
  -p 127.0.0.1:8787:8080 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m \
  --memory=384m --memory-swap=384m --cpus=1 --pids-limit=32 \
  --cap-drop=ALL --security-opt=no-new-privileges:true \
  --user 65532:65532 \
  --env NODE_ENV=production \
  --env PARSER_SANDBOX_AUTH_TOKEN="$PARSER_SANDBOX_AUTH_TOKEN" \
  orbit-parser-sandbox
```

The host port example is bound to loopback only for local verification. In a production deployment, do not publish a public port. Attach the API worker and parser to a private network or private service channel, require HTTPS/mTLS at the service boundary, and provide the worker with the parser URL and token through server-side secret configuration. Do not put the parser token in job payloads, logs or browser-visible configuration. The parser URL must be HTTPS when `NODE_ENV=production`.

The read-only root filesystem, request-scoped `/tmp`, non-root user, no capabilities, no-new-privileges and container memory/CPU/PID limits are required runtime controls. Never use privileged mode, host networking/PID/IPC, a Docker socket mount or application/storage/secret host mounts. The internal network must not be attached to public egress or unrelated services.

## Worker configuration

Set these server-side on the worker:

```sh
PARSER_SANDBOX_URL=https://private-parser.internal
PARSER_SANDBOX_AUTH_TOKEN=<random-secret>
PARSER_SANDBOX_TIMEOUT_MS=45000
```

Production worker startup refuses to run without both URL and token, and refuses a non-HTTPS URL. When configured, the worker sends the document bytes directly to the parser over the private authenticated channel; it does not write a copy into its own temp directory or fall back to the local child. Development and tests may omit the service and use the existing local parser child.

## Endpoint

- `GET /healthz`: minimal readiness response.
- `POST /v1/parse`: bearer-authenticated JSON containing `extension` and `fileBase64`; maximum input is 10 MiB. Output is schema-validated text and optional PDF page count.

The parser accepts one active request and returns a busy response for concurrent requests. It uses a per-request temporary directory, a wall-clock timeout, bounded stdout and generic parse errors. No source content or parser stderr is logged.

## What this does and does not prove

The Docker runtime establishes a separate OS/container boundary when started with the required runtime options. A production deployment must preserve and inspect those controls and the network policy. The CI integration test inspects the actual container configuration, checks that it has no host mounts, verifies the internal network and tests the egress boundary. Container-level resource limits apply to the whole parser container, including its service process and parse child. They are not per-document cgroup limits.
