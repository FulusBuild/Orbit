import { S3DeletionLedger } from "@orbit/storage";
import { env } from "./env.js";

export const deletionLedger = env.ORBIT_DELETION_LEDGER_BUCKET
  ? new S3DeletionLedger({
      bucket: env.ORBIT_DELETION_LEDGER_BUCKET,
      region: env.ORBIT_DELETION_LEDGER_REGION!,
      endpoint: env.ORBIT_DELETION_LEDGER_ENDPOINT_URL,
      kmsKeyId: env.ORBIT_DELETION_LEDGER_KMS_KEY_ID,
      integrityKey: env.ORBIT_DELETION_LEDGER_HMAC_KEY!,
    })
  : null;
