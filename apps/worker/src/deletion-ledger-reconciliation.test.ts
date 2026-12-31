import assert from "node:assert/strict";
import test from "node:test";
import { assertDeletionLedgerJobMatchesIntent, contiguousDeletionLedgerCheckpoint } from "./deletion-ledger-reconciliation.js";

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


test("ledger checkpoint does not skip a receipt awaiting Better Auth afterDelete", () => {
  assert.equal(contiguousDeletionLedgerCheckpoint([
    { sequence: "1", status: "pending_auth_delete" },
  ]), 0);
});

test("a pending auth-delete receipt blocks later receipts from advancing the cursor", () => {
  assert.equal(contiguousDeletionLedgerCheckpoint([
    { sequence: "1", status: "completed" },
    { sequence: "2", status: "pending_auth_delete" },
    { sequence: "3", status: "queued" },
  ]), 1);
});

test("ledger checkpoint advances over queued, failed, running and completed jobs", () => {
  assert.equal(contiguousDeletionLedgerCheckpoint([
    { sequence: "1", status: "queued" },
    { sequence: "2", status: "failed" },
    { sequence: "3", status: "running" },
    { sequence: "4", status: "completed" },
  ]), 4);
});

test("ledger checkpoint stops before a missing sequence and rejects invalid sequence values", () => {
  assert.equal(contiguousDeletionLedgerCheckpoint([
    { sequence: "1", status: "completed" },
    { sequence: "3", status: "queued" },
  ]), 1);
  for (const sequence of ["0", "-1", "1.5", "not-a-number", "9007199254740992"]) {
    assert.throws(
      () => contiguousDeletionLedgerCheckpoint([{ sequence, status: "completed" }]),
      /INVALID_DELETION_LEDGER_CHECKPOINT/u,
    );
  }
});
