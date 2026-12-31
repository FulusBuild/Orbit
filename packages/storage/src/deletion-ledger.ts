import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { StorageError } from "./contract.js";
import { S3RestClient, type S3FileStorageOptions } from "./s3.js";

export type DeletionIntent = {
  schemaVersion: 1;
  sequence: number;
  eventId: string;
  userId: string;
  eventType: "account_deletion_intent";
  createdAt: string;
  previousDigest: string;
  digest: string;
  signature: string;
};

type UnsignedIntent = Omit<DeletionIntent, "digest" | "signature">;

type LedgerHead = {
  schemaVersion: 1;
  committedSequence: number;
  lastDigest: string;
  pending?: DeletionIntent;
};

type UserIndex = {
  schemaVersion: 1;
  userId: string;
  eventId: string;
  sequence: number;
  digest: string;
};

type StoredJson<T> = {
  value: T;
  etag: string;
};

export type S3DeletionLedgerOptions = S3FileStorageOptions & {
  integrityKey: Buffer | string;
  namespace?: string;
};

function assertUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new StorageError("invalid_key");
  }
}

function deterministicEventId(userId: string, namespace: string): string {
  assertUuid(userId);
  const bytes = createHash("sha256").update(namespace + ":account-deletion:" + userId).digest().subarray(0, 16);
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

function decodeIntegrityKey(value: Buffer | string): Buffer {
  const key = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, "base64");
  if (key.length < 32) throw new StorageError("io_error");
  return key;
}

function makeIntent(unsigned: UnsignedIntent, key: Buffer): DeletionIntent {
  const digest = sha256(canonicalIntent(unsigned));
  const signature = createHmac("sha256", key).update(digest).digest("hex");
  return { ...unsigned, digest, signature };
}

function verifyIntent(value: unknown, key: Buffer, namespace: string): DeletionIntent {
  if (!value || typeof value !== "object") throw new StorageError("io_error");
  const candidate = value as Record<string, unknown>;
  if (
    candidate.schemaVersion !== 1 ||
    !Number.isSafeInteger(candidate.sequence) || Number(candidate.sequence) < 1 ||
    typeof candidate.eventId !== "string" ||
    typeof candidate.userId !== "string" ||
    candidate.eventType !== "account_deletion_intent" ||
    typeof candidate.createdAt !== "string" ||
    typeof candidate.previousDigest !== "string" ||
    typeof candidate.digest !== "string" ||
    typeof candidate.signature !== "string"
  ) {
    throw new StorageError("io_error");
  }
  assertUuid(candidate.eventId);
  assertUuid(candidate.userId);
  if (candidate.eventId !== deterministicEventId(candidate.userId, namespace)) {
    throw new StorageError("io_error");
  }
  const unsigned: UnsignedIntent = {
    schemaVersion: 1,
    sequence: Number(candidate.sequence),
    eventId: candidate.eventId,
    userId: candidate.userId,
    eventType: "account_deletion_intent",
    createdAt: candidate.createdAt,
    previousDigest: candidate.previousDigest,
  };
  const digest = sha256(canonicalIntent(unsigned));
  if (!/^[a-f0-9]{64}$/u.test(candidate.signature)) {
    throw new StorageError("io_error");
  }
  const expected = createHmac("sha256", key).update(digest).digest();
  const received = Buffer.from(candidate.signature, "hex");
  if (
    digest !== candidate.digest ||
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    throw new StorageError("io_error");
  }
  return candidate as unknown as DeletionIntent;
}

function parseJson<T>(bytes: Buffer): T {
  try {
    return JSON.parse(bytes.toString("utf8")) as T;
  } catch {
    throw new StorageError("io_error");
  }
}

function assertHead(value: unknown): LedgerHead {
  if (!value || typeof value !== "object") throw new StorageError("io_error");
  const head = value as Record<string, unknown>;
  if (
    head.schemaVersion !== 1 ||
    !Number.isSafeInteger(head.committedSequence) ||
    Number(head.committedSequence) < 0 ||
    typeof head.lastDigest !== "string" ||
    !/^(?:[a-f0-9]{64}|0{64})$/.test(head.lastDigest)
  ) {
    throw new StorageError("io_error");
  }
  return value as LedgerHead;
}

function jsonBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function eventKey(sequence: number): string {
  return "events/" + String(sequence).padStart(16, "0") + ".json";
}

function userIndexKey(userId: string): string {
  return "by-user/" + userId + ".json";
}

export class S3DeletionLedger {
  private readonly client: S3RestClient;
  private readonly integrityKey: Buffer;
  private readonly kmsKeyId?: string;
  private readonly namespace: string;
  private readonly prefix: string;

  constructor(options: S3DeletionLedgerOptions) {
    this.client = new S3RestClient(options);
    this.integrityKey = decodeIntegrityKey(options.integrityKey);
    this.kmsKeyId = options.kmsKeyId;
    this.namespace = options.namespace ?? "orbit-deletion-ledger-v1";
    this.prefix = "ledger/";
  }

  private key(path: string): string {
    return this.prefix + path;
  }

  private async readJson<T>(key: string): Promise<StoredJson<T> | null> {
    const response = await this.client.send("GET", this.key(key));
    if (response.status === 404) return null;
    if (!response.ok) throw new StorageError("io_error");
    const etag = response.headers.get("etag");
    if (!etag) throw new StorageError("io_error");
    return { value: parseJson<T>(Buffer.from(await response.arrayBuffer())), etag };
  }

  private async putJson(
    key: string,
    value: unknown,
    condition: { ifMatch?: string; ifNoneMatch?: "*" } = {},
  ): Promise<string | null> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.kmsKeyId) {
      headers["x-amz-server-side-encryption"] = "aws:kms";
      headers["x-amz-server-side-encryption-aws-kms-key-id"] = this.kmsKeyId;
    }
    if (condition.ifMatch) headers["if-match"] = condition.ifMatch;
    if (condition.ifNoneMatch) headers["if-none-match"] = condition.ifNoneMatch;
    const response = await this.client.send("PUT", this.key(key), [], jsonBytes(value), headers);
    if (response.status === 412 || response.status === 409) return null;
    if (!response.ok) throw new StorageError("io_error");
    const etag = response.headers.get("etag");
    if (!etag) throw new StorageError("io_error");
    return etag;
  }

  private async ensureHead(): Promise<StoredJson<LedgerHead>> {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const current = await this.readJson<LedgerHead>("head.json");
      if (current) return { ...current, value: assertHead(current.value) };
      const initial: LedgerHead = {
        schemaVersion: 1,
        committedSequence: 0,
        lastDigest: "0".repeat(64),
      };
      const etag = await this.putJson("head.json", initial, { ifNoneMatch: "*" });
      if (etag) return { value: initial, etag };
    }
    throw new StorageError("io_error");
  }

  private async ensureImmutableObject(key: string, value: unknown): Promise<void> {
    // Conditional creates may return 409 while another request is still
    // publishing the same immutable value. A following GET can briefly miss
    // that winner on S3-compatible stores. Retry the read/create pair rather
    // than treating that short visibility window as a permanent ledger fault.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const etag = await this.putJson(key, value, { ifNoneMatch: "*" });
      if (etag) return;

      const existing = await this.readJson<unknown>(key);
      if (existing) {
        if (!jsonBytes(existing.value).equals(jsonBytes(value))) {
          throw new StorageError("io_error");
        }
        return;
      }

      if (attempt < 7) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
    throw new StorageError("io_error");
  }

  private async commitPending(head: StoredJson<LedgerHead>): Promise<boolean> {
    const pending = head.value.pending;
    if (!pending) return true;
    const verified = verifyIntent(pending, this.integrityKey, this.namespace);
    if (
      verified.sequence !== head.value.committedSequence + 1 ||
      verified.previousDigest !== head.value.lastDigest
    ) {
      throw new StorageError("io_error");
    }
    const expectedEventKey = eventKey(verified.sequence);

    await this.ensureImmutableObject(expectedEventKey, verified);
    const index: UserIndex = {
      schemaVersion: 1,
      userId: verified.userId,
      eventId: verified.eventId,
      sequence: verified.sequence,
      digest: verified.digest,
    };
    await this.ensureImmutableObject(userIndexKey(verified.userId), index);

    const committed: LedgerHead = {
      schemaVersion: 1,
      committedSequence: verified.sequence,
      lastDigest: verified.digest,
    };
    const etag = await this.putJson("head.json", committed, { ifMatch: head.etag });
    return etag !== null;
  }

  async appendDeletionIntent(userId: string): Promise<DeletionIntent> {
    assertUuid(userId);
    const eventId = deterministicEventId(userId, this.namespace);

    for (let attempt = 0; attempt < 64; attempt += 1) {
      const index = await this.readJson<UserIndex>(userIndexKey(userId));
      if (index) {
        const value = index.value;
        if (
          value.schemaVersion !== 1 ||
          value.userId !== userId ||
          value.eventId !== eventId ||
          !Number.isSafeInteger(value.sequence) ||
          value.sequence < 1
        ) throw new StorageError("io_error");
        const stored = await this.readJson<DeletionIntent>(eventKey(value.sequence));
        if (!stored) throw new StorageError("io_error");
        const event = verifyIntent(stored.value, this.integrityKey, this.namespace);
        if (event.userId !== userId || event.eventId !== eventId || event.digest !== value.digest) {
          throw new StorageError("io_error");
        }
        const committedHead = await this.ensureHead();
        if (committedHead.value.pending) {
          await this.commitPending(committedHead);
          continue;
        }
        if (
          committedHead.value.committedSequence < event.sequence ||
          (committedHead.value.committedSequence === event.sequence &&
            committedHead.value.lastDigest !== event.digest)
        ) {
          throw new StorageError("io_error");
        }
        return event;
      }

      const head = await this.ensureHead();
      if (head.value.pending) {
        await this.commitPending(head);
        continue;
      }

      const unsigned: UnsignedIntent = {
        schemaVersion: 1,
        sequence: head.value.committedSequence + 1,
        eventId,
        userId,
        eventType: "account_deletion_intent",
        createdAt: new Date().toISOString(),
        previousDigest: head.value.lastDigest,
      };
      const event = makeIntent(unsigned, this.integrityKey);
      const reserved: LedgerHead = {
        schemaVersion: 1,
        committedSequence: head.value.committedSequence,
        lastDigest: head.value.lastDigest,
        pending: event,
      };
      const reservedEtag = await this.putJson(
        "head.json",
        reserved,
        { ifMatch: head.etag },
      );
      if (!reservedEtag) continue;

      const reservedHead: StoredJson<LedgerHead> = { value: reserved, etag: reservedEtag };
      if (!await this.commitPending(reservedHead)) continue;
      return event;
    }
    throw new StorageError("io_error");
  }

  /**
   * Completes an interrupted append reservation. The worker may call this
   * before reconciliation; read-only restore clients must not call it.
   */
  async settlePendingAppend(): Promise<void> {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const head = await this.ensureHead();
      if (!head.value.pending) return;
      if (await this.commitPending(head)) return;
    }
    throw new StorageError("io_error");
  }

  /**
   * Lists and verifies the suffix after a worker-owned, transactionally
   * committed checkpoint. With the default zero checkpoint this verifies the
   * complete ledger from genesis; restore readers must always use that mode.
   */
  async listDeletionIntents(
    afterSequence = 0,
    previousDigest = "0".repeat(64),
  ): Promise<DeletionIntent[]> {
    const head = await this.readJson<LedgerHead>("head.json");
    if (!head) throw new StorageError("io_error");
    const validated = assertHead(head.value);
    if (validated.pending) throw new StorageError("io_error");
    if (
      !Number.isSafeInteger(afterSequence) ||
      afterSequence < 0 ||
      afterSequence > validated.committedSequence ||
      !/^[a-f0-9]{64}$/u.test(previousDigest) ||
      (afterSequence === 0 && previousDigest !== "0".repeat(64))
    ) {
      throw new StorageError("io_error");
    }

    const events: DeletionIntent[] = [];
    const seenUserIds = new Set<string>();
    const seenEventIds = new Set<string>();
    let verifiedDigest = previousDigest;
    for (
      let sequence = afterSequence + 1;
      sequence <= validated.committedSequence;
      sequence += 1
    ) {
      const stored = await this.readJson<DeletionIntent>(eventKey(sequence));
      if (!stored) throw new StorageError("io_error");
      const event = verifyIntent(stored.value, this.integrityKey, this.namespace);
      if (
        event.sequence !== sequence ||
        event.previousDigest !== verifiedDigest ||
        seenUserIds.has(event.userId) ||
        seenEventIds.has(event.eventId)
      ) {
        throw new StorageError("io_error");
      }

      // Verify the immutable owner index as well. This catches a duplicate
      // owner even when its first event predates the online checkpoint.
      const index = await this.readJson<UserIndex>(userIndexKey(event.userId));
      if (
        !index ||
        index.value.schemaVersion !== 1 ||
        index.value.userId !== event.userId ||
        index.value.eventId !== event.eventId ||
        index.value.sequence !== event.sequence ||
        index.value.digest !== event.digest
      ) {
        throw new StorageError("io_error");
      }

      seenUserIds.add(event.userId);
      seenEventIds.add(event.eventId);
      verifiedDigest = event.digest;
      events.push(event);
    }
    if (verifiedDigest !== validated.lastDigest) throw new StorageError("io_error");
    return events;
  }
}