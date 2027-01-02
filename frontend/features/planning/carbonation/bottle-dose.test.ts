import { expect, it } from "vitest";
import { bottleDose } from "./bottle-dose";

it("rounds the proportional decimal result HALF_UP without losing small positive doses", () => {
  expect(bottleDose(101.25, 15, 0.2)).toEqual({ kind: "dose", grams: 1.4 });
  expect(bottleDose(101.24999999999999, 15, 0.2)).toEqual({ kind: "dose", grams: 1.3 });
  expect(bottleDose(0.5, 15, 0.2)).toEqual({ kind: "small" });
  expect(bottleDose(0, 15, 0.2)).toEqual({ kind: "dose", grams: 0 });
  expect(bottleDose(101, 15, 16)).toEqual({ kind: "oversize" });
  expect(bottleDose(101, 0, 0.2)).toBeUndefined();
  expect(bottleDose(101, 15, Infinity)).toBeUndefined();
});
