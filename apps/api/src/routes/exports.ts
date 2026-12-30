import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { withUser } from "@orbit/db";
import { createLocalFileStorage, StorageError } from "@orbit/storage";
import { auth } from "../auth.js";
import { appPool } from "../database.js";
import { env } from "../env.js";
import { enqueueExport, enqueueExportPurge } from "../queue.js";

const exportSchema = z.object({
  format: z.enum(["markdown", "json"]),
  memoryIds: z.array(z.string().uuid()).max(1000).optional(),
});
type ExportParams = { id: string };

const storage = createLocalFileStorage(env.ORBIT_STORAGE_DIR);

async function requireSession(request: FastifyRequest, reply: FastifyReply) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
  if (!session) {
    await reply.code(401).send({ error: "Please sign in to continue." });
    return null;
  }
  return session;
}

function requireTrustedOrigin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (request.headers.origin !== env.WEB_ORIGIN) {
    void reply.code(403).send({ error: "This request origin is not allowed." });
    return false;
  }
  return true;
}

function idempotencyKey(request: FastifyRequest): string | null {
  const raw = request.headers["idempotency-key"];
  const parsed = z.string().trim().min(8).max(128).safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export async function registerExportRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: unknown }>("/v1/exports", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    const key = idempotencyKey(request);
    if (!key) return reply.code(400).send({ error: "A valid Idempotency-Key header is required." });

    const parsed = exportSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Choose Markdown or JSON and select valid memories." });
    }

    const memoryIds = parsed.data.memoryIds
      ? [...new Set(parsed.data.memoryIds)].sort()
      : null;
    if (memoryIds && memoryIds.length === 0) {
      return reply.code(400).send({ error: "Select at least one memory, or export all confirmed memories." });
    }

    const selection = memoryIds
      ? { mode: "selected" as const, memoryIds }
      : { mode: "all_confirmed" as const };
    const requestHash = sha256(JSON.stringify({ format: parsed.data.format, selection }));

    const outcome = await withUser(appPool, session.user.id, async (db) => {
      const existing = await db.query<{
        id: string;
        status: string;
        request_hash: Buffer | null;
        deleted_at: string | null;
      }>(
        `SELECT id, status, request_hash, deleted_at::text AS deleted_at
         FROM orbit.exports
         WHERE user_id = orbit.current_user_id() AND idempotency_key = $1
         LIMIT 1`,
        [key],
      );

      if (existing.rowCount === 1) {
        const row = existing.rows[0];
        if (!row.request_hash?.equals(requestHash)) return { kind: "key_conflict" as const };
        if (row.deleted_at) return { kind: "deleted" as const };
        return { kind: "existing" as const, id: row.id, status: row.status };
      }

      if (memoryIds) {
        const eligible = await db.query<{ count: number }>(
          `SELECT count(*)::integer AS count
           FROM orbit.memories
           WHERE user_id = orbit.current_user_id()
             AND status = 'confirmed'
             AND id = ANY($1::uuid[])`,
          [memoryIds],
        );
        if (eligible.rows[0].count !== memoryIds.length) {
          return { kind: "invalid_selection" as const };
        }
      }

      const inserted = await db.query<{ id: string; status: string }>(
        `INSERT INTO orbit.exports
           (user_id, format, status, selection, idempotency_key, request_hash)
         VALUES (
           orbit.current_user_id(), $1, 'queued', $2::jsonb, $3, $4
         )
         ON CONFLICT (user_id, idempotency_key) DO NOTHING
         RETURNING id, status`,
        [parsed.data.format, JSON.stringify(selection), key, requestHash],
      );

      if (inserted.rowCount === 1) {
        return { kind: "created" as const, id: inserted.rows[0].id, status: inserted.rows[0].status };
      }

      const raced = await db.query<{ id: string; status: string; request_hash: Buffer | null; deleted_at: string | null }>(
        `SELECT id, status, request_hash, deleted_at::text AS deleted_at
         FROM orbit.exports
         WHERE user_id = orbit.current_user_id() AND idempotency_key = $1
         LIMIT 1`,
        [key],
      );
      if (raced.rowCount !== 1) throw new Error("EXPORT_IDEMPOTENCY_LOOKUP_FAILED");
      if (!raced.rows[0].request_hash?.equals(requestHash)) return { kind: "key_conflict" as const };
      if (raced.rows[0].deleted_at) return { kind: "deleted" as const };
      return { kind: "existing" as const, id: raced.rows[0].id, status: raced.rows[0].status };
    });

    if (outcome.kind === "key_conflict") {
      return reply.code(409).send({ error: "This idempotency key was already used for a different export." });
    }
    if (outcome.kind === "deleted") {
      return reply.code(410).send({ error: "This export was deleted. Start a new export request." });
    }
    if (outcome.kind === "invalid_selection") {
      return reply.code(400).send({ error: "Only confirmed memories can be exported. Review your selection and try again." });
    }

    try {
      await enqueueExport({ exportId: outcome.id, userId: session.user.id });
    } catch {
      request.log.warn({ code: "EXPORT_ENQUEUE_PENDING" }, "Export was saved; background dispatch is pending.");
    }

    return reply.code(outcome.kind === "created" ? 202 : 200).send({
      export: { id: outcome.id, status: outcome.status },
    });
  });

  app.get("/v1/exports", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{
        id: string;
        format: string;
        status: string;
        error_code: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, format, status, error_code,
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM orbit.exports
         WHERE deleted_at IS NULL
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
      ),
    );

    return reply.send({
      exports: result.rows.map((row) => ({
        id: row.id,
        format: row.format,
        status: row.status,
        message: row.error_code
          ? "ORBIT couldn't prepare this export. You can request another one."
          : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    });
  });

  app.get<{ Params: ExportParams }>("/v1/exports/:id", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;

    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Export ID is invalid." });

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{
        id: string;
        format: string;
        status: string;
        error_code: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, format, status, error_code,
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM orbit.exports
         WHERE id = $1::uuid AND deleted_at IS NULL`,
        [id.data],
      ),
    );
    if (result.rowCount !== 1) return reply.code(404).send({ error: "Export not found." });

    const row = result.rows[0];
    return reply.send({
      export: {
        id: row.id,
        format: row.format,
        status: row.status,
        message: row.error_code
          ? "ORBIT couldn't prepare this export. You can request another one."
          : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    });
  });

  app.get<{ Params: ExportParams }>("/v1/exports/:id/download", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;

    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Export ID is invalid." });

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{ format: "markdown" | "json"; status: string; storage_key: string | null }>(
        `SELECT format, status, storage_key
         FROM orbit.exports
         WHERE id = $1::uuid AND deleted_at IS NULL`,
        [id.data],
      ),
    );
    if (result.rowCount !== 1) return reply.code(404).send({ error: "Export not found." });
    const record = result.rows[0];

    if (record.status !== "completed" || !record.storage_key) {
      return reply.code(409).send({ error: "This export is not ready to download yet." });
    }

    try {
      const file = await storage.get(record.storage_key);
      const extension = record.format === "markdown" ? "md" : "json";
      reply.header("content-disposition", `attachment; filename="orbit-context-${id.data}.${extension}"`);
      reply.type(record.format === "markdown" ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8");
      reply.header("cache-control", "private, no-store");
      return reply.send(file);
    } catch (error) {
      if (error instanceof StorageError && error.code === "not_found") {
        return reply.code(410).send({ error: "This export file is no longer available." });
      }
      return reply.code(500).send({ error: "We couldn't retrieve this export. Please try again." });
    }
  });

  app.delete<{ Params: ExportParams }>("/v1/exports/:id", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Export ID is invalid." });

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query(
        `UPDATE orbit.exports
         SET deleted_at = now(), updated_at = now()
         WHERE id = $1::uuid AND deleted_at IS NULL
         RETURNING id`,
        [id.data],
      ),
    );
    if (result.rowCount !== 1) return reply.code(404).send({ error: "Export not found." });

    try {
      await enqueueExportPurge({ exportId: id.data, userId: session.user.id });
    } catch {
      request.log.warn({ code: "EXPORT_PURGE_PENDING" }, "Export deletion was recorded; file purge is pending.");
    }
    return reply.code(202).send({ message: "Export deletion was recorded. Its private file will be purged." });
  });
}
