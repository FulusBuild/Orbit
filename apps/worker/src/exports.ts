import { createLocalFileStorage } from "@orbit/storage";
import { withUser } from "@orbit/db";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { workerPool } from "./database.js";
import { env } from "./env.js";
import {
  buildPortableContextV1,
  serializePortableContextV1,
  type PortableRelationshipInput,
} from "./portable-context.js";

const EXPORT_QUEUE = "orbit-export-context";
const PURGE_QUEUE = "orbit-purge-export";

const exportJobSchema = z.object({
  exportId: z.string().uuid(),
  userId: z.string().uuid(),
}).strict();

const selectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("all_confirmed") }).strict(),
  z.object({
    mode: z.literal("selected"),
    memoryIds: z.array(z.string().uuid()).min(1).max(1000),
  }).strict(),
]);

type ExportFormat = "markdown" | "json";
type ExportMemory = {
  id: string;
  content: string;
  category: string;
  origin: string;
  status: "candidate" | "confirmed" | "rejected";
  confidence: number | null;
  created_at: string;
  updated_at: string;
  last_verified_at: string | null;
  user_edited_at: string | null;
};
type ExportSource = {
  memory_id: string;
  source_id: string;
  source_title: string;
  source_passage_id: string;
  locator: unknown;
};
type ExportRelationship = PortableRelationshipInput;

type ExportRecord = {
  id: string;
  user_id: string;
  format: ExportFormat;
  status: string;
  selection: unknown;
  storage_key: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

const storage = createLocalFileStorage(env.ORBIT_STORAGE_DIR);

function buildMarkdownExport(generatedAt: string, memories: ExportMemory[], sources: ExportSource[]): string {
  const sourceMap = groupSources(sources);
  const groups = new Map<string, ExportMemory[]>();
  for (const memory of memories) {
    const group = groups.get(memory.category) ?? [];
    group.push(memory);
    groups.set(memory.category, group);
  }

  const lines = [
    "# ORBIT context",
    "",
    `Generated: ${generatedAt}`,
    "",
    "This file contains only memories you confirmed in ORBIT.",
    "",
  ];

  for (const category of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
    lines.push(`## ${category}`, "");
    for (const memory of groups.get(category) ?? []) {
      lines.push(`- ${memory.content}`);
      const sourceLabels = (sourceMap.get(memory.id) ?? [])
        .map((source) => source.title)
        .filter(Boolean);
      if (sourceLabels.length) {
        lines.push(`  - Sources: ${[...new Set(sourceLabels)].join("; ")}`);
      }
      if (memory.last_verified_at) lines.push(`  - Last verified: ${memory.last_verified_at}`);
      lines.push("");
    }
  }

  if (memories.length === 0) lines.push("No confirmed memories were available at the time of export.", "");
  return lines.join("\n");
}

function groupSources(sources: ExportSource[]) {
  const result = new Map<string, Array<{
    id: string;
    title: string;
    passageId: string;
    locator: unknown;
  }>>();

  for (const source of sources) {
    const current = result.get(source.memory_id) ?? [];
    current.push({
      id: source.source_id,
      title: source.source_title,
      passageId: source.source_passage_id,
      locator: source.locator,
    });
    result.set(source.memory_id, current);
  }
  return result;
}

async function setExportFailure(userId: string, exportId: string, code: string): Promise<void> {
  await withUser(workerPool, userId, async (db) => {
    await db.query(
      `UPDATE orbit.exports
       SET status = 'failed', error_code = $2, updated_at = now()
       WHERE id = $1::uuid AND deleted_at IS NULL`,
      [exportId, code],
    );
  }, { ensureOwner: false });
}

export async function handleExportJob(rawData: unknown): Promise<void> {
  const parsed = exportJobSchema.safeParse(rawData);
  if (!parsed.success) throw new Error("INVALID_EXPORT_JOB");
  const { exportId, userId } = parsed.data;

  const snapshot = await withUser(workerPool, userId, async (db) => {
    const rows = await db.query<ExportRecord>(
      `SELECT id, user_id, format, status, selection, storage_key,
              deleted_at::text AS deleted_at, created_at::text AS created_at,
              updated_at::text AS updated_at
       FROM orbit.exports
       WHERE id = $1::uuid AND deleted_at IS NULL
       FOR UPDATE`,
      [exportId],
    );
    if (rows.rowCount !== 1) return { kind: "missing" as const };

    const record = rows.rows[0];
    if (record.status === "completed" && record.storage_key) {
      return { kind: "completed" as const };
    }
    if (record.status === "processing" && Date.now() - new Date(record.updated_at).getTime() < 15 * 60_000) {
      return { kind: "busy" as const };
    }

    const selection = selectionSchema.safeParse(record.selection);
    if (!selection.success) {
      await db.query(
        `UPDATE orbit.exports SET status = 'failed', error_code = 'INVALID_EXPORT_SELECTION',
         updated_at = now() WHERE id = $1::uuid`,
        [exportId],
      );
      return { kind: "failed" as const };
    }

    await db.query(
      `UPDATE orbit.exports SET status = 'processing', error_code = NULL, updated_at = now()
       WHERE id = $1::uuid AND deleted_at IS NULL`,
      [exportId],
    );

    const memories = await db.query<ExportMemory>(
      `SELECT id, content, category, origin, status, confidence,
              created_at::text AS created_at,
              updated_at::text AS updated_at,
              last_verified_at::text AS last_verified_at,
              user_edited_at::text AS user_edited_at
       FROM orbit.memories
       WHERE status = 'confirmed'
         AND (
           $1::boolean = true
           OR id = ANY($2::uuid[])
         )
       ORDER BY category ASC, created_at ASC, id ASC`,
      [
        selection.data.mode === "all_confirmed",
        selection.data.mode === "selected" ? selection.data.memoryIds : [],
      ],
    );

    if (selection.data.mode === "selected" && memories.rowCount !== selection.data.memoryIds.length) {
      await db.query(
        `UPDATE orbit.exports SET status = 'failed', error_code = 'EXPORT_SELECTION_CHANGED',
         updated_at = now() WHERE id = $1::uuid`,
        [exportId],
      );
      return { kind: "failed" as const };
    }

    const ids = memories.rows.map((memory) => memory.id);
    const sourceRows = ids.length === 0
      ? { rows: [] as ExportSource[] }
      : await db.query<ExportSource>(
          `SELECT ms.memory_id, s.id AS source_id, s.title AS source_title,
                  sp.id AS source_passage_id, sp.locator
           FROM orbit.memory_sources ms
           JOIN orbit.source_passages sp
             ON sp.id = ms.source_passage_id AND sp.user_id = ms.user_id
           JOIN orbit.sources s
             ON s.id = sp.source_id AND s.user_id = sp.user_id
           WHERE ms.user_id = orbit.current_user_id()
             AND ms.memory_id = ANY($1::uuid[])
           ORDER BY s.title ASC, sp.id ASC`,
          [ids],
        );

    const relationshipRows = ids.length === 0
      ? { rows: [] as ExportRelationship[] }
      : await db.query<ExportRelationship>(
          `SELECT memory_a::text AS memory_a, memory_b::text AS memory_b,
                  kind, resolved_at::text AS resolved_at
           FROM orbit.memory_conflicts
           WHERE user_id = orbit.current_user_id()
             AND memory_a = ANY($1::uuid[])
             AND memory_b = ANY($1::uuid[])
           ORDER BY memory_a, memory_b`,
          [ids],
        );

    return {
      kind: "ready" as const,
      record,
      selection: selection.data,
      memories: memories.rows,
      sources: sourceRows.rows,
      relationships: relationshipRows.rows,
    };
  }, { ensureOwner: false });

  if (snapshot.kind !== "ready") return;

  const generatedAt = new Date().toISOString();
  const output = snapshot.record.format === "markdown"
    ? buildMarkdownExport(generatedAt, snapshot.memories, snapshot.sources)
    : serializePortableContextV1(buildPortableContextV1(
        generatedAt,
        snapshot.memories,
        snapshot.sources,
        snapshot.relationships,
      ));

  let storageKey: string;
  try {
    storageKey = await storage.put({
      userId,
      exportId,
      format: snapshot.record.format,
      content: output,
    });
  } catch {
    await setExportFailure(userId, exportId, "EXPORT_STORAGE_FAILED");
    throw new Error("EXPORT_STORAGE_FAILED");
  }

  try {
    const committed = await withUser(workerPool, userId, async (db) => {
      const currentExport = await db.query(
        "SELECT id FROM orbit.exports WHERE id = $1::uuid AND deleted_at IS NULL FOR UPDATE",
        [exportId],
      );
      if (currentExport.rowCount !== 1) return false;

      const currentMemories = await db.query<ExportMemory>(
        `SELECT id, content, category, origin, status, confidence,
                created_at::text AS created_at,
                updated_at::text AS updated_at,
                last_verified_at::text AS last_verified_at,
                user_edited_at::text AS user_edited_at
         FROM orbit.memories
         WHERE status = 'confirmed'
           AND ($1::boolean = true OR id = ANY($2::uuid[]))
         ORDER BY category ASC, created_at ASC, id ASC`,
        [snapshot.selection.mode === "all_confirmed",
         snapshot.selection.mode === "selected" ? snapshot.selection.memoryIds : []],
      );

      const currentIds = currentMemories.rows.map((memory) => memory.id);
      const sourceRows = currentIds.length === 0
        ? { rows: [] as ExportSource[] }
        : await db.query<ExportSource>(
            `SELECT ms.memory_id, s.id AS source_id, s.title AS source_title,
                    sp.id AS source_passage_id, sp.locator
             FROM orbit.memory_sources ms
             JOIN orbit.source_passages sp
               ON sp.id = ms.source_passage_id AND sp.user_id = ms.user_id
             JOIN orbit.sources s
               ON s.id = sp.source_id AND s.user_id = sp.user_id
             WHERE ms.user_id = orbit.current_user_id()
               AND ms.memory_id = ANY($1::uuid[])
             ORDER BY s.title ASC, sp.id ASC`,
            [currentIds],
          );

      const relationshipRows = currentIds.length === 0
        ? { rows: [] as ExportRelationship[] }
        : await db.query<ExportRelationship>(
            `SELECT memory_a::text AS memory_a, memory_b::text AS memory_b,
                    kind, resolved_at::text AS resolved_at
             FROM orbit.memory_conflicts
             WHERE user_id = orbit.current_user_id()
               AND memory_a = ANY($1::uuid[])
               AND memory_b = ANY($1::uuid[])
             ORDER BY memory_a, memory_b`,
            [currentIds],
          );

      const snapshotChanged =
        JSON.stringify(currentMemories.rows) !== JSON.stringify(snapshot.memories) ||
        JSON.stringify(sourceRows.rows) !== JSON.stringify(snapshot.sources) ||
        JSON.stringify(relationshipRows.rows) !== JSON.stringify(snapshot.relationships);
      if (snapshotChanged) {
        await db.query(
          "UPDATE orbit.exports SET status = 'failed', error_code = 'EXPORT_DATA_CHANGED_DURING_GENERATION', updated_at = now() " +
          "WHERE id = $1::uuid AND deleted_at IS NULL",
          [exportId],
        );
        return false;
      }

      const update = await db.query(
        `UPDATE orbit.exports
         SET status = 'completed', storage_key = $2, error_code = NULL, updated_at = now()
         WHERE id = $1::uuid AND deleted_at IS NULL
         RETURNING id`,
        [exportId, storageKey],
      );
      return update.rowCount === 1;
    }, { ensureOwner: false, isolationLevel: "serializable" });

    if (!committed) {
      await storage.delete(storageKey);
    }
  } catch (error) {
    await storage.delete(storageKey).catch(() => undefined);
    const isSerializationFailure =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "40001";
    const failureCode = isSerializationFailure
      ? "EXPORT_CONCURRENT_CHANGE"
      : "EXPORT_COMMIT_FAILED";
    await setExportFailure(userId, exportId, failureCode).catch(() => undefined);
    throw new Error(failureCode);
  }
}

export async function handleExportPurgeJob(rawData: unknown): Promise<void> {
  const parsed = exportJobSchema.safeParse(rawData);
  if (!parsed.success) throw new Error("INVALID_EXPORT_PURGE_JOB");
  const { exportId, userId } = parsed.data;

  const key = await withUser(workerPool, userId, async (db) => {
    const result = await db.query<{ storage_key: string | null }>(
      `SELECT storage_key FROM orbit.exports
       WHERE id = $1::uuid AND deleted_at IS NOT NULL
       LIMIT 1`,
      [exportId],
    );
    return result.rows[0]?.storage_key ?? null;
  }, { ensureOwner: false });

  if (!key) return;
  await storage.delete(key);
  await withUser(workerPool, userId, async (db) => {
    await db.query(
      `UPDATE orbit.exports SET storage_key = NULL, updated_at = now()
       WHERE id = $1::uuid AND deleted_at IS NOT NULL`,
      [exportId],
    );
  }, { ensureOwner: false });
}

export async function recoverExportJobs(boss: PgBoss): Promise<void> {
  const exports = await workerPool.query<{ id: string; user_id: string }>(
    `SELECT id, user_id
     FROM orbit.exports
     WHERE deleted_at IS NULL
       AND (
         status = 'queued'
         OR (status = 'processing' AND updated_at < now() - interval '15 minutes')
       )
     ORDER BY created_at ASC
     LIMIT 100`,
  );

  for (const record of exports.rows) {
    await boss.send(EXPORT_QUEUE, { exportId: record.id, userId: record.user_id }, {
      retryLimit: 4,
      retryDelay: 30,
      retryBackoff: true,
    });
  }

  const purges = await workerPool.query<{ id: string; user_id: string }>(
    `SELECT id, user_id
     FROM orbit.exports
     WHERE deleted_at IS NOT NULL AND storage_key IS NOT NULL
     ORDER BY updated_at ASC
     LIMIT 100`,
  );

  for (const record of purges.rows) {
    await boss.send(PURGE_QUEUE, { exportId: record.id, userId: record.user_id }, {
      retryLimit: 8,
      retryDelay: 30,
      retryBackoff: true,
    });
  }
}
