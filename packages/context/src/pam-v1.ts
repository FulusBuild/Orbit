import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import {
  portableContextV1Schema,
  type PortableContextV1,
} from "./portable-context.js";

export const PAM_V1_SPEC_URI = "https://portable-ai-memory.org/spec/v1.0" as const;

const dateTimeSchema = z.string().datetime({ offset: true });
const pamMemoryTypeSchema = z.enum([
  "fact", "preference", "skill", "context", "relationship", "goal",
  "instruction", "identity", "environment", "project", "custom",
]);
const pamRelationTypeSchema = z.enum([
  "supports", "contradicts", "extends", "supersedes", "related_to", "derived_from",
]);

const pamMemorySchema = z.object({
  id: z.string().min(1),
  type: pamMemoryTypeSchema,
  custom_type: z.string().min(1).nullable(),
  status: z.enum(["active", "superseded", "deprecated", "retracted", "archived"]),
  content: z.string().min(1),
  content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  confidence: z.object({
    initial: z.number().min(0).max(1).optional(),
    current: z.number().min(0).max(1).optional(),
    decay_model: z.enum(["time_linear", "time_exponential", "none"]).nullable().optional(),
    last_reinforced: dateTimeSchema.nullable().optional(),
  }).strict().optional(),
  temporal: z.object({
    created_at: dateTimeSchema,
    updated_at: dateTimeSchema.nullable().optional(),
    valid_from: dateTimeSchema.nullable().optional(),
    valid_until: dateTimeSchema.nullable().optional(),
    superseded_by: z.string().nullable().optional(),
  }).strict(),
  provenance: z.object({
    platform: z.string().regex(/^[a-z0-9_-]{2,32}$/u),
    platform_user_id: z.string().nullable().optional(),
    conversation_ref: z.string().nullable().optional(),
    message_ref: z.string().nullable().optional(),
    extraction_method: z.enum([
      "llm_inference", "explicit_user_input", "api_export", "browser_extraction", "manual",
    ]).nullable().optional(),
    extracted_at: dateTimeSchema.nullable().optional(),
    extractor: z.string().nullable().optional(),
  }).strict(),
  access: z.object({
    visibility: z.enum(["private", "shared", "public"]),
    exportable: z.boolean(),
    shared_with: z.array(z.object({
      entity: z.string().min(1),
      permissions: z.array(z.enum(["read", "write", "delete"])).min(1),
    }).strict()),
  }).strict(),
  embedding_ref: z.null(),
  metadata: z.record(z.string(), z.unknown()),
}).strict();

const pamRelationSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  type: pamRelationTypeSchema,
  created_at: dateTimeSchema,
}).strict();

export const pamV1DocumentSchema = z.object({
  schema: z.literal("portable-ai-memory"),
  schema_version: z.literal("1.0"),
  spec_uri: z.literal(PAM_V1_SPEC_URI),
  export_id: z.string().uuid(),
  export_date: dateTimeSchema,
  owner: z.object({ id: z.string().min(1) }).strict(),
  memories: z.array(pamMemorySchema),
  relations: z.array(pamRelationSchema),
  conversations_index: z.array(z.unknown()),
  export_type: z.literal("full"),
}).strict();

export type PamV1Document = z.infer<typeof pamV1DocumentSchema>;

export type BuildPamV1Options = {
  /**
   * Required declaration that this snapshot contains every currently
   * confirmed/exportable ORBIT memory for the owner. PAM's "full" export
   * type must never be used for ORBIT's user-selected subset exports.
   */
  snapshotScope: "all_confirmed";
  /**
   * Opaque, stable identifier created specifically for portable exports.
   * Do not pass ORBIT's internal account/user ID or an email address.
   */
  ownerId: string;
  exportDate?: string;
  exportId?: string;
};

type PamMemoryType =
  | { type: Exclude<z.infer<typeof pamMemoryTypeSchema>, "custom">; customType: null }
  | { type: "custom"; customType: string };

const CATEGORY_TO_PAM: Record<PortableContextV1["memories"][number]["category"], PamMemoryType> = {
  Personal: { type: "custom", customType: "orbit_personal" },
  Preferences: { type: "preference", customType: null },
  Goals: { type: "goal", customType: null },
  Knowledge: { type: "custom", customType: "orbit_knowledge" },
  Decisions: { type: "custom", customType: "orbit_decision" },
  Projects: { type: "project", customType: null },
  Relationships: { type: "relationship", customType: null },
};

const ORIGIN_TO_EXTRACTION_METHOD = {
  // ORBIT "stated" means source-supported, not necessarily typed directly
  // by the user. PAM has no exact equivalent, so do not overstate its origin.
  stated: null,
  inferred: "llm_inference",
  user_written: "manual",
} as const;

function normalisePamContent(content: string): string {
  return content.trim().toLowerCase().normalize("NFC").split(/\s+/u).filter(Boolean).join(" ");
}

/**
 * PAM v1.0 content hash as specified in §6.
 * This is a deduplication hint, not proof that two memories mean the same thing.
 */
export function pamContentHash(content: string): string {
  const normalized = normalisePamContent(content);
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return "sha256:" + digest;
}

function relationshipType(kind: "duplicate" | "conflict"): "related_to" | "contradicts" {
  return kind === "duplicate" ? "related_to" : "contradicts";
}

function relationshipId(
  kind: "duplicate" | "conflict",
  from: string,
  to: string,
): string {
  return "orbit-" + kind + "-" + from + "-" + to;
}

/**
 * Convert ORBIT's Portable Context V1 snapshot to the PAM v1.0 interchange
 * envelope. Only confirmed memories are exported; candidates and rejected
 * records are deliberately excluded rather than translated into active PAM data.
 *
 * ORBIT-only review/provenance/source data is carried in metadata.orbit so a
 * compatible ORBIT importer can recover it without changing PAM's core schema.
 */
export function buildPamV1FromPortableContext(
  contextInput: PortableContextV1,
  options: BuildPamV1Options,
): PamV1Document {
  const context = portableContextV1Schema.parse(contextInput);
  if (options.snapshotScope !== "all_confirmed") {
    throw new TypeError(
      "PAM full exports require an explicit all-confirmed ORBIT snapshot; selected subsets cannot be labelled full.",
    );
  }
  const ownerId = options.ownerId.trim();
  if (!ownerId) throw new TypeError("A separate opaque PAM owner ID is required.");

  const exportDateValue = options.exportDate ?? context.generatedAt;
  const exportDate = new Date(exportDateValue);
  if (!Number.isFinite(exportDate.getTime())) {
    throw new TypeError("PAM export date must be a valid ISO timestamp.");
  }
  const exportedAt = exportDate.toISOString();
  const exportId = options.exportId ?? randomUUID();

  const confirmedMemories = context.memories.filter((memory) => memory.reviewStatus === "confirmed");
  const includedIds = new Set(confirmedMemories.map((memory) => memory.id));
  const includedRelationships = context.relationships.filter(
    (relationship) =>
      includedIds.has(relationship.memoryIds[0]) &&
      includedIds.has(relationship.memoryIds[1]),
  );

  const memories = confirmedMemories.map((memory) => {
    const mappedType = CATEGORY_TO_PAM[memory.category];
    const orbitRelationships = includedRelationships
      .filter((relationship) => relationship.memoryIds.includes(memory.id))
      .map((relationship) => ({
        memoryIds: relationship.memoryIds,
        kind: relationship.kind,
        status: relationship.status,
        resolvedAt: relationship.resolvedAt,
      }));

    const pamMemory = {
      id: memory.id,
      type: mappedType.type,
      custom_type: mappedType.customType,
      status: "active" as const,
      content: memory.content,
      content_hash: pamContentHash(memory.content),
      ...(memory.confidence !== null || memory.lastVerifiedAt !== null
        ? {
            confidence: {
              ...(memory.confidence === null ? {} : { initial: memory.confidence }),
              ...(memory.lastVerifiedAt === null ? {} : { last_reinforced: memory.lastVerifiedAt }),
            },
          }
        : {}),
      temporal: {
        created_at: memory.createdAt,
        updated_at: memory.updatedAt,
      },
      provenance: {
        platform: "orbit",
        ...(ORIGIN_TO_EXTRACTION_METHOD[memory.origin] === null
          ? {}
          : { extraction_method: ORIGIN_TO_EXTRACTION_METHOD[memory.origin] }),
      },
      access: {
        visibility: "private" as const,
        exportable: true,
        shared_with: [],
      },
      embedding_ref: null,
      metadata: {
        orbit: {
          category: memory.category,
          origin: memory.origin,
          review_status: memory.reviewStatus,
          last_verified_at: memory.lastVerifiedAt,
          user_edited_at: memory.userEditedAt,
          sources: memory.sources.map((source) => ({
            id: source.id,
            title: source.title,
            passageId: source.passageId,
            locator: source.locator === undefined ? null : source.locator,
          })),
          relationships: orbitRelationships,
        },
      },
    };
    return pamMemory;
  });

  // ORBIT duplicate/conflict relationships are symmetric. PAM relations are
  // directed, so emit two reciprocal edges. ORBIT does not store relationship
  // creation times; created_at is therefore the export observation time. The
  // original resolution state and timestamp remain in metadata.orbit.
  const relations = includedRelationships.flatMap((relationship) => {
    const [first, second] = relationship.memoryIds;
    const type = relationshipType(relationship.kind);
    return [
      {
        id: relationshipId(relationship.kind, first, second),
        from: first,
        to: second,
        type,
        created_at: exportedAt,
      },
      {
        id: relationshipId(relationship.kind, second, first),
        from: second,
        to: first,
        type,
        created_at: exportedAt,
      },
    ];
  });

  return pamV1DocumentSchema.parse({
    schema: "portable-ai-memory",
    schema_version: "1.0",
    spec_uri: PAM_V1_SPEC_URI,
    export_id: exportId,
    export_date: exportedAt,
    owner: { id: ownerId },
    memories,
    relations,
    conversations_index: [],
    export_type: "full",
  });
}

export function summarizePamConversion(contextInput: PortableContextV1): {
  total: number;
  exported: number;
  skippedCandidates: number;
  skippedRejected: number;
} {
  const context = portableContextV1Schema.parse(contextInput);
  return {
    total: context.memories.length,
    exported: context.memories.filter((memory) => memory.reviewStatus === "confirmed").length,
    skippedCandidates: context.memories.filter((memory) => memory.reviewStatus === "candidate").length,
    skippedRejected: context.memories.filter((memory) => memory.reviewStatus === "rejected").length,
  };
}
