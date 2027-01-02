import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_CATEGORIES } from "./categories.js";
import {
  PORTABLE_CONTEXT_FORMAT,
  PORTABLE_CONTEXT_SCHEMA_VERSION,
  buildPortableContextV1,
  portableContextV1Schema,
  serializePortableContextV1,
} from "./portable-context.js";

const generatedAt = "2026-12-31T12:00:00.000Z";
const firstId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const sourceId = "33333333-3333-4333-8333-333333333333";
const passageId = "44444444-4444-4444-8444-444444444444";

function memory(overrides: Partial<{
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
}> = {}) {
  return {
    id: firstId,
    content: "I prefer concise project notes.",
    category: "Preferences",
    origin: "stated",
    status: "confirmed" as const,
    confidence: 0.97,
    created_at: generatedAt,
    updated_at: generatedAt,
    last_verified_at: generatedAt,
    user_edited_at: null,
    ...overrides,
  };
}

test("extraction benchmark schema uses the same canonical category vocabulary", async () => {
  const schemaPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../benchmarks/extraction/candidate.schema.json",
  );
  const schema = JSON.parse(await readFile(schemaPath, "utf8")) as {
    properties?: {
      candidates?: {
        items?: {
          properties?: {
            category?: { enum?: string[] };
          };
        };
      };
    };
  };
  assert.deepEqual(
    schema.properties?.candidates?.items?.properties?.category?.enum,
    [...MEMORY_CATEGORIES],
    "The benchmark schema must not drift from the runtime category vocabulary.",
  );
});

test("published portable JSON Schema matches the runtime envelope and categories", async () => {
  const schemaPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../schemas/portable-context-v1.schema.json",
  );
  const schema = JSON.parse(await readFile(schemaPath, "utf8")) as {
    properties?: {
      format?: { const?: string };
      schemaVersion?: { const?: number };
      memories?: {
        uniqueItems?: boolean;
        items?: {
          properties?: {
            category?: { enum?: string[] };
          };
        };
      };
      relationships?: {
        uniqueItems?: boolean;
        items?: {
          allOf?: Array<{
            if?: { properties?: { status?: { const?: string } } };
            then?: { properties?: { resolvedAt?: { type?: string } } };
          }>;
        };
      };
    };
  };
  assert.equal(schema.properties?.format?.const, PORTABLE_CONTEXT_FORMAT);
  assert.equal(schema.properties?.schemaVersion?.const, PORTABLE_CONTEXT_SCHEMA_VERSION);
  assert.deepEqual(
    schema.properties?.memories?.items?.properties?.category?.enum,
    [...MEMORY_CATEGORIES],
  );
  assert.equal(schema.properties?.memories?.uniqueItems, true);
  assert.equal(schema.properties?.relationships?.uniqueItems, true);
  assert.equal(schema.properties?.relationships?.items?.allOf?.length, 2);
  assert.equal(schema.properties?.relationships?.items?.allOf?.[0]?.then?.properties?.resolvedAt?.type, "string");
  assert.equal(schema.properties?.relationships?.items?.allOf?.[1]?.then?.properties?.resolvedAt?.type, "null");
});

test("portable context preserves IDs, trust, origin, timestamps and source provenance", () => {
  const editedAt = "2026-12-30T11:00:00.000Z";
  const context = buildPortableContextV1(
    generatedAt,
    [
      memory({ user_edited_at: editedAt }),
      memory({
        id: secondId,
        content: "I am working on a long-term personal project.",
        category: "Projects",
        origin: "inferred",
        status: "candidate",
        confidence: 0.73,
        last_verified_at: null,
      }),
    ],
    [{
      memory_id: firstId,
      source_id: sourceId,
      source_title: "Project notes",
      source_passage_id: passageId,
      locator: { kind: "character_range", start: 10, end: 42 },
    }],
    [{
      memory_a: firstId,
      memory_b: secondId,
      kind: "conflict",
      resolved_at: null,
    }],
  );

  assert.equal(context.format, "application/vnd.orbit.context+json");
  assert.equal(context.schemaVersion, 1);
  assert.equal(context.memories[0].id, firstId);
  assert.equal(context.memories[0].origin, "stated");
  assert.equal(context.memories[0].reviewStatus, "confirmed");
  assert.equal(context.memories[0].userEditedAt, editedAt);
  assert.equal(context.memories[1].reviewStatus, "candidate");
  assert.deepEqual(context.memories[0].sources[0], {
    id: sourceId,
    title: "Project notes",
    passageId,
    locator: { kind: "character_range", start: 10, end: 42 },
  });
  assert.deepEqual(context.relationships[0], {
    memoryIds: [firstId, secondId],
    kind: "conflict",
    status: "open",
    resolvedAt: null,
  });
});

test("portable context JSON round-trips through the versioned runtime schema", () => {
  const context = buildPortableContextV1(generatedAt, [memory()], [], []);
  const serialized = serializePortableContextV1(context);
  const parsed = portableContextV1Schema.parse(JSON.parse(serialized));
  assert.deepEqual(parsed, context);
  assert.equal(
    portableContextV1Schema.safeParse({ ...context, unexpected: true }).success,
    false,
    "The runtime contract must reject unknown envelope fields.",
  );
});

test("portable context rejects timestamps that are not ISO date-times", () => {
  const context = buildPortableContextV1(generatedAt, [memory()], [], []);
  const invalid = { ...context, generatedAt: "not-a-date" };
  assert.equal(portableContextV1Schema.safeParse(invalid).success, false);
});

test("portable context rejects relationships outside the selected context", () => {
  const foreignId = randomUUID();
  assert.throws(() => buildPortableContextV1(
    generatedAt,
    [memory()],
    [],
    [{
      memory_a: firstId,
      memory_b: foreignId,
      kind: "duplicate",
      resolved_at: null,
    }],
  ));
});

test("portable context rejects unsorted and repeated relationship pairs", () => {
  const context = buildPortableContextV1(
    generatedAt,
    [memory(), memory({ id: secondId })],
    [],
    [{
      memory_a: firstId,
      memory_b: secondId,
      kind: "duplicate",
      resolved_at: null,
    }],
  );
  const unsorted = {
    ...context,
    relationships: [{
      ...context.relationships[0],
      memoryIds: [secondId, firstId] as [string, string],
    }],
  };
  assert.equal(portableContextV1Schema.safeParse(unsorted).success, false);

  assert.throws(() => buildPortableContextV1(
    generatedAt,
    [memory(), memory({ id: secondId })],
    [],
    [
      { memory_a: firstId, memory_b: secondId, kind: "duplicate", resolved_at: null },
      { memory_a: firstId, memory_b: secondId, kind: "conflict", resolved_at: generatedAt },
    ],
  ));
});

test("portable context rejects duplicate IDs and inconsistent relationship state", () => {
  assert.throws(() => buildPortableContextV1(generatedAt, [memory(), memory()], [], []));
  const invalid = {
    format: "application/vnd.orbit.context+json",
    schemaVersion: 1,
    product: "ORBIT",
    generatedAt,
    memories: [memory()].map((row) => ({
      id: row.id,
      content: row.content,
      category: row.category,
      origin: row.origin,
      reviewStatus: row.status,
      confidence: row.confidence,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastVerifiedAt: row.last_verified_at,
      userEditedAt: row.user_edited_at,
      sources: [],
    })),
    relationships: [{
      memoryIds: [firstId, secondId],
      kind: "duplicate",
      status: "resolved",
      resolvedAt: null,
    }],
  };
  assert.equal(portableContextV1Schema.safeParse(invalid).success, false);
});
