export const batchTabs = ["overview", "ingredients", "technology"] as const;
export type BatchTab = (typeof batchTabs)[number];
