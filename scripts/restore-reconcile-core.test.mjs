import assert from "node:assert/strict";
import test from "node:test";
import {
  digestManifest,
  reconcileDeletionIntents,
} from "./restore-reconcile-core.mjs";

const userA = "10000000-0000-4000-8000-000000000001";
const userB = "10000000-0000-4000-8000-000000000002";
const eventA = "20000000-0000-4000-8000-000000000001";
const eventB = "20000000-0000-4000-8000-000000000002";

function event(userId, eventId, sequence, digest) {
  return {
    schemaVersion: 1,
    userId,
    eventId,
    eventType: "account_deletion_intent",
    createdAt: "2026-12-31T00:00:00.000Z",
    sequence,
    previousDigest: sequence === 1 ? "0".repeat(64) : "a".repeat(64),
    digest,
    signature: "c".repeat(64),
  };
}

function harness(events) {
  const actions = [];
  const manifests = [];
  const ledger = {
    async listDeletionIntents() {
      return events;
    },
  };
  const storage = {
    async markUserDeleting(userId) { actions.push(["mark", userId]); },
    async deleteUserObjects(userId) { actions.push(["objects", userId]); },
  };
  return {
    actions,
    manifests,
    ledger,
    storage,
    async persistManifest(_path, manifest) {
      manifests.push(structuredClone(manifest));
    },
  };
}

test("reconciles every committed deletion and records a digest-protected manifest", async () => {
  const events = [
    event(userA, eventA, 1, "a".repeat(64)),
    event(userB, eventB, 2, "b".repeat(64)),
  ];
  const h = harness(events);
  const queuePurged = [];
  const databasePurged = [];

  const manifest = await reconcileDeletionIntents({
    backupId: "backup-local-001",
    manifestPath: "ignored-by-test",
    ledger: h.ledger,
    storage: h.storage,
    purgeQueueJobs: async (userId) => {
      queuePurged.push(userId);
      return { active: 1, archived: 2 };
    },
    purgeDatabaseUser: async (deletion) => databasePurged.push(deletion.eventId),
    persistManifest: h.persistManifest,
  });

  assert.equal(manifest.status, "reconciled");
  assert.equal(manifest.eventCount, 2);
  assert.equal(manifest.deletedUserCount, 2);
  assert.equal(manifest.queueJobsPurged, 6);
  assert.deepEqual(manifest.ledgerHighWater, { sequence: 2, digest: "b".repeat(64) });
  assert.equal(manifest.resultDigest, digestManifest(manifest));
  assert.deepEqual(queuePurged, [userA, userB]);
  assert.deepEqual(databasePurged, [eventA, eventB]);
  assert.equal(h.actions.length, 4);
  assert.equal(h.manifests.at(-1).status, "reconciled");
});

test("a partial queue failure leaves a failed manifest and can be retried idempotently", async () => {
  const events = [event(userA, eventA, 1, "a".repeat(64))];
  const h = harness(events);
  let shouldFail = true;
  const queueOwners = [];
  const databaseOwners = [];
  const options = {
    backupId: "backup-local-retry",
    manifestPath: "ignored-by-test",
    ledger: h.ledger,
    storage: h.storage,
    purgeQueueJobs: async (userId) => {
      queueOwners.push(userId);
      if (shouldFail) {
        shouldFail = false;
        throw new Error("simulated queue failure");
      }
      return { active: 1, archived: 0 };
    },
    purgeDatabaseUser: async (deletion) => databaseOwners.push(deletion.userId),
    persistManifest: h.persistManifest,
  };

  await assert.rejects(reconcileDeletionIntents(options), /simulated queue failure/);
  assert.equal(h.manifests.at(-1).status, "failed");
  assert.equal(h.manifests.at(-1).failureCount, 1);
  assert.equal(h.manifests.at(-1).resultDigest, digestManifest(h.manifests.at(-1)));
  assert.deepEqual(databaseOwners, []);

  const retried = await reconcileDeletionIntents(options);
  assert.equal(retried.status, "reconciled");
  assert.deepEqual(queueOwners, [userA, userA]);
  assert.deepEqual(databaseOwners, [userA]);
  // Storage work is deliberately replayed on the retry and must be idempotent.
  assert.deepEqual(h.actions, [
    ["mark", userA], ["objects", userA],
    ["mark", userA], ["objects", userA],
  ]);
});

test("an unavailable or corrupt ledger fails before any destructive operation", async () => {
  const h = harness([]);
  h.ledger.listDeletionIntents = async () => {
    throw new Error("LEDGER_INTEGRITY_FAILURE");
  };
  let queueCalls = 0;
  let databaseCalls = 0;

  await assert.rejects(reconcileDeletionIntents({
    backupId: "backup-local-corrupt",
    manifestPath: "ignored-by-test",
    ledger: h.ledger,
    storage: h.storage,
    purgeQueueJobs: async () => { queueCalls += 1; return { active: 0, archived: 0 }; },
    purgeDatabaseUser: async () => { databaseCalls += 1; },
    persistManifest: h.persistManifest,
  }), /LEDGER_INTEGRITY_FAILURE/);

  assert.deepEqual(h.actions, []);
  assert.equal(queueCalls, 0);
  assert.equal(databaseCalls, 0);
  assert.equal(h.manifests.at(-1).status, "failed");
});

test("rejects malformed ledger events before fencing or purging an owner", async () => {
  const h = harness([{ userId: userA, eventId: eventA, sequence: 0, digest: "x" }]);
  let queueCalls = 0;
  let databaseCalls = 0;

  await assert.rejects(reconcileDeletionIntents({
    backupId: "backup-local-invalid-event",
    manifestPath: "ignored-by-test",
    ledger: h.ledger,
    storage: h.storage,
    purgeQueueJobs: async () => { queueCalls += 1; return { active: 0, archived: 0 }; },
    purgeDatabaseUser: async () => { databaseCalls += 1; },
    persistManifest: h.persistManifest,
  }), { message: "LEDGER_EVENT_INVALID" });

  assert.deepEqual(h.actions, []);
  assert.equal(queueCalls, 0);
  assert.equal(databaseCalls, 0);
});

test("re-reads the ledger until the high-water mark is stable", async () => {
  const deletion = event(userA, eventA, 1, "a".repeat(64));
  const snapshots = [[], [deletion], [deletion], [deletion]];
  let reads = 0;
  const h = harness([]);
  h.ledger.listDeletionIntents = async () => snapshots[reads++] ?? [deletion];

  const manifest = await reconcileDeletionIntents({
    backupId: "backup-local-moving-head",
    manifestPath: "ignored-by-test",
    ledger: h.ledger,
    storage: h.storage,
    purgeQueueJobs: async () => ({ active: 0, archived: 0 }),
    purgeDatabaseUser: async () => undefined,
    persistManifest: h.persistManifest,
  });

  assert.equal(manifest.status, "reconciled");
  assert.equal(manifest.eventCount, 1);
  assert.equal(manifest.ledgerHighWater.sequence, 1);
  assert.equal(reads, 4);
});
