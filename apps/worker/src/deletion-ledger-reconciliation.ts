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
