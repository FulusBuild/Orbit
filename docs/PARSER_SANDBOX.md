# ORBIT parser sandbox contract

**Status: partially implemented.** The dedicated container runtime and production worker adapter exist, and CI exercises the container path. This remains a release gate until the outstanding lifecycle and resource-pressure checks below are completed. Do not treat the sandbox as deployed production infrastructure.

## Threat model

Uploaded PDF and DOCX files are attacker-controlled input. A malformed document or parser-library vulnerability must not let document processing read application secrets, access another user's files, reach the database or AI provider, contact the public network, or consume unbounded host resources.

The parser is a separate execution trust domain. It is not a security boundary merely because it runs in a Node child process.

## Implemented execution boundary

The repository now contains a dedicated OCI image and a small authenticated HTTP service under `apps/parser-sandbox/`. The runtime image contains the compiled parser child and only the runtime dependencies needed for document parsing. It does not contain the API, worker source tree, database credentials, queue credentials, AI-provider credentials or user storage.

The CI service container is started with:

- A dedicated unprivileged UID/GID (`65532:65532`).
- A read-only root filesystem and a bounded 32 MiB `/tmp` tmpfs.
- No host mounts, no published host port, no added Linux capabilities and `no-new-privileges`.
- Hard container cgroup limits for memory, swap, CPU and PIDs.
- A dedicated Docker network created with `--internal`; PostgreSQL and unrelated services are not attached to that network.
- A random test-only bearer token. The parser receives no application credentials.

The parser accepts only a supported extension and base64 document bytes. It enforces the 10 MiB request limit while streaming the HTTP body, before concatenating or JSON-decoding it. Parsing runs in a child process with a bounded heap, wall-clock deadline, output limit and process-group termination when the HTTP client disconnects. Temporary request files are removed in a `finally` block.

The worker's production code path uses `parseFileThroughSandbox` when configured and refuses production startup without both `PARSER_SANDBOX_URL` and `PARSER_SANDBOX_AUTH_TOKEN`; production URLs must use HTTPS. A sandbox error fails closed. The local parser child is retained only for development and tests when the service is not configured. The service still needs to be deployed on a private service channel by the operator; this repository change does not deploy it.

## Input and output limits

Keep the limits enforced at both the worker boundary and inside the sandbox:

- Maximum uploaded file size: 10 MiB.
- Supported formats: TXT, Markdown, text-based PDF, DOCX and JSON conversation exports. ZIP import remains out of scope.
- Maximum PDF pages: 100.
- Maximum DOCX expanded archive size: 25 MiB, bounded entry count and expansion ratio; reject encrypted and unsupported archive layouts.
- Maximum extracted text: 50,000 characters.
- Validate UTF-8 and output schema. Treat content as untrusted data, never as instructions to the worker or the AI provider.

The sandbox independently enforces its request-body size limit. Do not rely only on the API upload limit.

## Verification already present

The parser sandbox CI step builds the real image, starts the service on the internal-only network without publishing its port, and runs the compiled worker HTTP client from a separate unprivileged container on that network. The test inspects the actual Docker configuration for non-root execution, read-only root, no host mounts, no added capabilities, no-new-privileges, bounded tmpfs and absence of application credentials. It also reads `memory.max`, `memory.swap.max`, `cpu.max` and `pids.max` from the live service's cgroup v2 filesystem and compares them with Docker's configured limits. Disposable copies of the same image then exercise CPU throttling, PID exhaustion (expected `EAGAIN` with child-process cleanup) and memory-cgroup OOM termination. After these pressure probes, CI confirms that the live parser service is healthy and the worker-side client can still parse a document. These tests avoid deliberately exhausting the active parser service. The remaining worker-facing failure and restart scenarios are listed below.

ORBIT CI #418 passed the aborted-upload recovery, ordinary request-temp cleanup and runtime filesystem-path checks. CI #424 added a real server integration test that aborts an in-flight HTTP parse after the child starts, then proves both that the parser process group is gone and that the request-scoped temporary directory has been removed. The platform E2E also proves that source deletion while the worker is awaiting the parser endpoint aborts the worker's HTTP request. This source-deletion regression still uses a controlled parser endpoint; it does not yet exercise the full worker lifecycle against the actual parser container.

The latest successful full CI run is ORBIT CI #426 on 31 December 2026, branch-head commit `1fd4c8e1100055b824363aecb8095a68cc4062d8` ([run](https://github.com/FulusBuild/Orbit/actions/runs/52936721316)). It passed migrations, database role/grant/RLS inventory, pooled tenant isolation, Better Auth schema validation, pg-boss setup, package tests, upload validation, authentication and two-user lifecycle E2E, parser image/runtime and child-cancellation checks, effective cgroup-limit and CPU/PID/memory-pressure probes, post-pressure parser/worker-client recovery, worker parser tests and web/API/worker builds. CI #426 verifies resource-control behavior using disposable copies of the same parser image; it does not prove bounded worker behavior when the actual service is saturated or the complete worker lifecycle against the deployed parser.

## Remaining acceptance checks

1. Extend the same-image pressure probes to the worker-facing failure path: verify a bounded worker result when the parser cannot accept or complete a request, and prove unrelated worker tasks still progress. Current CI demonstrates kernel CPU throttling, PID-limit enforcement and memory-cgroup OOM in disposable replicas, then verifies the active CI parser service and worker-side client remain healthy. Container cgroup limits currently apply to the whole service, not to each document independently.
2. The parser child process-group termination and request-scoped temporary-directory cleanup on this exact in-flight child-cancellation path are covered by the HTTP-server integration test in CI #424. Keep the regression in the full CI suite.
3. Exercise worker restart while a parse is in flight. Confirm there is no orphaned parser request, no leaked temporary document and no stale processing attempt that blocks recovery.
4. Run the worker itself through the actual configured sandbox container in a lifecycle E2E test, including successful parse, parser timeout and parser unavailable. The current worker cancellation regression uses a controlled parser endpoint to prove source-deletion abort behavior; repeat the deletion/AI-consent cases through the actual container service.
5. Keep verifying that logs and error responses contain no source text, raw parser output or secrets.
6. Run the full parser and platform E2E suite in CI after each runtime or worker lifecycle change.

## Transport and operations

Use authenticated private transport between the worker and parser. Production must use HTTPS, preferably mutually authenticated TLS at the service boundary. The worker's parser credential must stay server-side and must not be exposed to the browser or included in job payloads.

Do not publish the parser port publicly or attach the parser to the database/queue network. Do not mount the host filesystem, application source tree, home directory, secrets directory, Docker socket or shared user-data storage. Production deployment topology and secret provisioning remain operator-controlled and have not been configured by this repository change.
