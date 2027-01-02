import assert from "node:assert/strict";
import test from "node:test";
import { claimOwnerBootstrap, hashOwnerBootstrapToken, OWNER_BOOTSTRAP_HEADER } from "./owner-bootstrap.js";

const token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const userId = "10000000-0000-4000-8000-000000000001";

test("owner bootstrap tokens require the 32-byte base64url form", () => {
  assert.equal(hashOwnerBootstrapToken(token)?.length, 32);
  for (const invalid of ["", "short", "a".repeat(42), "a".repeat(44), "a".repeat(42) + "=", "a".repeat(42) + "+"]) {
    assert.equal(hashOwnerBootstrapToken(invalid), null);
  }
  assert.equal(OWNER_BOOTSTRAP_HEADER, "x-orbit-owner-setup-token");
});

test("owner bootstrap claim sends only the token hash and succeeds once", async () => {
  const received: unknown[][] = [];
  const pool = {
    async query(sql: string, values: unknown[]) {
      received.push(values);
      assert.match(sql, /token_hash = \$1::bytea/u);
      assert.match(sql, /NOT EXISTS \(SELECT 1 FROM authn\."user"\)/u);
      return { rowCount: received.length === 1 ? 1 : 0, rows: [] };
    },
  };
  assert.equal(await claimOwnerBootstrap(pool as never, userId, token), true);
  assert.equal(await claimOwnerBootstrap(pool as never, userId, token), false);
  assert.equal(received.length, 2);
  assert.ok(Buffer.isBuffer(received[0][0]));
  assert.equal((received[0][0] as Buffer).length, 32);
  assert.notEqual((received[0][0] as Buffer).toString("utf8"), token);
  assert.equal(received[0][1], userId);
});

test("owner bootstrap claim rejects invalid tokens and non-UUID user IDs without querying", async () => {
  let queries = 0;
  const pool = {
    async query() {
      queries += 1;
      return { rowCount: 1, rows: [] };
    },
  };
  assert.equal(await claimOwnerBootstrap(pool as never, userId, "not-a-token"), false);
  assert.equal(await claimOwnerBootstrap(pool as never, "not-a-uuid", token), false);
  assert.equal(queries, 0);
});

test("owner bootstrap claim fails closed when the auth database is unavailable", async () => {
  const pool = {
    async query() {
      throw new Error("database unavailable");
    },
  };
  await assert.rejects(claimOwnerBootstrap(pool as never, userId, token), /database unavailable/u);
});
