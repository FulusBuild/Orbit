import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { createMemoryDedupeKey, withUser } from "@orbit/db";
import { auth } from "../auth.js";
import { appPool } from "../database.js";
import { env } from "../env.js";

const categories = [
  "Personal", "Preferences", "Goals", "Knowledge", "Decisions", "Projects", "Relationships",
] as const;
const statuses = ["candidate", "confirmed", "rejected"] as const;
const listQuerySchema = z.object({
  q: z.string().max(200).optional(),
  status: z.enum(statuses).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const createSchema = z.object({
  content: z.string().trim().min(1).max(10_000),
  category: z.enum(categories).default("Personal"),
});
const updateSchema = z.object({
  content: z.string().trim().min(1).max(10_000).optional(),
  category: z.enum(categories).optional(),
  status: z.enum(["confirmed", "rejected"]).optional(),
}).refine((value) => Object.keys(value).length > 0, "Provide at least one field");

type MemoryQuery = { q?: string; status?: (typeof statuses)[number]; limit?: string };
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
  created_at: string;
  updated_at: string;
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
        `SELECT id, content, category, origin, status, confidence,
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM orbit.memories
         WHERE status <> 'deleted'
           AND ($1::text IS NULL OR to_tsvector('simple', content) @@ plainto_tsquery('simple', $1))
           AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC, id DESC
         LIMIT $3`,
        [q, parsed.data.status ?? null, parsed.data.limit],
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
                created_at::text AS created_at, updated_at::text AS updated_at
         FROM orbit.memories WHERE id = $1::uuid AND status <> 'deleted'`,
        [id.data],
      );
      if (current.rowCount !== 1) return { kind: "missing" as const };

      const old = current.rows[0];
      const content = parsed.data.content ?? old.content;
      const category = parsed.data.category ?? old.category;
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
             last_verified_at = CASE WHEN COALESCE($3, status) = 'confirmed'
                                     THEN now() ELSE last_verified_at END,
             updated_at = now()
         WHERE id = $5::uuid
         RETURNING id, content, category, origin, status, confidence,
                   created_at::text AS created_at, updated_at::text AS updated_at`,
        [content, category, parsed.data.status ?? null, dedupeKey, id.data],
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
}
