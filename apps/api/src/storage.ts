import { createPrivateFileStorage } from "@orbit/storage";
import { env } from "./env.js";

export const storage = env.ORBIT_STORAGE_DRIVER === "s3"
  ? createPrivateFileStorage({
      driver: "s3",
      bucket: env.ORBIT_S3_BUCKET!,
      region: env.ORBIT_S3_REGION!,
      endpoint: env.ORBIT_S3_ENDPOINT_URL,
      forcePathStyle: env.ORBIT_S3_FORCE_PATH_STYLE,
      kmsKeyId: env.ORBIT_S3_KMS_KEY_ID,
    })
  : createPrivateFileStorage({
      driver: "local",
      rootDirectory: env.ORBIT_STORAGE_DIR,
    });
