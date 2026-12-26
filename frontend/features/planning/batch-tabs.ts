export const batchTabs = ["overview", "technology", "ingredients"] as const;
export type BatchTab = (typeof batchTabs)[number];
