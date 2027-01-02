import { params, scene, primingVisual, recipe } from "./scenario.js";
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
const primingSteps = [
  ["start_priming", "adding_primer", "confirm_primer"],
  ["confirm_primer", "conditioning", "check"],
  ["check", "checking", "continue_conditioning", "finish"],
  ["continue_conditioning", "conditioning", "check"],
  ["check", "checking", "continue_conditioning", "finish"],
  ["finish", "completed"],
];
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
let externallyOccupiedValve;
let forcedWorkGeometryId;
function snapshot(id, carbonationBatches, recipe) {
  const { revision, carbonations } = carbonationBatches.get(id);
  const own = carbonations.find((row) =>
    row.spunding_assignments?.some((entry) => entry.source_id === "own" && !entry.ended_at),
  );
  const result = structuredClone({
    revision,
    ...(primingPrecision && {
      priming_processes: Object.fromEntries(
        carbonations.flatMap((row) => {
          const entries = row.process_execution?.entries;
          if (!entries || row.method !== "priming") return [];
          const { stage, at } = entries.at(-1);
          return [
            [
              row.id,
              {
                stage,
                entered_at: at,
                commands: primingSteps[entries.length - 1].slice(2).map((name) => ({ name })),
              },
            ],
          ];
        }),
      ),
    }),
    ...(params.has("forcedStartReceipts") && {
      forced_processes: Object.fromEntries(
        carbonations.flatMap((row) => {
          const entry = row.process_execution?.entries.at(-1);
          return row.method === "forced" && entry
            ? [
                [
                  row.id,
                  {
                    stage: entry.stage,
                    entered_at: entry.at,
                    mode: entry.command === "start_continuous" ? "continuous" : "periodic",
                    commands: [],
                  },
                ],
              ]
            : [];
        }),
      ),
    }),
    batch: { id, brew: { recipe }, carbonations },
    transferred_volume_l: 30,
    devices: [
      { id: "free", name: "Free valve", maximum_bar: 1 },
      {
        id: "busy",
        name: "Spunding valve with a long cellar equipment name",
        occupied_by: "Another portion in the conditioning cellar",
      },
      {
        id: "own",
        name: params.has("carbonationMetrics")
          ? "SpundingValveNorthCellarConditioningStationBackupManifold"
          : "Own valve",
        maximum_bar: params.has("carbonationMetrics") ? 1 : undefined,
        occupied_by: own?.id,
      },
    ],
  });
  const row = result.batch.carbonations.find(({ id }) => id === forcedWorkGeometryId);
  if (result.forced_processes && row?.process_execution) {
    const at = row.started_at;
    row.process_execution.entries.push({
      id: "geometry-check",
      stage: "checking",
      command: "check",
      mode: "periodic",
      at,
      skipped: [],
    });
    row.target_vols = 2.4;
    row.facts.push({
      id: "geometry-p",
      kind: "pressure_reading",
      pressure_bar: 0,
      temperature_c: 4,
      at,
    });
    result.forced_processes[row.id] = {
      stage: "checking",
      mode: "periodic",
      entered_at: at,
      commands: ["continue_rest", "repeat_charge", "finish"].map((name) => ({ name })),
    };
  }
  return result;
}

const primingPrecision = params.has("primingPrecision");
export const carbonationActions = params.has("carbonationActions") || primingPrecision;
const carbonationWrites = [];
const carbonationReads = [];
let metricsReadback;
let failNextRead = sessionStorage.getItem("fail-carbonation-on-reload") === "1";
if (failNextRead) sessionStorage.removeItem("fail-carbonation-on-reload");
let heldRead;
let releaseRead;
let loseNextPressureAck = false;
let loseNextStartAck = false;
let nextStartReadback;
let forcedStartReadback;
let refusePressureReadback = false;
const pressureWrites = [];
const carbonationBatches = createBatches(primingPrecision);
if (params.has("sameMinuteReadings")) {
  carbonationBatches.get("batch-1").carbonations[0].facts = [
    {
      id: "original-pressure",
      kind: "pressure_reading",
      at: "2026-10-25T03:30:12.000Z",
      pressure_bar: 0.25,
    },
  ];
}
if (params.has("carbonationMetrics")) {
  const started = "2026-10-25T01:00:00Z";
  const ended = "2026-10-25T02:00:00Z";
  const forced = carbonationBatches.get("batch-1").carbonations[0];
  Object.assign(forced, {
    temperature_assignments: [
      {
        id: "beer-probe",
        source_id: "sensor.north_cellar_conditioning_station_beer_temperature",
        started_at: started,
      },
    ],
    forced_actual_mass_g: 1234.56,
    forced_co2: {
      inputs: { liquid_initial_l: 27, liquid_target_l: 26.9, target_vols: 2.4 },
      calculation: { reason: "unknown_headspace", liquid_delta_g: -1234.56, residual_vols: 2.1 },
    },
    facts: [
      {
        id: "pressure",
        kind: "pressure_reading",
        at: started,
        pressure_bar: 3.125,
        temperature_c: 4,
        spunding_assignment_id: "original-valve",
      },
      {
        id: "temperature",
        kind: "temperature_reading",
        at: "2026-10-25T01:15:00Z",
        temperature_c: 18.75,
      },
      {
        id: "setpoint",
        kind: "spunding_setting",
        at: started,
        pressure_bar: 1.234,
        spunding_assignment_id: "original-valve",
      },
      { id: "regulator", kind: "regulator_setting", at: started, pressure_bar: 2.345 },
    ],
  });
  const priming = {
    primer: "sucrose",
    source: "manual_measurement",
    source_at: started,
    residual_vols: 2.5,
    fermentation: "finished",
    calculation: { model: "priming-v1", residual_vols: 2.5, mass_g: 0, reason: "target_exceeded" },
    actual_mass_g: 0,
  };
  carbonationBatches.get("batch-1").carbonations.push(
    {
      id: "active-spunding",
      method: "spunding",
      started_at: started,
      target_vols: 2.4,
      volume_l: 15,
      facts: [
        { id: "gravity", kind: "gravity_reading", at: started, sg_20_20: 1.019 },
        { id: "setpoint", kind: "spunding_setting", at: started, pressure_bar: 0 },
      ],
    },
    {
      id: "active-priming",
      method: "priming",
      started_at: started,
      target_vols: 2.4,
      volume_l: 15,
      priming,
    },
    {
      id: "finished-priming",
      method: "priming",
      started_at: started,
      ended_at: ended,
      target_vols: 2.4,
      volume_l: 15,
      priming,
      final_measurements: { note: "Packed in two kegs." },
    },
    {
      id: "partial-final-forced",
      method: "forced",
      started_at: started,
      ended_at: ended,
      final_measurements: { pressure_bar: 0 },
    },
    { id: "legacy-forced", method: "forced" },
  );
}
if (params.has("carbonationNavigation")) {
  const rows = carbonationBatches.get("batch-1").carbonations;
  rows[1] = { ...structuredClone(rows[0]), id: rows[1].id, spunding_assignments: [] };
  rows[1].facts = [
    {
      id: "legacy-pressure",
      kind: "pressure_reading",
      at: "2026-10-25T01:45:00Z",
      pressure_bar: 0.42,
    },
  ];
}
if (scene?.id === "priming-saved") {
  const { default: savedPriming } = await import("../gallery/priming-saved.json", {
    with: { type: "json" },
  });
  carbonationBatches.get("batch-1").carbonations.push(savedPriming);
}
// A cold gallery scene starts without the navigation test's reload fault.
if (scene) failNextRead = false;
export const carbonationSnapshot = (id) => snapshot(id, carbonationBatches, recipe);
let holdCarbonationAck;
let heldPrimingPreview;
export let carbonationAckCount = 0;

export const carbonationControls = {
  carbonationWrites,
  carbonationReads,
  metricsReadback: () => metricsReadback,
  pressureWrites,
  holdNextCarbonationRead() {
    heldRead = Promise.withResolvers();
  },
  releaseCarbonationRead() {
    releaseRead();
  },
  refuseNextPressureReadback() {
    refusePressureReadback = true;
  },
  setForcedWorkGeometry(id) {
    forcedWorkGeometryId = id;
  },
  forcedStartReadback: () => forcedStartReadback,
  nextForcedStartReadback(kind) {
    nextStartReadback = kind;
  },
  loseNextCarbonationStartAck() {
    loseNextStartAck = true;
  },
  loseNextPressureAck() {
    loseNextPressureAck = true;
  },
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
  occupyValveExternally(id) {
    externallyOccupiedValve = id;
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
    if (!primingVisual && !params.has("emptyCarbonation")) throw Error(msg.type);
    if (carbonationActions) {
      carbonationReads.push(msg.batch_id);
      if (failNextRead) {
        failNextRead = false;
        throw { code: "storage_unavailable" };
      }
      const result = carbonationSnapshot(msg.batch_id);
      if (nextStartReadback) {
        const kind = nextStartReadback;
        nextStartReadback = undefined;
        const row = result.batch.carbonations.at(-1);
        if (kind === "stale") result.revision -= 2;
        else if (kind === "missing") row.process_execution.entries = [];
        else if (kind === "different") row.process_execution.entries[0].id = "different-entry";
        forcedStartReadback = {
          revision: result.revision,
          id: row.id,
          entries: row.process_execution.entries.map(({ id }) => id),
        };
      }
      if (heldRead) {
        const { promise, resolve } = heldRead;
        heldRead = undefined;
        result.batch.carbonations[1].destination = "Obsolete connection reply";
        releaseRead = () => resolve(result);
        return promise;
      }
      if (params.has("carbonationMetrics")) metricsReadback = result;
      return result;
    }
    return {
      revision: 5,
      devices: [],
      transferred_volume_l: 30,
      batch: { id: msg.batch_id, brew: { recipe }, carbonations: [] },
    };
  },
  "brewery/carbonation/pressure"(msg) {
    const batch = carbonationBatches.get(msg.batch_id);
    const row = batch.carbonations.find((session) => session.id === msg.session_id);
    if (batch.revision !== msg.expected_revision) throw { code: "revision_conflict" };
    if (
      !row?.spunding_assignments?.some(
        (assignment) =>
          assignment.id === msg.assignment_id && assignment.source_id === msg.source_id,
      )
    )
      throw { code: "invalid_carbonation" };
    pressureWrites.push(msg);
    row.facts ??= [];
    row.facts.push({
      id: msg.fact_id,
      kind: msg.kind === "reading" ? "pressure_reading" : "spunding_setting",
      at: new Date().toISOString(),
      pressure_bar: msg.pressure_bar,
    });
    batch.revision++;
    if (loseNextPressureAck) {
      loseNextPressureAck = false;
      throw new Error("Connection lost after commit");
    }
    if (refusePressureReadback) {
      refusePressureReadback = false;
      failNextRead = true;
    }
    return {};
  },
  async "brewery/carbonation/execute"(request) {
    if (!primingPrecision && !params.has("forcedStartReceipts")) throw Error(request.type);
    const msg = JSON.parse(JSON.stringify(request));
    const batch = carbonationBatches.get(msg.batch_id);
    if (msg.expected_revision !== batch.revision) throw { code: "revision_conflict" };
    const { entry_id, from_entry_id, session, actual_mass_g, note } = msg.payload;
    let row = batch.carbonations.find(({ id }) => id === msg.session_id);
    if (params.has("forcedStartReceipts")) {
      const stage = { start_continuous: "connecting", start_periodic: "charging" }[msg.command];
      if (
        !stage ||
        row ||
        !entry_id ||
        from_entry_id !== undefined ||
        session?.id !== msg.session_id ||
        session.method !== "forced"
      )
        throw { code: "invalid_carbonation" };
      batch.carbonations.push({
        ...session,
        process_execution: {
          process: { initial_stage: stage, stages: [] },
          entries: [
            { id: entry_id, command: msg.command, stage, at: session.started_at, skipped: [] },
          ],
        },
      });
      carbonationWrites.push(msg);
      batch.revision++;
      const result = carbonationSnapshot(msg.batch_id);
      if (holdCarbonationAck) await holdCarbonationAck.promise;
      if (loseNextStartAck) {
        loseNextStartAck = false;
        throw { code: "connection_lost" };
      }
      return result;
    }
    const entries = row?.process_execution?.entries ?? [];
    const [command, stage] = primingSteps[entries.length] ?? [];
    if (!entry_id || msg.command !== command || from_entry_id !== entries.at(-1)?.id)
      throw { code: "invalid_carbonation" };
    if (!row) {
      if (!session || session.id !== msg.session_id || !matchesPrecisionPriming(session))
        throw { code: "invalid_carbonation" };
      row = {
        ...session,
        priming: { ...session.priming, calculation: precisionPrimingResult },
        process_execution: { process: { initial_stage: "preparing", stages: [] }, entries },
      };
      batch.carbonations.push(row);
    }
    const at = new Date(Date.parse(row.started_at) + entries.length * 60000).toISOString();
    entries.push({ id: entry_id, command, stage, at, skipped: [] });
    if (command === "confirm_primer" && actual_mass_g !== undefined)
      row.priming.actual_mass_g = actual_mass_g;
    if (command === "finish") {
      row.ended_at = at;
      row.final_measurements = { note };
    }
    carbonationWrites.push(msg);
    batch.revision++;
    if (command === "start_priming" && loseNextStartAck) {
      loseNextStartAck = false;
      throw { code: "connection_lost" };
    }
    return carbonationSnapshot(msg.batch_id);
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
    if (
      externallyOccupiedValve &&
      session?.spunding_assignments?.some(({ source_id }) => source_id === externallyOccupiedValve)
    ) {
      if (holdCarbonationAck) await holdCarbonationAck.promise;
      throw { code: "spunding_assignment_conflict" };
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
    if (!primingVisual && !params.has("emptyCarbonation")) throw Error(msg.type);
    if (params.has("carbonationMetrics") && msg.target_vols === 2.4) {
      return { recommended_pressure_bar: msg.temperature_c === 4 ? 0.456 : 1.876 };
    }
    return msg.temperature_c === 20 && msg.target_vols === 2.4
      ? { recommended_pressure_bar: 1.8741494354769326 }
      : {};
  },
  "brewery/carbonation/priming_preview"(msg) {
    if (!primingVisual && !params.has("emptyCarbonation")) throw Error(msg.type);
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
