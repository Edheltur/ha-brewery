import { expect, it } from "vitest";
import { pairedCoordinates } from "./report-metrology";

it.each([12.123456, 12.345678, 12.567891])(
  "plots the unrounded corrected readings at %s °P",
  (opticalPlato) => {
    const hydrometer = 12.345678;
    const coordinates = pairedCoordinates(
      {
        hydrometer_entry_id: "hydrometer",
        refractometer_entry_id: "optical",
        hydrometer_plato: hydrometer,
        refractometer_brix_before_wcf: opticalPlato * 1.04,
        wcf: (opticalPlato * 1.04) / hydrometer,
        sg_difference: 0,
      },
      1.04,
    );
    expect(coordinates.refractometer).toBeCloseTo(opticalPlato, 12);
    expect(coordinates.x).toBeCloseTo((hydrometer + opticalPlato) / 2, 12);
    expect(coordinates.y).toBeCloseTo(opticalPlato - hydrometer, 12);
  },
);
