type BatchDates = {
  status: string;
  planned_at?: string;
  started_at?: string;
  ended_at?: string;
};

export function isTerminalStage(stage: string) {
  return stage === "completed" || stage === "cancelled";
}

export function batchDate(batch: BatchDates): string | undefined {
  if (isTerminalStage(batch.status)) return batch.ended_at;
  return batch.status === "planned" ? batch.planned_at : batch.started_at;
}
