export const MEMORY_CATEGORIES = [
  "Personal",
  "Preferences",
  "Goals",
  "Knowledge",
  "Decisions",
  "Projects",
  "Relationships",
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const DEFAULT_MEMORY_CATEGORY: MemoryCategory = MEMORY_CATEGORIES[0];
