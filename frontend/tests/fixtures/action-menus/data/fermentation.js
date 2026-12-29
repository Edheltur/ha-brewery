import { params, language, exportDates, batchStatus, endedAt, buttonStyles } from "./scenario.js";
export function fermentationJournal() {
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
    if (buttonStyles && msg.action === "status") return { status: "new" };
    if (buttonStyles && msg.action === "open") {
      return new Promise((resolve) => {
        window.acceptFermentation = () => resolve({ status: "unavailable" });
      });
    }
    throw Error(msg.type);
  },
  "fermentation/batches"(msg) {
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
