import { config as loadDotEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const repoEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
loadDotEnv({ path: repoEnvPath, override: false });

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_DATABASE_URL: z.string().url(),
  AUTH_DATABASE_URL: z.string().url(),
  AUTH_SECRET: z.string().min(32).refine((value) => !value.startsWith("replace-with-"), "Replace the example AUTH_SECRET before starting the API"),
  AUTH_BASE_URL: z.string().url(),
  WEB_ORIGIN: z.string().url(),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  SMTP_USER: z.string().min(1),
  SMTP_PASSWORD: z.string().min(1),
  SMTP_FROM: z.string().min(3),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const missing = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
  throw new Error(`Invalid ORBIT API environment. Check these settings: ${missing}`);
}

export const env = parsed.data;
