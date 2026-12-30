import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { withUser } from "@orbit/db";
import { auth } from "../auth.js";
import { appPool } from "../database.js";
import { aiConfigured, env } from "../env.js";
import { enqueueExtraction, type ExtractionJob } from "../queue.js";

const CONSENT_VERSION = "ai-processing-v1";
const EXTRACTOR_VERSION = "hosted-extraction-v1";
const passageLimit = 5_000;

const importTextSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  text: z.string().trim().min(1).max(Math.min(env.AI_MAX_IMPORT_CHARACTERS, env.AI_MAX_INPUT_CHARACTERS)),
  confirmAiProcessing: z.literal(true),
});

type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
type ImportParams = { id: string };
type SourceParams = { id: string };

async function requireSession(request: FastifyRequest, reply: FastifyReply): Promise<Session | null> {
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

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function splitPassages(value: string): Array<{ text: string; start: number; end: number }> {
  const passages: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;

  while (start < value.length) {
    let end = Math.min(start + passageLimit, value.length);
    if (end < value.length) {
      const newline = value.lastIndexOf("\n", end);
      const space = value.lastIndexOf(" ", end);
      const preferred = Math.max(newline, space);
      if (preferred > start + 1_000) end = preferred + 1;
    }

    const text = value.slice(start, end);
    if (text.trim()) passages.push({ text, start, end });
    start = end;
  }
  return passages;
}

function readIdempotencyKey(request: FastifyRequest): string | null {
  const header = request.headers["idempotency-key"];
  if (typeof header !== "string") return null;
  const parsed = z.string().trim().min(8).max(128).safeParse(header);
  return parsed.success ? parsed.data : null;
}

export async function registerImportRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: unknown }>("/v1/imports/text", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    if (!aiConfigured || !env.QUEUE_DATABASE_URL) {
      return reply.code(503).send({
        error: "Automatic organisation is not available yet. You can still create memories yourself.",
      });
    }
    const globalState = await appPool.query<{ circuit_open: boolean }>(
      "SELECT circuit_open FROM orbit.ai_global_usage WHERE singleton = true LIMIT 1",
    );
    if (globalState.rowCount !== 1 || globalState.rows[0].circuit_open) {
      return reply.code(503).send({
        error: "Automatic organisation is temporarily paused. You can still create memories yourself.",
      });
    }

    const idempotencyKey = readIdempotencyKey(request);
    if (!idempotencyKey) {
      return reply.code(400).send({ error: "A valid Idempotency-Key header is required." });
    }

    const parsed = importTextSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Add some text and confirm that it may be processed by ORBIT's hosted AI service.",
      });
    }

    const title = parsed.data.title ?? "Pasted text";
    const text = parsed.data.text;
    const requestHash = sha256(JSON.stringify({ title, text }));
    const passageParts = splitPassages(text);

    if (passageParts.length === 0 || passageParts.length > 12) {
      return reply.code(413).send({ error: "This text is too large to process in one import." });
    }

    const outcome = await withUser(appPool, session.user.id, async (db) => {
      await db.query(
        `INSERT INTO orbit.ai_processing_consents (user_id, consent_version, accepted_at, revoked_at)
         VALUES (orbit.current_user_id(), $1, now(), NULL)
         ON CONFLICT (user_id, consent_version)
         DO UPDATE SET accepted_at = EXCLUDED.accepted_at, revoked_at = NULL`,
        [CONSENT_VERSION],
      );

      const created = await db.query<{ id: string; status: string; request_hash: Buffer | null }>(
        `INSERT INTO orbit.imports (user_id, idempotency_key, request_hash, status)
         VALUES (orbit.current_user_id(), $1, $2, 'processing')
         ON CONFLICT (user_id, idempotency_key) DO NOTHING
         RETURNING id, status, request_hash`,
        [idempotencyKey, requestHash],
      );

      let importId: string;
      let importStatus: string;
      let isNew = created.rowCount === 1;

      if (isNew) {
        importId = created.rows[0].id;
        importStatus = created.rows[0].status;

        const sourceId = randomUUID();
        await db.query(
          `INSERT INTO orbit.sources
             (id, user_id, import_id, title, mime_type, storage_key, content_hash)
           VALUES ($1, orbit.current_user_id(), $2, $3, 'text/plain', $4, $5)`,
          [sourceId, importId, title, `inline-text:${sourceId}`, sha256(text)],
        );

        const passageIds: string[] = [];
        for (const part of passageParts) {
          const passageId = randomUUID();
          passageIds.push(passageId);
          await db.query(
            `INSERT INTO orbit.source_passages
               (id, user_id, source_id, locator, text_excerpt, content_hash, dedupe_key)
             VALUES ($1, orbit.current_user_id(), $2, $3::jsonb, $4, $5, $6)`,
            [
              passageId,
              sourceId,
              JSON.stringify({ kind: "character_range", start: part.start, end: part.end }),
              part.text,
              sha256(part.text),
              sha256(`orbit-passage:v1\n${part.text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase()}`),
            ],
          );
        }

        const attemptId = randomUUID();
        const job: ExtractionJob = {
          attemptId,
          userId: session.user.id,
          importId,
          sourceId,
          passageIds,
          extractorVersion: EXTRACTOR_VERSION,
        };

        await db.query(
          `INSERT INTO orbit.processing_attempts
             (id, user_id, import_id, stage, extractor_version, payload, status)
           VALUES ($1, orbit.current_user_id(), $2, 'extract:0', $3, $4::jsonb, 'queued')`,
          [attemptId, importId, EXTRACTOR_VERSION, JSON.stringify({ sourceId, passageIds })],
        );

        return { importId, importStatus, isNew, job };
      }

      const existing = await db.query<{ id: string; status: string; request_hash: Buffer | null }>(
        `SELECT id, status, request_hash FROM orbit.imports
         WHERE user_id = orbit.current_user_id() AND idempotency_key = $1`,
        [idempotencyKey],
      );
      if (existing.rowCount !== 1) throw new Error("IMPORT_IDEMPOTENCY_LOOKUP_FAILED");
      if (!existing.rows[0].request_hash?.equals(requestHash)) {
        return { kind: "idempotency_conflict" as const };
      }

      importId = existing.rows[0].id;
      importStatus = existing.rows[0].status;
      const attempt = await db.query<{ id: string; payload: { sourceId: string; passageIds: string[] } }>(
        `SELECT id, payload FROM orbit.processing_attempts
         WHERE import_id = $1 AND user_id = orbit.current_user_id()
           AND extractor_version = $2 AND stage = 'extract:0'
         LIMIT 1`,
        [importId, EXTRACTOR_VERSION],
      );
      if (attempt.rowCount !== 1) {
        return { importId, importStatus, isNew: false, job: null };
      }

      return {
        importId,
        importStatus,
        isNew: false,
        job: {
          attemptId: attempt.rows[0].id,
          userId: session.user.id,
          importId,
          sourceId: attempt.rows[0].payload.sourceId,
          passageIds: attempt.rows[0].payload.passageIds,
          extractorVersion: EXTRACTOR_VERSION,
        } satisfies ExtractionJob,
      };
    });

    if ("kind" in outcome && outcome.kind === "idempotency_conflict") {
      return reply.code(409).send({ error: "This idempotency key was already used for different text." });
    }

    if (outcome.job) {
      try {
        await enqueueExtraction(outcome.job);
      } catch {
        // The durable processing_attempts row remains queued. The worker scans
        // these metadata-only rows and will re-enqueue it after a queue outage.
        request.log.warn({ code: "EXTRACTION_ENQUEUE_PENDING" }, "Import was saved; background dispatch is pending.");
      }
    }

    return reply.code(outcome.isNew ? 202 : 200).send({
      import: {
        id: outcome.importId,
        status: outcome.importStatus,
      },
      message: outcome.isNew
        ? "Your text was saved and is being organised. You can continue using ORBIT."
        : "This import was already received. Its current status is shown here.",
    });
  });
  app.get<{ Params: ImportParams }>("/v1/imports/:id", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;
    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Import ID is invalid." });

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{ id: string; status: string; error_code: string | null; created_at: string; updated_at: string }>(
        `SELECT id, status, error_code, created_at::text AS created_at, updated_at::text AS updated_at
         FROM orbit.imports
         WHERE id = $1::uuid`,
        [id.data],
      ),
    );
    if (result.rowCount !== 1) return reply.code(404).send({ error: "Import not found." });

    const record = result.rows[0];
    const message = record.error_code === "AI_DAILY_LIMIT" || record.error_code === "AI_GLOBAL_DAILY_LIMIT"
      ? "An automatic organisation usage limit has been reached. Please try again later."
      : record.error_code === "AI_GLOBAL_CIRCUIT_OPEN"
        ? "Automatic organisation is temporarily paused. You can still create memories manually."
        : record.error_code
          ? "ORBIT couldn't finish organising this import. You can retry it or create memories manually."
          : null;
    return reply.send({
      import: { id: record.id, status: record.status, message, createdAt: record.created_at, updatedAt: record.updated_at },
    });
  });

  app.get("/v1/imports", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;
    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{
        id: string;
        status: string;
        created_at: string;
        updated_at: string | null;
        title: string | null;
        source_count: number;
        error_code: string | null;
      }>(
        "SELECT i.id, i.status, i.created_at::text AS created_at, " +
        "i.updated_at::text AS updated_at, min(s.title) AS title, " +
        "count(s.id)::integer AS source_count, i.error_code " +
        "FROM orbit.imports i LEFT JOIN orbit.sources s " +
        "ON s.import_id = i.id AND s.user_id = i.user_id " +
        "GROUP BY i.id ORDER BY i.created_at DESC LIMIT 50"
      )
    );
    return reply.send({
      imports: result.rows.map((row) => ({
        id: row.id,
        title: row.title ?? "Import",
        status: row.status,
        sourceCount: row.source_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        message: row.error_code ? "ORBIT couldn't finish organising this import." : null,
      })),
    });
  });

  app.delete<{ Params: ImportParams }>("/v1/imports/:id", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;
    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Import ID is invalid." });

    const deleted = await withUser(appPool, session.user.id, async (db) => {
      const current = await db.query("SELECT id FROM orbit.imports WHERE id = $1::uuid FOR UPDATE", [id.data]);
      if (current.rowCount !== 1) return false;

      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'cancelled', error_code = 'IMPORT_DELETED', updated_at = now() " +
        "WHERE import_id = $1::uuid AND status IN ('queued','running','failed')",
        [id.data],
      );

      // Keep extracted memories only when another source still supports them.
      await db.query(
        "DELETE FROM orbit.memories m " +
        "USING orbit.memory_sources ms, orbit.source_passages p, orbit.sources s " +
        "WHERE ms.memory_id = m.id AND ms.user_id = m.user_id " +
        "AND p.id = ms.source_passage_id AND p.user_id = ms.user_id " +
        "AND s.id = p.source_id AND s.user_id = p.user_id " +
        "AND s.import_id = $1::uuid AND m.origin <> 'user_written' " +
        "AND NOT EXISTS (" +
        " SELECT 1 FROM orbit.memory_sources other_ms " +
        " JOIN orbit.source_passages other_p ON other_p.id = other_ms.source_passage_id AND other_p.user_id = other_ms.user_id " +
        " JOIN orbit.sources other_s ON other_s.id = other_p.source_id AND other_s.user_id = other_p.user_id " +
        " WHERE other_ms.memory_id = m.id AND other_ms.user_id = m.user_id AND other_s.id <> s.id AND other_s.import_id <> $1::uuid" +
        ")",
        [id.data],
      );

      await db.query("DELETE FROM orbit.imports WHERE id = $1::uuid", [id.data]);
      return true;
    });

    if (!deleted) return reply.code(404).send({ error: "Import not found." });
    return reply.code(202).send({ message: "The import and its source text were deleted. Unsupported suggestions were removed." });
  });

  app.delete<{ Params: SourceParams }>("/v1/sources/:id", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;
    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Source ID is invalid." });

    const deleted = await withUser(appPool, session.user.id, async (db) => {
      const current = await db.query("SELECT id FROM orbit.sources WHERE id = $1::uuid FOR UPDATE", [id.data]);
      if (current.rowCount !== 1) return false;

      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'cancelled', error_code = 'SOURCE_DELETED', updated_at = now() " +
        "WHERE payload->>'sourceId' = $1 AND status IN ('queued','running','failed')",
        [id.data],
      );

      await db.query(
        "DELETE FROM orbit.memories m " +
        "USING orbit.memory_sources ms, orbit.source_passages p " +
        "WHERE ms.memory_id = m.id AND ms.user_id = m.user_id " +
        "AND p.id = ms.source_passage_id AND p.user_id = ms.user_id " +
        "AND p.source_id = $1::uuid AND m.origin <> 'user_written' " +
        "AND NOT EXISTS (" +
        " SELECT 1 FROM orbit.memory_sources other_ms " +
        " JOIN orbit.source_passages other_p ON other_p.id = other_ms.source_passage_id AND other_p.user_id = other_ms.user_id " +
        " WHERE other_ms.memory_id = m.id AND other_ms.user_id = m.user_id AND other_p.source_id <> $1::uuid" +
        ")",
        [id.data],
      );

      await db.query("DELETE FROM orbit.sources WHERE id = $1::uuid", [id.data]);
      return true;
    });

    if (!deleted) return reply.code(404).send({ error: "Source not found." });
    return reply.code(202).send({ message: "The source was deleted. Memories supported only by it were removed." });
  });

  app.get<{ Params: { id: string }; Querystring: { passageId?: string } }>("/v1/sources/:id/passages/:passageId", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;
    const sourceId = z.string().uuid().safeParse(request.params.id);
    const passageId = z.string().uuid().safeParse(request.params.passageId);
    if (!sourceId.success || !passageId.success) {
      return reply.code(400).send({ error: "Source reference is invalid." });
    }

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{ title: string; text_excerpt: string; locator: unknown }>(
        "SELECT s.title, p.text_excerpt, p.locator " +
        "FROM orbit.sources s JOIN orbit.source_passages p " +
        "ON p.source_id = s.id AND p.user_id = s.user_id " +
        "WHERE s.id = $1::uuid AND p.id = $2::uuid LIMIT 1",
        [sourceId.data, passageId.data],
      ),
    );
    if (result.rowCount !== 1) return reply.code(404).send({ error: "Source passage not found." });
    return reply.send({ source: result.rows[0] });
  });

  app.delete("/v1/ai-processing-consent", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    const outcome = await withUser(appPool, session.user.id, async (db) => {
      const revoked = await db.query(
        "UPDATE orbit.ai_processing_consents SET revoked_at = now() " +
        "WHERE user_id = orbit.current_user_id() AND revoked_at IS NULL RETURNING id",
      );
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'cancelled', error_code = 'AI_CONSENT_REVOKED', updated_at = now() " +
        "WHERE status IN ('queued','running')",
      );
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = 'AI_CONSENT_REVOKED', updated_at = now() " +
        "WHERE status = 'processing' AND id IN (" +
        " SELECT import_id FROM orbit.processing_attempts WHERE error_code = 'AI_CONSENT_REVOKED'" +
        ")",
      );
      return revoked.rowCount;
    });

    return reply.send({
      revoked: outcome > 0,
      message: "Automatic processing consent has been withdrawn. Pending suggestions will not be saved.",
    });
  });

}
