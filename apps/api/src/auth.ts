import { betterAuth } from "better-auth";
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import { withUser } from "@orbit/db";
import { appPool } from "./database.js";
import { enqueueAccountDeletion } from "./queue.js";
import { env } from "./env.js";
import { AuthEmailDeliveryError, AuthEmailUnavailableError, sendAuthEmail } from "./email.js";
import { deletionLedger } from "./deletion-ledger.js";
import { claimOwnerBootstrap, OWNER_BOOTSTRAP_HEADER } from "./owner-bootstrap.js";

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
  ...(env.ORBIT_DEPLOYMENT_MODE === "owner"
    ? {
        // Central user-create gate: hidden/disabled signup UI is not an
        // authorization boundary. Every user creation must consume the same
        // one-time bootstrap token through this Better Auth hook.
        databaseHooks: {
          user: {
            create: {
              before: async (user: { id: string }, context: { request?: Request } | null) => {
                const token = context?.request?.headers.get(OWNER_BOOTSTRAP_HEADER) ?? "";
                try {
                  const claimed = await claimOwnerBootstrap(authPool, user.id, token);
                  return claimed ? undefined : false;
                } catch {
                  process.stderr.write("ORBIT owner bootstrap authorization could not be verified.\\n");
                  return false;
                }
              },
              after: async (user: { id: string }) => {
                const recorded = await authPool.query(
                  "UPDATE authn.orbit_owner_bootstrap " +
                  "SET account_created_at = COALESCE(account_created_at, now()) " +
                  "WHERE singleton = true AND owner_user_id = $1::uuid " +
                  "AND claimed_at IS NOT NULL AND account_created_at IS NULL " +
                  "AND account_deleted_at IS NULL",
                  [user.id],
                );
                if (recorded.rowCount !== 1) {
                  process.stderr.write("ORBIT owner bootstrap account state could not be finalized.\\n");
                  throw new Error("OWNER_BOOTSTRAP_ACCOUNT_STATE_UNAVAILABLE");
                }
              },
            },
          },
        },
      }
    : {}),
  user: {
    deleteUser: {
      enabled: true,
      beforeDelete: async (user) => {
        if (env.ORBIT_DEPLOYMENT_MODE === "owner") {
          // Preserve a permanent closure marker even if the owner account is
          // later deleted. A lost/consumed token must never become recoverable
          // after an account has existed.
          const closed = await authPool.query(
            "UPDATE authn.orbit_owner_bootstrap " +
            "SET account_deleted_at = COALESCE(account_deleted_at, now()) " +
            "WHERE singleton = true AND owner_user_id = $1::uuid AND claimed_at IS NOT NULL " +
            "AND account_deleted_at IS NULL",
            [user.id],
          );
          if (closed.rowCount !== 1) {
            throw new Error("OWNER_BOOTSTRAP_DELETE_STATE_UNAVAILABLE");
          }
        }

        // Commit deletion intent before any user data is removed.
        // If the ledger is unavailable in production, fail closed.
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
            process.stderr.write("ORBIT account deletion dispatch is pending.\n");
          }
        }
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    // SMTP-free registration is permitted only in the explicit owner-operated
    // profile, where the database-backed one-time token is the account-creation
    // authorization. Managed V1 keeps mandatory email verification.
    requireEmailVerification: env.ORBIT_DEPLOYMENT_MODE !== "owner",
    minPasswordLength: 12,
    maxPasswordLength: 128,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, token }) => {
      // Send users directly to ORBIT's reset form. The form reads the
      // token query parameter and submits it to Better Auth.
      const resetUrl = new URL("/reset-password", env.WEB_ORIGIN);
      resetUrl.searchParams.set("token", token);
      const link = resetUrl.toString();

      // Keep the response generic to avoid revealing whether an email belongs
      // to an account. Delivery failures are recorded without PII or SMTP data.
      void sendAuthEmail({
        to: user.email,
        subject: "Reset your ORBIT password",
        text: "Use this link to reset your password: " + link +
          "\n\nIf you did not request this, you can ignore this email.",
        html: "<p>Use this link to reset your ORBIT password:</p><p><a href=\"" +
          escapeHtml(link) +
          "\">Reset password</a></p><p>If you did not request this, you can ignore this email.</p>",
      }).catch((error) => logAuthEmailFailure("password-reset", error));
    },
  },
  emailVerification: {
    // Owner-operated installations do not require a mail relay. The first
    // account is authorized by the one-time local bootstrap claim instead.
    sendOnSignUp: env.ORBIT_DEPLOYMENT_MODE !== "owner",
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      try {
        await sendAuthEmail({
          to: user.email,
          subject: "Verify your ORBIT email",
          text: "Verify your email address to finish creating your ORBIT account: " + url,
          html: "<p>Verify your email address to finish creating your ORBIT account:</p><p><a href=\"" +
            escapeHtml(url) +
            "\">Verify email address</a></p>",
        });
      } catch (error) {
        logAuthEmailFailure("verification", error);
        throw error;
      }
    },
  },
  advanced: {
    database: {
      generateId: "uuid",
    },
    useSecureCookies: env.NODE_ENV === "production",
  },
});

function logAuthEmailFailure(purpose: "verification" | "password-reset", error: unknown): void {
  const reason = error instanceof AuthEmailUnavailableError
    ? "SMTP is not configured"
    : error instanceof AuthEmailDeliveryError
      ? "SMTP relay delivery failed"
      : "unexpected email error";
  process.stderr.write("ORBIT " + purpose + " email was not delivered: " + reason + ".\n");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}
