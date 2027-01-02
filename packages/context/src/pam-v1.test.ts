import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPamV1FromPortableContext,
  pamContentHash,
  pamV1DocumentSchema,
  summarizePamConversion,
} from "./pam-v1.js";
import {
  buildPortableContextV1,
  type PortableContextV1,
  type PortableMemoryInput,
} from "./portable-context.js";

const generatedAt = "2027-01-02T05:00:00.000Z";
const ids = {
  preference: "11111111-1111-4111-8111-111111111111",
  goal: "22222222-2222-4222-8222-222222222222",
  knowledge: "33333333-3333-4333-8333-333333333333",
  candidate: "44444444-4444-4444-8444-444444444444",
  rejected: "55555555-5555-4555-8555-555555555555",
  source: "66666666-6666-4666-8666-666666666666",
  passage: "77777777-7777-4777-8777-777777777777",
};

function inputMemory(
  id: string,
  category: string,
  origin: "stated" | "inferred" | "user_written",
  status: "candidate" | "confirmed" | "rejected",
): PortableMemoryInput {
  return {
    id,
    content: "  I prefer clear project plans.  ",
    category,
    origin,
    status,
    confidence: 0.91,
    created_at: generatedAt,
    updated_at: generatedAt,
    last_verified_at: status === "confirmed" ? generatedAt : null,
    user_edited_at: id === ids.goal ? generatedAt : null,
  };
}

function sampleContext(): PortableContextV1 {
  return buildPortableContextV1(
    generatedAt,
    [
      inputMemory(ids.preference, "Preferences", "stated", "confirmed"),
      inputMemory(ids.goal, "Goals", "inferred", "confirmed"),
      inputMemory(ids.knowledge, "Knowledge", "user_written", "confirmed"),
      inputMemory(ids.candidate, "Projects", "inferred", "candidate"),
      inputMemory(ids.rejected, "Personal", "stated", "rejected"),
    ],
    [{
      memory_id: ids.preference,
      source_id: ids.source,
      source_title: "Planning notes",
      source_passage_id: ids.passage,
      locator: { kind: "character_range", start: 4, end: 37 },
    }],
    [{
      memory_a: ids.preference,
      memory_b: ids.goal,
      kind: "conflict",
      resolved_at: null,
    }],
  );
}

const fixedOptions = {
  snapshotScope: "all_confirmed" as const,
  ownerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  exportId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  exportDate: generatedAt,
};

test("converts an ORBIT snapshot into the PAM v1.0 envelope", () => {
  const context = sampleContext();
  const pam = buildPamV1FromPortableContext(context, fixedOptions);

  assert.equal(pam.schema, "portable-ai-memory");
  assert.equal(pam.schema_version, "1.0");
  assert.equal(pam.owner.id, fixedOptions.ownerId);
  assert.equal(pam.export_type, "full");
  assert.equal(pam.memories.length, 3);
  assert.equal(pam.conversations_index.length, 0);
  assert.deepEqual(pam.memories.map((memory) => memory.id), [
    ids.preference, ids.goal, ids.knowledge,
  ]);
  assert.equal(pamV1DocumentSchema.safeParse(pam).success, true);
});

test("maps safe categories directly and preserves ambiguous ORBIT categories as custom types", () => {
  const pam = buildPamV1FromPortableContext(sampleContext(), fixedOptions);
  const byId = new Map(pam.memories.map((memory) => [memory.id, memory]));

  assert.equal(byId.get(ids.preference)?.type, "preference");
  assert.equal(byId.get(ids.goal)?.type, "goal");
  assert.equal(byId.get(ids.knowledge)?.type, "custom");
  assert.equal(byId.get(ids.knowledge)?.custom_type, "orbit_knowledge");
  assert.equal(byId.get(ids.preference)?.custom_type, null);
  assert.equal(
    (byId.get(ids.knowledge)?.metadata.orbit as { category: string }).category,
    "Knowledge",
  );
});

test("maps every ORBIT category without assigning an unsafe built-in meaning", () => {
  const categories = [
    "Personal", "Preferences", "Goals", "Knowledge", "Decisions", "Projects", "Relationships",
  ];
  const context = buildPortableContextV1(
    generatedAt,
    categories.map((category, index) => inputMemory(
      "80000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
      category,
      "user_written",
      "confirmed",
    )),
    [],
    [],
  );
  const pam = buildPamV1FromPortableContext(context, fixedOptions);
  assert.deepEqual(pam.memories.map((memory) => [memory.type, memory.custom_type]), [
    ["custom", "orbit_personal"],
    ["preference", null],
    ["goal", null],
    ["custom", "orbit_knowledge"],
    ["custom", "orbit_decision"],
    ["project", null],
    ["relationship", null],
  ]);
});

test("does not promote candidates or reintroduce rejected memories", () => {
  const context = sampleContext();
  const pam = buildPamV1FromPortableContext(context, fixedOptions);
  const summary = summarizePamConversion(context);

  assert.equal(pam.memories.some((memory) => memory.id === ids.candidate), false);
  assert.equal(pam.memories.some((memory) => memory.id === ids.rejected), false);
  assert.deepEqual(summary, {
    total: 5,
    exported: 3,
    skippedCandidates: 1,
    skippedRejected: 1,
  });
});

test("preserves ORBIT origin, review state, timestamps and source references in metadata", () => {
  const pam = buildPamV1FromPortableContext(sampleContext(), fixedOptions);
  const preference = pam.memories.find((memory) => memory.id === ids.preference)!;
  const orbit = preference.metadata.orbit as {
    category: string;
    origin: string;
    review_status: string;
    last_verified_at: string | null;
    user_edited_at: string | null;
    sources: Array<{ id: string; title: string; passageId: string; locator: unknown }>;
  };

  assert.equal(preference.provenance.platform, "orbit");
  assert.equal(preference.provenance.extraction_method, undefined,
    "Source-supported stated memories are not necessarily explicit user input.");
  assert.equal(orbit.category, "Preferences");
  assert.equal(orbit.origin, "stated");
  assert.equal(orbit.review_status, "confirmed");
  assert.equal(orbit.last_verified_at, generatedAt);
  assert.equal(orbit.user_edited_at, null);
  const goal = pam.memories.find((memory) => memory.id === ids.goal)!;
  assert.equal(
    (goal.metadata.orbit as { user_edited_at: string | null }).user_edited_at,
    generatedAt,
    "A user edit remains distinct from explicit verification.",
  );
  assert.deepEqual(orbit.sources[0], {
    id: ids.source,
    title: "Planning notes",
    passageId: ids.passage,
    locator: { kind: "character_range", start: 4, end: 37 },
  });
  assert.equal(preference.confidence?.initial, 0.91);
  assert.equal(preference.confidence?.last_reinforced, generatedAt);
  assert.equal(goal.provenance.extraction_method, "llm_inference");
  const knowledge = pam.memories.find((memory) => memory.id === ids.knowledge)!;
  assert.equal(knowledge.provenance.extraction_method, "manual");
});

test("maps ORBIT relationships to reciprocal PAM edges and preserves ORBIT resolution metadata", () => {
  const pam = buildPamV1FromPortableContext(sampleContext(), fixedOptions);
  assert.equal(pam.relations.length, 2);
  assert.equal(pam.relations[0].type, "contradicts");
  assert.equal(pam.relations[1].type, "contradicts");
  assert.equal(pam.relations[0].from, pam.relations[1].to);
  assert.equal(pam.relations[0].to, pam.relations[1].from);

  const preference = pam.memories.find((memory) => memory.id === ids.preference)!;
  const orbit = preference.metadata.orbit as {
    relationships: Array<{ memoryIds: string[]; kind: string; status: string; resolvedAt: string | null }>;
  };
  assert.deepEqual(orbit.relationships[0], {
    memoryIds: [ids.preference, ids.goal].sort(),
    kind: "conflict",
    status: "open",
    resolvedAt: null,
  });
});

test("maps duplicate relationships to reciprocal related_to edges and preserves resolution metadata", () => {
  const resolvedAt = "2027-01-02T06:00:00.000Z";
  const context = buildPortableContextV1(
    generatedAt,
    [
      inputMemory(ids.preference, "Preferences", "stated", "confirmed"),
      inputMemory(ids.goal, "Goals", "inferred", "confirmed"),
    ],
    [],
    [{
      memory_a: ids.preference,
      memory_b: ids.goal,
      kind: "duplicate",
      resolved_at: resolvedAt,
    }],
  );
  const pam = buildPamV1FromPortableContext(context, fixedOptions);

  assert.equal(pam.relations.length, 2);
  assert.equal(pam.relations[0].type, "related_to");
  assert.equal(pam.relations[1].type, "related_to");
  assert.equal(pam.relations[0].from, pam.relations[1].to);
  assert.equal(pam.relations[0].to, pam.relations[1].from);

  const preference = pam.memories.find((memory) => memory.id === ids.preference)!;
  const orbit = preference.metadata.orbit as {
    relationships: Array<{ memoryIds: string[]; kind: string; status: string; resolvedAt: string | null }>;
  };
  assert.deepEqual(orbit.relationships[0], {
    memoryIds: [ids.preference, ids.goal].sort(),
    kind: "duplicate",
    status: "resolved",
    resolvedAt,
  });
});

test("does not export relationships with an unexported endpoint", () => {
  const candidateId = ids.candidate;
  const context = buildPortableContextV1(
    generatedAt,
    [
      inputMemory(ids.preference, "Preferences", "stated", "confirmed"),
      inputMemory(candidateId, "Projects", "inferred", "candidate"),
    ],
    [],
    [{
      memory_a: ids.preference,
      memory_b: candidateId,
      kind: "duplicate",
      resolved_at: null,
    }],
  );
  const pam = buildPamV1FromPortableContext(context, fixedOptions);

  assert.deepEqual(pam.memories.map((memory) => memory.id), [ids.preference]);
  assert.equal(pam.relations.length, 0);
  const orbit = pam.memories[0].metadata.orbit as { relationships: unknown[] };
  assert.deepEqual(orbit.relationships, []);
});

test("PAM content hash follows the v1 normalisation pipeline and reference digest", () => {
  assert.equal(
    pamContentHash("  HÉLLO   WORLD  "),
    "sha256:27c965a4110f97162bc6c0d4a35857c3165747e656b88b14d45469a148390a75",
  );
  assert.equal(pamContentHash("  HÉLLO   WORLD  "), pamContentHash("héllo world"));
  assert.equal(pamContentHash("A\t\n B \r\n C"), pamContentHash("a b c"));
});

test("requires a complete confirmed snapshot before declaring a PAM full export", () => {
  assert.throws(
    () => buildPamV1FromPortableContext(sampleContext(), {
      ...fixedOptions,
      snapshotScope: "selected",
    } as unknown as typeof fixedOptions),
    /selected subsets cannot be labelled full/u,
  );
});

test("requires an explicit opaque owner ID and validates export metadata", () => {
  assert.throws(
    () => buildPamV1FromPortableContext(sampleContext(), { ...fixedOptions, ownerId: "   " }),
    /opaque PAM owner ID/u,
  );
  assert.throws(
    () => buildPamV1FromPortableContext(sampleContext(), {
      ...fixedOptions,
      exportId: "not-a-uuid",
    }),
  );
  assert.throws(
    () => buildPamV1FromPortableContext(sampleContext(), {
      ...fixedOptions,
      exportDate: "not-a-date",
    }),
  );
});

test("does not put an ORBIT internal account identifier in the PAM document implicitly", () => {
  const pam = buildPamV1FromPortableContext(sampleContext(), fixedOptions);
  assert.equal(pam.owner.id, fixedOptions.ownerId);
  assert.notEqual(pam.owner.id, "orbit-internal-user-id");
});
