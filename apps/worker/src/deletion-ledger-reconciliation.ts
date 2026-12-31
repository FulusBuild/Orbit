export type DeletionLedgerJobIdentity = {
  userId: string;
  ledgerSequence: string | null;
  ledgerDigest: string | null;
};

export type DeletionLedgerIntentIdentity = {
  userId: string;
  sequence: number;
  digest: string;
};

/**
 * Fail closed when a database receipt is already bound to a different ledger
 * event. A legacy online-only job may have neither ledger field yet.
 */
export function assertDeletionLedgerJobMatchesIntent(
  job: DeletionLedgerJobIdentity,
  intent: DeletionLedgerIntentIdentity,
): void {
  if (job.userId !== intent.userId) {
    throw new Error("DELETION_LEDGER_JOB_OWNER_MISMATCH");
  }
  if ((job.ledgerSequence === null) !== (job.ledgerDigest === null)) {
    throw new Error("DELETION_LEDGER_JOB_MAPPING_INCOMPLETE");
  }
  if (!Number.isSafeInteger(intent.sequence) || intent.sequence < 1 ||
      !/^[a-f0-9]{64}$/u.test(intent.digest)) {
    throw new Error("DELETION_LEDGER_INTENT_INVALID");
  }
  if (job.ledgerSequence === null) return;

  const sequence = Number(job.ledgerSequence);
  if (!Number.isSafeInteger(sequence) || sequence !== intent.sequence) {
    throw new Error("DELETION_LEDGER_JOB_SEQUENCE_MISMATCH");
  }
  if (job.ledgerDigest !== intent.digest) {
    throw new Error("DELETION_LEDGER_JOB_DIGEST_MISMATCH");
  }
}


export type DeletionLedgerCheckpointRow = {
  sequence: string;
  status: string;
};

/**
 * Return only the contiguous prefix whose jobs are already dispatchable or
 * complete. pending_auth_delete is not safe to checkpoint: the API may have
 * crashed after writing the ledger receipt but before its afterDelete hook
 * changed the job to queued. Reconciliation must revisit that event.
 */
export function contiguousDeletionLedgerCheckpoint(
  rows: readonly DeletionLedgerCheckpointRow[],
): number {
  let afterSequence = 0;
  for (const row of rows) {
    const sequence = Number(row.sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 1 ||
        sequence <= afterSequence) {
      throw new Error("INVALID_DELETION_LEDGER_CHECKPOINT");
    }
    if (row.status === "pending_auth_delete") break;
    if (sequence === afterSequence + 1) afterSequence = sequence;
    else if (sequence > afterSequence + 1) break;
  }
  return afterSequence;
}
