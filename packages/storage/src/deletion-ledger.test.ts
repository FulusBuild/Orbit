import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { S3DeletionLedger } from "./deletion-ledger.js";

process.env.AWS_ACCESS_KEY_ID = "ORBIT_TEST_LEDGER_ACCESS";
process.env.AWS_SECRET_ACCESS_KEY = "test-only-ledger-secret-key-for-local-signature-tests";

const userA = "10000000-0000-4000-8000-000000000001";
const userB = "10000000-0000-4000-8000-000000000002";
const integrityKey = Buffer.from("test-only-integrity-secret-with-at-least-thirty-two-bytes", "utf8");

function makeStore(options: {
  failNextEventPut?: boolean;
  failHeadCommitAfterIndex?: boolean;
  conflictNextEventPut?: boolean;
} = {}) {
  const objects = new Map<string, { body: Buffer; etag: string }>();
  let failNextEventPut = options.failNextEventPut ?? false;
  let eventPutFailed = false;
  let conflictNextEventPut = options.conflictNextEventPut ?? false;
  let eventPutConflictReturned = false;
  let headPutCount = 0;
  let headCommitFailed = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const method = init?.method ?? "GET";
    const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ""));
    const current = objects.get(key);

    if (method === "GET") {
      if (!current) return new Response(null, { status: 404 });
      return new Response(current.body, { status: 200, headers: { etag: current.etag } });
    }

    if (method !== "PUT") return new Response(null, { status: 405 });
    const headers = new Headers(init?.headers);
    if (failNextEventPut && key.includes("/events/") && !eventPutFailed) {
      eventPutFailed = true;
      throw new Error("simulated connection loss while writing immutable event");
    }
    if (conflictNextEventPut && key.includes("/events/") && !eventPutConflictReturned) {
      eventPutConflictReturned = true;
      return new Response(null, { status: 409 });
    }
    if (key === "ledger/head.json") {
      headPutCount += 1;
      if (options.failHeadCommitAfterIndex && headPutCount === 3 && !headCommitFailed) {
        headCommitFailed = true;
        throw new Error("simulated connection loss while committing the ledger head");
      }
    }
    if (headers.get("if-none-match") === "*" && current) {
      return new Response(null, { status: 412 });
    }
    if (headers.has("if-match") && (!current || headers.get("if-match") !== current.etag)) {
      return new Response(null, { status: 412 });
    }

    const body = Buffer.from(init?.body as Uint8Array);
    const etag = '"' + createHash("md5").update(body).digest("hex") + '"';
    objects.set(key, { body, etag });
    return new Response(null, { status: 200, headers: { etag } });
  };

  return {
    fetchImpl,
    objects,
    setFailNextEventPut(value: boolean) {
      failNextEventPut = value;
      eventPutFailed = false;
    },
  };
}

function createLedger(fetchImpl: typeof fetch): S3DeletionLedger {
  return new S3DeletionLedger({
    bucket: "orbit-ledger-test",
    region: "us-east-1",
    endpoint: "https://s3.mock.invalid",
    integrityKey,
    fetchImpl,
    nowProvider: () => new Date("2026-12-31T12:00:00.000Z"),
  });
}

test("ledger writes request its configured customer-managed KMS key", async () => {
  const store = makeStore();
  const puts: Headers[] = [];
  const kmsKeyArn = "arn:aws:kms:us-east-1:111122223333:key/ledger-test-key";
  const fetchImpl: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "PUT") puts.push(new Headers(init?.headers));
    return store.fetchImpl(input, init);
  };
  const ledger = new S3DeletionLedger({
    bucket: "orbit-ledger-test",
    region: "us-east-1",
    endpoint: "https://s3.mock.invalid",
    integrityKey,
    kmsKeyId: kmsKeyArn,
    fetchImpl,
    nowProvider: () => new Date("2026-12-31T12:00:00.000Z"),
  });

  await ledger.appendDeletionIntent(userA);

  assert.ok(puts.length >= 3);
  for (const headers of puts) {
    assert.equal(headers.get("x-amz-server-side-encryption"), "aws:kms");
    assert.equal(headers.get("x-amz-server-side-encryption-aws-kms-key-id"), kmsKeyArn);
  }
});

test("deletion ledger appends a verifiable chain and is idempotent per user", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);

  const first = await ledger.appendDeletionIntent(userA);
  const retry = await ledger.appendDeletionIntent(userA);
  const second = await ledger.appendDeletionIntent(userB);

  assert.equal(first.eventId, retry.eventId);
  assert.equal(first.digest, retry.digest);
  assert.equal(first.sequence, 1);
  assert.equal(second.sequence, 2);
  assert.equal(second.previousDigest, first.digest);

  const events = await ledger.listDeletionIntents();
  assert.equal(events.length, 2);
  assert.equal(events[0].userId, userA);
  assert.equal(events[1].userId, userB);
});

test("deletion ledger recovers a pending append after the event write is interrupted", async () => {
  const store = makeStore({ failNextEventPut: true });
  const ledger = createLedger(store.fetchImpl);

  await assert.rejects(ledger.appendDeletionIntent(userA));
  const headBytes = store.objects.get("ledger/head.json")?.body;
  assert.ok(headBytes);
  const head = JSON.parse(headBytes.toString("utf8")) as { pending?: unknown };
  assert.ok(head.pending);

  store.setFailNextEventPut(false);
  await ledger.settlePendingAppend();
  const events = await ledger.listDeletionIntents();
  assert.equal(events.length, 1);
  assert.equal(events[0].userId, userA);

  const retry = await ledger.appendDeletionIntent(userA);
  assert.equal(retry.eventId, events[0].eventId);
  assert.equal(retry.digest, events[0].digest);
});

test("deletion ledger retries an immutable create after a transient S3 conflict", async () => {
  const store = makeStore({ conflictNextEventPut: true });
  const ledger = createLedger(store.fetchImpl);

  const event = await ledger.appendDeletionIntent(userA);

  assert.equal(event.sequence, 1);
  assert.equal((await ledger.listDeletionIntents()).length, 1);
});

test("deletion ledger makes same-owner concurrent appends idempotent", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);

  const [first, retry] = await Promise.all([
    ledger.appendDeletionIntent(userA),
    ledger.appendDeletionIntent(userA),
  ]);

  assert.equal(first.eventId, retry.eventId);
  assert.equal(first.digest, retry.digest);
  assert.equal(first.sequence, retry.sequence);
  assert.equal((await ledger.listDeletionIntents()).length, 1);
});

test("deletion ledger serializes concurrent appends without losing either intent", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);

  const [first, second] = await Promise.all([
    ledger.appendDeletionIntent(userA),
    ledger.appendDeletionIntent(userB),
  ]);

  assert.notEqual(first.sequence, second.sequence);
  const events = await ledger.listDeletionIntents();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.sequence), [1, 2]);
});

test("deletion ledger rejects tampered event content and a wrong integrity key", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);
  await ledger.appendDeletionIntent(userA);

  const eventKey = "ledger/events/0000000000000001.json";
  const stored = store.objects.get(eventKey);
  assert.ok(stored);
  const tampered = JSON.parse(stored.body.toString("utf8")) as { userId: string };
  tampered.userId = userB;
  const tamperedBody = Buffer.from(JSON.stringify(tampered));
  store.objects.set(eventKey, {
    body: tamperedBody,
    etag: '"' + createHash("md5").update(tamperedBody).digest("hex") + '"',
  });

  await assert.rejects(ledger.listDeletionIntents());
  const wrongKeyLedger = new S3DeletionLedger({
    bucket: "orbit-ledger-test",
    region: "us-east-1",
    endpoint: "https://s3.mock.invalid",
    integrityKey: Buffer.from("a-different-integrity-key-of-at-least-32-bytes", "utf8"),
    fetchImpl: store.fetchImpl,
    nowProvider: () => new Date("2026-12-31T12:00:00.000Z"),
  });
  await assert.rejects(wrongKeyLedger.listDeletionIntents());
});

test("an idempotent retry settles a pending append after its user index was written", async () => {
  const store = makeStore({ failHeadCommitAfterIndex: true });
  const ledger = createLedger(store.fetchImpl);

  await assert.rejects(ledger.appendDeletionIntent(userA));
  assert.ok(store.objects.has("ledger/events/0000000000000001.json"));
  assert.ok(store.objects.has("ledger/by-user/" + userA + ".json"));

  const retry = await ledger.appendDeletionIntent(userA);
  assert.equal(retry.sequence, 1);
  const events = await ledger.listDeletionIntents();
  assert.equal(events.length, 1);
  assert.equal(events[0].eventId, retry.eventId);
});

test("ledger rejects checkpoints ahead of the committed head and invalid cursors", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);
  const first = await ledger.appendDeletionIntent(userA);

  assert.deepEqual(await ledger.listDeletionIntents(1, first.digest), []);
  for (const cursor of [2, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      ledger.listDeletionIntents(cursor),
      (error: unknown) => Boolean(
        error && typeof error === "object" && "code" in error && error.code === "io_error",
      ),
    );
  }
});

test("ledger rejects a signed event ID that is not deterministic for its owner", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);
  const first = await ledger.appendDeletionIntent(userA);
  const forgedUnsigned = {
    schemaVersion: 1 as const,
    sequence: first.sequence,
    eventId: "90000000-0000-4000-8000-000000000001",
    userId: first.userId,
    eventType: "account_deletion_intent" as const,
    createdAt: first.createdAt,
    previousDigest: first.previousDigest,
  };
  const canonical = JSON.stringify(forgedUnsigned);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  const signature = createHmac("sha256", integrityKey).update(digest).digest("hex");
  const forged = { ...forgedUnsigned, digest, signature };
  const eventBody = Buffer.from(JSON.stringify(forged));
  store.objects.set("ledger/events/0000000000000001.json", {
    body: eventBody,
    etag: '"' + createHash("md5").update(eventBody).digest("hex") + '"',
  });

  const headStored = store.objects.get("ledger/head.json");
  assert.ok(headStored);
  const head = JSON.parse(headStored.body.toString("utf8")) as {
    schemaVersion: number;
    committedSequence: number;
    lastDigest: string;
  };
  head.lastDigest = digest;
  const headBody = Buffer.from(JSON.stringify(head));
  store.objects.set("ledger/head.json", {
    body: headBody,
    etag: '"' + createHash("md5").update(headBody).digest("hex") + '"',
  });

  await assert.rejects(ledger.listDeletionIntents());
});

test("ledger rejects duplicate signed deletion intents for the same user", async () => {
  const store = makeStore();
  const ledger = createLedger(store.fetchImpl);
  const first = await ledger.appendDeletionIntent(userA);
  const duplicateUnsigned = {
    schemaVersion: 1 as const,
    sequence: 2,
    eventId: first.eventId,
    userId: first.userId,
    eventType: "account_deletion_intent" as const,
    createdAt: "2026-12-31T12:01:00.000Z",
    previousDigest: first.digest,
  };
  const canonical = JSON.stringify(duplicateUnsigned);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  const signature = createHmac("sha256", integrityKey).update(digest).digest("hex");
  const duplicate = { ...duplicateUnsigned, digest, signature };
  const eventBody = Buffer.from(JSON.stringify(duplicate));
  store.objects.set("ledger/events/0000000000000002.json", {
    body: eventBody,
    etag: '"' + createHash("md5").update(eventBody).digest("hex") + '"',
  });

  const headStored = store.objects.get("ledger/head.json");
  assert.ok(headStored);
  const head = JSON.parse(headStored.body.toString("utf8")) as {
    schemaVersion: number;
    committedSequence: number;
    lastDigest: string;
  };
  head.committedSequence = 2;
  head.lastDigest = digest;
  const headBody = Buffer.from(JSON.stringify(head));
  store.objects.set("ledger/head.json", {
    body: headBody,
    etag: '"' + createHash("md5").update(headBody).digest("hex") + '"',
  });

  await assert.rejects(ledger.listDeletionIntents());
});

test("ledger rejects malformed hex HMAC signatures, including trailing garbage", async () => {
  for (const malformed of ["g".repeat(64), "a".repeat(63), "a".repeat(64) + "zz"]) {
    const store = makeStore();
    const ledger = createLedger(store.fetchImpl);
    await ledger.appendDeletionIntent(userA);

    const key = "ledger/events/0000000000000001.json";
    const stored = store.objects.get(key);
    assert.ok(stored);
    const event = JSON.parse(stored.body.toString("utf8")) as { signature: string };
    event.signature = malformed;
    const body = Buffer.from(JSON.stringify(event));
    store.objects.set(key, {
      body,
      etag: '"' + createHash("md5").update(body).digest("hex") + '"',
    });

    await assert.rejects(ledger.listDeletionIntents());
  }
});


test("ledger verifies only the suffix after a durable digest checkpoint", async () => {
  const store = makeStore();
  const firstLedger = createLedger(store.fetchImpl);
  const first = await firstLedger.appendDeletionIntent(userA);
  const second = await firstLedger.appendDeletionIntent(userB);

  const eventReads: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    if ((init?.method ?? "GET") === "GET" && url.pathname.includes("/ledger/events/")) {
      eventReads.push(url.pathname);
    }
    return store.fetchImpl(input, init);
  };
  const ledger = new S3DeletionLedger({
    bucket: "orbit-ledger-test",
    region: "us-east-1",
    endpoint: "https://s3.mock.invalid",
    integrityKey,
    fetchImpl,
    nowProvider: () => new Date("2026-12-31T12:00:00.000Z"),
  });

  const suffix = await ledger.listDeletionIntents(first.sequence, first.digest);
  assert.deepEqual(suffix.map((event) => event.eventId), [second.eventId]);
  assert.deepEqual(eventReads, ["/orbit-ledger-test/ledger/events/0000000000000002.json"]);
  await assert.rejects(ledger.listDeletionIntents(first.sequence, "b".repeat(64)));
  assert.deepEqual(await ledger.listDeletionIntents(second.sequence, second.digest), []);
});
