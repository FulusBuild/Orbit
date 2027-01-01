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

See [development setup](../../docs/DEVELOPMENT.md), [parser sandbox requirements](../../docs/PARSER_SANDBOX.md) and [the task register](../../docs/TASKS.md). The latest completed full verification was ORBIT CI #726 on 31 December 2026 at commit `f95db47464c02e76b8d78bb27966b259270ec8c6` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53045884366)); all 41 steps passed, including database migrations/RLS, worker/storage tests, parser sandbox runtime isolation, the full account-lifecycle E2E and the web build. ORBIT CI #729 passed all 41 workflow steps on code commit `16f9e0b2985ddce8dbd4f62efed377875dfd4705` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53046185361)), including the static Terraform guard for the narrowed restore-role IAM policy and the complete account-lifecycle E2E. The worker's parser requests are aborted during cancellation; parser child processes and request-scoped temporary directories are cleaned up, and no passages or provider requests occur after cancellation. Queue recovery covers HTTP 503 backoff, duplicate-delivery fencing, and abrupt worker death during an outstanding provider request followed by a durable retry with a fresh claim token. ORBIT CI #579 remains the historical first-use API-journey run, not the latest branch-head verification. Remaining release gates are deployment of the private parser service; live AWS validation/provisioning of the private-data and separate Object Lock ledger buckets; a live pre-deletion backup-restore drill and approved backup-retention policy; and novice usability research. The worker is not production-ready.
