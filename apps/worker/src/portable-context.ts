import { z } from "zod";

export const PORTABLE_CONTEXT_FORMAT = "application/vnd.orbit.context+json" as const;
export const PORTABLE_CONTEXT_SCHEMA_VERSION = 1 as const;

export const MEMORY_CATEGORIES = [
  "Personal",
  "Preferences",
  "Goals",
  "Knowledge",
  "Decisions",
  "Projects",
  "Relationships",
] as const;

export const portableContextV1Schema = z.object({
  format: z.literal(PORTABLE_CONTEXT_FORMAT),
  schemaVersion: z.literal(PORTABLE_CONTEXT_SCHEMA_VERSION),
  product: z.literal("ORBIT"),
  generatedAt: z.string().min(1),
  memories: z.array(z.object({
    id: z.string().uuid(),
    content: z.string().min(1),
    category: z.enum(MEMORY_CATEGORIES),
    origin: z.enum(["stated", "inferred", "user_written"]),
    reviewStatus: z.enum(["candidate", "confirmed", "rejected"]),
    confidence: z.number().min(0).max(1).nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    lastVerifiedAt: z.string().min(1).nullable(),
    userEditedAt: z.string().min(1).nullable(),
    sources: z.array(z.object({
      id: z.string().uuid(),
      title: z.string().min(1),
      passageId: z.string().uuid(),
      locator: z.unknown(),
    }).strict()),
  }).strict()),
  relationships: z.array(z.object({
    memoryIds: z.tuple([z.string().uuid(), z.string().uuid()]),
    kind: z.enum(["duplicate", "conflict"]),
    status: z.enum(["open", "resolved"]),
    resolvedAt: z.string().min(1).nullable(),
  }).strict()),
}).strict().superRefine((context, ctx) => {
  const memoryIds = new Set(context.memories.map((memory) => memory.id));
  if (memoryIds.size !== context.memories.length) {
    ctx.addIssue({ code: "custom", path: ["memories"], message: "Memory IDs must be unique." });
  }

  const seenRelationships = new Set<string>();
  context.relationships.forEach((relationship, index) => {
    const [first, second] = relationship.memoryIds;
    if (first === second || !memoryIds.has(first) || !memoryIds.has(second)) {
      ctx.addIssue({
        code: "custom",
        path: ["relationships", index, "memoryIds"],
        message: "A relationship must reference two different memories in this context pack.",
      });
    }
    if (first > second) {
      ctx.addIssue({
        code: "custom",
        path: ["relationships", index, "memoryIds"],
        message: "Relationship memory IDs must be sorted lexicographically.",
      });
    }
    const pairKey = first + ":" + second;
    if (seenRelationships.has(pairKey)) {
      ctx.addIssue({
        code: "custom",
        path: ["relationships", index],
        message: "A memory relationship may appear only once.",
      });
    }
    seenRelationships.add(pairKey);
    if ((relationship.status === "resolved") !== (relationship.resolvedAt !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["relationships", index, "resolvedAt"],
        message: "Resolved status and resolvedAt must agree.",
      });
    }
  });
});

export type PortableContextV1 = z.infer<typeof portableContextV1Schema>;

export type PortableMemoryInput = {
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

export type PortableSourceInput = {
  memory_id: string;
  source_id: string;
  source_title: string;
  source_passage_id: string;
  locator: unknown;
};

export type PortableRelationshipInput = {
  memory_a: string;
  memory_b: string;
  kind: "duplicate" | "conflict";
  resolved_at: string | null;
};

function isoTimestamp(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Portable context contains an invalid timestamp.");
  return date.toISOString();
}

function nullableIsoTimestamp(value: string | null): string | null {
  return value === null ? null : isoTimestamp(value);
}

/**
 * Maps ORBIT's internal rows to the documented, app-neutral V1 exchange
 * contract. Database naming and persistence details never leak into the format.
 */
export function buildPortableContextV1(
  generatedAt: string,
  memories: PortableMemoryInput[],
  sources: PortableSourceInput[],
  relationships: PortableRelationshipInput[],
): PortableContextV1 {
  const sourcesByMemory = new Map<string, PortableSourceInput[]>();
  for (const source of sources) {
    const current = sourcesByMemory.get(source.memory_id) ?? [];
    current.push(source);
    sourcesByMemory.set(source.memory_id, current);
  }

  const context = {
    format: PORTABLE_CONTEXT_FORMAT,
    schemaVersion: PORTABLE_CONTEXT_SCHEMA_VERSION,
    product: "ORBIT",
    generatedAt: isoTimestamp(generatedAt),
    memories: memories.map((memory) => ({
      id: memory.id,
      content: memory.content,
      category: memory.category,
      origin: memory.origin,
      reviewStatus: memory.status,
      confidence: memory.confidence,
      createdAt: isoTimestamp(memory.created_at),
      updatedAt: isoTimestamp(memory.updated_at),
      lastVerifiedAt: nullableIsoTimestamp(memory.last_verified_at),
      userEditedAt: nullableIsoTimestamp(memory.user_edited_at),
      sources: (sourcesByMemory.get(memory.id) ?? []).map((source) => ({
        id: source.source_id,
        title: source.source_title,
        passageId: source.source_passage_id,
        locator: source.locator,
      })),
    })),
    relationships: relationships.map((relationship) => ({
      memoryIds: [relationship.memory_a, relationship.memory_b].sort() as [string, string],
      kind: relationship.kind,
      status: relationship.resolved_at === null ? "open" as const : "resolved" as const,
      resolvedAt: nullableIsoTimestamp(relationship.resolved_at),
    })),
  };

  return portableContextV1Schema.parse(context);
}

export function serializePortableContextV1(context: PortableContextV1): string {
  return JSON.stringify(portableContextV1Schema.parse(context), null, 2);
}
