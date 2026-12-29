export const batchTabs = ["overview", "ingredients", "technology", "carbonation"] as const;
export type BatchTab = (typeof batchTabs)[number];
