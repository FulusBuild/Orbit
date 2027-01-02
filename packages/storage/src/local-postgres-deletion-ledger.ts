import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { StorageError } from "./contract.js";
import type { DeletionIntent } from "./deletion-ledger.js";

const ZERO_DIGEST = "0".repeat(64);
const DEFAULT_NAMESPACE = "orbit-deletion-ledger-v1";

export type LocalPostgresDeletionLedgerOptions = {
  connectionString: string;
  integrityKey: Buffer | string;
  schema?: string;
  namespace?: string;
  maxConnections?: number;
  nowProvider?: () => Date;
};

type LedgerHeadRow = {
  schema_version: number;
  committed_sequence: string;
  last_digest: string;
};

type LedgerEventRow = {
  sequence: string;
  event_id: string;
  user_id: string;
  event_type: string;
  created_at: string;
  previous_digest: string;
  digest: string;
  signature: string;
};

type UnsignedIntent = Omit<DeletionIntent, "digest" | "signature">;

function assertUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new StorageError("invalid_key");
  }
}

function assertSchemaName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) throw new StorageError("io_error");
  return '"' + value + '"';
}

function decodeIntegrityKey(value: Buffer | string): Buffer {
  const key = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, "base64");
  if (key.length < 32) throw new StorageError("io_error");
  return key;
}

function deterministicEventId(userId: string, namespace: string): string {
  assertUuid(userId);
  const bytes = createHash("sha256")
    .update(namespace + ":account-deletion:" + userId, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalIntent(value: UnsignedIntent): string {
  return JSON.stringify({
    schemaVersion: value.schemaVersion,
    sequence: value.sequence,
    eventId: value.eventId,
    userId: value.userId,
    eventType: value.eventType,
    createdAt: value.createdAt,
    previousDigest: value.previousDigest,
  });
}

function makeIntent(unsigned: UnsignedIntent, key: Buffer): DeletionIntent {
  const digest = sha256(canonicalIntent(unsigned));
  const signature = createHmac("sha256", key).update(digest).digest("hex");
  return { ...unsigned, digest, signature };
}

function safeSequence(value: unknown): number {
  const sequence = typeof value === "string" ? Number(value) : value;
  if (!Number.isSafeInteger(sequence) || Number(sequence) < 0) throw new StorageError("io_error");
  return Number(sequence);
}

function verifyRow(row: LedgerEventRow, key: Buffer, namespace: string): DeletionIntent {
  const sequence = safeSequence(row.sequence);
  if (
    sequence < 1 ||
    row.event_type !== "account_deletion_intent" ||
    !/^[a-f0-9]{64}$/u.test(row.previous_digest) ||
    !/^[a-f0-9]{64}$/u.test(row.digest) ||
    !/^[a-f0-9]{64}$/u.test(row.signature) ||
    !Number.isFinite(Date.parse(row.created_at))
  ) throw new StorageError("io_error");

  assertUuid(row.event_id);
  assertUuid(row.user_id);
  const expectedEventId = deterministicEventId(row.user_id, namespace);
  if (row.event_id !== expectedEventId) throw new StorageError("io_error");

  const unsigned: UnsignedIntent = {
    schemaVersion: 1,
    sequence,
    eventId: row.event_id,
    userId: row.user_id,
    eventType: "account_deletion_intent",
    createdAt: row.created_at,
    previousDigest: row.previous_digest,
  };
  const digest = sha256(canonicalIntent(unsigned));
  const expected = createHmac("sha256", key).update(digest).digest();
  const received = Buffer.from(row.signature, "hex");
  if (
    digest !== row.digest ||
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) throw new StorageError("io_error");

  return { ...unsigned, digest, signature: row.signature };
}

function validateHead(row: LedgerHeadRow): { sequence: number; digest: string } {
  if (row.schema_version !== 1) throw new StorageError("io_error");
  const sequence = safeSequence(row.committed_sequence);
  if (!/^(?:[a-f0-9]{64})$/u.test(row.last_digest)) throw new StorageError("io_error");
  if ((sequence === 0) !== (row.last_digest === ZERO_DIGEST)) throw new StorageError("io_error");
  return { sequence, digest: row.last_digest };
}

async function assertSequenceCoverage(
  client: PoolClient,
  head: { sequence: number; digest: string },
  eventsTable: string,
): Promise<void> {
  const result = await client.query<{
    event_count: string;
    min_sequence: string;
    max_sequence: string;
  }>(
    `SELECT COUNT(*)::text AS event_count,
            COALESCE(MIN(sequence), 0)::text AS min_sequence,
            COALESCE(MAX(sequence), 0)::text AS max_sequence
     FROM ${eventsTable}`,
  );
  const row = result.rows[0];
  const count = safeSequence(row.event_count);
  const minimum = safeSequence(row.min_sequence);
  const maximum = safeSequence(row.max_sequence);
  if (
    count !== head.sequence ||
    minimum !== (head.sequence === 0 ? 0 : 1) ||
    maximum !== head.sequence
  ) throw new StorageError("io_error");
}

/**
 * Owner-local deletion ledger prototype.
 *
 * It uses a dedicated PostgreSQL database and one transaction per append.
 * Locking the singleton head row serializes concurrent API/worker writers;
 * the event insert and head advance commit or roll back together. The runtime
 * database role must be restricted by the separately applied owner-ledger SQL
 * migration. Never point this adapter at the primary ORBIT application DB.
 */
export class LocalPostgresDeletionLedger {
  private readonly pool: Pool;
  private readonly key: Buffer;
  private readonly namespace: string;
  private readonly headTable: string;
  private readonly eventsTable: string;
  private readonly nowProvider: () => Date;

  constructor(options: LocalPostgresDeletionLedgerOptions) {
    if (!options.connectionString || !options.connectionString.startsWith("postgres")) {
      throw new StorageError("io_error");
    }
    const schema = assertSchemaName(options.schema ?? "orbit_deletion_ledger");
    this.headTable = schema + '."ledger_head"';
    this.eventsTable = schema + '."ledger_events"';
    this.key = decodeIntegrityKey(options.integrityKey);
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.nowProvider = options.nowProvider ?? (() => new Date());
    this.pool = new Pool({
      connectionString: options.connectionString,
      max: options.maxConnections ?? 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: "orbit-owner-deletion-ledger",
    });
    // Pool idle-client failures must not become unhandled process errors.
    this.pool.on("error", () => {
      // Deliberately omit connection details and data from logs.
    });
  }

  async appendDeletionIntent(userId: string): Promise<DeletionIntent> {
    assertUuid(userId);
    const eventId = deterministicEventId(userId, this.namespace);
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch {
      throw new StorageError("io_error");
    }
    let transactionOpen = false;

    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const headResult = await client.query<LedgerHeadRow>(
        `SELECT schema_version, committed_sequence::text, last_digest
         FROM ${this.headTable}
         WHERE singleton = true
         FOR UPDATE`,
      );
      if (headResult.rowCount !== 1) throw new StorageError("io_error");
      const head = validateHead(headResult.rows[0]);
      await assertSequenceCoverage(client, head, this.eventsTable);

      const existingResult = await client.query<LedgerEventRow>(
        `SELECT sequence::text, event_id::text, user_id::text, event_type,
                created_at, previous_digest, digest, signature
         FROM ${this.eventsTable}
         WHERE user_id = $1::uuid`,
        [userId],
      );

      if (existingResult.rowCount === 1) {
        const existing = verifyRow(existingResult.rows[0], this.key, this.namespace);
        if (existing.eventId !== eventId || existing.sequence > head.sequence) {
          throw new StorageError("io_error");
        }
        await client.query("COMMIT");
        transactionOpen = false;
        return existing;
      }
      if (existingResult.rowCount !== 0) throw new StorageError("io_error");

      if (head.sequence >= Number.MAX_SAFE_INTEGER) throw new StorageError("io_error");
      const unsigned: UnsignedIntent = {
        schemaVersion: 1,
        sequence: head.sequence + 1,
        eventId,
        userId,
        eventType: "account_deletion_intent",
        createdAt: this.nowProvider().toISOString(),
        previousDigest: head.digest,
      };
      const event = makeIntent(unsigned, this.key);

      await client.query(
        `INSERT INTO ${this.eventsTable}
          (sequence, event_id, user_id, event_type, created_at,
           previous_digest, digest, signature)
         VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)`,
        [
          event.sequence,
          event.eventId,
          event.userId,
          event.eventType,
          event.createdAt,
          event.previousDigest,
          event.digest,
          event.signature,
        ],
      );
      const advanced = await client.query(
        `UPDATE ${this.headTable}
         SET committed_sequence = $1, last_digest = $2
         WHERE singleton = true AND committed_sequence = $3 AND last_digest = $4`,
        [event.sequence, event.digest, head.sequence, head.digest],
      );
      if (advanced.rowCount !== 1) throw new StorageError("io_error");

      await client.query("COMMIT");
      transactionOpen = false;
      return event;
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      if (error instanceof StorageError) throw error;
      throw new StorageError("io_error");
    } finally {
      client.release();
    }
  }

  /**
   * PostgreSQL commits the event and head in one transaction, so there is no
   * separately reserved pending append to settle. This method verifies that
   * the ledger database is reachable for API/worker compatibility.
   */
  async settlePendingAppend(): Promise<void> {
    try {
      const result = await this.pool.query<LedgerHeadRow>(
        `SELECT schema_version, committed_sequence::text, last_digest
         FROM ${this.headTable}
         WHERE singleton = true`,
      );
      if (result.rowCount !== 1) throw new StorageError("io_error");
      validateHead(result.rows[0]);
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("io_error");
    }
  }

  /**
   * With the default arguments this verifies the complete ledger from genesis.
   * Incremental callers may supply a durable sequence/digest checkpoint; the
   * primary-key and unique-owner constraints prevent duplicate sequence/owner
   * rows, while every returned event is re-verified cryptographically.
   */
  async listDeletionIntents(
    afterSequence = 0,
    previousDigest = ZERO_DIGEST,
  ): Promise<DeletionIntent[]> {
    if (
      !Number.isSafeInteger(afterSequence) ||
      afterSequence < 0 ||
      !/^[a-f0-9]{64}$/u.test(previousDigest) ||
      (afterSequence === 0 && previousDigest !== ZERO_DIGEST)
    ) throw new StorageError("io_error");

    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch {
      throw new StorageError("io_error");
    }
    let transactionOpen = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      transactionOpen = true;
      const headResult = await client.query<LedgerHeadRow>(
        `SELECT schema_version, committed_sequence::text, last_digest
         FROM ${this.headTable}
         WHERE singleton = true`,
      );
      if (headResult.rowCount !== 1) throw new StorageError("io_error");
      const head = validateHead(headResult.rows[0]);
      await assertSequenceCoverage(client, head, this.eventsTable);
      if (afterSequence > head.sequence) throw new StorageError("io_error");

      const expectedRemaining = head.sequence - afterSequence;
      if (expectedRemaining === 0) {
        if (previousDigest !== head.digest) throw new StorageError("io_error");
        await client.query("COMMIT");
        transactionOpen = false;
        return [];
      }

      const eventsResult = await client.query<LedgerEventRow>(
        `SELECT event.sequence::text, event.event_id::text, event.user_id::text, event.event_type,
                event.created_at, event.previous_digest, event.digest, event.signature
         FROM ${this.eventsTable} AS event
         WHERE event.sequence > $1 AND event.sequence <= $2
         ORDER BY event.sequence ASC`,
        [afterSequence, head.sequence],
      );
      if (eventsResult.rows.length !== expectedRemaining) throw new StorageError("io_error");

      const events: DeletionIntent[] = [];
      const seenUsers = new Set<string>();
      const seenEventIds = new Set<string>();
      let digest = previousDigest;
      let expectedSequence = afterSequence + 1;

      for (const row of eventsResult.rows) {
        const event = verifyRow(row, this.key, this.namespace);
        if (event.sequence !== expectedSequence) throw new StorageError("io_error");
        if (event.previousDigest !== digest) throw new StorageError("io_error");
        if (seenUsers.has(event.userId)) throw new StorageError("io_error");
        if (seenEventIds.has(event.eventId)) throw new StorageError("io_error");
        seenUsers.add(event.userId);
        seenEventIds.add(event.eventId);
        events.push(event);
        digest = event.digest;
        expectedSequence += 1;
      }
      if (digest !== head.digest) throw new StorageError("io_error");

      await client.query("COMMIT");
      transactionOpen = false;
      return events;
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
      if (error instanceof StorageError) throw error;
      throw new StorageError("io_error");
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
