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
