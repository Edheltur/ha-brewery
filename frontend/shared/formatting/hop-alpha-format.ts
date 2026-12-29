import type { createQuantityFormatter } from "./quantity-format";

export function distinguishHopAlpha(
  format: ReturnType<typeof createQuantityFormatter>,
  entries: Iterable<readonly [string | undefined, number | undefined]>,
) {
  const compact = (value: number) => format.number(value, "%", "recipeTarget");
  const key = (name: string | undefined, value: number) => JSON.stringify([name, compact(value)]);
  const groups = new Map<string, Set<number>>();
  for (const [name, value] of entries) {
    if (value === undefined) continue;
    const label = key(name, value);
    const values = groups.get(label) ?? new Set<number>();
    values.add(value);
    groups.set(label, values);
  }
  return (name: string | undefined, value: number) =>
    (groups.get(key(name, value))?.size ?? 0) > 1
      ? format.number(value, "%", "source")
      : compact(value);
}
