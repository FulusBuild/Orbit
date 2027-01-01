import { config as loadDotEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const repoEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
loadDotEnv({ path: repoEnvPath, override: false });

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_DATABASE_URL: z.string().url(),
  ORBIT_STORAGE_DIR: z.string().min(1).optional(),
  AUTH_DATABASE_URL: z.string().url(),
  QUEUE_DATABASE_URL: z.string().url().optional(),
  AUTH_SECRET: z.string().min(32).refine((value) => !value.startsWith("replace-with-"), "Replace the example AUTH_SECRET before starting the API"),
  AUTH_BASE_URL: z.string().url(),
  WEB_ORIGIN: z.string().url(),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  IMPORT_MAX_FILE_BYTES: z.coerce.number().int().min(1024).max(20 * 1024 * 1024).default(10 * 1024 * 1024),
  AUTH_EMAIL_MODE: z.enum(["console", "smtp"]).optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.string().min(3).optional(),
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
  AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  AI_GLOBAL_MAX_DAILY_COST_MICROUSD: z.coerce.number().int().min(1).max(1_000_000_000_000).optional(),
}).superRefine((value, context) => {
  const smtpFieldCount = [value.SMTP_HOST, value.SMTP_USER, value.SMTP_PASSWORD, value.SMTP_FROM].filter(Boolean).length;
  const emailMode = value.AUTH_EMAIL_MODE ?? (smtpFieldCount === 4 ? "smtp" : "console");
  if (smtpFieldCount > 0 && smtpFieldCount < 4) {
    context.addIssue({
      code: "custom",
      path: ["SMTP_HOST"],
      message: "Configure SMTP_HOST, SMTP_USER, SMTP_PASSWORD and SMTP_FROM together, or leave them all unset for local console capture.",
    });
  }
  if (emailMode === "smtp" && smtpFieldCount !== 4) {
    context.addIssue({
      code: "custom",
      path: ["AUTH_EMAIL_MODE"],
      message: "SMTP email mode requires SMTP_HOST, SMTP_USER, SMTP_PASSWORD and SMTP_FROM.",
    });
  }
  if (value.NODE_ENV === "production" && emailMode !== "smtp") {
    context.addIssue({
      code: "custom",
      path: ["AUTH_EMAIL_MODE"],
      message: "Production requires SMTP email delivery; local console capture is development-only.",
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
    value.AI_GLOBAL_MAX_DAILY_COST_MICROUSD === undefined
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

const smtpFieldCount = [parsed.data.SMTP_HOST, parsed.data.SMTP_USER, parsed.data.SMTP_PASSWORD, parsed.data.SMTP_FROM].filter(Boolean).length;
export const env = {
  ...parsed.data,
  AUTH_EMAIL_MODE: parsed.data.AUTH_EMAIL_MODE ?? (smtpFieldCount === 4 ? "smtp" : "console"),
};
export const aiConfigured = env.AI_PROCESSING_ENABLED && Boolean(env.AI_API_BASE_URL && env.AI_API_KEY && env.AI_MODEL);
export const aiDisclosure = {
  enabled: aiConfigured,
  providerName: env.AI_PROVIDER_NAME ?? null,
  privacyUrl: env.AI_PROVIDER_PRIVACY_URL ?? null,
  dataTermsUrl: env.AI_PROVIDER_DATA_TERMS_URL ?? null,
} as const;
