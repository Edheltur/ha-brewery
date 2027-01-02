import {
  params,
  scene,
  language,
  exportDates,
  batchStatus,
  endedAt,
  buttonStyles,
} from "./scenario.js";
const metrics = params.has("overviewMetrics");
const roles = ["og", "fg", "sg", "abv", "final_abv", "end"];
const entity = (index, role) => `sensor.fixture_portion_${index}_${role}`;
const metricBatches = [
  ["1.060", "1.011", "1.037", "0", "6.4", "unknown"],
  ["1.075", "1.018", "1.041", "3.7", "unavailable", endedAt],
];
export const fermentationMetricStates = metrics
  ? Object.fromEntries(
      metricBatches.flatMap((values, index) =>
        roles.map((role, position) => [
          entity(index, role),
          {
            state: values[position],
            attributes: { unit_of_measurement: position < 3 ? "SG" : "%" },
          },
        ]),
      ),
    )
  : undefined;
const longName =
  language === "ru"
    ? "Ферментер с длинным совпадающим названием"
    : "Fermenter with a long duplicate name";
const metricNames = [
  longName,
  longName,
  `${longName} ${language === "ru" ? "в резерве" : "in reserve"}`,
];
export function fermentationJournal() {
  if (params.has("fermentationPair")) {
    const linked = !scene && sessionStorage.getItem("fixture-fermentation-linked");
    const names =
      language === "ru" ? ["Корнелиус №1", "Корнелиус №2"] : ["Cornelius #1", "Cornelius #2"];
    const portions =
      metrics && new URLSearchParams(location.search).has("singleFermenter")
        ? [metricNames[2]]
        : [...names, ...(metrics ? metricNames : [])];
    return portions.map((name, index) => ({
      id: `fixture-portion-${index}`,
      type: "fermenter_preparation",
      stage: "prepare_in_fermenter",
      name,
      measured_volume: { value: 14 - index, unit: "l" },
      ...(metrics &&
        index < 3 && {
          fermentation_entry_id: `fixture-entry-${index}`,
          fermentation_batch_id: `fixture-fermentation-${index}`,
          fermentation_device_id: `fixture-device-${index}`,
        }),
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
    if (metrics)
      return {
        batches: metricBatches.map((_, index) => ({
          id: `fixture-fermentation-${index}`,
          device: `fixture-device-${index}`,
          start: Date.parse(endedAt) / 1000 - 86400,
          end: null,
          roles: Object.fromEntries(roles.map((role) => [role, entity(index, role)])),
        })),
      };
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
