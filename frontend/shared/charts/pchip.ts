export type ChartPoint = Readonly<{ x: number; y: number | null }>;
type Sample = Readonly<{ x: number; y: number }>;

function endpoint(h: number, nextH: number, slope: number, nextSlope: number) {
  const derivative = ((2 * h + nextH) * slope - h * nextSlope) / (h + nextH);
  if (Math.sign(derivative) !== Math.sign(slope)) return 0;
  if (Math.sign(slope) !== Math.sign(nextSlope) && Math.abs(derivative) > 3 * Math.abs(slope)) {
    return 3 * slope;
  }
  return derivative;
}

function sampleSegment(points: readonly Sample[]): Sample[] {
  if (points.length < 3) return [...points];
  const widths = points.slice(1).map((point, index) => point.x - points[index].x);
  const slopes = widths.map((width, index) => (points[index + 1].y - points[index].y) / width);
  const last = widths.length - 1;
  const derivatives = points.map((_, index) => {
    if (index === 0) return endpoint(widths[0], widths[1], slopes[0], slopes[1]);
    if (index === last + 1) {
      return endpoint(widths[last], widths[last - 1], slopes[last], slopes[last - 1]);
    }
    const before = slopes[index - 1];
    const after = slopes[index];
    if (before === 0 || Math.sign(before) !== Math.sign(after)) return 0;
    const w1 = 2 * widths[index] + widths[index - 1];
    const w2 = widths[index] + 2 * widths[index - 1];
    return (w1 + w2) / (w1 / before + w2 / after);
  });

  const result = [points[0]];
  for (const [index, width] of widths.entries()) {
    const start = points[index];
    const end = points[index + 1];
    for (let step = 1; step < 12; step++) {
      const t = step / 12;
      const t2 = t * t;
      const t3 = t2 * t;
      result.push({
        x: start.x + t * width,
        y:
          (2 * t3 - 3 * t2 + 1) * start.y +
          (t3 - 2 * t2 + t) * width * derivatives[index] +
          (-2 * t3 + 3 * t2) * end.y +
          (t3 - t2) * width * derivatives[index + 1],
      });
    }
    result.push(end);
  }
  return result;
}

/** Sample the visual curve. Missing and ambiguous timestamps break interpolation. */
export function samplePchip(points: readonly ChartPoint[]): ChartPoint[] {
  const counts = new Map<number, number>();
  for (const { x } of points) counts.set(x, (counts.get(x) ?? 0) + 1);

  const result: ChartPoint[] = [];
  let segment: Sample[] = [];
  for (const [index, point] of points.entries()) {
    if (point.y === null || counts.get(point.x) !== 1 || point.x <= points[index - 1]?.x) {
      result.push(...sampleSegment(segment), { x: point.x, y: null });
      segment = [];
      if (point.y === null || counts.get(point.x) !== 1) continue;
    }
    segment.push({ x: point.x, y: point.y });
  }
  result.push(...sampleSegment(segment));
  return result;
}
