import { config as loadDotEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { getSmtpConfig, smtpEnvironmentSchema } from "./smtp-env.js";

const repoEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
loadDotEnv({ path: repoEnvPath, override: false });

const schema = z.object({
  APP_DATABASE_URL: z.string().url(),
  ORBIT_DEPLOYMENT_MODE: z.enum(["managed", "owner"]).default("managed"),
  ORBIT_STORAGE_DIR: z.string().min(1).optional(),
  ORBIT_STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  ORBIT_S3_BUCKET: z.string().min(3).optional(),
  ORBIT_S3_REGION: z.string().min(1).optional(),
  ORBIT_S3_ENDPOINT_URL: z.string().url().optional(),
  ORBIT_S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).optional().transform((value) => value === undefined ? undefined : value === "true"),
  ORBIT_S3_KMS_KEY_ID: z.string().min(1).optional(),
  ORBIT_DELETION_LEDGER_BUCKET: z.string().min(3).optional(),
  ORBIT_DELETION_LEDGER_REGION: z.string().min(1).optional(),
  ORBIT_DELETION_LEDGER_KMS_KEY_ID: z.string().min(1).optional(),
  ORBIT_DELETION_LEDGER_ENDPOINT_URL: z.string().url().optional(),
  ORBIT_DELETION_LEDGER_HMAC_KEY: z.string().min(1).optional(),
  AWS_ACCESS_KEY_ID: z.string().min(1).optional(),
  AWS_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  AWS_SESSION_TOKEN: z.string().min(1).optional(),
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: z.string().min(1).optional(),
  AWS_CONTAINER_AUTHORIZATION_TOKEN: z.string().min(1).optional(),
  AUTH_DATABASE_URL: z.string().url(),
  QUEUE_DATABASE_URL: z.string().url().optional(),
  AUTH_SECRET: z.string().min(32).refine((value) => !value.startsWith("replace-with-"), "Replace the example AUTH_SECRET before starting the API"),
  AUTH_BASE_URL: z.string().url(),
  WEB_ORIGIN: z.string().url(),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  IMPORT_MAX_FILE_BYTES: z.coerce.number().int().min(1024).max(20 * 1024 * 1024).default(10 * 1024 * 1024),
  AI_PROCESSING_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  AI_API_BASE_URL: z.string().url().optional(),
  AI_API_KEY: z.string().min(1).optional(),
  AI_MODEL: z.string().min(1).optional(),
  AI_PROVIDER_NAME: z.string().trim().min(2).max(80).optional(),
  AI_PROVIDER_PRIVACY_URL: z.string().url().optional(),
  AI_PROVIDER_DATA_TERMS_URL: z.string().url().optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(45_000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(8_000).default(2_000),
  AI_MAX_INPUT_CHARACTERS: z.coerce.number().int().min(1_000).max(100_000).default(50_000),
  AI_MAX_IMPORT_CHARACTERS: z.coerce.number().int().min(1_000).max(200_000).default(50_000),
  AI_MAX_DAILY_REQUESTS: z.coerce.number().int().min(1).max(10_000).default(50),
  AI_MAX_DAILY_INPUT_TOKENS: z.coerce.number().int().min(1_000).max(10_000_000).default(100_000),
  AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS: z.coerce.number().int().min(1).max(1_000_000_000).optional(),
  AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS: z.coerce.number().int().min(1).max(1_000_000_000).optional(),
  AI_GLOBAL_MAX_DAILY_COST_MICROUSD: z.coerce.number().int().min(1).max(1_000_000_000_000).optional(),
}).and(smtpEnvironmentSchema).superRefine((value, context) => {
  const hasStaticAwsCredentials = Boolean(value.AWS_ACCESS_KEY_ID && value.AWS_SECRET_ACCESS_KEY);
  if (Boolean(value.AWS_ACCESS_KEY_ID) !== Boolean(value.AWS_SECRET_ACCESS_KEY)) {
    context.addIssue({
      code: "custom",
      path: ["AWS_ACCESS_KEY_ID"],
      message: "AWS access key ID and secret must be configured together.",
    });
  }
  const s3OrLedgerEnabled = value.ORBIT_STORAGE_DRIVER === "s3" || Boolean(value.ORBIT_DELETION_LEDGER_BUCKET);
  if (value.ORBIT_STORAGE_DRIVER === "s3" && (!value.ORBIT_S3_BUCKET || !value.ORBIT_S3_REGION)) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_S3_BUCKET"],
      message: "S3 storage requires a bucket and region.",
    });
  }
  if (s3OrLedgerEnabled && !hasStaticAwsCredentials && !value.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) {
    context.addIssue({
      code: "custom",
      path: ["AWS_ACCESS_KEY_ID"],
      message: "Configure a workload identity credential endpoint or a complete AWS access-key pair for S3 services.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_STORAGE_DRIVER !== "s3") {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_STORAGE_DRIVER"],
      message: "Production must use private S3 object storage.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_STORAGE_DRIVER === "s3" && !value.ORBIT_S3_KMS_KEY_ID) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_S3_KMS_KEY_ID"],
      message: "Production S3 storage requires a customer-managed KMS key.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_S3_ENDPOINT_URL && new URL(value.ORBIT_S3_ENDPOINT_URL).protocol !== "https:") {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_S3_ENDPOINT_URL"],
      message: "Production S3 endpoint must use HTTPS.",
    });
  }

  const ledgerFieldsProvided = [
    value.ORBIT_DELETION_LEDGER_BUCKET,
    value.ORBIT_DELETION_LEDGER_REGION,
    value.ORBIT_DELETION_LEDGER_HMAC_KEY,
  ].filter(Boolean).length;
  if (ledgerFieldsProvided > 0 && (
    !value.ORBIT_DELETION_LEDGER_BUCKET ||
    !value.ORBIT_DELETION_LEDGER_REGION ||
    !value.ORBIT_DELETION_LEDGER_HMAC_KEY
  )) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_BUCKET"],
      message: "Configure the deletion-ledger bucket, region and integrity key together.",
    });
  }
  if (ledgerFieldsProvided === 0 && (
    value.ORBIT_DELETION_LEDGER_KMS_KEY_ID ||
    value.ORBIT_DELETION_LEDGER_ENDPOINT_URL
  )) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_BUCKET"],
      message: "Ledger KMS and endpoint settings require a configured ledger bucket.",
    });
  }
  if (value.ORBIT_S3_BUCKET && value.ORBIT_S3_BUCKET === value.ORBIT_DELETION_LEDGER_BUCKET) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_BUCKET"],
      message: "The deletion ledger must use a different bucket from user files.",
    });
  }
  if (value.ORBIT_DELETION_LEDGER_HMAC_KEY) {
    const encoded = value.ORBIT_DELETION_LEDGER_HMAC_KEY;
    const decoded = Buffer.from(encoded, "base64");
    if (
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) ||
      decoded.length < 32 ||
      decoded.toString("base64").replace(/=+$/u, "") !== encoded.replace(/=+$/u, "")
    ) {
      context.addIssue({
        code: "custom",
        path: ["ORBIT_DELETION_LEDGER_HMAC_KEY"],
        message: "The deletion-ledger integrity key must be canonical base64 for at least 32 random bytes.",
      });
    }
  }
  if (value.NODE_ENV === "production" && (
    !value.ORBIT_DELETION_LEDGER_BUCKET ||
    !value.ORBIT_DELETION_LEDGER_REGION ||
    !value.ORBIT_DELETION_LEDGER_KMS_KEY_ID ||
    !value.ORBIT_DELETION_LEDGER_HMAC_KEY
  )) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_BUCKET"],
      message: "Production requires a separate deletion-ledger bucket, region, customer-managed KMS key and integrity key.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_DELETION_LEDGER_ENDPOINT_URL && new URL(value.ORBIT_DELETION_LEDGER_ENDPOINT_URL).protocol !== "https:") {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_ENDPOINT_URL"],
      message: "Production deletion-ledger endpoint must use HTTPS.",
    });
  }

  const aiFields = [value.AI_API_BASE_URL, value.AI_API_KEY, value.AI_MODEL];
  const configured = aiFields.filter(Boolean).length;
  if (configured !== 0 && configured !== aiFields.length) {
    context.addIssue({
      code: "custom",
      path: ["AI_API_KEY"],
      message: "AI_API_BASE_URL, AI_API_KEY and AI_MODEL must be configured together.",
    });
  }
  if (configured === aiFields.length && (
    value.AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS === undefined ||
    value.AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS === undefined ||
    !value.AI_GLOBAL_MAX_DAILY_COST_MICROUSD
  )) {
    context.addIssue({
      code: "custom",
      path: ["AI_GLOBAL_MAX_DAILY_COST_MICROUSD"],
      message: "Input/output token pricing and a global daily spend ceiling are required before hosted AI can be enabled.",
    });
  }
  if (configured === aiFields.length && (!value.AI_PROVIDER_NAME || !value.AI_PROVIDER_PRIVACY_URL || !value.AI_PROVIDER_DATA_TERMS_URL)) {
    context.addIssue({
      code: "custom",
      path: ["AI_PROVIDER_NAME"],
      message: "Provider name, privacy policy and data terms are required before enabling hosted AI processing.",
    });
  }
  if (value.NODE_ENV === "production" && value.AI_API_BASE_URL && new URL(value.AI_API_BASE_URL).protocol !== "https:") {
    context.addIssue({
      code: "custom",
      path: ["AI_API_BASE_URL"],
      message: "Hosted AI requests must use HTTPS in production.",
    });
  }
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
  throw new Error(`Invalid ORBIT API environment. Check these settings: ${fields}`);
}

export const env = parsed.data;
export const smtpConfig = getSmtpConfig(env);
export const smtpConfigured = smtpConfig !== null;
export const aiConfigured = env.AI_PROCESSING_ENABLED && Boolean(env.AI_API_BASE_URL && env.AI_API_KEY && env.AI_MODEL);
export const aiDisclosure = {
  enabled: aiConfigured,
  providerName: env.AI_PROVIDER_NAME ?? null,
  privacyUrl: env.AI_PROVIDER_PRIVACY_URL ?? null,
  dataTermsUrl: env.AI_PROVIDER_DATA_TERMS_URL ?? null,
} as const;
