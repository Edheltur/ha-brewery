import type { BrewReport } from "../use-brew-report";

type Group = BrewReport["wcf"][number];

export function pairedCoordinates(sample: Group["samples"][number], appliedWcf: number) {
  const hydrometer = sample.hydrometer_plato;
  // The projection carries the temperature-compensated optical reading before WCF.
  const refractometer = sample.refractometer_brix_before_wcf / appliedWcf;
  return { x: (hydrometer + refractometer) / 2, y: refractometer - hydrometer, refractometer };
}

// Use decimal ticks wide enough to remain distinct at one displayed decimal place.
export function metrologyXAxis(values: readonly number[]) {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const ideal = Math.max((high - low) / 3, 0.1);
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const step = ([1, 2, 5].find((factor) => factor * magnitude >= ideal) ?? 10) * magnitude;
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  return { min: first * step, max: last * step, stepSize: step };
}
