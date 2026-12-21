export type TimeDomain = Readonly<{ min: number; max: number }>;

export function timeDomain(values: Iterable<number>): TimeDomain {
  let min = 0;
  let max = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return { min, max };
}

export function usesHours({ min, max }: TimeDomain) {
  return max - min >= 3600;
}

export function timeTickLabel(seconds: number, hours: boolean) {
  const unit = hours ? 60 : 1;
  const whole = Math.floor(Math.abs(seconds) / unit);
  return `${seconds < 0 && whole ? "−" : ""}${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export type TimeAxisLayout = Readonly<{
  left: number;
  width: number;
  containerWidth: number;
  labelWidth: number;
}>;

export function timeTickPosition(domain: TimeDomain, layout: TimeAxisLayout, tick: number) {
  const x = layout.left + ((tick - domain.min) / (domain.max - domain.min || 1)) * layout.width;
  const left = Math.max(
    0,
    Math.min(x - layout.labelWidth / 2, layout.containerWidth - layout.labelWidth),
  );
  return { x, left };
}

export function timeTicks(domain: TimeDomain, layouts: readonly TimeAxisLayout[] = []): number[] {
  const { min, max } = domain;
  const span = max - min;
  if (span < 1) return [0];

  const steps = usesHours(domain)
    ? [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600]
    : [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  for (let step = 43200; step < span * 2; step *= 2) steps.push(step);
  for (const step of steps) {
    const first = Math.ceil(min / step);
    const count = Math.floor(max / step) - first + 1;
    if (count > 6) continue;
    const ticks = Array.from({ length: count }, (_, index) => (first + index) * step);
    const fits = layouts.every((layout) => {
      const positions = ticks.map((tick) => timeTickPosition(domain, layout, tick).left);
      return positions.every(
        (left, index) => !index || left - positions[index - 1] >= layout.labelWidth + 4,
      );
    });
    if (fits) return ticks;
  }
  return [0];
}
