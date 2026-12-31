# ORBIT parser sandbox contract

**Status: implemented and CI-verified; production deployment is still an operator task.** The dedicated container runtime and fail-closed production worker adapter are implemented. CI has exercised the real parser image, runtime isolation, effective cgroup limits, pressure behavior, worker-through-sandbox success/failure/restart paths, and cancellation cleanup. The sandbox is not yet deployed as production infrastructure, and the deployment's network, TLS and secret configuration must be verified separately.

## Threat model

Uploaded PDF and DOCX files are attacker-controlled input. A malformed document or parser-library vulnerability must not let document processing read application secrets, access another user's files, reach the database or AI provider, contact the public network, or consume unbounded host resources.

The parser is a separate execution trust domain. It is not a security boundary merely because it runs in a Node child process.

## Implemented execution boundary

The repository now contains a dedicated OCI image and a small authenticated HTTP service under `apps/parser-sandbox/`. The runtime image contains the compiled parser child and only the runtime dependencies needed for document parsing. It does not contain the API, worker source tree, database credentials, queue credentials, AI-provider credentials or user storage.

The CI service container is started with the following controls (the production deployment must preserve equivalent or stronger controls):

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

The parser sandbox CI step builds the real image, starts the service on an internal-only network without publishing its port, and runs the compiled worker HTTP client from a separate unprivileged container. It inspects the actual Docker configuration for non-root execution, read-only root, no host mounts, no added capabilities, no-new-privileges, bounded tmpfs and absence of application credentials. It reads `memory.max`, `memory.swap.max`, `cpu.max` and `pids.max` from the live service's cgroup v2 filesystem and compares them with Docker's configured limits. Disposable copies of the same image exercise CPU throttling, PID exhaustion (including child-process cleanup) and memory-cgroup OOM. CI then confirms the live parser service and worker-side client remain healthy. These pressure tests do not deliberately exhaust the active parser service, and the container limits are service-wide rather than per-document cgroups.

ORBIT CI #445 established the real worker-through-sandbox success, timeout and unavailable-service paths; worker restart during an active parse; source deletion and AI-consent revocation during an active parser request; bounded failure; no post-cancellation passages/provider requests; and parser-process/request-temp cleanup. CI #447 and #448 added provider HTTP 503 backoff, duplicate-delivery fencing and durable recovery after abrupt worker death during an outstanding provider request. CI #464 and branch-head CI #466 reran the full acceptance suite successfully. The latest complete branch-head workflow, ORBIT CI #579 on 31 December 2026 ([run](https://github.com/FulusBuild/Orbit/actions/runs/52975082943)), also passed the full 38-step disposable-database verification job, including parser image/runtime checks and worker parser tests. These results validate the tested CI configuration, not a separately deployed production network or every possible kernel/container escape.

ORBIT CI #418 passed the aborted-upload recovery, ordinary request-temp cleanup and runtime filesystem-path checks. CI #424 added a real server integration test that aborts an in-flight HTTP parse after the child starts, then proves both that the parser process group is gone and that the request-scoped temporary directory has been removed. The platform E2E also proves that source deletion while the worker is awaiting the parser endpoint aborts the worker's HTTP request. This source-deletion regression still uses a controlled parser endpoint; it does not yet exercise the full worker lifecycle against the actual parser container.

The latest successful full CI run is ORBIT CI #426 on 31 December 2026, branch-head commit `1fd4c8e1100055b824363aecb8095a68cc4062d8` ([run](https://github.com/FulusBuild/Orbit/actions/runs/52936721316)). It passed migrations, database role/grant/RLS inventory, pooled tenant isolation, Better Auth schema validation, pg-boss setup, package tests, upload validation, authentication and two-user lifecycle E2E, parser image/runtime and child-cancellation checks, effective cgroup-limit and CPU/PID/memory-pressure probes, post-pressure parser/worker-client recovery, worker parser tests and web/API/worker builds. CI #426 verifies resource-control behavior using disposable copies of the same parser image; it does not prove bounded worker behavior when the actual service is saturated or the complete worker lifecycle against the deployed parser.

## Deployment and residual limitations

The code and CI verification are complete for the current parser sandbox acceptance scope. The remaining work is deployment validation, not an outstanding local parser implementation task:

1. Deploy the parser as a private service with no public ingress and no route to PostgreSQL, pg-boss or user storage.
2. Configure the worker's `PARSER_SANDBOX_URL` and `PARSER_SANDBOX_AUTH_TOKEN` as deployment secrets; use HTTPS (preferably mutual TLS) and verify secret rotation.
3. Verify the effective UID/GID, filesystem, network and cgroup limits in the actual production runtime. Do not assume the CI Docker settings automatically carry over to another orchestrator.
4. Exercise a production-like worker-to-parser health check, timeout and unavailable-service recovery before enabling uploads.
5. Keep the known limitation explicit: resource limits apply to the parser container as a whole, not as an independently isolated cgroup per document. CI pressure probes use disposable replicas; they do not prove immunity to every kernel or container-runtime escape.

## Transport and operations

Use authenticated private transport between the worker and parser. Production must use HTTPS, preferably mutually authenticated TLS at the service boundary. The worker's parser credential must stay server-side and must not be exposed to the browser or included in job payloads.

Do not publish the parser port publicly or attach the parser to the database/queue network. Do not mount the host filesystem, application source tree, home directory, secrets directory, Docker socket or shared user-data storage. Production deployment topology and secret provisioning remain operator-controlled and have not been configured by this repository change.
