import { betterAuth } from "better-auth";
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import { withUser } from "@orbit/db";
import { appPool } from "./database.js";
import { enqueueAccountDeletion } from "./queue.js";
import { env } from "./env.js";
import { sendAuthEmail } from "./email.js";
import { deletionLedger } from "./deletion-ledger.js";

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
        // The independent append-only ledger is the irreversible write-ahead
        // commit point. Do this before Better Auth or ORBIT deletes anything;
        // an unavailable or invalid ledger must fail the request closed.
        const intent = deletionLedger
          ? await deletionLedger.appendDeletionIntent(user.id)
          : null;
        if (env.NODE_ENV === "production" && !intent) {
          throw new Error("ACCOUNT_DELETION_LEDGER_UNAVAILABLE");
        }

        // Revoke processing authority in the same transaction that records
        // deletion intent. Active workers poll this state and abort provider
        // or parser requests before the slower private-file purge completes.
        // Queued pg-boss messages become harmless because their durable
        // processing attempts are no longer claimable.
        await withUser(appPool, user.id, async (db) => {
          await db.query(
            "UPDATE orbit.ai_processing_consents SET revoked_at = COALESCE(revoked_at, now()) " +
            "WHERE user_id = orbit.current_user_id() AND revoked_at IS NULL",
          );
          await db.query(
            "UPDATE orbit.processing_attempts SET status = 'cancelled', error_code = 'ACCOUNT_DELETION_REQUESTED', updated_at = now() " +
            "WHERE user_id = orbit.current_user_id() AND status IN ('queued','running')",
          );
          const inserted = await db.query<{ id: string }>(
            "INSERT INTO orbit.account_deletion_jobs " +
            "(id, user_id, status, ledger_sequence, ledger_digest) " +
            "VALUES (COALESCE($1::uuid, gen_random_uuid()), orbit.current_user_id(), " +
            "'pending_auth_delete', $2::bigint, $3::text) " +
            "ON CONFLICT (user_id) WHERE status <> 'completed' DO NOTHING " +
            "RETURNING id",
            [intent?.eventId ?? null, intent?.sequence ?? null, intent?.digest ?? null],
          );
          if (inserted.rowCount !== 1) {
            // Better Auth may retry before removing the auth identity. Rebind
            // only the user's still-pending hook row, without granting API
            // table-level UPDATE or read access to worker claim metadata.
            const updated = await db.query<{ id: string }>(
              "UPDATE orbit.account_deletion_jobs SET id = COALESCE($1::uuid, id), " +
              "ledger_sequence = $2::bigint, ledger_digest = $3::text, " +
              "error_code = NULL, updated_at = now() " +
              "WHERE user_id = orbit.current_user_id() AND status = 'pending_auth_delete' " +
              "RETURNING id",
              [intent?.eventId ?? null, intent?.sequence ?? null, intent?.digest ?? null],
            );
            if (updated.rowCount !== 1) throw new Error("ACCOUNT_DELETION_JOB_NOT_REBINDABLE");
          }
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
