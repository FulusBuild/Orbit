import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import {
  createMemoryDedupeKey,
  normalizeMemoryContent,
  withUser,
} from "./index.js";

const ownerId = "00000000-0000-4000-8000-00000000000a";

function fakePool(options: {
  failOn?: string;
  failRollback?: boolean;
} = {}) {
  const events: string[] = [];
  let connectCount = 0;
  const client = {
    async query(sql: string) {
      const operation = sql.trim().split(/\s+/u)[0].toUpperCase();
      events.push(operation + ":" + sql.trim().replace(/\s+/gu, " "));
      if (options.failOn && sql.includes(options.failOn)) {
        throw new Error("QUERY_FAILED");
      }
      if (options.failRollback && operation === "ROLLBACK") {
        throw new Error("ROLLBACK_FAILED");
      }
      return { rows: [], rowCount: 0 };
    },
    release(destroy?: boolean) {
      events.push("RELEASE:" + String(destroy));
    },
  };
  const pool = {
    async connect() {
      connectCount += 1;
      return client;
    },
  } as unknown as Pool;

  return {
    pool,
    events,
    get connectCount() { return connectCount; },
    client: client as unknown as PoolClient,
  };
}

test("normalization collapses whitespace and Unicode compatibility forms", () => {
  assert.equal(normalizeMemoryContent("  ＯＲＢＩＴ\n  is   useful "), "orbit is useful");
});

test("dedupe key is stable for equivalent text", () => {
  assert.deepEqual(
    createMemoryDedupeKey("Keep  this\nimportant"),
    createMemoryDedupeKey(" keep this important "),
  );
});

test("dedupe key rejects empty content", () => {
  assert.throws(() => createMemoryDedupeKey(" \n "), /cannot be empty/);
});

test("withUser sets transaction-local owner context before ensuring owner row", async () => {
  const fake = fakePool();
  const result = await withUser(fake.pool, ownerId, async () => "ok");

  assert.equal(result, "ok");
  assert.equal(fake.connectCount, 1);
  assert.match(fake.events[0], /^BEGIN:/u);
  assert.match(fake.events[1], /set_config\('orbit\.user_id', \$1, true\)/u);
  assert.match(fake.events[2], /INSERT INTO orbit\.users/u);
  assert.match(fake.events[3], /^COMMIT:/u);
  assert.equal(fake.events.at(-1), "RELEASE:false");
});

test("withUser skips owner provisioning for a worker transaction", async () => {
  const fake = fakePool();
  await withUser(fake.pool, ownerId, async () => undefined, { ensureOwner: false });

  assert.equal(fake.events.some((event) => event.includes("INSERT INTO orbit.users")), false);
  assert.equal(fake.events.at(-1), "RELEASE:false");
});

test("withUser rolls back and releases the connection after operation failure", async () => {
  const fake = fakePool();
  await assert.rejects(
    withUser(fake.pool, ownerId, async () => {
      throw new Error("OPERATION_FAILED");
    }),
    /OPERATION_FAILED/u,
  );

  assert.ok(fake.events.some((event) => event.startsWith("ROLLBACK:")));
  assert.equal(fake.events.at(-1), "RELEASE:false");
});

test("withUser discards a connection when rollback itself fails", async () => {
  const fake = fakePool({ failRollback: true });
  await assert.rejects(
    withUser(fake.pool, ownerId, async () => {
      throw new Error("OPERATION_FAILED");
    }),
    /OPERATION_FAILED/u,
  );

  assert.equal(fake.events.at(-1), "RELEASE:true");
});

test("withUser rejects a malformed owner ID before acquiring a connection", async () => {
  const fake = fakePool();
  await assert.rejects(
    withUser(fake.pool, "not-a-uuid", async () => undefined),
    /verified UUID user ID/u,
  );
  assert.equal(fake.connectCount, 0);
});
