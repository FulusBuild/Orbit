# ORBIT Worker

The worker runs durable background jobs through pg-boss. Current job families include document parsing and hosted-AI memory extraction, confirmed-only Markdown/JSON export generation, source/export file purging and account-data deletion.

The worker uses a restricted `WORKER_DATABASE_URL`, a separate `QUEUE_DATABASE_URL` and the same private `ORBIT_STORAGE_DIR` as the API. Never run it with database administrator or migration credentials.

Start it from the repository root after database, auth and queue setup:

```sh
npm run dev:worker
```

See [development setup](../../docs/DEVELOPMENT.md) and [the task register](../../docs/TASKS.md). Parser hardening, worker retry/restart/cancellation race tests and end-to-end deletion verification remain outstanding. The worker is not production-ready.
