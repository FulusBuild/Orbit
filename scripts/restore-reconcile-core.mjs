import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digestPattern = /^[a-f0-9]{64}$/i;

function assertLedgerEvents(events) {
  if (!Array.isArray(events)) throw new Error("LEDGER_EVENT_LIST_INVALID");
  const seenEventIds = new Set();
  const seenUserIds = new Set();
  let previousDigest = "0".repeat(64);

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event || event.schemaVersion !== 1 ||
        event.eventType !== "account_deletion_intent" ||
        !uuidPattern.test(event.userId ?? "") ||
        !uuidPattern.test(event.eventId ?? "") ||
        !Number.isSafeInteger(event.sequence) || event.sequence !== index + 1 ||
        event.previousDigest !== previousDigest ||
        !digestPattern.test(event.digest ?? "") ||
        !digestPattern.test(event.signature ?? "") ||
        typeof event.createdAt !== "string" || !Number.isFinite(Date.parse(event.createdAt)) ||
        seenEventIds.has(event.eventId) || seenUserIds.has(event.userId)) {
      throw new Error("LEDGER_EVENT_INVALID");
    }
    seenEventIds.add(event.eventId);
    seenUserIds.add(event.userId);
    previousDigest = event.digest;
  }
}
export function lastCheckpoint(events) {
  const last = events.at(-1);
  return last
    ? { sequence: last.sequence, digest: last.digest }
    : { sequence: 0, digest: "0".repeat(64) };
}

export function digestManifest(manifest) {
  const { resultDigest: _resultDigest, ...payload } = manifest;
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

export async function writeRestoreManifest(path, manifest) {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = destination + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Replays the complete, integrity-verified deletion ledger against a fenced
 * restore target. Side effects are deliberately injected so the same
 * orchestration can be tested with local S3-compatible storage and a
 * disposable database adapter without weakening production target guards.
 */
export async function reconcileDeletionIntents({
  backupId,
  manifestPath,
  ledger,
  storage,
  purgeQueueJobs,
  purgeDatabaseUser,
  maxRounds = 10,
  now = () => new Date(),
  persistManifest = writeRestoreManifest,
}) {
  if (!backupId || !ledger || typeof ledger.listDeletionIntents !== "function" ||
      !storage || typeof storage.markUserDeleting !== "function" ||
      typeof storage.deleteUserObjects !== "function" ||
      typeof purgeQueueJobs !== "function" || typeof purgeDatabaseUser !== "function" ||
      typeof persistManifest !== "function" ||
      (!manifestPath && persistManifest === writeRestoreManifest) ||
      !Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error("RESTORE_RECONCILIATION_DEPENDENCIES_INVALID");
  }

  const manifest = {
    schemaVersion: 1,
    status: "running",
    backupId,
    startedAt: now().toISOString(),
    completedAt: null,
    ledgerHighWater: null,
    eventCount: 0,
    deletedUserCount: 0,
    queueJobsPurged: 0,
    failureCount: 0,
    resultDigest: null,
  };
  const processed = new Set();

  try {
    // listDeletionIntents verifies the complete chain from genesis and fails
    // closed for a missing/pending head, a gap, or an invalid HMAC.
    let stable = false;
    for (let round = 0; round < maxRounds; round += 1) {
      const events = await ledger.listDeletionIntents();
      assertLedgerEvents(events);
      for (const event of events) {
        if (processed.has(event.eventId)) continue;
        await storage.markUserDeleting(event.userId);
        await storage.deleteUserObjects(event.userId);
        const queueCounts = await purgeQueueJobs(event.userId);
        const active = queueCounts?.active ?? 0;
        const archived = queueCounts?.archived ?? 0;
        if (!Number.isSafeInteger(active) || active < 0 ||
            !Number.isSafeInteger(archived) || archived < 0) {
          throw new Error("RESTORE_QUEUE_PURGE_COUNT_INVALID");
        }
        await purgeDatabaseUser(event);
        processed.add(event.eventId);
        manifest.deletedUserCount += 1;
        manifest.queueJobsPurged += active + archived;
      }

      const confirmation = await ledger.listDeletionIntents();
      assertLedgerEvents(confirmation);
      const processedHead = lastCheckpoint(events);
      const confirmedHead = lastCheckpoint(confirmation);
      manifest.ledgerHighWater = confirmedHead;
      manifest.eventCount = confirmation.length;
      if (confirmation.length === processed.size &&
          confirmedHead.sequence === processedHead.sequence &&
          confirmedHead.digest === processedHead.digest) {
        stable = true;
        break;
      }
    }

    if (!stable) throw new Error("RESTORE_LEDGER_HEAD_DID_NOT_STABILIZE");
    manifest.status = "reconciled";
    manifest.completedAt = now().toISOString();
    manifest.resultDigest = digestManifest(manifest);
    await persistManifest(manifestPath, manifest);
    return manifest;
  } catch (error) {
    manifest.status = "failed";
    manifest.failureCount += 1;
    manifest.completedAt = now().toISOString();
    manifest.resultDigest = digestManifest(manifest);
    await Promise.resolve().then(() => persistManifest(manifestPath, manifest)).catch(() => undefined);
    throw error;
  }
}
