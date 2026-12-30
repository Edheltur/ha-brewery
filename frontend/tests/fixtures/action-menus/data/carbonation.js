import { params, primingVisual, recipe } from "./scenario.js";
const matchesPrecisionPriming = ({ priming, volume_l, target_vols }) =>
  priming?.source === "atmospheric" &&
  priming.temperature_c === 20 &&
  priming.source_at === "2026-01-01T10:00:00+02:00" &&
  priming.primer === "dextrose_monohydrate" &&
  priming.fermentation === "unknown" &&
  volume_l === 15 &&
  target_vols === 2.4;
const precisionPrimingResult = {
  model: "priming-v1",
  factor: 4.433123,
  residual_vols: 0.002,
  mass_g: 0.6,
  limited_estimate: true,
};
const createBatches = (primingPrecision) =>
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
function snapshot(id, carbonationBatches, recipe) {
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

const primingPrecision = params.has("primingPrecision");
export const carbonationActions = params.has("carbonationActions") || primingPrecision;
const carbonationWrites = [];
const carbonationReads = [];
let failNextRead = false;
const carbonationBatches = createBatches(primingPrecision);
if (params.has("carbonationNavigation")) {
  const rows = carbonationBatches.get("batch-1").carbonations;
  rows[1] = { ...structuredClone(rows[0]), id: rows[1].id, spunding_assignments: [] };
}
export const carbonationSnapshot = (id) => snapshot(id, carbonationBatches, recipe);
let holdCarbonationAck;
let heldPrimingPreview;
export let carbonationAckCount = 0;

export const carbonationControls = {
  carbonationWrites,
  carbonationReads,
  refuseNextCarbonationRead() {
    failNextRead = true;
  },
  holdPrimingPreview() {
    heldPrimingPreview = { ...Promise.withResolvers(), claimed: false };
  },
  releasePrimingPreview(result) {
    const held = heldPrimingPreview;
    heldPrimingPreview = undefined;
    held.resolve(result);
  },
  holdCarbonationSave() {
    holdCarbonationAck = Promise.withResolvers();
  },
  releaseCarbonationSave() {
    const pending = holdCarbonationAck;
    holdCarbonationAck = undefined;
    pending.resolve();
  },
  updateCarbonationPortion(destination) {
    const batch = carbonationBatches.get("batch-2");
    batch.carbonations[0].destination = destination;
    batch.revision++;
  },
};

export const carbonationHandlers = {
  "brewery/carbonation/get"(msg) {
    if (!primingVisual) throw Error(msg.type);
    if (carbonationActions) {
      carbonationReads.push(msg.batch_id);
      if (failNextRead) {
        failNextRead = false;
        throw { code: "storage_unavailable" };
      }
      return carbonationSnapshot(msg.batch_id);
    }
    return {
      revision: 5,
      devices: [],
      transferred_volume_l: 30,
      batch: { id: msg.batch_id, brew: { recipe }, carbonations: [] },
    };
  },
  async "brewery/carbonation/save"(msg) {
    if (!carbonationActions) throw Error(msg.type);
    // Match the websocket serialization boundary, including Vue draft objects.
    msg = JSON.parse(JSON.stringify(msg));
    carbonationWrites.push(msg);
    const batch = carbonationBatches.get(msg.batch_id);
    if (msg.expected_revision !== batch.revision) throw { code: "revision_conflict" };
    const index = batch.carbonations.findIndex((row) => row.id === msg.session_id);
    let session = msg.session;
    if (primingPrecision && session) {
      if (!matchesPrecisionPriming(session)) throw { code: "invalid_carbonation" };
      const calculation =
        index < 0 ? precisionPrimingResult : batch.carbonations[index].priming.calculation;
      session = { ...session, priming: { ...session.priming, calculation } };
    }
    if (!session) batch.carbonations.splice(index, 1);
    else if (index < 0) batch.carbonations.push(structuredClone(session));
    else batch.carbonations[index] = structuredClone(session);
    batch.revision++;
    const snapshot = carbonationSnapshot(msg.batch_id);
    const held = holdCarbonationAck;
    if (held) {
      await held.promise;
      carbonationAckCount++;
    }
    return snapshot;
  },
  "brewery/carbonation/calculate"(msg) {
    if (!primingVisual) throw Error(msg.type);
    return msg.temperature_c === 20 && msg.target_vols === 2.4
      ? { recommended_pressure_bar: 1.8741494354769326 }
      : {};
  },
  "brewery/carbonation/priming_preview"(msg) {
    if (!primingVisual) throw Error(msg.type);
    if (heldPrimingPreview && !heldPrimingPreview.claimed) {
      heldPrimingPreview.claimed = true;
      return heldPrimingPreview.promise;
    }
    if (primingPrecision)
      return matchesPrecisionPriming(msg)
        ? precisionPrimingResult
        : { model: "priming-v1", reason: "missing_inputs" };
    return msg.priming.source === "atmospheric" &&
      msg.priming.temperature_c === 20 &&
      msg.priming.source_at &&
      msg.volume_l === 15 &&
      msg.target_vols === 2.4
      ? {
          model: "priming-v1",
          residual_vols: 0.8422111503247287,
          mass_g: 103.5880436795848,
          limited_estimate: true,
        }
      : { model: "priming-v1", reason: "missing_inputs" };
  },
};
