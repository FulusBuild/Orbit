# ORBIT Worker

The worker runs durable background jobs through pg-boss. Current job families include document parsing and hosted-AI memory extraction, confirmed-only Markdown/JSON export generation, source/export file purging and account-data deletion.

The worker uses a restricted `WORKER_DATABASE_URL`, a separate `QUEUE_DATABASE_URL` and the same private `ORBIT_STORAGE_DIR` as the API. Never run it with database administrator or migration credentials.

Start it from the repository root after database, auth and queue setup:

```sh
npm run dev:worker
```

## Document parsing

In development and unit tests, the worker may use the local parser child when no sandbox endpoint is configured. **Production startup requires** `PARSER_SANDBOX_URL` and `PARSER_SANDBOX_AUTH_TOKEN`; it refuses to start without them, and the URL must use HTTPS. When configured, the worker forwards document bytes over an authenticated private channel and validates the response. A failed or unavailable parser does not fall back to the local child.

Deploy the parser from [the isolated parser runtime](../parser-sandbox/README.md). Run it as a non-root container with a read-only root filesystem, request-scoped bounded `/tmp`, no Linux capabilities, no-new-privileges, no public network egress, and hard CPU/memory/PID cgroup limits. Do not mount the worker's storage, database credentials, app source, secrets or Docker socket into the parser container.

See [development setup](../../docs/DEVELOPMENT.md), [parser sandbox requirements](../../docs/PARSER_SANDBOX.md) and [the task register](../../docs/TASKS.md). Provider retry, duplicate delivery and cancellation after source/consent/account deletion are covered by CI; abrupt worker-process death/restart recovery and durable backoff remain open. Parser CI now checks effective cgroup settings, CPU throttling, PID-limit rejection/child cleanup and memory-cgroup OOM in disposable same-image containers, then verifies the live parser and worker-side client still function. In-flight child cancellation also proves request-temp cleanup. Worker restart during parsing, bounded worker failure behavior under parser pressure, and the complete worker-to-real-sandbox lifecycle remain open. Backup-restore reconciliation, production object storage and usability research remain release gates. The worker is not production-ready.
