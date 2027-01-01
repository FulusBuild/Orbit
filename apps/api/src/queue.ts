import { PgBoss } from "pg-boss";
import { env } from "./env.js";

export type ExtractionJob = {
  attemptId: string;
  userId: string;
  importId: string;
};

export type ExportJob = {
  exportId: string;
  userId: string;
};

export type ExportPurgeJob = {
  exportId: string;
  userId: string;
};

export type AccountDeletionJob = {
  deletionId: string;
  userId: string;
};

export type SourcePurgeJob = {
  purgeId: string;
  userId: string;
};

export const queueBoss = env.QUEUE_DATABASE_URL
  ? new PgBoss({
      connectionString: env.QUEUE_DATABASE_URL,
      schema: "pgboss",
      migrate: false,
      supervise: false,
      schedule: false,
    })
  : null;

let queueStarted = false;

export async function startQueue(): Promise<boolean> {
  if (!queueBoss) return false;
  if (queueStarted) return true;
  await queueBoss.start();
  queueStarted = true;
  return true;
}

export async function enqueueExtraction(job: ExtractionJob): Promise<string | null> {
  if (!queueBoss || !queueStarted) throw new Error("QUEUE_UNAVAILABLE");
  return queueBoss.send("orbit-extract-memories", job, {
    retryLimit: 4,
    retryDelay: 30,
    retryBackoff: true,
  });
}

export async function enqueueExport(job: ExportJob): Promise<string | null> {
  if (!queueBoss || !queueStarted) throw new Error("QUEUE_UNAVAILABLE");
  return queueBoss.send("orbit-export-context", job, {
    retryLimit: 4,
    retryDelay: 30,
    retryBackoff: true,
  });
}

export async function enqueueAccountDeletion(job: AccountDeletionJob): Promise<string | null> {
  if (!queueBoss || !queueStarted) throw new Error("QUEUE_UNAVAILABLE");
  return queueBoss.send("orbit-delete-account", job, {
    retryLimit: 12,
    retryDelay: 60,
    retryBackoff: true,
  });
}
export async function enqueueSourcePurge(job: SourcePurgeJob): Promise<string | null> {
  if (!queueBoss || !queueStarted) throw new Error("QUEUE_UNAVAILABLE");
  return queueBoss.send("orbit-purge-source", job, {
    id: job.purgeId,
    retryLimit: 8,
    retryDelay: 30,
    retryBackoff: true,
  });
}

export async function enqueueExportPurge(job: ExportPurgeJob): Promise<string | null> {
  if (!queueBoss || !queueStarted) throw new Error("QUEUE_UNAVAILABLE");
  return queueBoss.send("orbit-purge-export", job, {
    retryLimit: 8,
    retryDelay: 30,
    retryBackoff: true,
  });
}

export async function stopQueue(): Promise<void> {
  if (queueBoss && queueStarted) {
    queueStarted = false;
    await queueBoss.stop();
  }
}
