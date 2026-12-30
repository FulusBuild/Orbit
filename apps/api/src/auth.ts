import { betterAuth } from "better-auth";
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import { env } from "./env.js";
import { sendAuthEmail } from "./email.js";

export const authPool = new Pool({
  connectionString: env.AUTH_DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export const auth = betterAuth({
  database: {
    dialect: new PostgresDialect({ pool: authPool }),
    type: "postgres",
    schemaName: "authn",
  },
  baseURL: env.AUTH_BASE_URL,
  basePath: "/api/auth",
  secret: env.AUTH_SECRET,
  trustedOrigins: [env.WEB_ORIGIN],
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    storage: "database",
    customRules: {
      "/sign-in/email": { window: 60, max: 5 },
      "/sign-up/email": { window: 3600, max: 5 },
      "/request-password-reset": { window: 3600, max: 3 },
    },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      // Do not let mail delivery timing reveal whether an account exists.
      void sendAuthEmail({
        to: user.email,
        subject: "Reset your ORBIT password",
        text: `Use this link to reset your password: ${url}\n\nIf you did not request this, you can ignore this email.`,
        html: `<p>Use this link to reset your ORBIT password:</p><p><a href="${escapeHtml(url)}">Reset password</a></p><p>If you did not request this, you can ignore this email.</p>`,
      }).catch(() => process.stderr.write("ORBIT password-reset email delivery failed.\n"));
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      await sendAuthEmail({
        to: user.email,
        subject: "Verify your ORBIT email",
        text: `Verify your email address to finish creating your ORBIT account: ${url}`,
        html: `<p>Verify your email address to finish creating your ORBIT account:</p><p><a href="${escapeHtml(url)}">Verify email address</a></p>`,
      });
    },
  },
  advanced: {
    database: {
      generateId: "uuid",
    },
    useSecureCookies: env.NODE_ENV === "production",
  },
});

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}
