export const matchesPrecisionPriming = ({ priming, volume_l, target_vols }) =>
  priming?.source === "atmospheric" &&
  priming.temperature_c === 20 &&
  priming.source_at === "2026-01-01T10:00:00+02:00" &&
  priming.primer === "dextrose_monohydrate" &&
  priming.fermentation === "unknown" &&
  volume_l === 15 &&
  target_vols === 2.4;
export const precisionPrimingResult = {
  model: "priming-v1",
  factor: 4.433123,
  residual_vols: 0.002,
  mass_g: 0.6,
  limited_estimate: true,
};
export const createBatches = (primingPrecision) =>
  new Map(
    ["batch-1", "batch-2"].map((id, index) => {
      const key = index ? "b" : "a";
      return [
        id,
        {
          revision: 5,
          carbonations: primingPrecision
            ? []
            : [
                {
                  id: `session-${key}`,
                  method: "forced",
                  started_at: "2026-10-25T01:00:00Z",
                  destination: index
                    ? "Portion B"
                    : "North cellar · Cornelius keg and serving vessel",
                  target_vols: 2.4,
                  volume_l: 15,
                  spunding_assignments: index
                    ? []
                    : [
                        {
                          id: "original-valve",
                          source_id: "own",
                          started_at: "2026-10-25T01:00:00Z",
                        },
                      ],
                },
                {
                  id: `second-${key}`,
                  method: "spunding",
                  started_at: "2026-10-25T01:00:00Z",
                  ended_at: "2026-10-25T02:00:00Z",
                  destination: "Second portion",
                  volume_l: 10,
                },
              ],
        },
      ];
    }),
  );
export function snapshot(id, carbonationBatches, recipe) {
  const { revision, carbonations } = carbonationBatches.get(id);
  const own = carbonations.find((row) =>
    row.spunding_assignments?.some((entry) => entry.source_id === "own" && !entry.ended_at),
  );
  return structuredClone({
    revision,
    batch: { id, brew: { recipe }, carbonations },
    transferred_volume_l: 30,
    devices: [
      { id: "free", name: "Free valve" },
      {
        id: "busy",
        name: "Spunding valve with a long cellar equipment name",
        occupied_by: "Another portion in the conditioning cellar",
      },
      { id: "own", name: "Own valve", occupied_by: own?.id },
    ],
  });
}
