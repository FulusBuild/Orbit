import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { config as loadDotEnv } from "dotenv";
import { createPrivateFileStorage, S3DeletionLedger, StorageError } from "../packages/storage/dist/index.js";
import { S3RestClient } from "../packages/storage/dist/s3.js";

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
  try {
    let keyMarker;
    let versionIdMarker;
    for (let page = 0; page < 100; page += 1) {
      const query = [
        ["versions", ""],
        ["max-keys", "1000"],
        ["encoding-type", "url"],
      ];
      if (keyMarker !== undefined) query.push(["key-marker", keyMarker]);
      if (versionIdMarker !== undefined) query.push(["version-id-marker", versionIdMarker]);
      const response = await client.send("GET", undefined, query);
      expectOk(response, "CLEANUP_LIST_VERSIONS");
      const xml = await response.text();
      const blocks = new RegExp(
        "<Version>([\\\\s\\\\S]*?)</Version>|<DeleteMarker>([\\\\s\\\\S]*?)</DeleteMarker>",
        "g",
      );
      let deleted = 0;
      for (const match of xml.matchAll(blocks)) {
        const block = match[1] ?? match[2];
        const keyValue = xmlValue(block, "Key");
        const versionId = xmlValue(block, "VersionId");
        if (keyValue === undefined || versionId === undefined) {
          throw new Error("S3_INTEGRATION_CLEANUP_MALFORMED_VERSION");
        }
        const key = decodeURIComponent(keyValue);
        expectOk(await client.send("DELETE", key, [["versionId", versionId]]), "CLEANUP_DELETE_VERSION");
        deleted += 1;
      }
      if (xmlValue(xml, "IsTruncated") !== "true") {
        const verify = await client.send("GET", undefined, [
          ["versions", ""],
          ["max-keys", "1000"],
          ["encoding-type", "url"],
        ]);
        expectOk(verify, "CLEANUP_VERIFY_LIST_VERSIONS");
        const remainingXml = await verify.text();
        if (/<Version>|<DeleteMarker>/.test(remainingXml)) {
          throw new Error("S3_INTEGRATION_CLEANUP_VERSIONS_REMAIN");
        }
        expectOk(await client.send("DELETE"), "CLEANUP_DELETE_BUCKET");
        return;
      }
      keyMarker = xmlValue(xml, "NextKeyMarker");
      versionIdMarker = xmlValue(xml, "NextVersionIdMarker");
      if (!keyMarker) throw new Error("S3_INTEGRATION_CLEANUP_PAGINATION_MARKER_MISSING");
      if (deleted === 0) throw new Error("S3_INTEGRATION_CLEANUP_PAGE_EMPTY");
    }
    throw new Error("S3_INTEGRATION_CLEANUP_PAGINATION_LIMIT");
  } catch (error) {
    process.stderr.write("Temporary S3 bucket cleanup warning: " +
      (error instanceof Error ? error.message : "unknown error") + "\n");
  }
}
async function expectStorageError(operation, code) {
  await assert.rejects(operation, (error) =>
    error instanceof StorageError && error.code === code,
  );
}

async function main() {
  const endpoint = localEndpoint(required("ORBIT_TEST_S3_ENDPOINT"));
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
  const options = (bucket) => ({
    bucket,
    region,
    endpoint,
    forcePathStyle: true,
    fetchImpl: traceFetch,
  });
  const dataClient = new S3RestClient(options(dataBucket));
  const ledgerClient = new S3RestClient(options(ledgerBucket));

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
      ...options(ledgerBucket),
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
    await assert.rejects(ledger.listDeletionIntents());

    // Restore the original event so cleanup and the remaining bucket state are valid.
    expectOk(await ledgerClient.send("PUT", eventKey, [], originalBytes, {
      "content-type": "application/json",
    }), "RESTORE_EVENT_AFTER_TAMPER_TEST");
    assert.equal((await ledger.listDeletionIntents()).length, 2);

    process.stdout.write(JSON.stringify({
      ok: true,
      objectVersionAndDeleteMarkerPurge: true,
      ownerIsolation: true,
      ownerWriteFence: true,
      concurrentDifferentOwnerLedgerAppend: true,\n      sequentialSameOwnerRetry: true,
      fullChainAndCheckpointVerification: true,
      corruptedEventFailsClosed: true,
      dataBucket,
      ledgerBucket,
    }, null, 2) + "\n");
  } finally {
    if (ledgerCreated) await removeBucket(ledgerClient);
    if (dataCreated) await removeBucket(dataClient);
  }
}

main().catch((error) => {
  process.stderr.write("ORBIT S3-compatible integration failed: " +
    (error instanceof Error ? error.stack ?? error.message : "unknown error") + "\n");
  process.exitCode = 1;
});
