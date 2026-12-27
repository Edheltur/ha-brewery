<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useHaComponents } from "../../../shared/ha/ha-components";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import { callBreweryWS, wsErrorCode } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";
import CarbonationTraces from "./carbonation-traces.vue";
import { degreesC } from "./carbonation-history";

type Result = Commands["brewery/carbonation/get"]["result"];
type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
type Fact = NonNullable<Session["facts"]>[number];
type FactKind = Fact["kind"];
type Fields = {
  started: string;
  ended: string;
  destination: string;
  volume: string;
  target: string;
  temperature: string;
  valve: string;
  sensor: string;
  finalPressure: string;
  finalTemperature: string;
  note: string;
};

const props = defineProps<{ batchId: string; visible: boolean; sessions?: Session[] }>();
const { hass, i18n } = useRecipeScreenUi();
const t = (key: string) => i18n.value.translateDynamic(`carbonation.${key}`);
const { state: selectorState } = useHaComponents(
  () => ["selector"],
  () => hass.value,
);
const snapshot = shallowRef<Result>();
const selected = ref<string>();
const sessions = computed(
  () => snapshot.value?.batch.carbonations ?? (snapshot.value ? [] : (props.sessions ?? [])),
);
const session = computed(() => sessions.value.find((row) => row.id === selected.value));
const form = ref<"new" | "historical" | "edit" | "finish" | "equipment">();
const fields = ref<Fields>();
const editedSpunding = ref<Assignment[]>([]);
const editedTemperature = ref<Assignment[]>([]);

const fact = ref<{
  id: string;
  kind: FactKind;
  at: string;
  pressure: string;
  before: string;
  after: string;
  temperature: string;
  useNative: boolean;
  sensorTemperatureAssignment?: string;
}>();
const pending = ref(false);
const error = ref<string>();
const confirmDelete = ref(false);
const uncertain = ref(false);
const pressureCalculation = shallowRef<Commands["brewery/carbonation/calculate"]["result"]>();
const measuredCalculation = shallowRef<Commands["brewery/carbonation/calculate"]["result"]>();
const finalCalculation = shallowRef<Commands["brewery/carbonation/calculate"]["result"]>();
const live = computed(
  () => session.value?.started_at && !session.value.ended_at && session.value.method === "forced",
);
const latest = computed(() =>
  (session.value?.facts ?? []).toReversed().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
);
const lastPressure = computed(() => latest.value.find((row) => row.kind === "pressure_reading"));
const lastCo2 = computed(() => latest.value.find((row) => row.kind === "co2_added"));
const currentValve = computed(() =>
  session.value?.spunding_assignments?.find((row) => !row.ended_at),
);
const currentSensor = computed(() =>
  session.value?.temperature_assignments?.find((row) => !row.ended_at),
);
const lastPressureSource = computed(() => {
  const assignment = session.value?.spunding_assignments?.find(
    (row) => row.id === lastPressure.value?.spunding_assignment_id,
  );
  return assignment
    ? (snapshot.value?.devices.find((device) => device.id === assignment.source_id)?.name ??
        assignment.source_id)
    : undefined;
});
const valveDevice = computed(() =>
  snapshot.value?.devices.find((device) => device.id === currentValve.value?.source_id),
);
const volumeFromTransfer = computed(
  () =>
    (form.value === "new" || form.value === "historical") &&
    fields.value?.volume === text(snapshot.value?.transferred_volume_l) &&
    snapshot.value?.transferred_volume_l !== undefined,
);
watch(
  () => {
    const device = valveDevice.value;
    const states = hass.value?.states;
    return device && states
      ? [states[device.setpoint_entity ?? ""], states[device.reading_entity ?? ""]]
      : [];
  },
  (next, previous) => {
    if (
      props.visible &&
      !pending.value &&
      !fact.value &&
      !form.value &&
      next.some((state, index) => state !== previous[index])
    )
      void read();
  },
);
const thermostat = {
  entity: { filter: { domain: "sensor", device_class: "temperature" } },
} as const;

const now = () => new Date().toISOString();
function localDate(value?: string) {
  if (!value) return "";
  const time = new Date(value);
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
const iso = (value: string, previous?: string) =>
  previous && localDate(previous) === value ? previous : new Date(value).toISOString();
function numeric(value?: string) {
  if (!value?.trim()) return undefined;
  const result = Number(value.trim().replace(",", "."));
  if (!Number.isFinite(result)) throw new Error("invalid number");
  return result;
}
const text = (value?: number) => (value === undefined ? "" : String(value));
function formatNumber(value: number, precision = 2) {
  return Intl.NumberFormat(hass.value?.language ?? "en", {
    maximumFractionDigits: precision,
  }).format(value);
}
function formatTime(value?: string) {
  return value && hass.value ? formatDateTime(value, hass.value) : t("unknown");
}
function identity(row: Session) {
  const values = [
    t(row.method),
    row.destination,
    row.volume_l === undefined ? undefined : `${formatNumber(row.volume_l)} L`,
    formatTime(row.started_at),
  ];
  return [...values.filter(Boolean), `#${row.id}`].join(" · ");
}

function newSessionId() {
  const existing = snapshot.value?.batch.carbonations ?? [];
  let id: string;
  do {
    id = crypto.randomUUID().slice(0, 8);
  } while (existing.some((row) => row.id === id));
  return id;
}

let unconfirmed: { id: string; candidate?: Session; factId?: string } | undefined;
function stableJson(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (key === "live_setpoint" || key === "live_reading") return undefined;
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

let readSequence = 0;
async function read(clearDraft = false) {
  if (!hass.value) return;
  const sequence = ++readSequence;
  try {
    const result = await callBreweryWS(hass.value, {
      type: "brewery/carbonation/get",
      batch_id: props.batchId,
    });
    if (sequence !== readSequence) return;
    snapshot.value = result;
    if (clearDraft) {
      const expected = unconfirmed;
      const saved = result.batch.carbonations?.find((row) => row.id === expected?.id);
      const confirmed = expected?.factId
        ? saved?.facts?.some((row) => row.id === expected.factId)
        : expected
          ? stableJson(saved) === stableJson(expected.candidate)
          : false;
      if (confirmed) {
        closeForm();
        selected.value = saved?.id;
      } else if (expected && saved) {
        // Keep the draft and require an explicit retry against the read revision.
        selected.value = saved.id;
      }
      unconfirmed = undefined;
      uncertain.value = false;
      error.value = undefined;
      if (!session.value) selected.value = undefined;
    }
  } catch {
    if (sequence === readSequence) error.value = "failed";
  }
}
watch(
  () => [props.batchId, props.visible] as const,
  ([id, visible], previous) => {
    if (id !== previous?.[0]) {
      ++readSequence;
      snapshot.value = undefined;
      selected.value = undefined;
      unconfirmed = undefined;
      uncertain.value = false;
      form.value = undefined;
      fields.value = undefined;
      fact.value = undefined;
    }
    if (visible && snapshot.value) void read();
  },
  { immediate: true },
);

async function openSession(id: string) {
  selected.value = id;
  await read();
}
async function createSession(mode: "new" | "historical") {
  if (!snapshot.value) await read();
  if (snapshot.value) enter(mode);
}
function enter(mode: NonNullable<typeof form.value>) {
  const row = mode === "new" || mode === "historical" ? undefined : session.value;
  const brew = snapshot.value?.batch.brew;
  const recipeTarget = brew && "recipe" in brew ? brew.recipe.beerjson.carbonation : undefined;
  fields.value = {
    started: localDate(row?.started_at ?? now()),
    ended: localDate(row?.ended_at ?? now()),
    destination: row?.destination ?? "",
    volume: text(row ? row.volume_l : snapshot.value?.transferred_volume_l),
    target: text(row ? row.target_vols : recipeTarget),
    temperature: "",
    sensor: currentSensor.value?.source_id ?? "",
    valve: currentValve.value?.source_id ?? "",
    finalPressure: text(row?.final_measurements?.pressure_bar),
    finalTemperature: text(row?.final_measurements?.temperature_c),
    note: row?.final_measurements?.note ?? "",
  };
  editedSpunding.value = (row?.spunding_assignments ?? []).map((assignment) => ({ ...assignment }));
  editedTemperature.value = (row?.temperature_assignments ?? []).map((assignment) => ({
    ...assignment,
  }));
  form.value = mode;
  fact.value = undefined;
  error.value = undefined;
}
function editAssignmentTime(
  assignment: Assignment,
  field: "started_at" | "ended_at",
  event: Event,
) {
  const value = (event.target as HTMLInputElement).value;
  if (value) assignment[field] = iso(value, assignment[field]);
}
function closeForm() {
  fields.value = undefined;
  form.value = undefined;
  fact.value = undefined;
  confirmDelete.value = false;
}
async function mutate(id: string, candidate?: Session) {
  if (!hass.value || !snapshot.value || pending.value || uncertain.value) return;
  pending.value = true;
  error.value = undefined;
  const batchId = props.batchId;
  ++readSequence;
  unconfirmed = { id, candidate };
  try {
    const result = await callBreweryWS(hass.value, {
      type: "brewery/carbonation/save",
      batch_id: batchId,
      session_id: id,
      expected_revision: snapshot.value.revision,
      ...(candidate === undefined ? {} : { session: candidate }),
    });
    if (batchId !== props.batchId) return;
    snapshot.value = result;
    unconfirmed = undefined;
    selected.value = candidate === undefined ? undefined : id;
    closeForm();
  } catch (failure) {
    if (batchId !== props.batchId) return;
    const code = wsErrorCode(failure);
    error.value =
      code === "spunding_assignment_conflict"
        ? "occupied"
        : code === "invalid_carbonation"
          ? "invalid"
          : code === "revision_conflict"
            ? "conflict"
            : "failed";
    uncertain.value = error.value === "failed" || error.value === "conflict";
  } finally {
    pending.value = false;
  }
}
type Assignment = NonNullable<Session["spunding_assignments"]>[number];
function assignments(
  previous: Assignment[] | undefined,
  replacement: string,
  at: string,
  end?: string,
): Assignment[] {
  const rows = [...(previous ?? [])];
  const open = rows.findLast((row) => !row.ended_at);
  if (open && open.source_id === replacement && !end) return rows;
  if (open) rows[rows.indexOf(open)] = { ...open, ended_at: end ?? at };
  if (replacement && !open && end && !previous?.length)
    rows.push({ id: crypto.randomUUID(), source_id: replacement, started_at: at, ended_at: end });
  if (replacement && !end)
    rows.push({ id: crypto.randomUUID(), source_id: replacement, started_at: at });
  return rows;
}
function submit() {
  const values = fields.value;
  if (!values || !form.value) return;
  try {
    const mode = form.value;
    const old = mode === "new" || mode === "historical" ? undefined : session.value;
    const started =
      mode === "finish" || mode === "equipment"
        ? old?.started_at
        : iso(values.started, old?.started_at);
    if (!started) return;
    const ended =
      mode === "historical" || mode === "finish" || old?.ended_at
        ? iso(values.ended, old?.ended_at)
        : undefined;
    const at = mode === "equipment" ? now() : started;
    const valveRows =
      mode === "edit"
        ? editedSpunding.value
        : assignments(old?.spunding_assignments, values.valve, at, ended);
    const sensorRows =
      mode === "edit"
        ? editedTemperature.value
        : assignments(old?.temperature_assignments, values.sensor, at, ended);
    const measurements = {
      pressure_bar: numeric(values.finalPressure),
      temperature_c: numeric(values.finalTemperature),
      note: values.note || undefined,
    };
    const manualTemperature = numeric(values.temperature);
    const facts = [...(old?.facts ?? [])];
    if (manualTemperature !== undefined && !old)
      facts.push({
        id: crypto.randomUUID(),
        at: started,
        kind: "temperature_reading",
        temperature_c: manualTemperature,
      });
    const candidate: Session = {
      ...old,
      id: old?.id ?? newSessionId(),
      method: "forced",
      started_at: started,
      ended_at: ended,
      destination: values.destination || undefined,
      volume_l: numeric(values.volume),
      target_vols: numeric(values.target),
      facts,
      spunding_assignments: valveRows,
      temperature_assignments: sensorRows,
      final_measurements: ended ? measurements : undefined,
    };
    void mutate(candidate.id, candidate);
  } catch {
    error.value = "invalid";
  }
}
function enterFact(kind: FactKind, previous?: Fact) {
  const useNative =
    !previous &&
    live.value === true &&
    Boolean(currentValve.value) &&
    (kind === "spunding_setting" || kind === "pressure_reading");
  const preset = useNative && kind === "pressure_reading" ? sensorTemperature.value : undefined;
  fact.value = {
    id: previous?.id ?? crypto.randomUUID(),
    kind,
    at: localDate(previous?.at ?? now()),
    pressure: text(previous?.pressure_bar),
    before: text(previous?.pressure_before_bar),
    after: text(previous?.pressure_after_bar),
    temperature: text(previous?.temperature_c ?? preset),
    useNative,
    sensorTemperatureAssignment: preset === undefined ? undefined : currentSensor.value?.id,
  };
}
function toggleNative(event: Event) {
  const draft = fact.value;
  if (!draft) return;
  draft.useNative = (event.target as HTMLInputElement).checked;
  if (!draft.useNative && draft.sensorTemperatureAssignment) {
    draft.temperature = "";
    draft.sensorTemperatureAssignment = undefined;
  }
}
function editFactTemperature(event: Event) {
  if (!fact.value) return;
  fact.value.temperature = (event.target as HTMLInputElement).value;
  fact.value.sensorTemperatureAssignment = undefined;
}
async function nativePressure(draft: NonNullable<typeof fact.value>, row: Session, value: number) {
  const owner = hass.value;
  const batchId = props.batchId;
  const valve = currentValve.value;
  if (!owner || !valve || !snapshot.value || pending.value || uncertain.value) return;
  pending.value = true;
  error.value = undefined;
  unconfirmed = { id: row.id, factId: draft.id };
  try {
    await callBreweryWS(owner, {
      type: "brewery/carbonation/pressure",
      batch_id: batchId,
      session_id: row.id,
      source_id: valve.source_id,
      assignment_id: valve.id,
      expected_revision: snapshot.value.revision,
      fact_id: draft.id,
      kind: draft.kind === "spunding_setting" ? "setpoint" : "reading",
      pressure_bar: value,
      ...(draft.kind === "pressure_reading" && draft.temperature.trim()
        ? { temperature_c: numeric(draft.temperature) }
        : {}),
      ...(draft.sensorTemperatureAssignment
        ? { temperature_assignment_id: draft.sensorTemperatureAssignment }
        : {}),
    });
    if (batchId !== props.batchId) return;
    await read();
    if (batchId !== props.batchId) return;
    if (session.value?.facts?.some((item) => item.id === draft.id)) {
      unconfirmed = undefined;
      closeForm();
    } else {
      uncertain.value = true;
      error.value = "failed";
    }
  } catch (failure) {
    if (batchId !== props.batchId) return;
    const code = wsErrorCode(failure);
    uncertain.value = true;
    error.value =
      code === "revision_conflict"
        ? "conflict"
        : code === "spunding_assignment_conflict"
          ? "occupied"
          : "failed";
  } finally {
    pending.value = false;
  }
}
function submitFact() {
  const row = session.value;
  const draft = fact.value;
  if (!row || !draft) return;
  try {
    const previous = row.facts?.find((item) => item.id === draft.id);
    const pressure = numeric(draft.pressure);
    if (draft.useNative && pressure !== undefined) {
      void nativePressure(draft, row, pressure);
      return;
    }
    const at = iso(draft.at, previous?.at);
    const valveAtTime = row.spunding_assignments?.find(
      (assignment) =>
        Date.parse(assignment.started_at) <= Date.parse(at) &&
        (!assignment.ended_at || Date.parse(at) < Date.parse(assignment.ended_at)),
    );
    const record: Fact = {
      ...previous,
      id: draft.id,
      at,
      kind: draft.kind,
      pressure_bar: pressure,
      spunding_assignment_id:
        previous?.spunding_assignment_id ??
        (draft.kind === "pressure_reading" || draft.kind === "spunding_setting"
          ? valveAtTime?.id
          : undefined),
      pressure_before_bar: numeric(draft.before),
      pressure_after_bar: numeric(draft.after),
      temperature_c: ["pressure_reading", "temperature_reading", "co2_added"].includes(draft.kind)
        ? numeric(draft.temperature)
        : undefined,
    };
    void mutate(row.id, {
      ...row,
      facts: previous
        ? row.facts?.map((item) => (item.id === draft.id ? record : item))
        : [...(row.facts ?? []), record],
    });
  } catch {
    error.value = "invalid";
  }
}
const sensorTemperature = computed(() => {
  const id =
    fields.value && (form.value === "new" || form.value === "equipment")
      ? fields.value.sensor
      : live.value
        ? currentSensor.value?.source_id
        : undefined;
  const state = id ? hass.value?.states?.[id] : undefined;
  return state ? degreesC(Number(state.state), state.attributes?.unit_of_measurement) : undefined;
});
const missingStatistics = computed(() => {
  const id = fields.value?.sensor;
  return Boolean(id && hass.value?.states?.[id]?.attributes?.state_class !== "measurement");
});
const manualTemperatureReading = computed(() =>
  latest.value.find((row) => row.kind === "temperature_reading"),
);
const manualTemperature = computed(() => manualTemperatureReading.value?.temperature_c);
const displayedTemperature = computed(() => sensorTemperature.value ?? manualTemperature.value);
const recommendationInputs = computed(() => {
  let temperature: number | undefined;
  let target: number | undefined;
  try {
    temperature = fields.value
      ? (numeric(fields.value.temperature) ?? sensorTemperature.value)
      : (sensorTemperature.value ?? manualTemperature.value);
    target = fields.value ? numeric(fields.value.target) : session.value?.target_vols;
  } catch {
    return undefined;
  }
  return temperature !== undefined && target !== undefined
    ? { temperature_c: temperature, target_vols: target }
    : undefined;
});
watch(
  recommendationInputs,
  (inputs, _previous, cleanup) => {
    pressureCalculation.value = undefined;
    if (!inputs || !hass.value) return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    void callBreweryWS(hass.value, { type: "brewery/carbonation/calculate", ...inputs }).then(
      (result) => {
        if (current) pressureCalculation.value = result;
      },
      () => {},
    );
  },
  { immediate: true },
);
watch(
  () => session.value?.final_measurements,
  (values, _previous, cleanup) => {
    finalCalculation.value = undefined;
    if (!hass.value || values?.temperature_c === undefined || values.pressure_bar === undefined)
      return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    void callBreweryWS(hass.value, {
      type: "brewery/carbonation/calculate",
      temperature_c: values.temperature_c,
      pressure_bar: values.pressure_bar,
    }).then(
      (result) => {
        if (current) finalCalculation.value = result;
      },
      () => {},
    );
  },
  { immediate: true },
);
watch(
  [lastPressure, () => session.value?.target_vols],
  ([reading, target], _previous, cleanup) => {
    measuredCalculation.value = undefined;
    if (!hass.value || reading?.temperature_c === undefined || target === undefined) return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    void callBreweryWS(hass.value, {
      type: "brewery/carbonation/calculate",
      temperature_c: reading.temperature_c,
      target_vols: target,
    }).then(
      (result) => {
        if (current) measuredCalculation.value = result;
      },
      () => {},
    );
  },
  { immediate: true },
);
function duration(start?: string, end = now()) {
  return start
    ? `${formatNumber(Math.max(0, (Date.parse(end) - Date.parse(start)) / 3_600_000), 1)} ${t("hours")}`
    : t("unknown");
}
</script>

<template>
  <section class="carbonation">
    <h3>{{ t("heading") }}</h3>
    <p v-if="error" role="alert">{{ t(error) }}</p>
    <button v-if="error" type="button" @click="read(true)">{{ t("retry") }}</button>
    <template v-if="!session && !form">
      <ul v-if="sessions.length">
        <li v-for="row in sessions" :key="row.id">
          <button type="button" @click="openSession(row.id)">{{ identity(row) }}</button>
        </li>
      </ul>
      <div class="actions">
        <button type="button" @click="createSession('new')">{{ t("new") }}</button>
        <button type="button" @click="createSession('historical')">{{ t("historical") }}</button>
      </div>
    </template>
    <template v-if="session">
      <button
        type="button"
        @click="
          selected = undefined;
          closeForm();
        "
      >
        {{ t("back") }}
      </button>
      <h4>{{ identity(session) }}</h4>
      <p v-if="session.started_at">
        {{ t("duration") }} · {{ duration(session.started_at, session.ended_at) }}
      </p>
      <p v-if="session.target_vols !== undefined">
        {{ t("target") }} · {{ formatNumber(session.target_vols, 1) }}
      </p>
      <p v-if="live && !form && displayedTemperature !== undefined">
        {{ t("temperature") }} · {{ formatNumber(displayedTemperature, 1) }}
        <template v-if="sensorTemperature !== undefined && currentSensor">
          · {{ currentSensor.source_id }}
        </template>
        <template v-else-if="manualTemperatureReading">
          · {{ formatTime(manualTemperatureReading.at) }}
        </template>
      </p>
      <p v-if="lastPressure?.pressure_bar !== undefined">
        {{ t("last_pressure") }} · {{ formatNumber(lastPressure.pressure_bar) }} bar ·
        {{ formatTime(lastPressure.at) }}
        <template v-if="lastPressureSource">· {{ lastPressureSource }}</template>
      </p>
      <p v-if="lastCo2 && live">{{ t("last_co2") }} · {{ duration(lastCo2.at) }}</p>
      <p v-if="session.ended_at">
        {{ t("ended_at") }} ·
        <time :datetime="session.ended_at">{{ formatTime(session.ended_at) }}</time>
      </p>
      <template v-if="session.final_measurements">
        <p v-if="session.final_measurements.pressure_bar !== undefined">
          {{ t("final_pressure") }} · {{ formatNumber(session.final_measurements.pressure_bar) }}
        </p>
        <p v-if="session.final_measurements.temperature_c !== undefined">
          {{ t("final_temperature") }} ·
          {{ formatNumber(session.final_measurements.temperature_c) }}
        </p>
        <p>
          {{ t("estimate") }} ·
          {{
            finalCalculation?.equilibrium_estimate_vols === undefined
              ? t("unknown")
              : formatNumber(finalCalculation.equilibrium_estimate_vols, 1)
          }}
        </p>
        <p v-if="session.final_measurements.note">{{ session.final_measurements.note }}</p>
      </template>
      <div v-if="!form && !fact && !confirmDelete" class="actions">
        <button v-if="live" type="button" @click="enter('finish')">{{ t("finish") }}</button>
        <button v-if="live" type="button" @click="enter('equipment')">{{ t("equipment") }}</button>
        <button
          v-if="session.started_at && session.method === 'forced'"
          type="button"
          @click="enter('edit')"
        >
          {{ t("edit") }}
        </button>
        <button type="button" @click="confirmDelete = true">{{ t("delete") }}</button>
      </div>
      <div v-if="confirmDelete" class="actions" :aria-label="identity(session)">
        <button type="button" :disabled="pending || uncertain" @click="mutate(session.id)">
          {{ t("confirm_delete") }}
        </button>
        <button type="button" @click="closeForm()">{{ t("cancel") }}</button>
      </div>
    </template>

    <p v-if="pressureCalculation?.recommended_pressure_bar !== undefined">
      {{ t("recommendation") }} ·
      {{ formatNumber(pressureCalculation.recommended_pressure_bar) }} bar
    </p>
    <p
      v-if="
        pressureCalculation?.recommended_pressure_bar !== undefined &&
        valveDevice?.maximum_bar !== undefined &&
        pressureCalculation.recommended_pressure_bar > valveDevice.maximum_bar
      "
      role="status"
    >
      {{ t("pressure_limit") }}
    </p>
    <p
      v-if="
        lastPressure?.pressure_bar !== undefined &&
        measuredCalculation?.recommended_pressure_bar !== undefined
      "
    >
      {{ t("deviation") }} ·
      {{ formatNumber(lastPressure.pressure_bar - measuredCalculation.recommended_pressure_bar) }}
      bar
    </p>
    <form v-if="fields && form" class="fields" @submit.prevent="submit">
      <label v-if="form !== 'equipment' && form !== 'finish'"
        >{{ t("started_at")
        }}<input v-model="fields.started" type="datetime-local" step="1" required
      /></label>
      <label v-if="form === 'historical' || form === 'finish' || session?.ended_at"
        >{{ t("ended_at") }}<input v-model="fields.ended" type="datetime-local" step="1" required
      /></label>
      <template v-if="form !== 'finish' && form !== 'equipment'">
        <label>{{ t("destination") }}<input v-model="fields.destination" /></label>
        <label>{{ t("volume") }}<input v-model="fields.volume" inputmode="decimal" /></label>
        <p v-if="volumeFromTransfer">{{ t("volume_source") }}</p>
        <label>{{ t("target") }}<input v-model="fields.target" inputmode="decimal" /></label>
        <label v-if="form === 'new' || form === 'historical'"
          >{{ t("temperature") }}<input v-model="fields.temperature" inputmode="decimal"
        /></label>
      </template>
      <template v-if="form === 'edit'">
        <fieldset
          v-for="assignment in [...editedSpunding, ...editedTemperature]"
          :key="assignment.id"
        >
          <legend>
            {{
              snapshot?.devices.find((device) => device.id === assignment.source_id)?.name ??
              assignment.source_id
            }}
          </legend>
          <label
            >{{ t("started_at") }}
            <input
              :value="localDate(assignment.started_at)"
              type="datetime-local"
              step="1"
              required
              @change="editAssignmentTime(assignment, 'started_at', $event)"
            />
          </label>
          <label v-if="assignment.ended_at"
            >{{ t("ended_at") }}
            <input
              :value="localDate(assignment.ended_at)"
              type="datetime-local"
              step="1"
              required
              @change="editAssignmentTime(assignment, 'ended_at', $event)"
            />
          </label>
        </fieldset>
      </template>
      <template v-if="['new', 'historical', 'equipment'].includes(form)">
        <label
          >{{ t("spunding") }}
          <select v-model="fields.valve">
            <option value="">{{ t("none") }}</option>
            <option
              v-for="device in snapshot?.devices"
              :key="device.id"
              :value="device.id"
              :disabled="
                form !== 'historical' &&
                Boolean(device.occupied_by) &&
                device.id !== currentValve?.source_id
              "
            >
              {{ device.name }}{{ device.occupied_by ? ` · ${device.occupied_by}` : "" }}
            </option>
          </select>
        </label>
        <ha-selector
          v-if="hass && selectorState === 'ready'"
          name="beer-temperature-sensor"
          :disabled.prop="pending"
          :required.prop="false"
          :hass.prop="hass"
          :selector.prop="thermostat"
          :value.prop="fields.sensor || undefined"
          :label.prop="t('temperature_sensor')"
          @value-changed="
            fields.sensor = typeof $event.detail.value === 'string' ? $event.detail.value : ''
          "
        />
        <p v-if="missingStatistics" role="status">{{ t("no_statistics") }}</p>
      </template>
      <template v-if="form === 'historical' || form === 'finish' || session?.ended_at">
        <label
          >{{ t("final_pressure") }}<input v-model="fields.finalPressure" inputmode="decimal"
        /></label>
        <label
          >{{ t("final_temperature") }}<input v-model="fields.finalTemperature" inputmode="decimal"
        /></label>
        <label>{{ t("note") }}<textarea v-model="fields.note" /></label>
      </template>
      <div class="actions">
        <button type="submit" :disabled="pending || uncertain">{{ t("save") }}</button>
        <button type="button" @click="closeForm()">{{ t("cancel") }}</button>
      </div>
    </form>

    <template v-if="session?.started_at && session.method === 'forced' && !form">
      <div v-if="live && !fact" class="actions">
        <button
          v-for="kind in [
            'pressure_reading',
            'temperature_reading',
            'regulator_setting',
            'regulator_disconnected',
            'co2_added',
            'spunding_setting',
          ] as const"
          :key="kind"
          type="button"
          @click="enterFact(kind)"
        >
          {{ t(kind) }}
        </button>
      </div>
      <form v-if="fact" class="fields" :aria-label="identity(session)" @submit.prevent="submitFact">
        <h5>{{ t(fact.kind) }}</h5>
        <label
          v-if="
            live &&
            currentValve &&
            !session.facts?.some((item) => item.id === fact?.id) &&
            (fact.kind === 'pressure_reading' || fact.kind === 'spunding_setting')
          "
        >
          <span
            ><input :checked="fact.useNative" type="checkbox" @change="toggleNative" />
            {{ t("live_pressure") }}</span
          >
        </label>
        <label v-if="!fact.useNative"
          >{{ t("fact_at") }}<input v-model="fact.at" type="datetime-local" step="1" required
        /></label>
        <label
          v-if="['pressure_reading', 'regulator_setting', 'spunding_setting'].includes(fact.kind)"
        >
          {{ t("pressure") }}<input v-model="fact.pressure" inputmode="decimal" required />
        </label>
        <template v-if="fact.kind === 'co2_added'">
          <label
            >{{ t("pressure_before") }}<input v-model="fact.before" inputmode="decimal"
          /></label>
          <label>{{ t("pressure_after") }}<input v-model="fact.after" inputmode="decimal" /></label>
        </template>
        <label
          v-if="
            !fact.useNative &&
            ['pressure_reading', 'temperature_reading', 'co2_added'].includes(fact.kind)
          "
        >
          {{ t("temperature")
          }}<input
            :value="fact.temperature"
            @input="editFactTemperature"
            inputmode="decimal"
            :required="fact.kind === 'temperature_reading'"
          />
        </label>
        <div class="actions">
          <button type="submit" :disabled="pending || uncertain">{{ t("save") }}</button>
          <button type="button" @click="closeForm()">{{ t("cancel") }}</button>
        </div>
      </form>
      <CarbonationTraces
        v-if="visible && snapshot"
        :session="session"
        :regulator="snapshot?.regulator_intervals?.[session.id] ?? []"
      />
      <details v-if="latest.length">
        <summary>{{ t("history") }}</summary>
        <ul>
          <li v-for="item in latest" :key="item.id">
            {{ formatTime(item.at) }} · {{ t(item.kind) }}
            <template v-if="item.pressure_bar !== undefined">
              · {{ formatNumber(item.pressure_bar) }} bar</template
            >
            <template v-if="item.temperature_c !== undefined">
              · {{ formatNumber(item.temperature_c) }} °C</template
            >
            <template v-if="item.pressure_before_bar !== undefined">
              · {{ t("pressure_before") }} {{ formatNumber(item.pressure_before_bar) }}</template
            >
            <template v-if="item.pressure_after_bar !== undefined">
              · {{ t("pressure_after") }} {{ formatNumber(item.pressure_after_bar) }}</template
            >
            <div class="actions">
              <button type="button" @click="enterFact(item.kind, item)">{{ t("edit") }}</button>
              <button
                type="button"
                :disabled="pending || uncertain"
                @click="
                  mutate(session.id, {
                    ...session,
                    facts: session.facts?.filter((row) => row.id !== item.id),
                  })
                "
              >
                {{ t("delete_fact") }}
              </button>
            </div>
          </li>
        </ul>
      </details>
      <details
        v-if="session.spunding_assignments?.length || session.temperature_assignments?.length"
      >
        <summary>{{ t("equipment_history") }}</summary>
        <ul>
          <li
            v-for="item in [
              ...(session.spunding_assignments ?? []),
              ...(session.temperature_assignments ?? []),
            ]"
            :key="item.id"
          >
            {{
              snapshot?.devices.find((device) => device.id === item.source_id)?.name ??
              item.source_id
            }}
            · {{ formatTime(item.started_at) }}
            <template v-if="item.ended_at">– {{ formatTime(item.ended_at) }}</template>
          </li>
        </ul>
      </details>
    </template>
  </section>
</template>

<style scoped>
.carbonation {
  display: grid;
  gap: var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
}
.carbonation p,
.carbonation h3,
.carbonation h4,
.carbonation h5 {
  margin: 0;
}
.fields,
.fields label {
  display: grid;
  gap: var(--ha-space-1, 4px);
  min-width: 0;
}
.fields input,
.fields select,
.fields textarea {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
}
.actions {
  display: flex;
  gap: var(--ha-space-2, 8px);
  flex-wrap: wrap;
}
button,
input,
select,
textarea {
  font: inherit;
  color: var(--primary-text-color);
  background: var(--card-background-color);
}
button {
  min-height: 2.75rem;
  white-space: normal;
}
</style>
