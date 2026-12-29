export const batchTabs = [
  "overview",
  "ingredients",
  "technology",
  "fermentation",
  "carbonation",
] as const;
export type BatchTab = (typeof batchTabs)[number];
