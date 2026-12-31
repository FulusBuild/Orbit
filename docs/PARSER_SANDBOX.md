# ORBIT parser sandbox contract

**Status:** design and acceptance contract only. The isolated parser runtime described here is not implemented yet. Do not treat the current child process as a security sandbox or enable production file imports on that basis.

## Threat model

Uploaded PDF and DOCX files are attacker-controlled input. A malformed document or parser-library vulnerability must not let document processing read application secrets, access another user's files, reach the database or AI provider, contact the public network, or consume unbounded host resources.

The parser is a separate execution trust domain. It is not a security boundary merely because it runs in a Node child process.

## Required execution boundary

Run document parsing in a dedicated, non-root OCI container or an equivalently isolated managed sandbox. The parser runtime must:

- Receive only the file bytes, the supported extension and a request identifier. It must not receive user sessions, database credentials, queue credentials, AI-provider credentials, application secrets or the worker's storage root.
- Have no public-network egress. Prefer no network at all; when a worker-to-parser transport is required, use a private internal-only network or authenticated private IPC. Do not publish the parser port to the public internet.
- Use a read-only root filesystem. Give it only a small bounded temporary filesystem for the current request. Do not bind-mount the host filesystem, application source tree, home directory, secrets directory, Docker socket or shared user-data storage.
- Run as a dedicated unprivileged UID/GID. Drop all Linux capabilities, enable no-new-privileges, keep the runtime's default seccomp/AppArmor/SELinux protections, and do not use privileged mode, host PID, host network or host IPC namespaces.
- Enforce actual cgroup limits for memory and CPU, plus a strict PID/process limit and a wall-clock timeout. Initial limits can be conservative (for example, 256 MiB memory, one CPU, 32 PIDs and 30 seconds per document) and must be tuned with representative fixtures. A V8 heap limit alone is not a memory limit.
- Process one document per isolated job, or otherwise prove that no process state or temporary content can leak between users. Bound parser concurrency.
- Return only a small, schema-validated result. Never log source text, parsed text, filenames that contain user data, or raw parser output.

The worker remains the policy and persistence owner. It validates the upload, sends the minimum bytes and metadata to the sandbox, validates the response, stores passages under the authenticated user's transaction context, and performs cleanup after success, timeout, cancellation or failure. A sandbox failure must fail closed; production must not fall back to the in-process child.

## Input and output limits

Keep the limits enforced at both the worker boundary and inside the sandbox:

- Maximum uploaded file size: 10 MiB.
- Supported formats: TXT, Markdown, text-based PDF, DOCX and JSON conversation exports. ZIP import remains out of scope.
- Maximum PDF pages: 100.
- Maximum DOCX expanded archive size: 25 MiB, bounded entry count and expansion ratio; reject encrypted and unsupported archive layouts.
- Maximum extracted text: 50,000 characters.
- Validate signatures, UTF-8 and output schema. Treat content as untrusted data, never as instructions to the worker or the AI provider.

The sandbox must independently enforce a request-body size limit. Do not rely only on the API upload limit.

## Transport and lifecycle

Use authenticated private transport between the worker and parser. Prefer mutually authenticated TLS for a network transport; for same-host IPC, use a narrowly permissioned socket or isolated job directory. The worker's parser credential must stay server-side and must not be exposed to the browser or included in job payloads.

Give each parse request an unpredictable identifier. Enforce a deadline, reject duplicate or expired responses, and ensure temporary input/output is removed after completion, cancellation, timeout and worker restart. Do not make file paths supplied by the request authoritative. The sandbox constructs paths from its own request identifier and a fixed private temporary root.

## Required verification before task 7 can be checked off

1. Inspect the actual runtime configuration in CI and assert the container is non-root, read-only, has no added capabilities, no-new-privileges, bounded PIDs, and hard CPU/memory limits.
2. Prove public egress is unavailable and that the parser cannot reach PostgreSQL, pg-boss, private storage or the configured AI provider.
3. Prove the parser cannot read application environment files, source trees, host files, other users' files or secrets; prove it can write only to its request-scoped temporary area.
4. Exercise timeout, memory pressure, CPU pressure and process-spawn limits. The worker must stop waiting, clean up, and remain healthy after each failure.
5. Test valid and malformed TXT, Markdown, PDF, DOCX and JSON fixtures, including truncated archives, traversal names, oversized expansion, excessive pages and oversized parser output.
6. Test cancellation and worker restart while a parse is in flight. No orphaned job or temporary file may become visible to another request.
7. Confirm logs and error responses contain no source text or private parser output.
8. Run all parser and platform E2E tests in CI. A passing unit test of the parser executable alone is not evidence of sandbox isolation.

## Current implementation boundary

The worker currently creates a temporary directory, writes the document there, and spawns the parser Node executable with a reduced environment, a 192 MiB V8 old-space cap, a timeout and a stdout limit. The parser validates DOCX archive structure and expansion, PDF page count, supported formats and maximum extracted text. These are useful defense-in-depth controls.

However, the child shares the worker's operating-system/container security boundary. Its working directory is not a filesystem sandbox, the reduced environment does not prevent filesystem or network access, the V8 heap cap does not cap total process memory, and a timer does not impose a hard CPU quota. Keep task 7 open until the isolated runtime and the verification above exist and pass.
