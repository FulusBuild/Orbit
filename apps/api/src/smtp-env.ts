import { z } from "zod";

const requiredSmtpFields = ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM"] as const;

export const smtpEnvironmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.string().trim().min(3).optional(),
}).superRefine((value, context) => {
  const configuredCount = requiredSmtpFields.filter((field) => Boolean(value[field])).length;
  const configurationMustBeComplete = value.NODE_ENV === "production" || configuredCount > 0;

  if (!configurationMustBeComplete) return;

  for (const field of requiredSmtpFields) {
    if (!value[field]) {
      context.addIssue({
        code: "custom",
        path: [field],
        message: value.NODE_ENV === "production"
          ? "SMTP settings are required in production."
          : "Configure all SMTP settings or omit them all in development and test.",
      });
    }
  }
});

export type SmtpEnvironment = z.infer<typeof smtpEnvironmentSchema>;

export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
};

export function getSmtpConfig(value: SmtpEnvironment): SmtpConfig | null {
  if (
    !value.SMTP_HOST ||
    !value.SMTP_USER ||
    !value.SMTP_PASSWORD ||
    !value.SMTP_FROM
  ) {
    return null;
  }

  return {
    host: value.SMTP_HOST,
    port: value.SMTP_PORT,
    secure: value.SMTP_SECURE,
    user: value.SMTP_USER,
    password: value.SMTP_PASSWORD,
    from: value.SMTP_FROM,
  };
}
