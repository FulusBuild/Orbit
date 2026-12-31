import { betterAuth } from "better-auth";
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import { withUser } from "@orbit/db";
import { appPool } from "./database.js";
import { enqueueAccountDeletion } from "./queue.js";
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
  user: {
    deleteUser: {
      enabled: true,
      beforeDelete: async (user) => {
        // Record intent durably before Better Auth removes the identity.
        // The worker will not act until afterDelete marks the job queued.
        await withUser(appPool, user.id, async (db) => {
          await db.query(
            "INSERT INTO orbit.account_deletion_jobs (user_id, status) " +
            "VALUES (orbit.current_user_id(), 'pending_auth_delete') " +
            "ON CONFLICT (user_id) WHERE status <> 'completed' " +
            "DO UPDATE SET updated_at = now()",
          );
        });
      },
      afterDelete: async (user) => {
        const jobs = await withUser(appPool, user.id, async (db) =>
          db.query<{ id: string }>(
            "UPDATE orbit.account_deletion_jobs SET status = 'queued', error_code = NULL, updated_at = now() " +
            "WHERE user_id = orbit.current_user_id() AND status = 'pending_auth_delete' " +
            "RETURNING id",
          ),
        { ensureOwner: false });
        const deletionId = jobs.rows[0]?.id;
        if (deletionId) {
          try {
            await enqueueAccountDeletion({ deletionId, userId: user.id });
          } catch {
            // The durable account_deletion_jobs row is recovered by the worker.
            process.stderr.write("ORBIT account deletion dispatch is pending.\\n");
          }
        }
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, token }) => {
      // Send users directly to ORBIT's reset form. The form reads the
      // token query parameter and submits it to Better Auth.
      const resetUrl = new URL("/reset-password", env.WEB_ORIGIN);
      resetUrl.searchParams.set("token", token);
      const link = resetUrl.toString();

      // Do not let mail delivery timing reveal whether an account exists.
      void sendAuthEmail({
        to: user.email,
        subject: "Reset your ORBIT password",
        text: `Use this link to reset your password: ${link}\n\nIf you did not request this, you can ignore this email.`,
        html: `<p>Use this link to reset your ORBIT password:</p><p><a href="${escapeHtml(link)}">Reset password</a></p><p>If you did not request this, you can ignore this email.</p>`,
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
