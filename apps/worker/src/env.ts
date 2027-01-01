import { config as loadDotEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
loadDotEnv({ path: root, override: false });

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  WORKER_DATABASE_URL: z.string().url(),
  QUEUE_DATABASE_URL: z.string().url(),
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
  IMPORT_PARSER_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  PARSER_SANDBOX_URL: z.string().url().optional(),
  PARSER_SANDBOX_AUTH_TOKEN: z.string().min(32).optional(),
  PARSER_SANDBOX_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(45_000),
  AI_MAX_IMPORT_CHARACTERS: z.coerce.number().int().min(1_000).max(50_000).default(50_000),
  AI_PROCESSING_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  AI_API_BASE_URL: z.string().url().optional(),
  AI_API_KEY: z.string().min(1).optional(),
  AI_MODEL: z.string().min(1).optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(45_000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(8_000).default(2_000),
  AI_MAX_INPUT_CHARACTERS: z.coerce.number().int().min(1_000).max(100_000).default(50_000),
  AI_MAX_DAILY_REQUESTS: z.coerce.number().int().min(1).max(10_000).default(50),
  AI_MAX_DAILY_INPUT_TOKENS: z.coerce.number().int().min(1_000).max(10_000_000).default(100_000),
  AI_GLOBAL_MAX_DAILY_REQUESTS: z.coerce.number().int().min(1).max(1_000_000).default(1_000),
  AI_GLOBAL_MAX_DAILY_INPUT_TOKENS: z.coerce.number().int().min(10_000).max(100_000_000).default(1_000_000),
  AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  AI_GLOBAL_MAX_DAILY_COST_MICROUSD: z.coerce.number().int().min(1).max(1_000_000_000_000).optional(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
}).superRefine((value, context) => {
  if (value.NODE_ENV === "production" && (
    !value.ORBIT_DELETION_LEDGER_BUCKET ||
    !value.ORBIT_DELETION_LEDGER_REGION ||
    !value.ORBIT_DELETION_LEDGER_KMS_KEY_ID ||
    !value.ORBIT_DELETION_LEDGER_HMAC_KEY
  )) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_BUCKET"],
      message: "Production requires a separately provisioned deletion-ledger bucket, region, KMS key and integrity key.",
    });
  }
  if (value.ORBIT_STORAGE_DRIVER === "s3" && value.ORBIT_S3_BUCKET && value.ORBIT_S3_BUCKET === value.ORBIT_DELETION_LEDGER_BUCKET) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_BUCKET"],
      message: "The deletion ledger must use a separate bucket from user source/export files.",
    });
  }
  if (value.ORBIT_DELETION_LEDGER_HMAC_KEY && Buffer.from(value.ORBIT_DELETION_LEDGER_HMAC_KEY, "base64").length < 32) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_HMAC_KEY"],
      message: "The deletion-ledger integrity key must be base64 for at least 32 random bytes.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_DELETION_LEDGER_ENDPOINT_URL && new URL(value.ORBIT_DELETION_LEDGER_ENDPOINT_URL).protocol !== "https:") {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_DELETION_LEDGER_ENDPOINT_URL"],
      message: "The production deletion-ledger endpoint must use HTTPS.",
    });
  }
  const hasStaticAwsCredentials = Boolean(value.AWS_ACCESS_KEY_ID && value.AWS_SECRET_ACCESS_KEY);
  if (Boolean(value.AWS_ACCESS_KEY_ID) !== Boolean(value.AWS_SECRET_ACCESS_KEY)) {
    context.addIssue({
      code: "custom",
      path: ["AWS_ACCESS_KEY_ID"],
      message: "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be configured together.",
    });
  }
  if (value.ORBIT_STORAGE_DRIVER === "s3" && (!value.ORBIT_S3_BUCKET || !value.ORBIT_S3_REGION)) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_S3_BUCKET"],
      message: "ORBIT_S3_BUCKET and ORBIT_S3_REGION are required when S3 storage is selected.",
    });
  }
  if (value.ORBIT_STORAGE_DRIVER === "s3" && !hasStaticAwsCredentials && !value.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) {
    context.addIssue({
      code: "custom",
      path: ["AWS_ACCESS_KEY_ID"],
      message: "Provide an AWS IAM task-role credential endpoint or a complete AWS access-key pair for S3 storage.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_STORAGE_DRIVER !== "s3") {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_STORAGE_DRIVER"],
      message: "Production must use private S3 object storage; local filesystem storage is development/test only.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_STORAGE_DRIVER === "s3" && !value.ORBIT_S3_KMS_KEY_ID) {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_S3_KMS_KEY_ID"],
      message: "Production S3 storage requires an explicit customer-managed KMS key.",
    });
  }
  if (value.NODE_ENV === "production" && value.ORBIT_S3_ENDPOINT_URL && new URL(value.ORBIT_S3_ENDPOINT_URL).protocol !== "https:") {
    context.addIssue({
      code: "custom",
      path: ["ORBIT_S3_ENDPOINT_URL"],
      message: "The production S3 endpoint must use HTTPS.",
    });
  }
  const parserUrl = value.PARSER_SANDBOX_URL;
  const parserToken = value.PARSER_SANDBOX_AUTH_TOKEN;
  if (Boolean(parserUrl) !== Boolean(parserToken)) {
    context.addIssue({ code: "custom", path: ["PARSER_SANDBOX_AUTH_TOKEN"], message: "PARSER_SANDBOX_URL and PARSER_SANDBOX_AUTH_TOKEN must be configured together." });
  }
  if (value.NODE_ENV === "production" && (!parserUrl || !parserToken)) {
    context.addIssue({ code: "custom", path: ["PARSER_SANDBOX_URL"], message: "A private parser sandbox URL and token are required in production." });
  }
  if (parserUrl && !["http:", "https:"].includes(new URL(parserUrl).protocol)) {
    context.addIssue({ code: "custom", path: ["PARSER_SANDBOX_URL"], message: "Parser sandbox URL must use HTTP or HTTPS." });
  }
  if (value.NODE_ENV === "production" && parserUrl && new URL(parserUrl).protocol !== "https:") {
    context.addIssue({ code: "custom", path: ["PARSER_SANDBOX_URL"], message: "Parser sandbox URL must use HTTPS in production." });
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
    value.AI_GLOBAL_MAX_DAILY_COST_MICROUSD === undefined
  )) {
    context.addIssue({
      code: "custom",
      path: ["AI_GLOBAL_MAX_DAILY_COST_MICROUSD"],
      message: "Input/output token pricing and a global daily spend ceiling are required before hosted AI can be enabled.",
    });
  }
  if (value.NODE_ENV === "production" && value.AI_API_BASE_URL && new URL(value.AI_API_BASE_URL).protocol !== "https:") {
    context.addIssue({
      code: "custom",
      path: ["AI_API_BASE_URL"],
      message: "AI provider URL must use HTTPS in production.",
    });
  }
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
  throw new Error(`Invalid ORBIT worker environment. Check these settings: ${fields}`);
}

export const env = parsed.data;
export const aiConfigured = env.AI_PROCESSING_ENABLED && Boolean(env.AI_API_BASE_URL && env.AI_API_KEY && env.AI_MODEL);
