export type PreparationOutcome = "added" | "failed" | "unconfirmed";

export type PreparationDraft = {
  batchId: string;
  userId: string;
  outcomes: Map<string, PreparationOutcome>;
  entityId?: string;
};

export type PreparationSession = { draft?: PreparationDraft };
