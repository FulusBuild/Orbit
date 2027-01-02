import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalFileStorage, LocalPostgresDeletionLedger } from "@orbit/storage";
import { reconcileDeletionIntents } from "./restore-reconcile-core.mjs";

const writerUrl = process.env.ORBIT_TEST_OWNER_RESTORE_WRITER_URL ?? "";
const readerUrl = process.env.ORBIT_TEST_OWNER_RESTORE_READER_URL ?? "";
const integrityKey = Buffer.from(
  "test-only-owner-local-restore-ledger-integrity-key-32-bytes",
  "utf8",
);

test("owner-local restore fences and purges deleted owners while preserving other owners", {
  skip: !writerUrl || !readerUrl,
}, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "orbit-owner-local-restore-"));
  const storageRoot = join(workspace, "restored-private-files");
  const manifestPath = join(workspace, "restore-manifest.json");
  await mkdir(storageRoot, { mode: 0o700 });

  const userA = "10000000-0000-4000-8000-000000000201";
  const userB = "10000000-0000-4000-8000-000000000202";
  const survivor = "10000000-0000-4000-8000-000000000203";
  const storage = createLocalFileStorage(storageRoot);
  const writer = new LocalPostgresDeletionLedger({
    connectionString: writerUrl,
    integrityKey,
    schema: "orbit_deletion_ledger",
  });
  let reader;
  let writerClosed = false;

  try {
    const sourceA = await storage.putSource({
      userId: userA,
      sourceId: "30000000-0000-4000-8000-000000000201",
      extension: "txt",
      content: Buffer.from("private source belonging to owner A"),
    });
    const exportA = await storage.put({
      userId: userA,
      exportId: "20000000-0000-4000-8000-000000000201",
      format: "json",
      content: "{\"owner\":\"A\"}",
    });
    const sourceB = await storage.putSource({
      userId: userB,
      sourceId: "30000000-0000-4000-8000-000000000202",
      extension: "txt",
      content: Buffer.from("private source belonging to owner B"),
    });
    const survivorSource = await storage.putSource({
      userId: survivor,
      sourceId: "30000000-0000-4000-8000-000000000203",
      extension: "txt",
      content: Buffer.from("this owner's data must survive"),
    });

    // Simulate an orphaned file published before its database insert failed.
    const userDirectory = join(storageRoot, userA);
    await mkdir(userDirectory, { recursive: true, mode: 0o700 });
    const orphanId = "40000000-0000-4000-8000-000000000201";
    const orphanPath = join(userDirectory, orphanId + ".pdf");
    await writeFile(orphanPath, "orphan bytes", { mode: 0o600, flag: "wx" });

    const eventA = await writer.appendDeletionIntent(userA);
    const eventB = await writer.appendDeletionIntent(userB);
    assert.equal(eventA.sequence, 1);
    assert.equal(eventB.sequence, 2);
    await writer.close();
    writerClosed = true;

    reader = new LocalPostgresDeletionLedger({
      connectionString: readerUrl,
      integrityKey,
      schema: "orbit_deletion_ledger",
    });
    const readOnlyEvents = await reader.listDeletionIntents();
    assert.deepEqual(readOnlyEvents.map((event) => event.userId), [userA, userB]);
    await assert.rejects(reader.appendDeletionIntent(survivor));

    const queueOwners = [];
    const databaseEvents = [];
    const manifest = await reconcileDeletionIntents({
      backupId: "owner-local-restore-ci",
      manifestPath,
      ledger: reader,
      storage,
      purgeQueueJobs: async (userId) => {
        queueOwners.push(userId);
        return { active: 1, archived: 1 };
      },
      purgeDatabaseUser: async (event) => {
        databaseEvents.push({ userId: event.userId, sequence: event.sequence, digest: event.digest });
      },
    });

    assert.equal(manifest.status, "reconciled");
    assert.equal(manifest.eventCount, 2);
    assert.equal(manifest.deletedUserCount, 2);
    assert.equal(manifest.queueJobsPurged, 4);
    assert.deepEqual(manifest.ledgerHighWater, {
      sequence: eventB.sequence,
      digest: eventB.digest,
    });
    assert.deepEqual(queueOwners, [userA, userB]);
    assert.deepEqual(databaseEvents, [
      { userId: userA, sequence: eventA.sequence, digest: eventA.digest },
      { userId: userB, sequence: eventB.sequence, digest: eventB.digest },
    ]);

    for (const key of [sourceA, exportA, sourceB, userA + "/" + orphanId + ".pdf"]) {
      await assert.rejects(storage.get(key));
    }
    assert.equal(
      (await storage.get(survivorSource)).toString("utf8"),
      "this owner's data must survive",
    );

    await assert.rejects(storage.putSource({
      userId: userA,
      sourceId: "30000000-0000-4000-8000-000000000211",
      extension: "txt",
      content: Buffer.from("late write after deletion"),
    }));
    assert.equal((await reader.listDeletionIntents()).length, 2);

    const savedManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(savedManifest.resultDigest, manifest.resultDigest);
    assert.equal((await stat(manifestPath)).mode & 0o777, 0o600);
  } finally {
    await reader?.close().catch(() => undefined);
    if (!writerClosed) await writer.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true });
  }
});
