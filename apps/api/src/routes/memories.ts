import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { createMemoryDedupeKey, withUser } from "@orbit/db";
import { DEFAULT_MEMORY_CATEGORY, MEMORY_CATEGORIES } from "@orbit/context/categories";
import { auth } from "../auth.js";
import { appPool } from "../database.js";
import { env } from "../env.js";

const categories = MEMORY_CATEGORIES;
const statuses = ["candidate", "confirmed", "rejected"] as const;
const listQuerySchema = z.object({
  q: z.string().max(200).optional(),
  status: z.enum(statuses).optional(),
  category: z.enum(categories).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const createSchema = z.object({
  content: z.string().trim().min(1).max(10_000),
  category: z.enum(categories).default(DEFAULT_MEMORY_CATEGORY),
});
const bulkSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(100),
  action: z.enum(["confirm", "reject"]),
}).strict();
const updateSchema = z.object({
  content: z.string().trim().min(1).max(10_000).optional(),
  category: z.enum(categories).optional(),
  status: z.enum(["confirmed", "rejected"]).optional(),
}).refine((value) => Object.keys(value).length > 0, "Provide at least one field");
const memoryPairSchema = z.object({
  memoryIds: z.array(z.string().uuid()).length(2).refine((ids) => ids[0] !== ids[1]),
});
const createMemoryConflictSchema = memoryPairSchema.extend({
  kind: z.enum(["duplicate", "conflict"]),
});

type MemoryQuery = { q?: string; status?: (typeof statuses)[number]; category?: (typeof categories)[number]; limit?: string };
type MemoryParams = { id: string };
const memoryIdSchema = z.string().uuid();
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
type MemoryRow = {
  id: string;
  content: string;
  category: string;
  origin: string;
  status: (typeof statuses)[number];
  confidence: number | null;
  last_verified_at: string | null;
  user_edited_at: string | null;
  created_at: string;
  updated_at: string;
  sources?: Array<{ sourceId: string; title: string; passageId: string; locator: unknown }>;
  similar_memories?: Array<{
    id: string;
    content: string;
    status: "candidate" | "confirmed";
    similarity: number;
  }>;
};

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

export async function registerMemoryRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: MemoryQuery }>("/v1/memories", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;

    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Search options are invalid." });

    const q = parsed.data.q?.trim() || null;
    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<MemoryRow>(
        `SELECT m.id, m.content, m.category, m.origin, m.status, m.confidence,
                m.last_verified_at::text AS last_verified_at,
                m.user_edited_at::text AS user_edited_at,
                m.created_at::text AS created_at, m.updated_at::text AS updated_at,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'sourceId', s.id,
                    'title', s.title,
                    'passageId', sp.id,
                    'locator', sp.locator
                  ) ORDER BY s.title)
                  FROM orbit.memory_sources ms
                  JOIN orbit.source_passages sp
                    ON sp.id = ms.source_passage_id AND sp.user_id = ms.user_id
                  JOIN orbit.sources s
                    ON s.id = sp.source_id AND s.user_id = sp.user_id
                  WHERE ms.user_id = m.user_id AND ms.memory_id = m.id
                ), '[]'::json) AS sources,
                CASE WHEN m.status = 'candidate' THEN COALESCE((
                  SELECT json_agg(json_build_object(
                    'id', near_match.id,
                    'content', near_match.content,
                    'status', near_match.status,
                    'similarity', round(near_match.score::numeric, 3)
                  ) ORDER BY near_match.score DESC, near_match.created_at DESC)
                  FROM (
                    SELECT related.id, related.content, related.status, related.created_at,
                           similarity(related.content, m.content) AS score
                    FROM orbit.memories related
                    WHERE related.user_id = m.user_id
                      AND related.id <> m.id
                      AND related.status IN ('candidate','confirmed')
                      AND related.content % m.content
                      AND similarity(related.content, m.content) >= 0.45
                    ORDER BY score DESC, related.created_at DESC
                    LIMIT 3
                  ) near_match
                ), '[]'::json) ELSE '[]'::json END AS similar_memories
         FROM orbit.memories m
         WHERE m.status <> 'deleted'
           AND ($1::text IS NULL OR to_tsvector('simple', m.content) @@ plainto_tsquery('simple', $1))
           AND ($2::text IS NULL OR m.status = $2)
           AND ($3::text IS NULL OR m.category = $3)
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT $4`,
        [q, parsed.data.status ?? null, parsed.data.category ?? null, parsed.data.limit],
      ),
    );
    return reply.send({ memories: result.rows });
  });

  app.post<{ Body: unknown }>("/v1/memories", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter a memory and choose a valid category." });

    const dedupeKey = createMemoryDedupeKey(parsed.data.content);
    const result = await withUser(appPool, session.user.id, async (db) => {
      const inserted = await db.query<MemoryRow>(
        `INSERT INTO orbit.memories
           (user_id, content, category, origin, status, dedupe_key, last_verified_at)
         VALUES (orbit.current_user_id(), $1, $2, 'user_written', 'confirmed', $3, now())
         ON CONFLICT (user_id, dedupe_key) DO NOTHING
         RETURNING id, content, category, origin, status, confidence,
                   last_verified_at::text AS last_verified_at,
                   user_edited_at::text AS user_edited_at,
                   created_at::text AS created_at, updated_at::text AS updated_at`,
        [parsed.data.content, parsed.data.category, dedupeKey],
      );

      if (inserted.rowCount === 1) return { created: true, memory: inserted.rows[0] };

      const existing = await db.query<Pick<MemoryRow, "id" | "status">>(
        `SELECT id, status FROM orbit.memories
         WHERE user_id = orbit.current_user_id() AND dedupe_key = $1`,
        [dedupeKey],
      );
      if (existing.rowCount === 1) return { created: false, duplicate: true, memory: existing.rows[0] };
      return { created: false, suppressed: true };
    });

    if (result.created) return reply.code(201).send(result);
    if ("duplicate" in result) return reply.code(409).send({ error: "You already saved this memory.", ...result });
    return reply.code(409).send({ error: "This information was previously rejected or deleted. Edit it before saving again." });
  });

  app.patch<{ Params: MemoryParams; Body: unknown }>("/v1/memories/:id", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;
    const id = memoryIdSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Memory ID is invalid." });

    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter a valid change." });

    const outcome = await withUser(appPool, session.user.id, async (db) => {
      const current = await db.query<MemoryRow>(
        `SELECT id, content, category, origin, status, confidence,
                last_verified_at::text AS last_verified_at,
                user_edited_at::text AS user_edited_at,
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM orbit.memories WHERE id = $1::uuid AND status <> 'deleted'`,
        [id.data],
      );
      if (current.rowCount !== 1) return { kind: "missing" as const };

      const old = current.rows[0];
      const content = parsed.data.content ?? old.content;
      const category = parsed.data.category ?? old.category;
      // Editing is curation, not verification. Keep the original extraction
      // origin; user_edited_at records the later user-authored change.
      const dedupeKey = createMemoryDedupeKey(content);

      if (content !== old.content) {
        const duplicate = await db.query(
          `SELECT 1 FROM orbit.memories
           WHERE user_id = orbit.current_user_id() AND dedupe_key = $1 AND id <> $2::uuid`,
          [dedupeKey, id.data],
        );
        if (duplicate.rowCount) return { kind: "duplicate" as const };
      }

      const updated = await db.query<MemoryRow>(
        `UPDATE orbit.memories
         SET content = $1, category = $2, status = COALESCE($3, status),
             dedupe_key = $4,
             user_edited_at = CASE WHEN $6::boolean THEN now() ELSE user_edited_at END,
             last_verified_at = CASE WHEN $3::text = 'confirmed'
                                     THEN now() ELSE last_verified_at END,
             updated_at = now()
         WHERE id = $5::uuid
         RETURNING id, content, category, origin, status, confidence,
                   last_verified_at::text AS last_verified_at,
                   user_edited_at::text AS user_edited_at,
                   created_at::text AS created_at, updated_at::text AS updated_at`,
        [content, category, parsed.data.status ?? null, dedupeKey, id.data,
         content !== old.content || category !== old.category],
      );
      return { kind: "updated" as const, memory: updated.rows[0] };
    });

    if (outcome.kind === "missing") return reply.code(404).send({ error: "Memory not found." });
    if (outcome.kind === "duplicate") return reply.code(409).send({ error: "Another memory already contains this information." });
    return reply.send({ memory: outcome.memory });
  });

  app.delete<{ Params: MemoryParams }>("/v1/memories/:id", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;
    const id = memoryIdSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: "Memory ID is invalid." });

    const deleted = await withUser(appPool, session.user.id, async (db) =>
      db.query(
        "DELETE FROM orbit.memories WHERE id = $1::uuid AND status <> 'deleted' RETURNING id",
        [id.data],
      ),
    );

    if (deleted.rowCount !== 1) return reply.code(404).send({ error: "Memory not found." });
    return reply.code(204).send();
  });
  app.post<{ Body: unknown }>("/v1/memories/bulk", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;
    const parsed = bulkSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose up to 100 valid suggestions and an action." });

    const ids = [...new Set(parsed.data.ids)];
    const status = parsed.data.action === "confirm" ? "confirmed" : "rejected";
    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query<{ id: string }>(
        "UPDATE orbit.memories SET status = $1, " +
        "last_verified_at = CASE WHEN $1 = 'confirmed' THEN now() ELSE last_verified_at END, " +
        "updated_at = now() WHERE id = ANY($2::uuid[]) AND status = 'candidate' RETURNING id",
        [status, ids],
      ),
    );
    return reply.send({ updatedCount: result.rowCount, action: parsed.data.action });
  });

  app.get("/v1/memory-conflicts", async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return;

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query(
        `SELECT c.memory_a::text AS memory_a,
                c.memory_b::text AS memory_b,
                c.kind,
                ma.content AS memory_a_content,
                ma.status AS memory_a_status,
                mb.content AS memory_b_content,
                mb.status AS memory_b_status
         FROM orbit.memory_conflicts c
         JOIN orbit.memories ma
           ON ma.id = c.memory_a AND ma.user_id = c.user_id
         JOIN orbit.memories mb
           ON mb.id = c.memory_b AND mb.user_id = c.user_id
         WHERE c.user_id = orbit.current_user_id()
           AND c.resolved_at IS NULL
         ORDER BY c.memory_a, c.memory_b`,
      ),
    );
    return reply.send({ conflicts: result.rows });
  });

  app.post<{ Body: unknown }>("/v1/memory-conflicts", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    const parsed = createMemoryConflictSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Choose two different memories and a relationship." });
    }
    const [memoryA, memoryB] = [...parsed.data.memoryIds].sort();

    const conflict = await withUser(appPool, session.user.id, async (db) => {
      const memories = await db.query(
        `SELECT id FROM orbit.memories
         WHERE id = ANY($1::uuid[]) AND status IN ('candidate','confirmed')`,
        [[memoryA, memoryB]],
      );
      if (memories.rowCount !== 2) return null;

      await db.query(
        `INSERT INTO orbit.memory_conflicts (user_id, memory_a, memory_b, kind)
         VALUES (orbit.current_user_id(), $1::uuid, $2::uuid, $3)
         ON CONFLICT (memory_a, memory_b)
         DO UPDATE SET kind = EXCLUDED.kind, resolved_at = NULL`,
        [memoryA, memoryB, parsed.data.kind],
      );

      const result = await db.query(
        `SELECT c.memory_a::text AS memory_a,
                c.memory_b::text AS memory_b,
                c.kind,
                ma.content AS memory_a_content,
                ma.status AS memory_a_status,
                mb.content AS memory_b_content,
                mb.status AS memory_b_status
         FROM orbit.memory_conflicts c
         JOIN orbit.memories ma
           ON ma.id = c.memory_a AND ma.user_id = c.user_id
         JOIN orbit.memories mb
           ON mb.id = c.memory_b AND mb.user_id = c.user_id
         WHERE c.user_id = orbit.current_user_id()
           AND c.memory_a = $1::uuid AND c.memory_b = $2::uuid`,
        [memoryA, memoryB],
      );
      return result.rows[0] ?? null;
    });

    if (!conflict) return reply.code(404).send({ error: "Choose two memories that still exist and belong to you." });
    return reply.code(201).send({ conflict });
  });

  app.post<{ Body: unknown }>("/v1/memory-conflicts/resolve", async (request, reply) => {
    if (!requireTrustedOrigin(request, reply)) return;
    const session = await requireSession(request, reply);
    if (!session) return;

    const parsed = memoryPairSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose two different memories to mark reviewed." });
    const [memoryA, memoryB] = [...parsed.data.memoryIds].sort();

    const result = await withUser(appPool, session.user.id, async (db) =>
      db.query(
        `UPDATE orbit.memory_conflicts
         SET resolved_at = COALESCE(resolved_at, now())
         WHERE user_id = orbit.current_user_id()
           AND memory_a = $1::uuid AND memory_b = $2::uuid
         RETURNING memory_a`,
        [memoryA, memoryB],
      ),
    );
    if (result.rowCount !== 1) return reply.code(404).send({ error: "This conflict is no longer available." });
    return reply.send({ reviewed: true });
  });

}
