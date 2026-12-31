import assert from "node:assert/strict";
import test from "node:test";
import { assertDeletionLedgerCheckpointProgress, assertDeletionLedgerJobMatchesIntent } from "./deletion-ledger-reconciliation.js";

const intent = {
  userId: "11111111-1111-4111-8111-111111111111",
  sequence: 7,
  digest: "a".repeat(64),
};

test("accepts a legacy account-deletion job with no ledger receipt yet", () => {
  assert.doesNotThrow(() => assertDeletionLedgerJobMatchesIntent({
    userId: intent.userId,
    ledgerSequence: null,
    ledgerDigest: null,
  }, intent));
});

test("accepts a job already bound to the exact owner, sequence and digest", () => {
  assert.doesNotThrow(() => assertDeletionLedgerJobMatchesIntent({
    userId: intent.userId,
    ledgerSequence: "7",
    ledgerDigest: intent.digest,
  }, intent));
});

test("rejects a sequence that points to another user's job", () => {
  assert.throws(() => assertDeletionLedgerJobMatchesIntent({
    userId: "22222222-2222-4222-8222-222222222222",
    ledgerSequence: "7",
    ledgerDigest: intent.digest,
  }, intent), /DELETION_LEDGER_JOB_OWNER_MISMATCH/u);
});

test("rejects a mismatched existing sequence", () => {
  assert.throws(() => assertDeletionLedgerJobMatchesIntent({
    userId: intent.userId,
    ledgerSequence: "8",
    ledgerDigest: intent.digest,
  }, intent), /DELETION_LEDGER_JOB_SEQUENCE_MISMATCH/u);
});

test("rejects a mismatched existing digest", () => {
  assert.throws(() => assertDeletionLedgerJobMatchesIntent({
    userId: intent.userId,
    ledgerSequence: "7",
    ledgerDigest: "b".repeat(64),
  }, intent), /DELETION_LEDGER_JOB_DIGEST_MISMATCH/u);
});

test("rejects a partial sequence/digest receipt", () => {
  assert.throws(() => assertDeletionLedgerJobMatchesIntent({
    userId: intent.userId,
    ledgerSequence: "7",
    ledgerDigest: null,
  }, intent), /DELETION_LEDGER_JOB_MAPPING_INCOMPLETE/u);
});


const genesisCheckpoint = { sequence: 0, digest: "0".repeat(64) };
const firstIntent = {
  userId: intent.userId,
  sequence: 1,
  digest: "a".repeat(64),
  previousDigest: "0".repeat(64),
};

test("checkpoint accepts only the next event with its matching previous digest", () => {
  assert.equal(
    assertDeletionLedgerCheckpointProgress(genesisCheckpoint, firstIntent),
    "advance",
  );
  assert.throws(
    () => assertDeletionLedgerCheckpointProgress(genesisCheckpoint, {
      ...firstIntent,
      sequence: 2,
    }),
    /DELETION_LEDGER_CHECKPOINT_GAP/u,
  );
  assert.throws(
    () => assertDeletionLedgerCheckpointProgress(genesisCheckpoint, {
      ...firstIntent,
      previousDigest: "b".repeat(64),
    }),
    /DELETION_LEDGER_CHECKPOINT_GAP/u,
  );
});

test("checkpoint treats a matching committed event as an idempotent retry", () => {
  assert.equal(
    assertDeletionLedgerCheckpointProgress(
      { sequence: 1, digest: firstIntent.digest },
      firstIntent,
    ),
    "already_committed",
  );
  assert.equal(
    assertDeletionLedgerCheckpointProgress(
      { sequence: 3, digest: "c".repeat(64) },
      firstIntent,
    ),
    "already_committed",
  );
});

test("checkpoint rejects a same-sequence digest conflict and malformed values", () => {
  assert.throws(
    () => assertDeletionLedgerCheckpointProgress(
      { sequence: 1, digest: "b".repeat(64) },
      firstIntent,
    ),
    /DELETION_LEDGER_CHECKPOINT_MISMATCH/u,
  );
  assert.throws(
    () => assertDeletionLedgerCheckpointProgress(
      { sequence: -1, digest: "0".repeat(64) },
      firstIntent,
    ),
    /DELETION_LEDGER_CHECKPOINT_INVALID/u,
  );
  assert.throws(
    () => assertDeletionLedgerCheckpointProgress(
      { sequence: 0, digest: "bad" },
      firstIntent,
    ),
    /DELETION_LEDGER_CHECKPOINT_INVALID/u,
  );
  assert.throws(
    () => assertDeletionLedgerCheckpointProgress(
      genesisCheckpoint,
      { ...firstIntent, digest: "bad" },
    ),
    /DELETION_LEDGER_CHECKPOINT_INVALID/u,
  );
});
