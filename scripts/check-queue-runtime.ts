import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";

const connectionString = process.env.QUEUE_DATABASE_URL;
if (!connectionString) {
  throw new Error("QUEUE_DATABASE_URL is required for the queue runtime smoke test.");
}

const queueName = "orbit-extract-memories";
const boss = new PgBoss({
  connectionString,
  schema: "pgboss",
  migrate: false,
  supervise: false,
  schedule: false,
});

boss.on("error", () => {
  process.stderr.write("Queue smoke test received a pg-boss error.\n");
});

let started = false;
let jobId: string | null = null;
try {
  await boss.start();
  started = true;

  const requestedId = randomUUID();
  jobId = await boss.send(queueName, {
    attemptId: randomUUID(),
    userId: randomUUID(),
    importId: randomUUID(),
    smokeTest: true,
  }, { id: requestedId });

  if (jobId !== requestedId) {
    throw new Error("The queue runtime could not create the smoke-test job.");
  }

  await boss.deleteJob(queueName, jobId);
  process.stdout.write("Queue runtime permissions passed.\n");
} finally {
  if (jobId && started) {
    await boss.deleteJob(queueName, jobId).catch(() => undefined);
  }
  if (started) await boss.stop();
}
