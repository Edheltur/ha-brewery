type HopStage = { use?: string; step?: number };

export function groupHopNeighbors<Row, Stage extends HopStage>(
  rows: readonly Row[],
  stage: (row: Row) => Stage,
) {
  const groups: { stage: Stage; entries: { row: Row; index: number }[] }[] = [];
  for (const [index, row] of rows.entries()) {
    const next = stage(row);
    const previous = groups.at(-1);
    if (previous && previous.stage.use === next.use && previous.stage.step === next.step) {
      previous.entries.push({ row, index });
    } else {
      groups.push({ stage: next, entries: [{ row, index }] });
    }
  }
  return groups;
}
