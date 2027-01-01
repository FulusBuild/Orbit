import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { config as loadDotEnv } from "dotenv";
import { createPrivateFileStorage, S3DeletionLedger, StorageError } from "../packages/storage/dist/index.js";
import { S3RestClient } from "../packages/storage/dist/s3.js";
import { reconcileDeletionIntents } from "./restore-reconcile-core.mjs";

loadDotEnv({ path: new URL("../.env", import.meta.url), override: false });

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("S3_INTEGRATION_CONFIG_MISSING_" + name);
  return value;
}

function localEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error("S3_INTEGRATION_ENDPOINT_INVALID");
  }
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  if (endpoint.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "::1"].includes(host) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname !== "/" && endpoint.pathname !== "") {
    throw new Error("S3_INTEGRATION_ENDPOINT_MUST_BE_LOOPBACK_HTTP");
  }
  return endpoint.origin;
}

function expectOk(response, operation) {
  if (!response.ok) throw new Error("S3_INTEGRATION_" + operation + "_HTTP_" + response.status);
}

function xmlValue(block, name) {
  const match = block.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">"));
  if (!match) return undefined;
  return match[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

async function createVersionedBucket(client) {
  expectOk(await client.send("PUT"), "CREATE_BUCKET");
  try {
    const body = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      "<Status>Enabled</Status></VersioningConfiguration>",
      "utf8",
    );
    expectOk(await client.send("PUT", undefined, [["versioning", ""]], body, {
      "content-type": "application/xml",
    }), "ENABLE_VERSIONING");
  } catch (error) {
    await client.send("DELETE").catch(() => undefined);
    throw error;
  }
}
async function removeBucket(client) {
  // Always restart from the first page after deleting versions. Advancing an
  // S3 marker while deleting its preceding entries can skip objects as the
  // listing changes underneath the cleanup loop.
  for (let pass = 0; pass < 100; pass += 1) {
    const response = await client.send("GET", undefined, [
      ["versions", ""],
      ["max-keys", "1000"],
      ["encoding-type", "url"],
    ]);
    expectOk(response, "CLEANUP_LIST_VERSIONS");
    const xml = await response.text();
    const versions = [...xml.matchAll(/<(Version|DeleteMarker)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)];
    if (versions.length === 0) {
      expectOk(await client.send("DELETE"), "CLEANUP_DELETE_BUCKET");
      return;
    }

    for (const match of versions) {
      const keyValue = xmlValue(match[2], "Key");
      const versionId = xmlValue(match[2], "VersionId");
      if (keyValue === undefined || versionId === undefined) {
        throw new Error("S3_INTEGRATION_CLEANUP_MALFORMED_VERSION");
      }
      const key = decodeURIComponent(keyValue);
      expectOk(await client.send("DELETE", key, [["versionId", versionId]]), "CLEANUP_DELETE_VERSION");
    }
  }
  throw new Error("S3_INTEGRATION_CLEANUP_PAGINATION_LIMIT");
}
async function expectStorageError(operation, code) {
  await assert.rejects(operation, (error) =>
    error instanceof StorageError && error.code === code,
  );
}

async function main() {
  const dataEndpoint = localEndpoint(required("ORBIT_TEST_S3_ENDPOINT"));
  const ledgerEndpoint = localEndpoint(required("ORBIT_TEST_S3_LEDGER_ENDPOINT"));
  if (dataEndpoint === ledgerEndpoint) throw new Error("S3_INTEGRATION_DATA_AND_LEDGER_ENDPOINTS_MUST_DIFFER");
  const accessKey = required("ORBIT_TEST_S3_ACCESS_KEY_ID");
  const secretKey = required("ORBIT_TEST_S3_SECRET_ACCESS_KEY");
  if (accessKey.length < 3 || secretKey.length < 8) {
    throw new Error("S3_INTEGRATION_TEST_CREDENTIALS_INVALID");
  }
  process.env.AWS_ACCESS_KEY_ID = accessKey;
  process.env.AWS_SECRET_ACCESS_KEY = secretKey;
  delete process.env.AWS_SESSION_TOKEN;

  const region = "us-east-1";
  const suffix = randomUUID().replaceAll("-", "");
  const dataBucket = "orbit-it-data-" + suffix;
  const ledgerBucket = "orbit-it-ledger-" + suffix;
  const traceFetch = async (input, init) => {
    const response = await fetch(input, init);
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname.includes("/ledger/")) {
      process.stderr.write("S3 integration ledger read " + JSON.stringify({
        path: url.pathname,
        status: response.status,
        etag: response.headers.get("etag"),
      }) + "\n");
    }
    if ([409, 412].includes(response.status)) {
      const body = (await response.clone().text().catch(() => "")).slice(0, 240);
      process.stderr.write("S3 integration conditional response " + JSON.stringify({
        method,
        path: url.pathname,
        status: response.status,
        body,
      }) + "\n");
    }
    return response;
  };
  const options = (bucket, endpoint = dataEndpoint) => ({
    bucket,
    region,
    endpoint,
    forcePathStyle: true,
    fetchImpl: traceFetch,
  });
  const dataClient = new S3RestClient(options(dataBucket));
  const ledgerClient = new S3RestClient(options(ledgerBucket, ledgerEndpoint));

  let dataCreated = false;
  let ledgerCreated = false;
  try {
    await createVersionedBucket(dataClient);
    dataCreated = true;
    await createVersionedBucket(ledgerClient);
    ledgerCreated = true;

    const storage = createPrivateFileStorage({ driver: "s3", ...options(dataBucket) });
    const ownerId = randomUUID();
    const otherOwnerId = randomUUID();
    const sourceId = randomUUID();
    const otherSourceId = randomUUID();
    const key = ownerId + "/" + sourceId + ".txt";
    const otherKey = otherOwnerId + "/" + otherSourceId + ".txt";
    const firstBytes = Buffer.from("initial private source");
    const secondBytes = Buffer.from("second object version");

    assert.equal(await storage.putSource({
      userId: ownerId, sourceId, extension: "txt", content: firstBytes,
    }), key);
    // A same-byte retry is idempotent; different bytes must not replace a committed key.
    assert.equal(await storage.putSource({
      userId: ownerId, sourceId, extension: "txt", content: firstBytes,
    }), key);
    await expectStorageError(storage.putSource({
      userId: ownerId, sourceId, extension: "txt", content: Buffer.from("conflicting retry"),
    }), "io_error");

    // Simulate historical versions and an S3 delete marker left by an older writer.
    expectOk(await dataClient.send("PUT", key, [], secondBytes), "CREATE_SECOND_VERSION");
    expectOk(await dataClient.send("DELETE", key), "CREATE_DELETE_MARKER");
    const versionsResponse = await dataClient.send("GET", undefined, [
      ["versions", ""],
      ["prefix", ownerId + "/"],
      ["max-keys", "1000"],
    ]);
    expectOk(versionsResponse, "VERIFY_OBJECT_VERSION_HISTORY");
    const versionXml = await versionsResponse.text();
    assert.match(versionXml, /<Version>/);
    assert.match(versionXml, /<DeleteMarker>/);
    assert.equal(await storage.putSource({
      userId: otherOwnerId, sourceId: otherSourceId, extension: "txt",
      content: Buffer.from("keep this other owner's object"),
    }), otherKey);

    await storage.markUserDeleting(ownerId);
    await storage.markUserDeleting(ownerId);
    await expectStorageError(storage.putSource({
      userId: ownerId, sourceId: randomUUID(), extension: "txt",
      content: Buffer.from("must remain fenced"),
    }), "io_error");

    await storage.deleteUserObjects(ownerId);
    await storage.deleteUserObjects(ownerId);
    await expectStorageError(storage.get(key), "not_found");
    const permanentMarker = await dataClient.send("GET", undefined, [
      ["list-type", "2"],
      ["prefix", "_orbit/deleting/" + ownerId],
      ["max-keys", "1"],
    ]);
    expectOk(permanentMarker, "VERIFY_PERMANENT_OWNER_MARKER");
    assert.match(await permanentMarker.text(), new RegExp("<Key>_orbit/deleting/" + ownerId + "</Key>"));
    assert.equal(
      (await storage.get(otherKey)).toString("utf8"),
      "keep this other owner's object",
    );

    const integrityKey = Buffer.from(randomUUID() + randomUUID(), "utf8");
    const namespace = "orbit-local-integration-" + suffix;
    const ledger = new S3DeletionLedger({
      ...options(ledgerBucket, ledgerEndpoint),
      integrityKey,
      namespace,
    });
    const ledgerOwnerA = randomUUID();
    const ledgerOwnerB = randomUUID();
    const [ownerAEvent, ownerBEvent] = await Promise.all([
      ledger.appendDeletionIntent(ledgerOwnerA),
      ledger.appendDeletionIntent(ledgerOwnerB),
    ]);
    assert.notEqual(ownerAEvent.sequence, ownerBEvent.sequence);
    assert.deepEqual(
      [ownerAEvent.sequence, ownerBEvent.sequence].sort((a, b) => a - b),
      [1, 2],
    );
    const retry = await ledger.appendDeletionIntent(ledgerOwnerA);
    assert.equal(ownerAEvent.eventId, retry.eventId);
    assert.equal(ownerAEvent.digest, retry.digest);
    assert.equal(ownerAEvent.sequence, retry.sequence);

    const fullChain = await ledger.listDeletionIntents();
    assert.equal(fullChain.length, 2);
    assert.deepEqual(fullChain.map((event) => event.sequence), [1, 2]);
    assert.deepEqual(
      (await ledger.listDeletionIntents(fullChain[0].sequence, fullChain[0].digest))
        .map((event) => event.eventId),
      [fullChain[1].eventId],
    );

    // Exercise the production restore orchestration core against the real
    // object store and independent ledger endpoints. Database and queue
    // callbacks are in-memory adapters, so this does not claim PostgreSQL/RLS
    // or restore-role grant verification.
    const restoreOwnerA = randomUUID();
    const restoreOwnerB = randomUUID();
    const keepOwner = randomUUID();
    const restoreSourceA = randomUUID();
    const restoreSourceB = randomUUID();
    const keepSource = randomUUID();
    const restoreKeyA = restoreOwnerA + "/" + restoreSourceA + ".txt";
    const restoreKeyB = restoreOwnerB + "/" + restoreSourceB + ".txt";
    const keepKey = keepOwner + "/" + keepSource + ".txt";
    await storage.putSource({ userId: restoreOwnerA, sourceId: restoreSourceA, extension: "txt", content: Buffer.from("restored object A") });
    await storage.putSource({ userId: restoreOwnerB, sourceId: restoreSourceB, extension: "txt", content: Buffer.from("restored object B") });
    await storage.putSource({ userId: keepOwner, sourceId: keepSource, extension: "txt", content: Buffer.from("keep another owner's restored object") });
    const restoreEventA = await ledger.appendDeletionIntent(restoreOwnerA);
    const restoreEventB = await ledger.appendDeletionIntent(restoreOwnerB);
    assert.equal(restoreEventB.sequence, restoreEventA.sequence + 1);

    const deletedOwners = [ledgerOwnerA, ledgerOwnerB, restoreOwnerA, restoreOwnerB];
    const queueOwners = new Set([...deletedOwners, keepOwner]);
    const databaseOwners = new Set([...deletedOwners, keepOwner]);
    let failQueueOnce = true;
    const restoreManifests = [];
    const restoreOptions = {
      backupId: "local-restore-" + suffix,
      manifestPath: "ignored-by-local-adapter",
      ledger,
      storage,
      purgeQueueJobs: async (userId) => {
        if (failQueueOnce) {
          failQueueOnce = false;
          throw new Error("SIMULATED_LOCAL_QUEUE_PURGE_INTERRUPTION");
        }
        return { active: queueOwners.delete(userId) ? 1 : 0, archived: 0 };
      },
      purgeDatabaseUser: async (event) => { databaseOwners.delete(event.userId); },
      persistManifest: async (_path, manifest) => { restoreManifests.push(structuredClone(manifest)); },
    };
    await assert.rejects(reconcileDeletionIntents(restoreOptions), /SIMULATED_LOCAL_QUEUE_PURGE_INTERRUPTION/);
    assert.equal(restoreManifests.at(-1).status, "failed");
    assert.equal(restoreManifests.at(-1).failureCount, 1);

    const restoreManifest = await reconcileDeletionIntents(restoreOptions);
    assert.equal(restoreManifest.status, "reconciled");
    assert.equal(restoreManifest.eventCount, 4);
    assert.equal(restoreManifest.deletedUserCount, 4);
    assert.equal(queueOwners.size, 1);
    assert.deepEqual([...queueOwners], [keepOwner]);
    assert.equal(databaseOwners.size, 1);
    assert.deepEqual([...databaseOwners], [keepOwner]);
    await expectStorageError(storage.get(restoreKeyA), "not_found");
    await expectStorageError(storage.get(restoreKeyB), "not_found");
    assert.equal((await storage.get(keepKey)).toString("utf8"), "keep another owner's restored object");

    // Corrupt a committed event at the object-store boundary: restore must fail closed.
    const eventKey = "ledger/events/" + String(fullChain[1].sequence).padStart(16, "0") + ".json";
    const original = await ledgerClient.send("GET", eventKey);
    expectOk(original, "READ_EVENT_FOR_TAMPER_TEST");
    const originalBytes = Buffer.from(await original.arrayBuffer());
    const corrupted = JSON.parse(originalBytes.toString("utf8"));
    corrupted.signature = "0".repeat(64);
    expectOk(await ledgerClient.send("PUT", eventKey, [], Buffer.from(JSON.stringify(corrupted)), {
      "content-type": "application/json",
    }), "CORRUPT_EVENT_FOR_TEST");
    let corruptRestoreSideEffects = 0;
    await assert.rejects(reconcileDeletionIntents({
      backupId: "local-restore-corrupt-" + suffix,
      manifestPath: "ignored-by-local-adapter",
      ledger,
      storage: {
        async markUserDeleting() { corruptRestoreSideEffects += 1; },
        async deleteUserObjects() { corruptRestoreSideEffects += 1; },
      },
      purgeQueueJobs: async () => { corruptRestoreSideEffects += 1; return { active: 0, archived: 0 }; },
      purgeDatabaseUser: async () => { corruptRestoreSideEffects += 1; },
      persistManifest: async () => undefined,
    }));
    assert.equal(corruptRestoreSideEffects, 0);

    // Restore the original event so cleanup and the remaining bucket state are valid.
    expectOk(await ledgerClient.send("PUT", eventKey, [], originalBytes, {
      "content-type": "application/json",
    }), "RESTORE_EVENT_AFTER_TAMPER_TEST");
    assert.equal((await ledger.listDeletionIntents()).length, 4);

    process.stdout.write(JSON.stringify({
      ok: true,
      objectVersionAndDeleteMarkerPurge: true,
      ownerIsolation: true,
      ownerWriteFence: true,
      concurrentDifferentOwnerLedgerAppend: true,
      sequentialSameOwnerRetry: true,
      fullChainAndCheckpointVerification: true,
      corruptedEventFailsClosed: true,
      localRestorePartialFailureRetry: true,
      localRestoreKeepsUnrelatedOwner: true,
      dataBucket,
      ledgerBucket,
    }, null, 2) + "\n");
  } finally {
    const cleanupResults = await Promise.allSettled([
      ...(ledgerCreated ? [removeBucket(ledgerClient)] : []),
      ...(dataCreated ? [removeBucket(dataClient)] : []),
    ]);
    const cleanupFailures = cleanupResults.filter((result) => result.status === "rejected");
    if (cleanupFailures.length) {
      throw new AggregateError(cleanupFailures.map((result) => result.reason), "S3_INTEGRATION_TEMPORARY_BUCKET_CLEANUP_FAILED");
    }
  }
}

main().catch((error) => {
  process.stderr.write("ORBIT S3-compatible integration failed: " +
    (error instanceof Error ? error.stack ?? error.message : "unknown error") + "\n");
  process.exitCode = 1;
});
