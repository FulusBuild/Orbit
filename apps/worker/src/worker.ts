import { createHash, randomUUID } from "node:crypto";
import { createOpenAICompatibleExtractor, estimateTokenCostMicroUsd, ExtractionError, type MemoryCandidate } from "@orbit/ai";
import { createMemoryDedupeKey, normalizeMemoryContent, withUser } from "@orbit/db";
import { PgBoss } from "pg-boss";
import { spawn } from "node:child_process";
import { z } from "zod";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { storage } from "./storage.js";
import { deletionLedger } from "./deletion-ledger.js";
import { assertDeletionLedgerCheckpointProgress, assertDeletionLedgerJobMatchesIntent } from "./deletion-ledger-reconciliation.js";
import { workerPool } from "./database.js";
import { aiConfigured, env } from "./env.js";
import { handleExportJob, handleExportPurgeJob, recoverExportJobs } from "./exports.js";
import { parseFileThroughSandbox } from "./parser-sandbox-client.js";

const QUEUE_NAME = "orbit-extract-memories";
const jobSchema = z.object({
  attemptId: z.string().uuid(),
  userId: z.string().uuid(),
  importId: z.string().uuid(),
}).strict();

const extractor = aiConfigured
  ? createOpenAICompatibleExtractor({
      baseUrl: env.AI_API_BASE_URL!,
      apiKey: env.AI_API_KEY!,
      model: env.AI_MODEL!,
      timeoutMs: env.AI_TIMEOUT_MS,
      maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
      maxInputCharacters: env.AI_MAX_INPUT_CHARACTERS,
      production: env.NODE_ENV === "production",
    })
  : null;

const boss = new PgBoss({
  connectionString: env.QUEUE_DATABASE_URL,
  schema: "pgboss",
  migrate: false,
  schedule: false,
});

boss.on("error", () => {
  process.stderr.write("ORBIT background queue reported an error.\n");
});

type AttemptRecord = {
  id: string;
  user_id: string;
  import_id: string;
  extractor_version: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  updated_at?: string;
  claim_token?: string | null;
  payload: {
    sourceId?: string;
    passageIds?: string[];
  };
};

type PassageRecord = {
  id: string;
  text_excerpt: string;
};

type ProcessInputBase = {
  attemptId: string;
  userId: string;
  importId: string;
  extractorVersion: string;
  sourceId: string;
  sourceStorageKey: string;
  sourceMimeType: string;
  passageIds: string[];
};

type ProcessInput = ProcessInputBase & { claimToken: string };


const requireFromWorker = createRequire(import.meta.url);
const parserOutputSchema = z.object({
  text: z.string().trim().min(1).max(env.AI_MAX_IMPORT_CHARACTERS),
  pageCount: z.number().int().positive().max(100).optional(),
}).strict();

async function readTrustedAttempt(input: z.infer<typeof jobSchema>): Promise<ProcessInputBase | null> {
  // Jobs contain identifiers only; passages and storage metadata are read under owner context.
  const result = await workerPool.query<AttemptRecord>(
    "SELECT id, user_id, import_id, extractor_version, status, payload, updated_at::text AS updated_at " +
    "FROM orbit.processing_attempts WHERE id = $1::uuid LIMIT 1",
    [input.attemptId],
  );

  if (result.rowCount !== 1) return null;
  const attempt = result.rows[0];
  if (attempt.user_id !== input.userId || attempt.import_id !== input.importId) throw new Error("JOB_OWNER_MISMATCH");
  if (attempt.status === "completed" || attempt.status === "cancelled" || attempt.status === "running") return null;

  const sourceId = z.string().uuid().safeParse(attempt.payload?.sourceId);
  const passageIds = attempt.payload?.passageIds === undefined
    ? null
    : z.array(z.string().uuid()).min(1).max(12).safeParse(attempt.payload.passageIds);
  if (!sourceId.success || (passageIds !== null && !passageIds.success)) {
    throw new Error("INVALID_ATTEMPT_PAYLOAD");
  }

  const source = await withUser(workerPool, input.userId, async (db) =>
    db.query<{ storage_key: string; mime_type: string }>(
      "SELECT storage_key, mime_type FROM orbit.sources " +
      "WHERE id = $1::uuid AND import_id = $2::uuid LIMIT 1",
      [sourceId.data, input.importId],
    ),
  { ensureOwner: false });
  if (source.rowCount !== 1) return null;

  return {
    attemptId: attempt.id,
    userId: attempt.user_id,
    importId: attempt.import_id,
    extractorVersion: attempt.extractor_version,
    sourceId: sourceId.data,
    sourceStorageKey: source.rows[0].storage_key,
    sourceMimeType: source.rows[0].mime_type,
    passageIds: passageIds ? passageIds.data : [],
  };
}
async function claimAttempt(input: ProcessInputBase): Promise<ProcessInput | null> {
  const claimToken = randomUUID();
  const result = await withUser(workerPool, input.userId, async (db) =>
    db.query(
      "UPDATE orbit.processing_attempts " +
      "SET status = 'running', claim_token = $2::uuid, attempt_count = attempt_count + 1, " +
      "error_code = NULL, updated_at = now() " +
      "WHERE id = $1::uuid AND import_id = $3::uuid AND status IN ('queued','failed') " +
      "RETURNING id",
      [input.attemptId, claimToken, input.importId],
    ),
  { ensureOwner: false });
  return result.rowCount === 1 ? { ...input, claimToken } : null;
}

async function parseFileInChild(
  buffer: Buffer,
  extension: string,
  signal?: AbortSignal,
): Promise<{ text: string; pageCount?: number }> {
  if (signal?.aborted) throw new Error("DOCUMENT_PARSE_CANCELLED");
  if (buffer.byteLength > 10 * 1024 * 1024) throw new Error("SOURCE_FILE_TOO_LARGE");
  if (!["txt", "md", "json", "docx", "pdf"].includes(extension)) {
    throw new Error("UNSUPPORTED_FILE_TYPE");
  }

  if (env.PARSER_SANDBOX_URL && env.PARSER_SANDBOX_AUTH_TOKEN) {
    return parseFileThroughSandbox(buffer, extension, {
      url: env.PARSER_SANDBOX_URL,
      authToken: env.PARSER_SANDBOX_AUTH_TOKEN,
      timeoutMs: env.PARSER_SANDBOX_TIMEOUT_MS,
      maxCharacters: env.AI_MAX_IMPORT_CHARACTERS,
      signal,
    });
  }
  if (env.NODE_ENV === "production") throw new Error("PARSER_SANDBOX_REQUIRED");

  const directory = await mkdtemp(join(tmpdir(), "orbit-parser-"));
  try {
    const sourcePath = join(directory, "source." + extension);
    await writeFile(sourcePath, buffer, { mode: 0o600, flag: "wx" });
    const sourceMode = import.meta.url.endsWith(".ts") ? "typescript" : "javascript";
    const parserPath = fileURLToPath(new URL(sourceMode === "typescript" ? "./parser-child.ts" : "./parser-child.js", import.meta.url));
    const args = ["--max-old-space-size=192"];
    if (sourceMode === "typescript") args.push("--import", requireFromWorker.resolve("tsx"));
    args.push(parserPath, sourcePath, extension);

    const child = spawn(process.execPath, args, {
      cwd: directory,
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: "production",
      },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });

    let stdout = "";
    let tooMuchOutput = false;
    let timedOut = false;
    let cancelled = false;

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, env.IMPORT_PARSER_TIMEOUT_MS);
      const onAbort = () => {
        cancelled = true;
        child.kill("SIGKILL");
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      if (!child.stdout) {
        cleanup();
        child.kill("SIGKILL");
        rejectExit(new Error("PARSER_STDOUT_UNAVAILABLE"));
        return;
      }
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.length > env.AI_MAX_IMPORT_CHARACTERS * 4) {
          tooMuchOutput = true;
          child.kill("SIGKILL");
        }
      });

      child.once("error", (error) => {
        cleanup();
        rejectExit(error);
      });
      child.once("close", (code, childSignal) => {
        cleanup();
        resolveExit({ code, signal: childSignal });
      });
    });

    if (cancelled || signal?.aborted) throw new Error("DOCUMENT_PARSE_CANCELLED");
    if (timedOut) throw new Error("DOCUMENT_PARSE_TIMEOUT");
    if (tooMuchOutput) throw new Error("PARSED_TEXT_LIMIT_EXCEEDED");
    if (exit.code !== 0) throw new Error("DOCUMENT_PARSE_FAILED");

    let payload: unknown;
    try {
      payload = JSON.parse(stdout);
    } catch {
      throw new Error("DOCUMENT_PARSE_INVALID_OUTPUT");
    }
    const parsed = parserOutputSchema.safeParse(payload);
    if (!parsed.success) throw new Error("DOCUMENT_PARSE_INVALID_OUTPUT");
    return parsed.data;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function splitSourceText(value: string): Array<{ text: string; start: number; end: number }> {
  const result: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + 5_000, value.length);
    if (end < value.length) {
      const boundary = Math.max(value.lastIndexOf("\n", end), value.lastIndexOf(" ", end));
      if (boundary > start + 1_000) end = boundary + 1;
    }
    const text = value.slice(start, end);
    if (text.trim()) result.push({ text, start, end });
    start = end;
  }
  if (result.length === 0 || result.length > 12) throw new Error("SOURCE_PASSAGE_LIMIT_EXCEEDED");
  return result;
}

function sourcePassageHash(text: string): { contentHash: Buffer; dedupeKey: Buffer } {
  const contentHash = createHash("sha256").update(text, "utf8").digest();
  const normalized = normalizeMemoryContent(text);
  const dedupeKey = createHash("sha256")
    .update("orbit-passage:v1\n", "utf8")
    .update(normalized, "utf8")
    .digest();
  return { contentHash, dedupeKey };
}

async function ensurePassages(input: ProcessInput, signal?: AbortSignal): Promise<ProcessInput | null> {
  if (input.passageIds.length > 0) return input;

  const mayParse = await withUser(workerPool, input.userId, async (db) => {
    const attempt = await db.query<{ status: string; claim_token: string | null }>(
      "SELECT status, claim_token FROM orbit.processing_attempts WHERE id = $1::uuid FOR UPDATE",
      [input.attemptId],
    );
    if (attempt.rowCount !== 1 || attempt.rows[0].status !== "running" ||
        attempt.rows[0].claim_token !== input.claimToken) return false;

    const consent = await db.query(
      "SELECT 1 FROM orbit.ai_processing_consents WHERE consent_version = 'ai-processing-v1' AND revoked_at IS NULL LIMIT 1",
    );
    const globalControl = await db.query<{ circuit_open: boolean }>(
      "SELECT circuit_open FROM orbit.ai_global_usage WHERE singleton = true LIMIT 1",
    );
    if (globalControl.rowCount !== 1 || globalControl.rows[0].circuit_open) {
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL, error_code = 'AI_GLOBAL_CIRCUIT_OPEN', updated_at = now() " +
        "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
        [input.attemptId, input.claimToken],
      );
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = 'AI_GLOBAL_CIRCUIT_OPEN', updated_at = now() WHERE id = $1::uuid",
        [input.importId],
      );
      return false;
    }
    if (consent.rowCount !== 1) {
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL, error_code = 'AI_CONSENT_MISSING', updated_at = now() " +
        "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
        [input.attemptId, input.claimToken],
      );
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = 'AI_CONSENT_MISSING', updated_at = now() WHERE id = $1::uuid",
        [input.importId],
      );
      return false;
    }

    await db.query(
      "UPDATE orbit.processing_attempts SET error_code = 'SOURCE_PARSING', updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
      [input.attemptId, input.claimToken],
    );
    return true;
  }, { ensureOwner: false });
  if (!mayParse) return null;

  const extension = input.sourceStorageKey.split(".").pop()?.toLowerCase() ?? "";
  const sourceBuffer = await storage.get(input.sourceStorageKey);
  const parsed = await parseFileInChild(sourceBuffer, extension, signal);
  const passages = splitSourceText(parsed.text);

  return withUser(workerPool, input.userId, async (db) => {
    const attempt = await db.query<{ status: string; error_code: string | null; claim_token: string | null }>(
      "SELECT status, error_code, claim_token FROM orbit.processing_attempts WHERE id = $1::uuid FOR UPDATE",
      [input.attemptId],
    );
    if (attempt.rowCount !== 1 || attempt.rows[0].status !== "running" ||
        attempt.rows[0].error_code !== "SOURCE_PARSING" ||
        attempt.rows[0].claim_token !== input.claimToken) return null;

    const consent = await db.query(
      "SELECT 1 FROM orbit.ai_processing_consents WHERE consent_version = 'ai-processing-v1' AND revoked_at IS NULL LIMIT 1",
    );
    if (consent.rowCount !== 1) {
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'cancelled', claim_token = NULL, error_code = 'AI_CONSENT_REVOKED', updated_at = now() " +
        "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
        [input.attemptId, input.claimToken],
      );
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = 'AI_CONSENT_REVOKED', updated_at = now() WHERE id = $1::uuid",
        [input.importId],
      );
      return null;
    }

    const source = await db.query(
      "SELECT 1 FROM orbit.sources WHERE id = $1::uuid AND import_id = $2::uuid LIMIT 1",
      [input.sourceId, input.importId],
    );
    if (source.rowCount !== 1) {
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'cancelled', claim_token = NULL, error_code = 'SOURCE_DELETED', updated_at = now() " +
        "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
        [input.attemptId, input.claimToken],
      );
      return null;
    }

    const passageIds: string[] = [];
    for (const passage of passages) {
      const passageId = randomUUID();
      passageIds.push(passageId);
      const hash = sourcePassageHash(passage.text);
      await db.query(
        "INSERT INTO orbit.source_passages " +
        "(id, user_id, source_id, locator, text_excerpt, content_hash, dedupe_key) " +
        "VALUES ($1, orbit.current_user_id(), $2, $3::jsonb, $4, $5, $6)",
        [passageId, input.sourceId,
          JSON.stringify({ kind: "character_range", start: passage.start, end: passage.end }),
          passage.text, hash.contentHash, hash.dedupeKey],
      );
    }

    await db.query(
      "UPDATE orbit.processing_attempts SET payload = jsonb_set(payload, '{passageIds}', $2::jsonb, true), " +
      "error_code = NULL, updated_at = now() WHERE id = $1::uuid AND status = 'running' AND claim_token = $3::uuid",
      [input.attemptId, JSON.stringify(passageIds), input.claimToken],
    );
    return { ...input, passageIds };
  }, { ensureOwner: false });
}

function estimateCostMicroUsd(inputTokens: number, outputTokens: number): bigint {
  return estimateTokenCostMicroUsd(inputTokens, outputTokens, {
    inputMicroUsdPerMillionTokens: env.AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS ?? 0,
    outputMicroUsdPerMillionTokens: env.AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS ?? 0,
  });
}
async function prepareAttempt(input: ProcessInput): Promise<
  | { kind: "ready"; passages: PassageRecord[]; estimatedInputTokens: number; usageId: string; reservationDay: string; estimatedCostMicroUsd: string }
  | { kind: "already_done" | "busy" | "consent_missing" | "daily_limit" | "global_limited" }
> {
  return withUser(workerPool, input.userId, async (db) => {
    const attempt = await db.query<{ status: string; claim_token: string | null }>(
      `SELECT status, claim_token FROM orbit.processing_attempts
       WHERE id = $1::uuid AND import_id = $2::uuid FOR UPDATE`,
      [input.attemptId, input.importId],
    );
    if (attempt.rowCount !== 1 || attempt.rows[0].status !== "running" ||
        attempt.rows[0].claim_token !== input.claimToken) {
      return { kind: "already_done" as const };
    }

    const consent = await db.query(
      `SELECT 1 FROM orbit.ai_processing_consents
       WHERE user_id = orbit.current_user_id()
         AND consent_version = 'ai-processing-v1'
         AND revoked_at IS NULL LIMIT 1`,
    );
    if (consent.rowCount !== 1) {
      await db.query(
        `UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL,
          error_code = 'AI_CONSENT_MISSING', updated_at = now()
         WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid`,
        [input.attemptId, input.claimToken],
      );
      await db.query(
        `UPDATE orbit.imports SET status = 'failed', error_code = 'AI_CONSENT_MISSING', updated_at = now()
         WHERE id = $1::uuid`,
        [input.importId],
      );
      return { kind: "consent_missing" as const };
    }

    const passages = await db.query<PassageRecord>(
      `SELECT p.id, p.text_excerpt
       FROM orbit.source_passages p
       JOIN orbit.sources s ON s.id = p.source_id AND s.user_id = p.user_id
       WHERE p.user_id = orbit.current_user_id()
         AND s.import_id = $1::uuid AND s.id = $2::uuid
         AND p.id = ANY($3::uuid[])
       ORDER BY (p.locator->>'start')::integer ASC`,
      [input.importId, input.sourceId, input.passageIds],
    );
    if (passages.rowCount !== input.passageIds.length) throw new Error("SOURCE_PASSAGE_MISMATCH");

    const estimatedInputTokens = passages.rows.reduce(
      (sum, passage) => sum + Buffer.byteLength(passage.text_excerpt, "utf8"), 0,
    ) + 2_000;
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.userId]);
    const usage = await db.query<{ request_count: number; input_tokens: number }>(
      `SELECT count(*)::integer AS request_count, coalesce(sum(input_tokens), 0)::integer AS input_tokens
       FROM orbit.ai_usage WHERE user_id = orbit.current_user_id()
         AND created_at >= date_trunc('day', now())`,
    );
    if (usage.rows[0].request_count >= env.AI_MAX_DAILY_REQUESTS ||
        usage.rows[0].input_tokens + estimatedInputTokens > env.AI_MAX_DAILY_INPUT_TOKENS) {
      await db.query(
        `INSERT INTO orbit.ai_usage
           (user_id, processing_attempt_id, provider_key, model_key, outcome, input_tokens, output_tokens)
         VALUES (orbit.current_user_id(), $2::uuid, 'openai_compatible', $1, 'limited', 0, 0)`,
        [env.AI_MODEL ?? "unconfigured", input.attemptId],
      );
      await db.query(
        `UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL,
          error_code = 'AI_DAILY_LIMIT', updated_at = now()
         WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid`,
        [input.attemptId, input.claimToken],
      );
      await db.query(
        `UPDATE orbit.imports SET status = 'failed', error_code = 'AI_DAILY_LIMIT', updated_at = now()
         WHERE id = $1::uuid`,
        [input.importId],
      );
      return { kind: "daily_limit" as const };
    }

    await db.query(
      "UPDATE orbit.ai_global_usage SET usage_day = current_date, request_count = 0, " +
      "input_tokens = 0, output_tokens = 0, estimated_cost_microusd = 0, updated_at = now() " +
      "WHERE singleton = true AND usage_day < current_date",
    );
    const globalUsage = await db.query<{
      usage_day: string; request_count: number; input_tokens: number;
      estimated_cost_microusd: string; circuit_open: boolean;
    }>(
      "SELECT usage_day::text AS usage_day, request_count::integer AS request_count, " +
      "input_tokens::integer AS input_tokens, estimated_cost_microusd::text AS estimated_cost_microusd, circuit_open " +
      "FROM orbit.ai_global_usage WHERE singleton = true FOR UPDATE",
    );
    if (globalUsage.rowCount !== 1) throw new Error("AI_GLOBAL_LIMIT_ROW_MISSING");

    const estimatedCostMicroUsd = estimateCostMicroUsd(estimatedInputTokens, env.AI_MAX_OUTPUT_TOKENS);
    const globalLimitReached =
      globalUsage.rows[0].request_count >= env.AI_GLOBAL_MAX_DAILY_REQUESTS ||
      globalUsage.rows[0].input_tokens + estimatedInputTokens > env.AI_GLOBAL_MAX_DAILY_INPUT_TOKENS ||
      BigInt(globalUsage.rows[0].estimated_cost_microusd) + estimatedCostMicroUsd >
        BigInt(env.AI_GLOBAL_MAX_DAILY_COST_MICROUSD ?? 0);
    if (globalUsage.rows[0].circuit_open || globalLimitReached) {
      const errorCode = globalUsage.rows[0].circuit_open ? "AI_GLOBAL_CIRCUIT_OPEN" : "AI_GLOBAL_DAILY_LIMIT";
      await db.query(
        "INSERT INTO orbit.ai_usage " +
        "(user_id, processing_attempt_id, provider_key, model_key, outcome, input_tokens, output_tokens, estimated_cost_microusd) " +
        "VALUES (orbit.current_user_id(), $2::uuid, 'openai_compatible', $1, 'limited', 0, 0, 0)",
        [env.AI_MODEL ?? "unconfigured", input.attemptId],
      );
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL, error_code = $2, updated_at = now() " +
        "WHERE id = $1::uuid AND status = 'running' AND claim_token = $3::uuid",
        [input.attemptId, errorCode, input.claimToken],
      );
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = $2, updated_at = now() WHERE id = $1::uuid",
        [input.importId, errorCode],
      );
      return { kind: "global_limited" as const };
    }

    await db.query(
      "UPDATE orbit.ai_global_usage SET request_count = request_count + 1, input_tokens = input_tokens + $1, " +
      "estimated_cost_microusd = estimated_cost_microusd + $2::bigint, updated_at = now() WHERE singleton = true",
      [estimatedInputTokens, estimatedCostMicroUsd.toString()],
    );
    const reservation = await db.query<{ id: string }>(
      `INSERT INTO orbit.ai_usage
         (user_id, processing_attempt_id, provider_key, model_key, input_tokens, output_tokens, estimated_cost_microusd, outcome)
       VALUES (orbit.current_user_id(), $1::uuid, 'openai_compatible', $2, $3, 0, $4::bigint, 'reserved')
       RETURNING id`,
      [input.attemptId, env.AI_MODEL ?? "unconfigured", estimatedInputTokens, estimatedCostMicroUsd.toString()],
    );
    await db.query(
      "UPDATE orbit.processing_attempts SET error_code = NULL, updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
      [input.attemptId, input.claimToken],
    );
    await db.query(
      `UPDATE orbit.imports SET status = 'processing', error_code = NULL, updated_at = now() WHERE id = $1::uuid`,
      [input.importId],
    );
    return {
      kind: "ready" as const, passages: passages.rows, estimatedInputTokens,
      usageId: reservation.rows[0].id, reservationDay: globalUsage.rows[0].usage_day,
      estimatedCostMicroUsd: estimatedCostMicroUsd.toString(),
    };
  }, { ensureOwner: false });
}

async function markFailure(input: ProcessInput, errorCode: string, usageId: string): Promise<void> {
  await withUser(workerPool, input.userId, async (db) => {
    await db.query(
      "UPDATE orbit.ai_usage SET outcome = 'failed' WHERE id = $1::uuid AND user_id = orbit.current_user_id()",
      [usageId],
    );
    const failed = await db.query(
      "UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL, error_code = $2, updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $3::uuid RETURNING id",
      [input.attemptId, errorCode, input.claimToken],
    );
    if (failed.rowCount === 1) {
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = $2, updated_at = now() WHERE id = $1::uuid",
        [input.importId, errorCode],
      );
    }
  }, { ensureOwner: false });
}

async function markUnavailable(input: ProcessInput): Promise<void> {
  await withUser(workerPool, input.userId, async (db) => {
    const failed = await db.query(
      "UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL, error_code = 'AI_NOT_CONFIGURED', updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid RETURNING id",
      [input.attemptId, input.claimToken],
    );
    if (failed.rowCount === 1) {
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = 'AI_NOT_CONFIGURED', updated_at = now() WHERE id = $1::uuid",
        [input.importId],
      );
    }
  }, { ensureOwner: false });
}

async function releaseUnsentReservation(
  input: ProcessInput,
  usageId: string,
  estimatedInputTokens: number,
  estimatedCostMicroUsd: string,
  reservationDay: string,
): Promise<void> {
  await withUser(workerPool, input.userId, async (db) => {
    await db.query(
      "UPDATE orbit.ai_usage SET input_tokens = 0, output_tokens = 0, estimated_cost_microusd = 0, outcome = 'failed' " +
      "WHERE id = $1::uuid AND user_id = orbit.current_user_id()",
      [usageId],
    );
    await db.query(
      "UPDATE orbit.ai_global_usage SET request_count = GREATEST(0, request_count - 1), " +
      "input_tokens = GREATEST(0, input_tokens - $1), " +
      "estimated_cost_microusd = GREATEST(0, estimated_cost_microusd - $2::bigint), updated_at = now() " +
      "WHERE singleton = true AND usage_day = $3::date",
      [estimatedInputTokens, estimatedCostMicroUsd, reservationDay],
    );
    await db.query(
      "UPDATE orbit.processing_attempts SET status = 'cancelled', claim_token = NULL, " +
      "error_code = 'SOURCE_OR_CONSENT_REVOKED', updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
      [input.attemptId, input.claimToken],
    );
  }, { ensureOwner: false });
}

async function markParseFailure(input: ProcessInput, errorCode: string): Promise<void> {
  await withUser(workerPool, input.userId, async (db) => {
    const failed = await db.query(
      "UPDATE orbit.processing_attempts SET status = 'failed', claim_token = NULL, error_code = $2, updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $3::uuid RETURNING id",
      [input.attemptId, errorCode, input.claimToken],
    );
    if (failed.rowCount === 1) {
      await db.query(
        "UPDATE orbit.imports SET status = 'failed', error_code = $2, updated_at = now() WHERE id = $1::uuid",
        [input.importId, errorCode],
      );
    }
  }, { ensureOwner: false });
}

async function persistCandidates(
  input: ProcessInput,
  candidates: MemoryCandidate[],
  usage: { inputTokens: number; outputTokens: number },
  usageId: string,
  estimatedInputTokens: number,
  estimatedCostMicroUsd: string,
  reservationDay: string,
): Promise<boolean> {
  const actualCostMicroUsd = estimateCostMicroUsd(usage.inputTokens, usage.outputTokens).toString();

  return withUser(workerPool, input.userId, async (db) => {
    const attempt = await db.query<{ status: string; claim_token: string | null }>(
      "SELECT status, claim_token FROM orbit.processing_attempts WHERE id = $1::uuid AND import_id = $2::uuid FOR UPDATE",
      [input.attemptId, input.importId],
    );
    if (attempt.rowCount !== 1 || attempt.rows[0].status !== "running" ||
        attempt.rows[0].claim_token !== input.claimToken) {
      await db.query(
        "UPDATE orbit.ai_usage SET input_tokens = $2, output_tokens = $3, outcome = 'failed', estimated_cost_microusd = $4::bigint WHERE id = $1::uuid",
        [usageId, usage.inputTokens, usage.outputTokens, actualCostMicroUsd],
      );
      await db.query(
        "UPDATE orbit.ai_global_usage " +
        "SET input_tokens = GREATEST(0, input_tokens + $1 - $2), " +
        "output_tokens = output_tokens + $3, " +
        "estimated_cost_microusd = GREATEST(0, estimated_cost_microusd + $4::bigint - $5::bigint), updated_at = now() " +
        "WHERE singleton = true AND usage_day = $6::date",
        [usage.inputTokens, estimatedInputTokens, usage.outputTokens, actualCostMicroUsd, estimatedCostMicroUsd, reservationDay],
      );
      return false;
    }

    const stillAvailable = await db.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM orbit.source_passages p " +
      "JOIN orbit.sources s ON s.id = p.source_id AND s.user_id = p.user_id " +
      "WHERE p.user_id = orbit.current_user_id() AND s.id = $1::uuid " +
      "AND s.import_id = $2::uuid AND p.id = ANY($3::uuid[])",
      [input.sourceId, input.importId, input.passageIds],
    );
    if (stillAvailable.rows[0].count !== input.passageIds.length) {
      await db.query(
        "UPDATE orbit.ai_usage SET input_tokens = $2, output_tokens = $3, outcome = 'failed', estimated_cost_microusd = $4::bigint WHERE id = $1::uuid",
        [usageId, usage.inputTokens, usage.outputTokens, actualCostMicroUsd],
      );
      await db.query(
        "UPDATE orbit.ai_global_usage " +
        "SET input_tokens = GREATEST(0, input_tokens + $1 - $2), " +
        "output_tokens = output_tokens + $3, " +
        "estimated_cost_microusd = GREATEST(0, estimated_cost_microusd + $4::bigint - $5::bigint), updated_at = now() " +
        "WHERE singleton = true AND usage_day = $6::date",
        [usage.inputTokens, estimatedInputTokens, usage.outputTokens, actualCostMicroUsd, estimatedCostMicroUsd, reservationDay],
      );
      await db.query(
        "UPDATE orbit.processing_attempts SET status = 'cancelled', claim_token = NULL, error_code = 'SOURCE_DELETED', updated_at = now() " +
        "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
        [input.attemptId, input.claimToken],
      );
      return false;
    }

    await db.query(
      "INSERT INTO orbit.import_stages (user_id, import_id, chunk, extractor_version, stage) " +
      "VALUES (orbit.current_user_id(), $1, 0, $2, 'extract') " +
      "ON CONFLICT (import_id, chunk, extractor_version, stage) DO NOTHING",
      [input.importId, input.extractorVersion],
    );

    for (const candidate of candidates) {
      const dedupeKey = createMemoryDedupeKey(candidate.content);
      const inserted = await db.query<{ id: string }>(
        "INSERT INTO orbit.memories " +
        "(user_id, content, category, origin, status, confidence, dedupe_key) " +
        "VALUES (orbit.current_user_id(), $1, $2, $3, 'candidate', $4, $5) " +
        "ON CONFLICT (user_id, dedupe_key) DO NOTHING RETURNING id",
        [candidate.content, candidate.category, candidate.origin, candidate.confidence, dedupeKey],
      );

      let memoryId = inserted.rows[0]?.id;
      if (!memoryId) {
        const existing = await db.query<{ id: string; status: string }>(
          "SELECT id, status FROM orbit.memories WHERE user_id = orbit.current_user_id() AND dedupe_key = $1 LIMIT 1",
          [dedupeKey],
        );
        if (
          existing.rowCount === 1 &&
          (existing.rows[0].status === "candidate" || existing.rows[0].status === "confirmed")
        ) {
          memoryId = existing.rows[0].id;
        }
      }

      if (memoryId) {
        for (const passageId of candidate.source_passage_ids) {
          await db.query(
            "INSERT INTO orbit.memory_sources (user_id, memory_id, source_passage_id) " +
            "VALUES (orbit.current_user_id(), $1::uuid, $2::uuid) ON CONFLICT DO NOTHING",
            [memoryId, passageId],
          );
        }
      }
    }

    await db.query(
      "UPDATE orbit.ai_usage SET input_tokens = $2, output_tokens = $3, outcome = 'succeeded', estimated_cost_microusd = $4::bigint " +
      "WHERE id = $1::uuid AND user_id = orbit.current_user_id()",
      [usageId, usage.inputTokens, usage.outputTokens, actualCostMicroUsd],
    );
    await db.query(
      "UPDATE orbit.ai_global_usage " +
      "SET input_tokens = GREATEST(0, input_tokens + $1 - $2), " +
      "output_tokens = output_tokens + $3, " +
      "estimated_cost_microusd = GREATEST(0, estimated_cost_microusd + $4::bigint - $5::bigint), updated_at = now() " +
      "WHERE singleton = true AND usage_day = $6::date",
      [usage.inputTokens, estimatedInputTokens, usage.outputTokens, actualCostMicroUsd, estimatedCostMicroUsd, reservationDay],
    );

    await db.query(
      "UPDATE orbit.processing_attempts SET status = 'completed', claim_token = NULL, error_code = NULL, updated_at = now() " +
      "WHERE id = $1::uuid AND status = 'running' AND claim_token = $2::uuid",
      [input.attemptId, input.claimToken],
    );

    const incomplete = await db.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM orbit.processing_attempts WHERE import_id = $1::uuid AND status <> 'completed'",
      [input.importId],
    );
    if (incomplete.rows[0].count === 0) {
      await db.query(
        "UPDATE orbit.imports SET status = 'ready_for_review', error_code = NULL, updated_at = now() WHERE id = $1::uuid",
        [input.importId],
      );
    }
    return true;
  }, { ensureOwner: false });
}

async function processingAttemptAllowed(
  input: ProcessInput,
  includeGlobalCircuit = true,
): Promise<boolean> {
  const globalCircuitClause = includeGlobalCircuit
    ? "AND NOT EXISTS (SELECT 1 FROM orbit.ai_global_usage WHERE singleton = true AND circuit_open = true) "
    : "";
  const result = await withUser(workerPool, input.userId, async (db) =>
    db.query(
      "SELECT 1 FROM orbit.processing_attempts a " +
      "JOIN orbit.ai_processing_consents c ON c.user_id = a.user_id " +
      "AND c.consent_version = 'ai-processing-v1' " +
      "WHERE a.id = $1::uuid AND a.status = 'running' AND a.claim_token = $2::uuid AND c.revoked_at IS NULL " +
      globalCircuitClause +
      "LIMIT 1",
      [input.attemptId, input.claimToken],
    ),
  { ensureOwner: false });
  return result.rowCount === 1;
}

function monitorProcessingAttempt(
  input: ProcessInput,
  controller: AbortController,
  includeGlobalCircuit = true,
): { readonly verificationFailed: boolean; stop: () => Promise<void> } {
  let stopped = false;
  let verificationFailed = false;
  const task = (async () => {
    while (!stopped && !controller.signal.aborted) {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      if (stopped || controller.signal.aborted) return;
      try {
        if (!(await processingAttemptAllowed(input, includeGlobalCircuit))) {
          controller.abort();
          return;
        }
      } catch {
        // Fail closed if the worker can no longer prove that this request is authorised.
        verificationFailed = true;
        controller.abort();
        return;
      }
    }
  })();

  return {
    get verificationFailed() {
      return verificationFailed;
    },
    async stop() {
      stopped = true;
      await task;
    },
  };
}

async function handleJob(rawData: unknown): Promise<void> {
  const parsed = jobSchema.safeParse(rawData);
  if (!parsed.success) throw new Error("INVALID_EXTRACTION_JOB");

  const unclaimedInput = await readTrustedAttempt(parsed.data);
  if (!unclaimedInput) return;
  const input = await claimAttempt(unclaimedInput);
  if (!input) return;

  if (!extractor) {
    await markUnavailable(input);
    return;
  }

  let preparedInput: ProcessInput | null;
  const parserAbort = new AbortController();
  const parserMonitor = monitorProcessingAttempt(input, parserAbort, false);
  try {
    try {
      preparedInput = await ensurePassages(input, parserAbort.signal);
    } catch (error) {
      if (error instanceof Error && error.message === "DOCUMENT_PARSE_CANCELLED" && !parserMonitor.verificationFailed) {
        return;
      }
      try {
        await markParseFailure(
          input,
          parserMonitor.verificationFailed ? "PROCESSING_STATE_CHECK_FAILED" : "DOCUMENT_PARSE_FAILED",
        );
      } catch {
        // A source may have been deleted while parsing. Preserve queue safety.
      }
      if (parserMonitor.verificationFailed) throw new Error("ATTEMPT_STATE_CHECK_FAILED");
      throw new Error("SOURCE_PARSING_FAILED");
    }
  } finally {
    await parserMonitor.stop();
  }
  if (!preparedInput) return;

  const prepared = await prepareAttempt(preparedInput);
  if (prepared.kind !== "ready") return;

  let stillAllowed: boolean;
  try {
    stillAllowed = await processingAttemptAllowed(preparedInput);
  } catch {
    try {
      await markFailure(preparedInput, "AI_STATE_CHECK_FAILED", prepared.usageId);
    } catch {
      // Keep the durable attempt recoverable if the database is unavailable.
    }
    throw new Error("ATTEMPT_STATE_CHECK_FAILED");
  }
  if (!stillAllowed) {
    await releaseUnsentReservation(
      preparedInput,
      prepared.usageId,
      prepared.estimatedInputTokens,
      prepared.estimatedCostMicroUsd,
      prepared.reservationDay,
    );
    return;
  }

  const providerAbort = new AbortController();
  const cancellationMonitor = monitorProcessingAttempt(preparedInput, providerAbort);
  try {
    const result = await extractor.extract(
      prepared.passages.map((passage) => ({ id: passage.id, text: passage.text_excerpt })),
      { signal: providerAbort.signal },
    );
    await persistCandidates(
      preparedInput,
      result.candidates,
      result.usage,
      prepared.usageId,
      prepared.estimatedInputTokens,
      prepared.estimatedCostMicroUsd,
      prepared.reservationDay,
    );
  } catch (error) {
    if (error instanceof ExtractionError && error.code === "cancelled") {
      try {
        await markFailure(
          preparedInput,
          cancellationMonitor.verificationFailed ? "AI_STATE_CHECK_FAILED" : "AI_PROCESSING_CANCELLED",
          prepared.usageId,
        );
      } catch {
        // The attempt's durable cancellation/state transition remains authoritative.
      }
      if (cancellationMonitor.verificationFailed) throw new Error("ATTEMPT_STATE_CHECK_FAILED");
      return;
    }

    const errorCode = error instanceof ExtractionError
      ? "AI_" + error.code.toUpperCase()
      : "AI_PROCESSING_FAILED";
    try {
      await markFailure(preparedInput, errorCode, prepared.usageId);
    } catch {
      // Preserve the queue retry if recording the attempt failure also fails.
    }
    throw new Error("EXTRACTION_ATTEMPT_FAILED");
  } finally {
    await cancellationMonitor.stop();
  }
}


const sourcePurgeJobSchema = z.object({
  purgeId: z.string().uuid(),
  userId: z.string().uuid(),
}).strict();

async function handleSourcePurgeJob(rawData: unknown): Promise<void> {
  const parsed = sourcePurgeJobSchema.safeParse(rawData);
  if (!parsed.success) throw new Error("INVALID_SOURCE_PURGE_JOB");

  const { purgeId, userId } = parsed.data;
  const task = await withUser(workerPool, userId, async (db) => {
    const result = await db.query<{
      storage_key: string;
      status: string;
      updated_at: string;
    }>(
      "SELECT storage_key, status, updated_at::text AS updated_at " +
      "FROM orbit.file_purges WHERE id = $1::uuid FOR UPDATE",
      [purgeId],
    );
    if (result.rowCount !== 1 || result.rows[0].status === "completed") {
      return { kind: "missing_or_done" as const };
    }
    if (result.rows[0].status === "running" && Date.now() - new Date(result.rows[0].updated_at).getTime() < 15 * 60_000) {
      return { kind: "busy" as const };
    }

    await db.query(
      "UPDATE orbit.file_purges SET status = 'running', attempt_count = attempt_count + 1, " +
      "error_code = NULL, updated_at = now() WHERE id = $1::uuid",
      [purgeId],
    );
    return { kind: "ready" as const, storageKey: result.rows[0].storage_key };
  }, { ensureOwner: false });

  if (task.kind !== "ready") return;
  if (!task.storageKey.startsWith(userId + "/")) throw new Error("SOURCE_PURGE_OWNER_MISMATCH");
  try {
    await storage.delete(task.storageKey);
    await withUser(workerPool, userId, async (db) => {
      await db.query(
        "UPDATE orbit.file_purges SET status = 'completed', error_code = NULL, updated_at = now() WHERE id = $1::uuid",
        [purgeId],
      );
    }, { ensureOwner: false });
  } catch {
    await withUser(workerPool, userId, async (db) => {
      await db.query(
        "UPDATE orbit.file_purges SET status = 'failed', error_code = 'SOURCE_FILE_PURGE_FAILED', updated_at = now() WHERE id = $1::uuid",
        [purgeId],
      );
    }, { ensureOwner: false }).catch(() => undefined);
    throw new Error("SOURCE_FILE_PURGE_FAILED");
  }
}


const accountDeletionJobSchema = z.object({
  deletionId: z.string().uuid(),
  userId: z.string().uuid(),
}).strict();

class AccountDeletionClaimLost extends Error {
  constructor() {
    super("ACCOUNT_DELETION_CLAIM_LOST");
    this.name = "AccountDeletionClaimLost";
  }
}

async function refreshAccountDeletionClaim(
  deletionId: string,
  userId: string,
  claimToken: string,
): Promise<void> {
  const refreshed = await workerPool.query(
    "UPDATE orbit.account_deletion_jobs SET updated_at = now() " +
    "WHERE id = $1::uuid AND user_id = $2::uuid AND status = 'running' AND claim_token = $3::uuid " +
    "RETURNING id",
    [deletionId, userId, claimToken],
  );
  if (refreshed.rowCount !== 1) throw new AccountDeletionClaimLost();
}

async function handleAccountDeletionJob(rawData: unknown): Promise<void> {
  const parsed = accountDeletionJobSchema.safeParse(rawData);
  if (!parsed.success) throw new Error("INVALID_ACCOUNT_DELETION_JOB");
  const { deletionId, userId } = parsed.data;
  const claimToken = randomUUID();

  // Each reclaim gets a new token. A delayed worker cannot complete or fail
  // a newer execution after the recovery lease has been replaced.
  const claimed = await workerPool.query<{ user_id: string }>(
    "UPDATE orbit.account_deletion_jobs SET status = 'running', attempt_count = attempt_count + 1, " +
    "claim_token = $3::uuid, error_code = NULL, updated_at = now() " +
    "WHERE id = $1::uuid AND user_id = $2::uuid " +
    "AND (status IN ('queued','failed') OR (status = 'running' AND updated_at < now() - interval '15 minutes')) " +
    "RETURNING user_id",
    [deletionId, userId, claimToken],
  );
  if (claimed.rowCount !== 1) return;

  try {
    await refreshAccountDeletionClaim(deletionId, userId, claimToken);
    // Fence late uploads/exports before enumerating and deleting this account's objects.
    await storage.markUserDeleting(userId);
    const keys = await withUser(workerPool, userId, async (db) => {
      const result = await db.query<{ storage_key: string }>(
        "SELECT storage_key FROM orbit.sources " +
        "WHERE user_id = orbit.current_user_id() AND storage_key NOT LIKE 'inline-text:%' " +
        "UNION SELECT storage_key FROM orbit.exports " +
        "WHERE user_id = orbit.current_user_id() AND storage_key IS NOT NULL " +
        "UNION SELECT storage_key FROM orbit.file_purges " +
        "WHERE user_id = orbit.current_user_id() AND status <> 'completed'",
      );
      return [...new Set(result.rows.map((row) => row.storage_key))];
    }, { ensureOwner: false });

    for (const key of keys) {
      await refreshAccountDeletionClaim(deletionId, userId, claimToken);
      if (!key.startsWith(userId + "/")) {
        throw new Error("ACCOUNT_STORAGE_OWNER_MISMATCH");
      }
      await storage.delete(key);
    }
    // Prefix-wide purge also catches orphaned files created before a DB row committed.
    await storage.deleteUserObjects(userId);

    // Lock the exact execution claim in the same transaction as account removal
    // and completion. A stale worker cannot delete the user or overwrite status.
    await withUser(workerPool, userId, async (db) => {
      const ownership = await db.query(
        "SELECT id FROM orbit.account_deletion_jobs " +
        "WHERE id = $1::uuid AND user_id = $2::uuid AND status = 'running' AND claim_token = $3::uuid " +
        "FOR UPDATE",
        [deletionId, userId, claimToken],
      );
      if (ownership.rowCount !== 1) throw new AccountDeletionClaimLost();

      // Suppression tombstones must not be recreated during permanent deletion.
      await db.query("SELECT set_config('orbit.account_deleting', 'true', true)");
      // If Better Auth did not finish its own hook after the external ledger
      // append, this SECURITY DEFINER helper removes its identity and sessions.
      await db.query("SELECT orbit.delete_auth_user_for_ledger($1::uuid)", [userId]);
      await db.query("DELETE FROM orbit.users WHERE id = orbit.current_user_id()");
      const completed = await db.query(
        "UPDATE orbit.account_deletion_jobs SET status = 'completed', error_code = NULL, " +
        "claim_token = NULL, updated_at = now() " +
        "WHERE id = $1::uuid AND user_id = $2::uuid AND status = 'running' AND claim_token = $3::uuid " +
        "RETURNING id",
        [deletionId, userId, claimToken],
      );
      if (completed.rowCount !== 1) throw new AccountDeletionClaimLost();
    }, { ensureOwner: false });
  } catch (error) {
    if (error instanceof AccountDeletionClaimLost) return;
    await workerPool.query(
      "UPDATE orbit.account_deletion_jobs SET status = 'failed', error_code = 'ACCOUNT_PURGE_FAILED', " +
      "claim_token = NULL, updated_at = now() " +
      "WHERE id = $1::uuid AND user_id = $2::uuid AND status = 'running' AND claim_token = $3::uuid",
      [deletionId, userId, claimToken],
    ).catch(() => undefined);
    throw new Error("ACCOUNT_PURGE_FAILED");
  }
}


async function recoverStorageDeletionFences(): Promise<void> {
  // S3 writes use at most three 30-second attempts. A second purge after a
  // five-minute grace catches an upload that passed its preflight fence,
  // completed after the first prefix purge, and crashed before postflight.
  // The durable job receipt bounds this work to newly completed deletions;
  // never enumerate every permanent owner marker on the periodic timer.
  // Failed prefixes persist a five-minute retry timestamp so a large failing
  // batch cannot starve later completed deletions.
  const skippedIds: string[] = [];
  let failed = false;

  for (let processed = 0; processed < 100; processed += 1) {
    const client = await workerPool.connect();
    let transactionStarted = false;
    let selectedId: string | undefined;
    try {
      await client.query("BEGIN");
      transactionStarted = true;
      const pending = await client.query<{ id: string; user_id: string }>(
        "SELECT id, user_id FROM orbit.account_deletion_jobs " +
        "WHERE status = 'completed' AND storage_fence_verified_at IS NULL " +
        "AND COALESCE(storage_fence_last_attempt_at, updated_at) <= now() - interval '5 minutes' " +
        "AND id <> ALL($1::uuid[]) " +
        "ORDER BY COALESCE(storage_fence_last_attempt_at, updated_at) ASC, id ASC " +
        "LIMIT 1 FOR UPDATE SKIP LOCKED",
        [skippedIds],
      );
      if (pending.rowCount !== 1) {
        await client.query("COMMIT");
        transactionStarted = false;
        break;
      }

      const job = pending.rows[0];
      selectedId = job.id;
      await storage.deleteUserObjects(job.user_id);
      const verified = await client.query(
        "UPDATE orbit.account_deletion_jobs " +
        "SET storage_fence_verified_at = now() " +
        "WHERE id = $1::uuid AND status = 'completed' " +
        "AND storage_fence_verified_at IS NULL RETURNING id",
        [job.id],
      );
      if (verified.rowCount !== 1) {
        throw new Error("STORAGE_DELETION_FENCE_RECEIPT_CONFLICT");
      }

      await client.query("COMMIT");
      transactionStarted = false;
    } catch {
      if (transactionStarted) {
        await client.query("ROLLBACK");
        transactionStarted = false;
      }
      if (!selectedId) {
        throw new Error("STORAGE_DELETION_FENCE_RECOVERY_QUERY_FAILED");
      }
      // Persist the retry timestamp outside the failed purge transaction.
      // This moves a broken owner behind other eligible jobs until the next
      // five-minute retry window instead of starving later jobs.
      const scheduled = await client.query(
        "UPDATE orbit.account_deletion_jobs " +
        "SET storage_fence_last_attempt_at = now() " +
        "WHERE id = $1::uuid AND status = 'completed' " +
        "AND storage_fence_verified_at IS NULL RETURNING id",
        [selectedId],
      );
      if (scheduled.rowCount !== 1) {
        // A second worker may have completed the same prefix purge after this
        // worker rolled back but before its retry timestamp update acquired
        // the row. Treat that receipt as a benign concurrent success.
        const current = await client.query<{
          status: string;
          fence_verified: boolean;
        }>(
          "SELECT status, storage_fence_verified_at IS NOT NULL AS fence_verified " +
          "FROM orbit.account_deletion_jobs WHERE id = $1::uuid",
          [selectedId],
        );
        if (
          current.rowCount === 1 &&
          current.rows[0].status === "completed" &&
          !current.rows[0].fence_verified
        ) {
          throw new Error("STORAGE_DELETION_FENCE_RETRY_SCHEDULE_FAILED");
        }
      }
      skippedIds.push(selectedId);
      if (scheduled.rowCount === 1) failed = true;
    } finally {
      client.release();
    }
  }

  if (failed) throw new Error("STORAGE_DELETION_FENCE_PURGE_FAILED");
}

type LedgerCheckpointRecord = {
  committed_sequence: string;
  last_digest: string;
};

type LedgerEvent = Awaited<
  ReturnType<NonNullable<typeof deletionLedger>["listDeletionIntents"]>
>[number];

async function reconcileDeletionLedgerEvent(event: LedgerEvent): Promise<void> {
  const client = await workerPool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;

    // Serialize worker instances and atomically bind the durable job receipt
    // to the checkpoint. A crash can cause a harmless replay, never a skip.
    const checkpoint = await client.query<LedgerCheckpointRecord>(
      "SELECT committed_sequence::text AS committed_sequence, last_digest " +
      "FROM orbit.deletion_ledger_checkpoint WHERE singleton = true FOR UPDATE",
    );
    if (checkpoint.rowCount !== 1) throw new Error("DELETION_LEDGER_CHECKPOINT_MISSING");
    const committedSequence = Number(checkpoint.rows[0].committed_sequence);
    const lastDigest = checkpoint.rows[0].last_digest;
    // Another worker may already have committed this event while this instance
    // was reading S3. The cursor only advances after its job receipt commits.
    const progress = assertDeletionLedgerCheckpointProgress(
      { sequence: committedSequence, digest: lastDigest },
      event,
    );
    if (progress === "already_committed") {
      await client.query("COMMIT");
      transactionStarted = false;
      return;
    }

    const existing = await client.query<{
      id: string;
      status: string;
      user_id: string;
      ledger_sequence: string | null;
      ledger_digest: string | null;
    }>(
      "SELECT id, status, user_id, ledger_sequence::text AS ledger_sequence, ledger_digest " +
      "FROM orbit.account_deletion_jobs " +
      "WHERE ledger_sequence = $1::bigint OR user_id = $2::uuid " +
      "ORDER BY CASE WHEN ledger_sequence = $1::bigint THEN 0 ELSE 1 END, created_at DESC " +
      "LIMIT 1",
      [event.sequence, event.userId],
    );

    if (existing.rowCount === 1) {
      const job = existing.rows[0];
      assertDeletionLedgerJobMatchesIntent({
        userId: job.user_id,
        ledgerSequence: job.ledger_sequence,
        ledgerDigest: job.ledger_digest,
      }, event);

      const updated = job.status === "completed"
        ? await client.query(
          "UPDATE orbit.account_deletion_jobs SET ledger_sequence = $2::bigint, " +
          "ledger_digest = $3, updated_at = now() WHERE id = $1::uuid RETURNING id",
          [job.id, event.sequence, event.digest],
        )
        : await client.query(
          "UPDATE orbit.account_deletion_jobs SET ledger_sequence = $2::bigint, ledger_digest = $3, " +
          "status = CASE WHEN status IN ('pending_auth_delete','failed') THEN 'queued' ELSE status END, " +
          "error_code = CASE WHEN status IN ('pending_auth_delete','failed') THEN NULL ELSE error_code END, " +
          "updated_at = now() WHERE id = $1::uuid RETURNING id",
          [job.id, event.sequence, event.digest],
        );
      if (updated.rowCount !== 1) throw new Error("DELETION_LEDGER_JOB_MAPPING_CONFLICT");
    } else {
      // New jobs use the deterministic external event UUID as their primary key.
      // The partial unique user index handles an API insert racing this upsert.
      const reconciled = await client.query(
        "INSERT INTO orbit.account_deletion_jobs " +
        "(id, user_id, status, ledger_sequence, ledger_digest) " +
        "VALUES ($1::uuid, $2::uuid, 'queued', $3::bigint, $4) " +
        "ON CONFLICT (user_id) WHERE status <> 'completed' " +
        "DO UPDATE SET ledger_sequence = EXCLUDED.ledger_sequence, " +
        "ledger_digest = EXCLUDED.ledger_digest, " +
        "status = CASE WHEN orbit.account_deletion_jobs.status IN ('pending_auth_delete','failed') " +
        "THEN 'queued' ELSE orbit.account_deletion_jobs.status END, " +
        "error_code = CASE WHEN orbit.account_deletion_jobs.status IN ('pending_auth_delete','failed') " +
        "THEN NULL ELSE orbit.account_deletion_jobs.error_code END, updated_at = now() " +
        "WHERE (orbit.account_deletion_jobs.ledger_sequence IS NULL OR " +
        "orbit.account_deletion_jobs.ledger_sequence = EXCLUDED.ledger_sequence) " +
        "AND (orbit.account_deletion_jobs.ledger_digest IS NULL OR " +
        "orbit.account_deletion_jobs.ledger_digest = EXCLUDED.ledger_digest) " +
        "RETURNING id",
        [event.eventId, event.userId, event.sequence, event.digest],
      );
      if (reconciled.rowCount !== 1) throw new Error("DELETION_LEDGER_JOB_MAPPING_CONFLICT");
    }

    const advanced = await client.query(
      "UPDATE orbit.deletion_ledger_checkpoint " +
      "SET committed_sequence = $1::bigint, last_digest = $2, updated_at = now() " +
      "WHERE singleton = true AND committed_sequence = $3::bigint AND last_digest = $4 " +
      "RETURNING committed_sequence",
      [event.sequence, event.digest, committedSequence, lastDigest],
    );
    if (advanced.rowCount !== 1) throw new Error("DELETION_LEDGER_CHECKPOINT_ADVANCE_CONFLICT");

    await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function reconcileDeletionLedgerJobs(): Promise<void> {
  if (!deletionLedger) return;

  // Complete an interrupted append reservation before reading the committed head.
  await deletionLedger.settlePendingAppend();
  const checkpoint = await workerPool.query<LedgerCheckpointRecord>(
    "SELECT committed_sequence::text AS committed_sequence, last_digest " +
    "FROM orbit.deletion_ledger_checkpoint WHERE singleton = true",
  );
  if (checkpoint.rowCount !== 1) throw new Error("DELETION_LEDGER_CHECKPOINT_MISSING");
  const afterSequence = Number(checkpoint.rows[0].committed_sequence);
  const previousDigest = checkpoint.rows[0].last_digest;
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 ||
      !/^[a-f0-9]{64}$/u.test(previousDigest)) {
    throw new Error("DELETION_LEDGER_CHECKPOINT_INVALID");
  }

  // First use verifies the full chain from genesis. Later cycles verify only
  // the suffix anchored by the worker-only checkpoint. Restore always full-scans.
  const events = await deletionLedger.listDeletionIntents(afterSequence, previousDigest);
  for (const event of events) await reconcileDeletionLedgerEvent(event);
}

async function recoverAccountDeletionJobs(): Promise<void> {
  // Recover a process interruption after the durable beforeDelete receipt but
  // before Better Auth's afterDelete hook could advance the job to queued.
  await workerPool.query(
    "UPDATE orbit.account_deletion_jobs SET status = 'queued', error_code = NULL, updated_at = now() " +
    "WHERE status = 'pending_auth_delete'",
  );
  const pending = await workerPool.query<{ id: string; user_id: string }>(
    "SELECT id, user_id FROM orbit.account_deletion_jobs " +
    "WHERE status IN ('queued','failed') OR (status = 'running' AND updated_at < now() - interval '15 minutes') " +
    "ORDER BY created_at ASC LIMIT 100",
  );
  for (const job of pending.rows) {
    await boss.send("orbit-delete-account", { deletionId: job.id, userId: job.user_id }, {
      retryLimit: 12,
      retryDelay: 60,
      retryBackoff: true,
    });
  }
}

async function recoverSourcePurgeJobs(): Promise<void> {
  const pending = await workerPool.query<{ id: string; user_id: string }>(
    "SELECT id, user_id FROM orbit.file_purges " +
    "WHERE status IN ('queued','failed') OR (status = 'running' AND updated_at < now() - interval '15 minutes') " +
    "ORDER BY created_at ASC LIMIT 100",
  );
  for (const task of pending.rows) {
    await boss.send("orbit-purge-source", { purgeId: task.id, userId: task.user_id }, {
      retryLimit: 8,
      retryDelay: 30,
      retryBackoff: true,
    });
  }
}

async function recoverQueuedAttempts(): Promise<void> {
  const pending = await workerPool.query<AttemptRecord>(
`SELECT id, user_id, import_id, extractor_version, status, payload, claim_token,
            updated_at::text AS updated_at
     FROM orbit.processing_attempts
     WHERE status = 'queued'
        OR (status = 'running' AND updated_at < now() - interval '15 minutes')
     ORDER BY created_at ASC
     LIMIT 100`,
  );

  for (const attempt of pending.rows) {
    const sourceId = attempt.payload?.sourceId;
    const passageIds = attempt.payload?.passageIds;
    const validPassages = passageIds === undefined || (Array.isArray(passageIds) && passageIds.length === 0)
      ? true
      : z.array(z.string().uuid()).min(1).max(12).safeParse(passageIds).success;
    const observedUpdatedAt = attempt.updated_at;
    if (!observedUpdatedAt) continue;

    if (!z.string().uuid().safeParse(sourceId).success || !validPassages) {
      await withUser(workerPool, attempt.user_id, async (db) => {
        const failed = await db.query(
          `UPDATE orbit.processing_attempts
           SET status = 'failed', claim_token = NULL, error_code = 'INVALID_ATTEMPT_PAYLOAD', updated_at = now()
           WHERE id = $1::uuid
             AND status = $2
             AND updated_at = $3::timestamptz
             AND claim_token IS NOT DISTINCT FROM $4::uuid
             AND (status = 'queued' OR (status = 'running' AND updated_at < now() - interval '15 minutes'))
           RETURNING id`,
          [attempt.id, attempt.status, observedUpdatedAt, attempt.claim_token ?? null],
        );
        if (failed.rowCount === 1) {
          await db.query(
            `UPDATE orbit.imports
             SET status = 'failed', error_code = 'INVALID_ATTEMPT_PAYLOAD', updated_at = now()
             WHERE id = $1::uuid`,
            [attempt.import_id],
          );
        }
      }, { ensureOwner: false });
      continue;
    }

    // Recovery may run in multiple worker processes and on a timer. Compare the
    // exact status+timestamp observed above so only one recovery loop can claim
    // this version of the row and enqueue a retry.
    const canRequeue = await withUser(workerPool, attempt.user_id, async (db) => {
      const result = await db.query(
        `UPDATE orbit.processing_attempts
         SET status = 'queued', claim_token = NULL, error_code = NULL, updated_at = now()
         WHERE id = $1::uuid
           AND status = $2
           AND updated_at = $3::timestamptz
           AND claim_token IS NOT DISTINCT FROM $4::uuid
           AND (status = 'queued' OR (status = 'running' AND updated_at < now() - interval '15 minutes'))
         RETURNING id`,
        [attempt.id, attempt.status, observedUpdatedAt, attempt.claim_token ?? null],
      );
      if (result.rowCount !== 1) return false;

      // If a process died after reserving provider usage, preserve that cost and
      // request estimate but close the orphaned reservation before creating the
      // next reservation. The request may already have reached the provider.
      if (attempt.status === 'running') {
        await db.query(
          `UPDATE orbit.ai_usage
           SET outcome = 'failed'
           WHERE processing_attempt_id = $1::uuid
             AND user_id = orbit.current_user_id()
             AND outcome = 'reserved'`,
          [attempt.id],
        );
      }
      return true;
    }, { ensureOwner: false });

    if (canRequeue) {
      await boss.send(QUEUE_NAME, {
        attemptId: attempt.id,
        userId: attempt.user_id,
        importId: attempt.import_id,
      }, {
          retryLimit: 4,
        retryDelay: 30,
        retryBackoff: true,
      });
    }
  }
}

async function main(): Promise<void> {
  await boss.start();
  await boss.work(QUEUE_NAME, { localConcurrency: env.WORKER_CONCURRENCY }, async ([job]) => {
    await handleJob(job.data);
  });

  await boss.work("orbit-export-context", { localConcurrency: 1 }, async ([job]) => {
    await handleExportJob(job.data);
  });
  await boss.work("orbit-purge-export", { localConcurrency: 1 }, async ([job]) => {
    await handleExportPurgeJob(job.data);
  });
  await boss.work("orbit-purge-source", { localConcurrency: 1 }, async ([job]) => {
    await handleSourcePurgeJob(job.data);
  });
  await boss.work("orbit-delete-account", { localConcurrency: 1 }, async ([job]) => {
    await handleAccountDeletionJob(job.data);
  });

  await recoverStorageDeletionFences().catch(() => {
    process.stderr.write("ORBIT retained private-file deletion fences for retry.\\n");
  });
  await recoverQueuedAttempts();
  await recoverExportJobs(boss);
  await recoverSourcePurgeJobs();
  await reconcileDeletionLedgerJobs();
  await recoverAccountDeletionJobs();
  const recoveryTimer = setInterval(() => {
    void Promise.all([reconcileDeletionLedgerJobs(), recoverQueuedAttempts(), recoverExportJobs(boss), recoverSourcePurgeJobs(), recoverAccountDeletionJobs()]).catch(() => {
      process.stderr.write("ORBIT could not recover pending background tasks.\n");
    });
  }, 30_000);
  recoveryTimer.unref();

  // Keep marker enumeration off the 30-second queue/ledger recovery loop.
  const storageFenceTimer = setInterval(() => {
    void recoverStorageDeletionFences().catch(() => {
      process.stderr.write("ORBIT retained private-file deletion fences for retry.\\n");
    });
  }, 5 * 60_000);
  storageFenceTimer.unref();

  process.stdout.write("ORBIT worker started.\n");

  const shutdown = async (signal: string) => {
    process.stdout.write(`ORBIT worker stopping after ${signal}.\n`);
    clearInterval(recoveryTimer);
    clearInterval(storageFenceTimer);
    await boss.stop();
    await workerPool.end();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async () => {
  process.stderr.write("ORBIT worker could not start. Check queue, database and AI configuration.\n");
  await boss.stop().catch(() => undefined);
  await workerPool.end().catch(() => undefined);
  process.exitCode = 1;
});
