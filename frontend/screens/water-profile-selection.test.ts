import { expect, it } from "vitest";
import { recognizeProfile } from "./water-profile-selection";

const profile = {
  name: "reference",
  kind: "functional",
  values: { calcium: 80, chloride: 0 },
  diagnostics: {},
  styles: [],
} as const;

it("recognizes one match within the per-ion tolerance, including explicit zeroes", () => {
  const catalog = [{ ...profile, styles: [] }];
  expect(recognizeProfile({ calcium: 80.005, chloride: 0 }, catalog)?.name).toBe("reference");
  expect(recognizeProfile({ calcium: 80.01, chloride: 0 }, catalog)?.name).toBe("reference");
  expect(recognizeProfile({ calcium: 80 }, catalog)).toBeUndefined();
  expect(recognizeProfile({ calcium: 80.011, chloride: 0 }, catalog)).toBeUndefined();
  expect(
    recognizeProfile({ calcium: 80.005, chloride: 0 }, [
      ...catalog,
      { ...catalog[0], name: "other", values: { calcium: 80.01, chloride: 0 } },
    ]),
  ).toBeUndefined();
});
