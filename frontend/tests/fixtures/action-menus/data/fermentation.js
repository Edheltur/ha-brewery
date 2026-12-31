import {
  params,
  scene,
  language,
  exportDates,
  batchStatus,
  endedAt,
  buttonStyles,
} from "./scenario.js";
export function fermentationJournal() {
  if (params.has("fermentationPair")) {
    const linked = !scene && sessionStorage.getItem("fixture-fermentation-linked");
    const names =
      language === "ru" ? ["Корнелиус №1", "Корнелиус №2"] : ["Cornelius #1", "Cornelius #2"];
    return names.map((name, index) => ({
      id: `fixture-portion-${index}`,
      type: "fermenter_preparation",
      stage: "prepare_in_fermenter",
      name,
      measured_volume: { value: 14 - index, unit: "l" },
      ...(linked &&
        index === 0 && {
          fermentation_entry_id: "missing-entry",
          fermentation_batch_id: "missing-batch",
        }),
    }));
  }
  return params.has("fermentationPortion")
    ? [
        {
          id: "fixture-direct-preparation",
          type: "fermenter_preparation",
          stage: "prepare_in_fermenter",
          name: language === "ru" ? "Ферментер с длинным названием" : "Fermenter with a long name",
          measured_volume: { value: 12, unit: "l" },
        },
      ]
    : batchStatus === "cancelled" ||
        ((exportDates || params.has("preparedFermentation")) && batchStatus === "completed")
      ? [
          ...(params.has("preparedFermentation")
            ? [{ type: "transfer", fermentation_batch_id: "synthetic-request" }]
            : []),
          { type: "transition", to: batchStatus, occurred_at: endedAt },
        ]
      : [];
}

export const fermentationHandlers = {
  "brewery/brews/fermentation"(msg) {
    if ((buttonStyles || params.has("fermentationPair")) && msg.action === "status")
      return { status: "new" };
    if (buttonStyles && msg.action === "open") {
      return new Promise((resolve) => {
        window.acceptFermentation = () => resolve({ status: "unavailable" });
      });
    }
    throw Error(msg.type);
  },
  "fermentation/batches"(msg) {
    if (params.has("fermentationPair")) return { batches: [] };
    if (buttonStyles) {
      return {
        batches: [
          {
            id: "fixture-fermentation",
            device: "fixture-device",
            start: null,
            end: null,
            roles: {},
          },
        ],
      };
    }
    throw Error(msg.type);
  },
};
