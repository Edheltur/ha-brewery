import type { BrewReport } from "../use-brew-report";

type Group = BrewReport["wcf"][number];

export function pairedCoordinates(sample: Group["samples"][number], appliedWcf: number) {
  const hydrometer = sample.hydrometer_plato;
  // The projection carries the temperature-compensated optical reading before WCF.
  const refractometer = sample.refractometer_brix_before_wcf / appliedWcf;
  return { x: (hydrometer + refractometer) / 2, y: refractometer - hydrometer, refractometer };
}
