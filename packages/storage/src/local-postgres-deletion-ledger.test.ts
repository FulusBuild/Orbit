import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";
import { LocalPostgresDeletionLedger } from "./local-postgres-deletion-ledger.js";

const connectionString = process.env.ORBIT_TEST_LEDGER_DATABASE_URL ?? "";
const runtimeConnectionString = process.env.ORBIT_TEST_LEDGER_RUNTIME_URL ?? "";
const readerConnectionString = process.env.ORBIT_TEST_LEDGER_READER_URL ?? "";
const userA = "10000000-0000-4000-8000-000000000001";
const userB = "10000000-0000-4000-8000-000000000002";
const integrityKey = Buffer.from(
  "test-only-owner-local-deletion-ledger-key-at-least-32-bytes",
  "utf8",
);

test("owner-local PostgreSQL ledger serializes, verifies, survives restart and rolls back interrupted appends", {
  skip: !connectionString || !runtimeConnectionString || !readerConnectionString,
}, async () => {
  const admin = new Pool({ connectionString });
  const restricted = new Pool({ connectionString: runtimeConnectionString });
  const reader = new Pool({ connectionString: readerConnectionString });
  const schema = "orbit_deletion_ledger";
  const quotedSchema = '"' + schema + '"';
  let closeLedger: (() => Promise<void>) | undefined;

  try {
    await assert.rejects(
      restricted.query(`UPDATE ${quotedSchema}.ledger_events SET signature = signature WHERE sequence = 1`),
      /permission denied/u,
    );
    await assert.rejects(
      restricted.query(`DELETE FROM ${quotedSchema}.ledger_events WHERE sequence = 1`),
      /permission denied/u,
    );
    await assert.rejects(
      restricted.query(`UPDATE ${quotedSchema}.ledger_head SET schema_version = 1 WHERE singleton = true`),
      /permission denied/u,
    );
    await assert.rejects(
      reader.query(`INSERT INTO ${quotedSchema}.ledger_events (sequence, event_id, user_id, event_type, created_at, previous_digest, digest, signature) VALUES (999, gen_random_uuid(), gen_random_uuid(), 'account_deletion_intent', '2027-01-02T12:00:00.000Z', repeat('0', 64), repeat('a', 64), repeat('b', 64))`),
      /permission denied/u,
    );
    await assert.rejects(
      reader.query(`UPDATE ${quotedSchema}.ledger_head SET committed_sequence = 1 WHERE singleton = true`),
      /permission denied/u,
    );

    const options = {
      connectionString: runtimeConnectionString,
      integrityKey,
      schema,
      nowProvider: () => new Date("2027-01-02T12:00:00.000Z"),
    };
    let ledger = new LocalPostgresDeletionLedger(options);
    closeLedger = () => ledger.close();

    const first = await ledger.appendDeletionIntent(userA);
    const retry = await ledger.appendDeletionIntent(userA);
    assert.equal(retry.eventId, first.eventId);
    assert.equal(retry.sequence, first.sequence);
    assert.equal(retry.digest, first.digest);

    const second = await ledger.appendDeletionIntent(userB);
    assert.equal(second.sequence, 2);
    assert.equal(second.previousDigest, first.digest);

    const concurrentUser = randomUUID();
    const concurrent = await Promise.all([
      ledger.appendDeletionIntent(concurrentUser),
      ledger.appendDeletionIntent(concurrentUser),
      ...Array.from({ length: 10 }, () => ledger.appendDeletionIntent(randomUUID())),
    ]);
    assert.equal(concurrent[0].eventId, concurrent[1].eventId);
    assert.equal(concurrent[0].sequence, concurrent[1].sequence);

    const rawEvents = await admin.query<{
      sequence: string;
      event_id: string;
      user_id: string;
      previous_digest: string;
      digest: string;
    }>(
      `SELECT sequence::text, event_id::text, user_id::text, previous_digest, digest
       FROM ${quotedSchema}.ledger_events AS event ORDER BY event.sequence`,
    );
    assert.equal(rawEvents.rows.length, 13, JSON.stringify(rawEvents.rows));
    assert.equal(new Set(rawEvents.rows.map((event) => event.user_id)).size, 13, JSON.stringify(rawEvents.rows));
    assert.equal(new Set(rawEvents.rows.map((event) => event.event_id)).size, 13, JSON.stringify(rawEvents.rows));
    for (let index = 1; index < rawEvents.rows.length; index += 1) {
      assert.equal(Number(rawEvents.rows[index].sequence), index + 1, JSON.stringify(rawEvents.rows));
      assert.equal(rawEvents.rows[index].previous_digest, rawEvents.rows[index - 1].digest, JSON.stringify(rawEvents.rows));
    }

    let events = await ledger.listDeletionIntents();
    assert.equal(events.length, 13);
    assert.deepEqual(events.map((event) => event.sequence), Array.from({ length: 13 }, (_, index) => index + 1));
    for (let index = 1; index < events.length; index += 1) {
      assert.equal(events[index].previousDigest, events[index - 1].digest);
    }

    const suffix = await ledger.listDeletionIntents(second.sequence, second.digest);
    assert.deepEqual(suffix.map((event) => event.eventId), events.slice(2).map((event) => event.eventId));
    await assert.rejects(ledger.listDeletionIntents(2, "f".repeat(64)));

    const readOnlyLedger = new LocalPostgresDeletionLedger({
      connectionString: readerConnectionString,
      integrityKey,
      schema,
      nowProvider: options.nowProvider,
    });
    const readOnlyEvents = await readOnlyLedger.listDeletionIntents();
    assert.equal(readOnlyEvents.length, events.length);
    await readOnlyLedger.settlePendingAppend();
    await readOnlyLedger.close();

    await assert.rejects(
      restricted.query(
        `UPDATE ${quotedSchema}.ledger_head SET committed_sequence = 0, last_digest = repeat('0', 64) WHERE singleton = true`,
      ),
    );

    // Model a process interruption after the event INSERT but before the
    // head advances. The enclosing PostgreSQL transaction must roll back both.
    const triggerFunction = `${quotedSchema}.reject_head_update`;
    await admin.query(`
      CREATE FUNCTION ${triggerFunction}() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'simulated interruption before ledger head commit';
      END;
      $$;
      CREATE TRIGGER reject_ledger_head_update
      BEFORE UPDATE ON ${quotedSchema}.ledger_head
      FOR EACH ROW EXECUTE FUNCTION ${triggerFunction}();
    `);
    const interruptedUser = randomUUID();
    await assert.rejects(ledger.appendDeletionIntent(interruptedUser));
    const afterRollback = await ledger.listDeletionIntents();
    assert.equal(afterRollback.length, events.length);
    await admin.query(`
      DROP TRIGGER reject_ledger_head_update ON ${quotedSchema}.ledger_head;
      DROP FUNCTION ${triggerFunction}();
    `);
    const recovered = await ledger.appendDeletionIntent(interruptedUser);
    assert.equal(recovered.sequence, 14);

    await ledger.close();
    ledger = new LocalPostgresDeletionLedger(options);
    closeLedger = () => ledger.close();
    const afterRestart = await ledger.listDeletionIntents();
    assert.equal(afterRestart.length, 14);
    const restartRetry = await ledger.appendDeletionIntent(userA);
    assert.equal(restartRetry.digest, first.digest);
    const wrongKeyLedger = new LocalPostgresDeletionLedger({
      ...options,
      integrityKey: Buffer.from("wrong-owner-local-ledger-integrity-key-with-32-bytes", "utf8"),
    });
    try {
      await assert.rejects(wrongKeyLedger.listDeletionIntents());
    } finally {
      await wrongKeyLedger.close();
    }

    // An administrator-level modification must be detected by signature and
    // chain verification. Runtime credentials receive no UPDATE/DELETE grant.
    await admin.query(
      `UPDATE ${quotedSchema}.ledger_events SET user_id = $1::uuid WHERE sequence = 1`,
      ["10000000-0000-4000-8000-000000000099"],
    );
    await assert.rejects(ledger.listDeletionIntents());
    await admin.query(
      `UPDATE ${quotedSchema}.ledger_events SET user_id = $1::uuid WHERE sequence = 1`,
      [userA],
    );
    assert.equal((await ledger.listDeletionIntents()).length, 14);

    // Even a suffix read must reject gaps before the worker's checkpoint.
    await admin.query(`DELETE FROM ${quotedSchema}.ledger_events WHERE sequence = 1`);
    await assert.rejects(ledger.listDeletionIntents(second.sequence, second.digest));
  } finally {
    await closeLedger?.().catch(() => undefined);
    await reader.end();
    await restricted.end();
    await admin.end();
  }
});
