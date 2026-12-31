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

See [development setup](../../docs/DEVELOPMENT.md), [parser sandbox requirements](../../docs/PARSER_SANDBOX.md) and [the task register](../../docs/TASKS.md). The last completed full branch-head code verification before this documentation-only reconciliation, ORBIT CI #579 ([run](https://github.com/FulusBuild/Orbit/actions/runs/52975082943)), passed the parser sandbox runtime checks, worker parser tests and lifecycle E2E: success, timeout, unavailable service, parser service recovery, worker SIGKILL during parsing and replacement-worker recovery, plus source deletion and consent revocation while a parser child is active. The worker's requests are aborted, parser child processes and request-scoped temp directories are cleaned up, and no passages or provider requests occur after cancellation. CI also checks effective cgroup limits and disposable CPU/PID/memory pressure, then verifies parser and worker-client recovery. Queue recovery is covered by HTTP 503 backoff with a measured delay, duplicate-delivery fencing, and abrupt worker death during an outstanding provider request followed by a durable retry with a fresh claim token and closed orphaned usage reservation. Remaining release gates are deployment of the private parser service; live AWS validation/provisioning of the S3 data bucket and separate Object Lock ledger bucket; a live pre-deletion backup-restore drill and approved backup-retention policy; and novice usability research. The worker is not production-ready.
