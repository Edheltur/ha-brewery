<script setup lang="ts">
import BreweryEmptyState from "../../../shared/components/brewery-empty-state.vue";
import { useDelayedPending } from "../../../shared/components/use-delayed-pending";
import MetricCard from "../../../shared/components/metric-card.vue";
import MetricGrid from "../../../shared/components/metric-grid.vue";
import MoreActions from "../../../shared/components/more-actions.vue";
import BatchActionRow from "../batch-action-row.vue";
import SectionPending from "../../../shared/components/section-pending.vue";
import {
  computed,
  nextTick,
  inject,
  onScopeDispose,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
  type Ref,
} from "vue";
import BreweryForm from "../../../shared/forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../../../shared/forms/models.jsonschema";
import { formControl } from "../../../shared/forms/field-control";
import { numberLimitMessage } from "../../../shared/forms/error-message";
import { parseDecimal } from "../../../shared/forms/form-values";
import {
  carbonationStageAppearance,
  stageFacts,
  supplementaryCommands,
} from "./carbonation-stage-appearance";
import BottleDose from "./bottle-dose.vue";
import DecimalInput from "../../../shared/forms/decimal-input.vue";
import {
  actionFocusAvailable,
  confirmBrewTransition,
  confirmDeletion,
  restoreDeletionFocus,
} from "../../../shared/ha/ha-confirm-deletion";
import { useHaComponents, type HaSelectorConfig } from "../../../shared/ha/ha-components";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import {
  createQuantityFormatter,
  createRegionalNumberFormatter,
} from "../../../shared/formatting/quantity-format";
import {
  createCalendarDateFormatter,
  formatDateTime,
  relativeSeconds,
  zonedWallTime,
} from "../../../shared/formatting/date-time-format";
import { callBreweryWS, wsErrorCode } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";
import {
  exactFermentation,
  fermentationStatus,
  hasFermentation,
  isFermentationAnchor,
  resolveFermentation,
  useFermentationLookup,
} from "../../fermentation/fermentation-data";
import { planningTimestamp } from "../planning-date";
import CarbonationTraces from "./carbonation-traces.vue";
import { correctedFinalValue, degreesC } from "./carbonation-history";

import { missingBatchRoute } from "../../brew/card-navigation-context";
import {
  processFormCommands,
  type CarbonationNavigation,
  type CarbonationPosition,
  sessionPages,
  type SessionPage,
  type SessionEditor,
  type RegistrationStep,
} from "./carbonation-navigation";

type Result = Commands["brewery/carbonation/get"]["result"];
type ProcessPayload = Commands["brewery/carbonation/execute"]["request"]["payload"];
const forcedMode = ref<"continuous" | "periodic">("continuous");
const processIntent = shallowRef<{
  command: string;
  revision: number;
  entry?: string;
  stages?: string[];
  confirmSkips: boolean;
}>();
const processCommand = computed(() => processIntent.value?.command);
const processUsesForm = computed(
  () =>
    processCommand.value?.startsWith("adopt_") ||
    processFormCommands.some((name) => name === processCommand.value),
);
const supplyOptions = ["unknown", "connected", "disconnected"] as const;
const forcedSupply = ref<(typeof supplyOptions)[number]>("unknown");
const processInputs = ref({
  pressure: "",
  before: "",
  after: "",
  temperature: "",
  fraction: "",
  mass: "",
});
const startModeOptions = ["continuous", "periodic"] as const;
type Session = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
type Priming = NonNullable<Session["priming"]>;
type PrimingResult = NonNullable<Priming["calculation"]>;
type ForcedPreview = Commands["brewery/carbonation/forced_co2_preview"];
type ForcedInputs = ForcedPreview["request"]["inputs"];
type ForcedResult = ForcedPreview["result"];
type Fact = NonNullable<Session["facts"]>[number];
type FactKind = Fact["kind"];
type Fields = {
  started: string;
  ended: string;
  destination: string;
  fermentationAnchor: string;
  volume: string;
  target: string;
  temperature: string;
  valve: string;
  sensor: string;
  finalPressure: string;
  finalTemperature: string;
  initialGasFraction: string;
  targetGasFraction: string;
  finalGasFraction: string;
  note: string;
};

const props = defineProps<{
  batchId: string;
  visible: boolean;
  navigation?: CarbonationNavigation;
  batchStale?: boolean;
  parent: { revision: number; sessions?: Session[] };
}>();
const missingBatch = inject(missingBatchRoute, undefined);
const { hass, i18n, language, numberFormat, dark } = useRecipeScreenUi();
const quantities = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
const t = (key: string) =>
  soda.value && key === "temperature"
    ? i18n.value.t("brew.journal.fields.temperature")
    : i18n.value.translateDynamic(`carbonation.${key}`);
const volumeUnit = computed(() => t("unit_liter"));
const pressureUnit = computed(() => t("unit_bar"));
const fieldLabel = (key: string) => t(key)?.replace(/, (?:bar|бар|°C|vols|L|л|g|г)$/i, "");
const registrationStep = ref<RegistrationStep>();
const selectionHeading = useTemplateRef<HTMLElement>("selectionHeading");
const selectionList = useTemplateRef<HTMLElement>("selectionList");
const registrationDraft = shallowRef<{
  method: Session["method"];
  fields?: Fields;
  fieldMethod?: Session["method"];
  explicitVolume?: boolean;
  explicitTemperature?: boolean;
  priming?: typeof primingDraft.value;
}>();
const methods = [
  { value: "forced", label: "forced", icon: "mdi:gas-cylinder" },
  { value: "spunding", label: "spunding_method", icon: "mdi:gauge" },
  { value: "priming", label: "priming", icon: "mdi:bottle-soda-classic-outline" },
] as const;
const form = ref<"new" | "historical" | SessionEditor>();
const newForm = computed(() => form.value === "new" || form.value === "historical");
const registrationHost = useTemplateRef<HTMLElement>("registrationHost");
const { state: components } = useHaComponents(
  () => [
    "buttons",
    "dropdown",
    "lists",
    "dialog",
    "expansion",
    "textInputs",
    "checkbox",
    "picker",
    "selector",
  ],
  () => hass.value,
  () => registrationHost.value,
);
const { state: methodControls } = useHaComponents(
  () =>
    newForm.value ||
    processCommand.value === "charge" ||
    processCommand.value?.startsWith("switch_")
      ? ["select"]
      : [],
  () => hass.value,
);
const snapshot = shallowRef<Result>();
const soda = computed(() => {
  const brew = snapshot.value?.batch.brew;
  return brew && "recipe" in brew && brew.recipe.beerjson.type === "soda";
});
const noRegulatorIntervals: never[] = [];
const parentSnapshot = shallowRef(props.parent);
const parentRevisionFloor = computed(() =>
  Math.max(props.parent.revision, parentSnapshot.value.revision),
);
const blocked = computed(
  () => pending.value || uncertain.value || Boolean(props.navigation?.interrupted),
);
const missingRoute = ref(false);
const navigationBlocked = computed(
  () =>
    pending.value ||
    uncertain.value ||
    confirmDelete.value ||
    (props.visible && Boolean(props.navigation?.interrupted) && !missingRoute.value),
);
const pendingReadback = shallowRef<{ id: string; factId: string }>();
const checkingReadback = ref(false);
const showCheckingReadback = useDelayedPending(() => checkingReadback.value);
async function retryReadback() {
  const receipt = pendingReadback.value;
  if (!receipt || checkingReadback.value) return;
  checkingReadback.value = true;
  try {
    if ((await read("refresh")) && pendingReadback.value === receipt && hasReadback(receipt))
      pendingReadback.value = undefined;
  } finally {
    checkingReadback.value = false;
  }
}
defineExpose({ navigationBlocked });
const routeRead = ref<"pending" | "failed">();
const routeReadable = useDelayedPending(() => routeRead.value === "pending");
const reviewedSnapshot = shallowRef<{
  position: CarbonationPosition | undefined;
  snapshot: Result;
  generation: number;
}>();
const interruptedReadReady = computed(() => {
  const review = reviewedSnapshot.value;
  return Boolean(
    review &&
    props.visible &&
    components.value === "ready" &&
    connectionOnline.value &&
    review.position === props.navigation?.position &&
    review.generation === connectionGeneration.value &&
    review.snapshot === snapshot.value &&
    review.snapshot.revision >= parentRevisionFloor.value &&
    review.position?.sessionId === selected.value,
  );
});
let preparedPosition: CarbonationPosition | undefined;
function openPosition(position: CarbonationPosition) {
  preparedPosition = position;
  props.navigation?.open(position);
}
function cancelEditor() {
  if (props.navigation && !reviewedConflict.value) props.navigation.back();
  else {
    const discardRegistration = reviewedConflict.value && registrationStep.value === "new";
    closeForm();
    props.navigation?.markWrite(false);
    if (!blocked.value && props.navigation?.position?.editor) {
      if (discardRegistration) props.navigation.list();
      else props.navigation.back();
    }
  }
}
function confirmPosition(id?: string) {
  registrationDraft.value = undefined;
  registrationStep.value = undefined;
  closeForm(true);
  pending.value = false;
  selected.value = id;
  props.navigation?.markWrite(false);
  if (!id || props.navigation?.position?.editor?.kind !== "journal")
    props.navigation?.confirmed(id);
}

const selected = ref<string>();
const sessions = computed(
  () =>
    snapshot.value?.batch.carbonations ??
    (snapshot.value ? [] : (parentSnapshot.value.sessions ?? [])),
);
const session = computed(() => sessions.value.find((row) => row.id === selected.value));
// A newer batch projection supersedes the last detailed read as evidence of emptiness.
const emptyListConfirmed = computed(
  () => !snapshot.value || snapshot.value.revision >= parentRevisionFloor.value,
);
function hasReadback(receipt: NonNullable<typeof pendingReadback.value>) {
  return sessions.value
    .find((row) => row.id === receipt.id)
    ?.facts?.some((item) => item.id === receipt.factId);
}
const fields = ref<Fields>();
const method = ref<Session["method"]>("forced");
const spunding = computed(() => session.value?.method === "spunding");
const links = computed(() => {
  const brew = snapshot.value?.batch.brew;
  return brew && "journal" in brew
    ? brew.journal.filter(isFermentationAnchor).filter(hasFermentation)
    : [];
});
const selectedFermentation = computed(() =>
  links.value.find((link) => link.id === session.value?.fermentation_anchor_id),
);
const newFermentation = computed(() =>
  form.value === "new" && method.value === "spunding"
    ? links.value.find((link) => link.id === fields.value?.fermentationAnchor)
    : undefined,
);
const {
  data: fermentationData,
  recorder: fermentationRecorder,
  recheck: recheckFermentation,
} = useFermentationLookup(
  () => {
    const link = newFermentation.value ?? (spunding.value ? selectedFermentation.value : undefined);
    return link ? [link] : [];
  },
  true,
  () => props.visible,
);
const explicitTemperature = ref(false);
const temperatureProposal = computed(() => {
  const link = newFermentation.value;
  const data = fermentationData.value;
  const source = exactFermentation(data.batches, link?.fermentation_batch_id, "temperature");
  if (!props.visible || form.value !== "new" || method.value !== "spunding") return undefined;
  if (!link || !source) return "";
  const { start, end } = source.batch;
  const now = Date.now() / 1000;
  return start !== null && start <= now && (end === null || end > now) ? source.entity : "";
});
watch(
  temperatureProposal,
  (entity) => {
    if (props.visible && form.value === "new" && fields.value && !explicitTemperature.value)
      fields.value.sensor = entity ?? currentSensor.value?.source_id ?? "";
  },
  { flush: "sync" },
);
function chooseTemperature(value: unknown) {
  if (!fields.value) return;
  explicitTemperature.value = true;
  fields.value.sensor = typeof value === "string" ? value : "";
}
const linkName = (link: (typeof links.value)[number]) =>
  [link.name ?? link.id, link.portion_id].filter(Boolean).join(" · ");
const linkLabel = (link: (typeof links.value)[number]) => {
  const name = linkName(link);
  const sameName = links.value.filter((option) => linkName(option) === name);
  return sameName.length > 1 ? `${name} · ${sameName.indexOf(link) + 1}` : name;
};
const linkedGravity = computed(() => {
  const link = selectedFermentation.value;
  if (!link) return { status: "linked_gravity_missing" };
  const data = fermentationData.value;
  const status = fermentationStatus(data, link, Date.now() / 1000).status;
  if (status === "ended") return { status: "linked_gravity_ended" };
  const entity = resolveFermentation(data, link)?.roles.sg;
  const state = entity ? data.states?.[entity]?.state : undefined;
  const sg = state?.trim() ? Number(state) : NaN;
  // ha-fermentation reports cached source state without physical sample provenance.
  return status === "active" && entity && sg >= 0.8 && sg <= 1.5
    ? { status: "linked_gravity_freshness_unknown", sg, entity }
    : { status: "linked_gravity_missing" };
});
const primers = ["sucrose", "dextrose_anhydrous", "dextrose_monohydrate", "other"] as const;
const residualSources = [
  "unknown",
  "manual_measurement",
  "manual_estimate",
  "atmospheric",
  "closed",
] as const;
const fermentationStates = ["unknown", "finished", "unfinished"] as const;
const primingDraft = ref({
  primer: "sucrose" as Priming["primer"],
  source: "unknown" as Priming["source"],
  fermentation: "unknown" as Priming["fermentation"],
  at: "",
  residual: "",
  temperature: "",
  pressure: "",
  actualMass: "",
});
const bottleVolume = ref("");
watch([() => props.batchId, method, selected], () => (bottleVolume.value = ""));
const bottleLabels = computed(() => ({
  label: t("priming_bottle_volume"),
  doseLabel: t("priming_bottle_dose"),
  oversize: t("priming_bottle_oversize"),
  invalid: t("forced_invalid_field"),
  small: t("priming_bottle_small"),
  volumeUnit: volumeUnit.value,
  massUnit: i18n.value.t("units.mass.g"),
  formatter: createRegionalNumberFormatter(language.value, numberFormat.value, {
    maximumFractionDigits: 2,
    useGrouping: false,
  }),
}));
const primingPreview = shallowRef<PrimingResult>();
const primingPreviewFailed = ref(false);
const manualResidual = computed(
  () =>
    primingDraft.value.source === "manual_measurement" ||
    primingDraft.value.source === "manual_estimate",
);
const equilibriumResidual = computed(
  () => primingDraft.value.source === "atmospheric" || primingDraft.value.source === "closed",
);
const dateDefinition = shallowRef<FormDefinition>();
const editedSpunding = ref<Assignment[]>([]);
const editedTemperature = ref<Assignment[]>([]);

const factKinds = computed<FactKind[]>(() =>
  session.value?.method === "priming"
    ? []
    : [
        "pressure_reading",
        "temperature_reading",
        ...(spunding.value
          ? (["gravity_reading"] as const)
          : (["regulator_setting", "regulator_disconnected", "co2_added"] as const)),
        "spunding_setting",
      ],
);

const fact = ref<{
  id: string;
  kind: FactKind;
  at: string;
  pressure: string;
  before: string;
  after: string;
  temperature: string;
  useNative: boolean;
  current: boolean;
  suggestTemperature: boolean;
  temperatureEdited: boolean;
  gravity: string;
}>();
const pending = ref(false);
const error = ref<string>();
const equipmentPanel = useTemplateRef<
  HTMLElementTagNameMap["ha-expansion-panel"] & { updateComplete?: Promise<unknown> }
>("equipmentPanel");
const valveControl = useTemplateRef<HTMLElement>("valveControl");
watch(
  error,
  async (reason) => {
    if (reason !== "occupied") return;
    const panel = equipmentPanel.value;
    if (panel && form.value !== "equipment") {
      panel.expanded = true;
      await panel.updateComplete;
    }
    await nextTick();
    const host = valveControl.value;
    const control = host && (await formControl(host));
    if (error.value === reason && control?.isConnected && valveControl.value === host) {
      control.focus({ preventScroll: true });
      host?.scrollIntoView({ block: "center", inline: "nearest" });
    }
  },
  { flush: "post" },
);

const confirmDelete = ref(false);
const uncertain = ref(false);
const reviewedConflict = ref(false);
const draftRevision = ref<number>();
let viewEpoch = 0;
const live = computed(
  () => session.value?.started_at && !session.value.ended_at && session.value.method !== "priming",
);
// At equal instants the later entry in the persisted journal takes precedence.
const latest = computed(() =>
  (session.value?.facts ?? []).toReversed().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
);
type StageEntry = NonNullable<Session["process_execution"]>["entries"][number];
const journalRows = computed(() => {
  const entries = session.value?.process_execution?.entries ?? [];
  const effects = new Map(
    entries.flatMap((entry) => (entry.effect_fact ? [[entry.effect_fact.id, entry] as const] : [])),
  );
  const grouped = new Set<string>();
  const rows: { key: string; at: string; fact?: Fact; entry?: StageEntry }[] = latest.value.map(
    (fact) => {
      const match = effects.get(fact.id);
      const entry = match && Date.parse(match.at) === Date.parse(fact.at) ? match : undefined;
      if (entry) grouped.add(entry.id);
      return { key: `fact:${fact.id}`, at: fact.at, fact, entry };
    },
  );
  for (const entry of entries.toReversed()) {
    if (!grouped.has(entry.id)) rows.push({ key: `stage:${entry.id}`, at: entry.at, entry });
  }
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
});
const lastGravity = computed(() => latest.value.find((row) => row.kind === "gravity_reading"));
const lastPressure = computed(() => {
  const reading = latest.value.filter((row) => row.kind === "pressure_reading");
  const check = session.value?.process_execution?.entries.at(-1);
  if (!spunding.value || check?.stage !== "checking") return reading[0];
  return reading.find(
    (row) => row.stage_entry_id === check.id && Date.parse(row.at) >= Date.parse(check.at),
  );
});
const lastCo2 = computed(() => latest.value.find((row) => row.kind === "co2_added"));
const currentValve = computed(() =>
  session.value?.spunding_assignments?.find((row) => !row.ended_at),
);
const currentSensor = computed(() =>
  session.value?.temperature_assignments?.find((row) => !row.ended_at),
);
const regulator = computed(() =>
  latest.value.find(
    (row) => row.kind === "regulator_setting" || row.kind === "regulator_disconnected",
  ),
);
const supply = computed(() => {
  const id = session.value?.id;
  return id === undefined ? undefined : snapshot.value?.supply_observations?.[id];
});
const spundingSetting = computed(() =>
  latest.value.find(
    (row) =>
      row.kind === "spunding_setting" && row.spunding_assignment_id === currentValve.value?.id,
  ),
);
const lastPressureSource = computed(() => {
  const assignment = session.value?.spunding_assignments?.find(
    (row) => row.id === lastPressure.value?.spunding_assignment_id,
  );
  return assignment && sourceLabel(assignment.source_id);
});
const valveDevice = computed(() =>
  snapshot.value?.devices.find((device) => device.id === currentValve.value?.source_id),
);
const draftValve = computed(() =>
  snapshot.value?.devices.find((device) => device.id === fields.value?.valve),
);
const explicitVolume = ref(false);
const volumeFromTransfer = computed(
  () =>
    (form.value === "new" || form.value === "historical") &&
    !explicitVolume.value &&
    method.value !== "priming" &&
    snapshot.value?.transferred_volume_l !== undefined,
);
type HaStates = NonNullable<typeof hass.value>["states"];
function valveState(device: Result["devices"][number] | undefined, states: HaStates) {
  if (!device) return [];
  const setpoint = states?.[device.setpoint_entity ?? ""];
  const reading = states?.[device.reading_entity ?? ""];
  return [
    device.id,
    setpoint?.state,
    setpoint?.last_updated,
    reading?.state,
    reading?.last_updated,
  ];
}
function activeValve(row?: Session) {
  if (!row?.started_at || row.ended_at || row.method === "priming") return undefined;
  return row.spunding_assignments?.find((assignment) => !assignment.ended_at);
}
watch(
  () => valveState(live.value ? valveDevice.value : undefined, hass.value?.states),
  (next, previous) => {
    if (
      next[0] === undefined ||
      next[0] !== previous[0] ||
      !next.some((state, index) => state !== previous[index])
    )
      return;
    if (!props.visible || props.batchStale) invalidateList();
    else if (!pending.value && !fact.value && !form.value) void read("refresh");
  },
);
const thermostat = {
  entity: { filter: { domain: "sensor", device_class: "temperature" } },
} as const;

const now = () => new Date().toISOString();
const timeZone = computed(() => hass.value?.config?.time_zone ?? "UTC");
function localDate(value?: string) {
  return value ? zonedWallTime(value, timeZone.value) : "";
}
function iso(value: string, previous?: string) {
  const wall = value.length === 16 ? `${value}:00` : value;
  if (previous && localDate(previous) === wall) return previous;
  const instant = planningTimestamp(wall, timeZone.value);
  if (!instant) throw new Error("Ambiguous or nonexistent wall time");
  return instant;
}
function numeric(value?: string) {
  if (!value?.trim()) return undefined;
  const result = parseDecimal(value);
  if (result === undefined) throw new Error("invalid number");
  return result;
}
const text = (value?: number) => (value === undefined ? "" : String(value));
const forcedDraftNumber = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 17,
});
const forcedText = (value?: number) => (value === undefined ? "" : forcedDraftNumber.format(value));
const forcedUnits = {
  liquid_initial_l: "L",
  liquid_target_l: "L",
  initial_temperature_c: "°C",
  target_temperature_c: "°C",
  initial_pressure_bar: "bar",
  target_vols: "vols",
  headspace_initial_l: "L",
  headspace_target_l: "L",
  initial_co2_fraction: "",
  target_co2_fraction: "",
  residual_vols: "vols",
} as const;
type ForcedField = keyof typeof forcedUnits;
const forcedFields = Object.keys(forcedUnits) as ForcedField[];
const initialGasFields = [
  "initial_temperature_c",
  "initial_pressure_bar",
  "initial_co2_fraction",
] as const;
const headspaceFields = ["headspace_initial_l", "headspace_target_l"] as const;
const forcedGroups = computed<{ key: string; fields: ForcedField[] }[]>(() => {
  const equilibrium = forcedResidual.value === "equilibrium";
  return [
    {
      key: "forced_target",
      fields: [
        "target_temperature_c",
        "target_vols",
        ...(soda.value ? (["target_co2_fraction"] as const) : []),
        "liquid_initial_l",
        ...(!sameVolume.value ? (["liquid_target_l"] as const) : []),
      ],
    },
    {
      key: "forced_initial",
      fields: [
        ...(forcedResidual.value.startsWith("manual_") ? (["residual_vols"] as const) : []),
        ...(equilibrium ? initialGasFields : []),
      ],
    },
    {
      key: "forced_headspace",
      fields: [...headspaceFields, ...(!equilibrium ? initialGasFields : [])],
    },
  ];
});
let forcedGasPanel: (HTMLElement & { expanded: boolean }) | undefined;
function bindForcedGasPanel(node: unknown) {
  forcedGasPanel = node instanceof HTMLElement ? (node as typeof forcedGasPanel) : undefined;
}
const forcedDraft = ref<Partial<Record<ForcedField, string>>>({});
const forcedSources = {
  unknown: "unknown",
  manual_measurement: "forced_manual_measurement",
  manual_estimate: "forced_manual_estimate",
  equilibrium: "forced_equilibrium",
} as const;
const forcedSourceOptions = computed(() =>
  Object.entries(forcedSources).map(([value, key]) => ({ value, label: t(key) ?? value })),
);
function chooseForcedSource(value: string | number | undefined) {
  if (typeof value === "string" && Object.hasOwn(forcedSources, value))
    forcedResidual.value = value as keyof typeof forcedSources;
}
const forcedResidual = ref<NonNullable<ForcedInputs["residual_source"]>>("unknown");
const sameVolume = ref(true);
const forcedActual = ref("");
const forcedAccepted = shallowRef<{ inputs: ForcedInputs; calculation: ForcedResult }>();
const forcedPreviewState = ref<"loading" | "failed" | "missing" | "invalid">();
const forcedInvalidFields = shallowRef<ForcedField[]>([]);
const forcedBasisNumber = computed(() =>
  createRegionalNumberFormatter(language.value, numberFormat.value, {
    maximumSignificantDigits: 21,
  }),
);
const forcedResult = computed(() => forcedAccepted.value ?? session.value?.forced_co2);
const forcedGasSummary = computed(
  () =>
    (forcedGroups.value[2]?.fields ?? [])
      .map((field) => {
        const name = fieldLabel("forced_" + field);
        if (forcedInvalidFields.value.includes(field))
          return `${name} · ${t("forced_invalid_field")}`;
        const value = forcedDraft.value[field]?.trim();
        return value ? [name, value, forcedUnit(field)].filter(Boolean).join(" ") : undefined;
      })
      .filter(Boolean)
      .join(" · ") || t("unknown"),
);
function forcedUnit(field: ForcedField) {
  const unit = forcedUnits[field];
  return unit === "L" ? volumeUnit.value : unit === "bar" ? pressureUnit.value : unit;
}
const cylinder = ref("");
let forcedSequence = 0;
const gasInventory = computed(() => snapshot.value?.gas_inventory ?? []);
const noSelection = "__none__";
function cylinderLabel(id: string) {
  return hass.value?.states?.[id]?.attributes?.friendly_name?.trim() || id;
}
const cylinderOptions = computed(() => [
  { value: noSelection, label: t("unknown") ?? "" },
  ...gasInventory.value.map(({ entity_id }) => ({
    value: entity_id,
    label: cylinderLabel(entity_id),
  })),
]);
const valveOptions = computed(() => [
  { value: noSelection, label: t("none") ?? "" },
  ...(snapshot.value?.devices ?? []).map((device) => ({
    value: device.id,
    label: sourceLabel(device.id),
    secondary: device.occupied_by,
    disabled:
      form.value !== "historical" &&
      Boolean(device.occupied_by) &&
      device.id !== currentValve.value?.source_id,
  })),
]);
function chooseValve(value: string | number | undefined) {
  if (
    fields.value &&
    typeof value === "string" &&
    valveOptions.value.some(
      (option) => option.value === value && !("disabled" in option && option.disabled),
    )
  )
    fields.value.valve = value === noSelection ? "" : value;
}
const forcedDraftChanged = ref(false);
function matchesForcedBasis(inputs: ForcedInputs) {
  return (
    inputs.liquid_initial_l === session.value?.volume_l &&
    inputs.target_vols === session.value?.target_vols &&
    (!soda.value || inputs.target_co2_fraction === session.value?.target_co2_fraction)
  );
}
const forcedPartial = computed(() => {
  const saved = session.value?.forced_co2?.calculation;
  return saved?.required_g === undefined ? saved?.liquid_delta_g : undefined;
});
const forcedSnapshotMismatch = computed(() => {
  const saved = session.value?.forced_co2;
  return saved && !matchesForcedBasis(saved.inputs);
});
const forcedMassWarnings = computed(() => {
  const calculation = session.value?.forced_co2?.calculation;
  const reason = calculation?.reason;
  return [
    forcedSnapshotMismatch.value &&
      t(soda.value ? "forced_water_basis_mismatch" : "forced_basis_mismatch"),
    reason && t(reason.startsWith("unqualified_") ? reason : "forced_" + reason),
    calculation?.limited_estimate && t("forced_limited"),
  ].filter((warning): warning is string => Boolean(warning));
});
const forcedComparison = computed(() => {
  const estimate =
    forcedAccepted.value ?? (forcedDraftChanged.value ? undefined : session.value?.forced_co2);
  return estimate && matchesForcedBasis(estimate.inputs)
    ? estimate.calculation.required_g
    : undefined;
});
const gasRemaining = computed(
  () => gasInventory.value.find((row) => row.entity_id === cylinder.value)?.mass_g,
);
watch(
  [forcedDraft, forcedResidual, sameVolume],
  () => {
    forcedDraftChanged.value = true;
    const validating = forcedInvalidFields.value.length > 0;
    invalidateForcedPreview();
    if (validating) {
      forcedInvalidFields.value = forcedInputs().invalidFields;
      if (forcedInvalidFields.value.length) forcedPreviewState.value = "invalid";
    }
  },
  {
    deep: true,
    flush: "sync",
  },
);

function invalidateForcedPreview() {
  ++forcedSequence;
  forcedInvalidFields.value = [];
  forcedAccepted.value = undefined;
  forcedPreviewState.value = undefined;
}

function forcedInputs() {
  const values: Partial<Record<ForcedField, number>> = {};
  const invalidFields: ForcedField[] = [];
  for (const { fields } of forcedGroups.value) {
    for (const field of fields) {
      try {
        const value = numeric(forcedDraft.value[field]);
        if (value !== undefined) {
          if (
            ((field === "liquid_initial_l" || field === "liquid_target_l") && value <= 0) ||
            ((field === "residual_vols" || field.startsWith("headspace_")) && value < 0) ||
            (field.endsWith("_co2_fraction") && (value < 0 || value > 1))
          )
            throw new Error("Invalid balance input");
          values[field] = value;
        }
      } catch {
        invalidFields.push(field);
      }
    }
  }
  const { liquid_initial_l, target_temperature_c, target_vols } = values;
  const liquid_target_l = sameVolume.value ? liquid_initial_l : values.liquid_target_l;
  return {
    invalidFields,
    inputs:
      liquid_initial_l === undefined ||
      liquid_target_l === undefined ||
      target_temperature_c === undefined ||
      target_vols === undefined
        ? undefined
        : ({
            ...values,
            liquid_initial_l,
            liquid_target_l,
            target_temperature_c,
            target_vols,
            residual_source: forcedResidual.value,
          } satisfies ForcedInputs),
  };
}

async function previewForced() {
  if (!hass.value || blocked.value || forcedPreviewState.value === "loading") return;
  invalidateForcedPreview();
  const { inputs, invalidFields } = forcedInputs();
  if (invalidFields.length) {
    forcedInvalidFields.value = invalidFields;
    forcedPreviewState.value = "invalid";
    if (
      forcedGasPanel &&
      invalidFields.some((field) => forcedGroups.value[2]?.fields.includes(field))
    ) {
      forcedGasPanel.expanded = true;
    }
    return;
  }
  if (!inputs) {
    forcedPreviewState.value = "missing";
    return;
  }
  const sequence = forcedSequence;
  const epoch = viewEpoch;
  forcedPreviewState.value = "loading";
  try {
    const calculation = await callBreweryWS(hass.value, {
      type: "brewery/carbonation/forced_co2_preview",
      ...(soda.value ? { batch_id: props.batchId } : {}),
      inputs,
    });
    if (sequence !== forcedSequence || epoch !== viewEpoch) return;
    forcedAccepted.value = { inputs, calculation };
    forcedPreviewState.value = undefined;
  } catch {
    if (sequence === forcedSequence && epoch === viewEpoch) forcedPreviewState.value = "failed";
  }
}

function enterForced(kind: "forced_mass" | "forced_actual", routed = false) {
  if (props.navigation && !routed && selected.value) {
    openPosition({ sessionId: selected.value, editor: { kind } });
    return;
  }
  const row = session.value;
  if (
    !row?.started_at ||
    row.method !== "forced" ||
    !snapshot.value ||
    pending.value ||
    uncertain.value
  )
    return;
  if (kind === "forced_actual") {
    forcedActual.value = forcedText(row.forced_actual_mass_g);
  } else {
    const inputs = row.forced_co2?.inputs;
    forcedDraft.value = Object.fromEntries(
      forcedFields.map((field) => [
        field,
        forcedText(
          inputs
            ? inputs[field]
            : field === "target_co2_fraction"
              ? row.target_co2_fraction
              : field === "initial_co2_fraction"
                ? row.initial_co2_fraction
                : undefined,
        ),
      ]),
    );
    if (!inputs) {
      forcedDraft.value.liquid_initial_l = forcedText(row.volume_l);
      forcedDraft.value.target_vols = forcedText(row.target_vols);
    }
    sameVolume.value = !inputs || inputs.liquid_initial_l === inputs.liquid_target_l;
    forcedResidual.value = inputs?.residual_source ?? "unknown";
    cylinder.value = "";
    forcedDraftChanged.value = false;
    invalidateForcedPreview();
  }
  draftRevision.value = snapshot.value.revision;
  form.value = kind;
}

function saveForced() {
  const row = session.value;
  if (!row || row.method !== "forced") return;
  if (form.value === "forced_mass") {
    const accepted = forcedAccepted.value;
    if (accepted) void mutate(row.id, { ...row, forced_co2: accepted }, accepted.inputs);
  } else if (form.value === "forced_actual") {
    try {
      const actual = numeric(forcedActual.value);
      if (actual === undefined || actual < 0) throw new Error("Invalid actual mass");
      void mutate(row.id, { ...row, forced_actual_mass_g: actual });
    } catch {
      error.value = "forced_invalid";
    }
  }
}

function forcedGrams(value?: number) {
  if (value === undefined) return t("unknown");
  return i18n.value.translateDynamic("carbonation.priming_grams", {
    mass: formatNumber(value, "g"),
  });
}
const primingControls = computed(() => {
  const options = (
    values: readonly string[],
    prefix = "",
  ): Extract<HaSelectorConfig, { select: unknown }> => ({
    select: {
      mode: "dropdown",
      options: values.map((value) => ({
        value,
        label: t(value === "spunding" ? "spunding_method" : prefix + value) ?? value,
      })),
    },
  });
  const controls: {
    name: string;
    value: string;
    label: string | undefined;
    config: ReturnType<typeof options>;
    change: (value: string) => void;
  }[] = [
    {
      name: "method",
      value: method.value,
      label: t("priming_method"),
      config: options(soda.value ? ["forced"] : ["forced", "priming", "spunding"]),
      change: (value: string) => {
        if (
          (value === "forced" || (!soda.value && (value === "priming" || value === "spunding"))) &&
          value !== method.value
        ) {
          method.value = value;
          changeMethod();
        }
      },
    },
  ];
  if (method.value === "spunding" && links.value.length && fields.value) {
    controls.push({
      name: "fermentation-anchor",
      value: fields.value.fermentationAnchor,
      label: t("fermentation_source"),
      config: {
        select: {
          mode: "dropdown",
          options: [
            { value: "manual", label: t("gravity_manual") ?? "Manual" },
            ...links.value.map((link) => ({ value: link.id, label: linkLabel(link) })),
          ],
        },
      },
      change: (value) => {
        if (fields.value) fields.value.fermentationAnchor = value;
      },
    });
  }
  if (method.value === "priming") {
    const draft = primingDraft.value;
    controls.push(
      {
        name: "primer",
        value: draft.primer,
        label: t("priming_primer"),
        config: options(primers),
        change: (value) => {
          const choice = primers.find((item) => item === value);
          if (choice) draft.primer = choice;
        },
      },
      {
        name: "fermentation",
        value: draft.fermentation,
        label: t("priming_fermentation"),
        config: options(fermentationStates, "priming_status_"),
        change: (value) => {
          const choice = fermentationStates.find((item) => item === value);
          if (choice) draft.fermentation = choice;
        },
      },
      {
        name: "source",
        value: draft.source,
        label: t("priming_source"),
        config: options(residualSources),
        change: (value) => {
          const choice = residualSources.find((item) => item === value);
          if (choice && choice !== draft.source) {
            Object.assign(draft, {
              source: choice,
              at: "",
              residual: "",
              temperature: "",
              pressure: "",
            });
          }
        },
      },
    );
  }
  return controls;
});
const invalidPrimingStart = computed(() => {
  if (!newForm.value || method.value !== "priming" || !fields.value?.started) return false;
  try {
    iso(fields.value.started);
    return false;
  } catch {
    return true;
  }
});
const primingSourceTimeIssue = computed(() => {
  const { at, source } = primingDraft.value;
  if (!newForm.value || method.value !== "priming" || source === "unknown" || !at || !fields.value)
    return undefined;
  let sourceTime: number;
  try {
    sourceTime = Date.parse(iso(at));
  } catch {
    return { kind: "wall" } as const;
  }
  if (invalidPrimingStart.value) return undefined;
  const current = Date.now();
  const start = fields.value.started ? Date.parse(iso(fields.value.started)) : current;
  const latest = Math.min(start, current);
  if (sourceTime > latest) {
    return {
      kind: "late",
      limit: localDate(new Date(latest).toISOString()).replace("T", " "),
    } as const;
  }
  return undefined;
});
const invalidPrimingTime = computed(
  () => invalidPrimingStart.value || Boolean(primingSourceTimeIssue.value),
);
const primingTimeError = computed(
  () =>
    Boolean(primingSourceTimeIssue.value) ||
    (!invalidPrimingStart.value && primingPreview.value?.reason === "invalid_source_time"),
);
const primingTimeErrorId = useId();

function primingInputs(): Priming {
  const draft = primingDraft.value;
  return {
    primer: draft.primer,
    source: draft.source,
    fermentation: draft.fermentation,
    source_at: draft.source !== "unknown" && draft.at ? iso(draft.at) : undefined,
    residual_vols: manualResidual.value ? numeric(draft.residual) : undefined,
    temperature_c: equilibriumResidual.value ? numeric(draft.temperature) : undefined,
    pressure_bar: draft.source === "closed" ? numeric(draft.pressure) : undefined,
  };
}
function primingMass(result?: PrimingResult) {
  const mass = result?.mass_g;
  if (mass === undefined) return t("unknown");
  if (mass > 0 && mass < 1) return t("priming_below_step");
  return i18n.value.translateDynamic("carbonation.priming_grams", {
    mass: formatNumber(mass, "g"),
  });
}
function changeMethod() {
  if (!fields.value || explicitVolume.value) return;
  fields.value.volume =
    method.value === "priming" ? "" : text(snapshot.value?.transferred_volume_l);
}
const previewRequest = computed<
  Commands["brewery/carbonation/priming_preview"]["request"] | undefined
>(() => {
  if (!newForm.value || method.value !== "priming" || !fields.value) return undefined;
  try {
    if (invalidPrimingTime.value) return undefined;
    return {
      priming: primingInputs(),
      started_at: iso(fields.value.started),
      volume_l: numeric(fields.value.volume),
      target_vols: numeric(fields.value.target),
    };
  } catch {
    return undefined;
  }
});
watch(
  [previewRequest, () => props.visible, () => hass.value?.connection, () => hass.value?.user?.id],
  (
    [request, visible, connection, user],
    [previousRequest, , previousConnection, previousUser],
    onCleanup,
  ) => {
    const owner = hass.value;
    if (request !== previousRequest || connection !== previousConnection || user !== previousUser) {
      primingPreview.value = undefined;
      primingPreviewFailed.value = false;
    }
    if (!visible || !request || !owner || primingPreview.value || primingPreviewFailed.value)
      return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const result = await callBreweryWS(owner, {
          type: "brewery/carbonation/priming_preview",
          ...request,
        });
        if (current) primingPreview.value = result;
      } catch {
        if (current) primingPreviewFailed.value = true;
      }
    }, 200);
    onCleanup(() => {
      current = false;
      clearTimeout(timer);
    });
  },
  { flush: "sync" },
);

function formatNumber(value: number, unit: "l" | "vols" | "C" | "bar" | "sg" | "hr" | "g") {
  return quantities.value.number(value, unit, "carbonation");
}
function formatTime(value?: string) {
  return value && hass.value ? formatDateTime(value, hass.value) : t("unknown");
}
function visibleIdentity(row: Session) {
  const values = [
    t(row.method === "spunding" ? "spunding_method" : row.method),
    row.destination?.trim(),
    row.volume_l === undefined
      ? undefined
      : `${formatNumber(row.volume_l, "l")} ${volumeUnit.value ?? ""}`,
    row.started_at && formatTime(row.started_at),
  ];
  return values.filter(Boolean).join(" · ");
}

function identitySuffix(row: Session) {
  const label = visibleIdentity(row);
  const peers = sessions.value.filter(
    (peer) =>
      peer.id !== row.id &&
      (visibleIdentity(peer) === label ||
        (listTitle(peer) === listTitle(row) && listSummary(peer) === listSummary(row))),
  );
  if (!peers.length) return "";
  let length = 4;
  while (
    length < row.id.length &&
    peers.some((peer) => peer.id.startsWith(row.id.slice(0, length)))
  ) {
    length++;
  }
  return ` · #${row.id.slice(0, length)}`;
}

function identity(row: Session) {
  return visibleIdentity(row) + identitySuffix(row);
}

function listTitle(row: Session) {
  return row.destination?.trim() || methodLabel(row);
}

function methodLabel(row: Session) {
  return t(row.method === "spunding" ? "spunding_method" : row.method);
}

function forcedModeLabel(row: Session) {
  const mode = processFor(row)?.mode;
  return mode && t(`process_${mode}`);
}

function listSummary(row: Session) {
  return [
    row.destination?.trim() && methodLabel(row),
    row.method === "forced" && forcedModeLabel(row),
    row.volume_l === undefined
      ? undefined
      : `${formatNumber(row.volume_l, "l")} ${volumeUnit.value ?? ""}`,
    row.target_vols === undefined
      ? undefined
      : `${fieldLabel("target")} · ${formatNumber(row.target_vols, "vols")} vols`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const sourceNames = computed(() => {
  const names = new Map<string, string>();
  for (const device of snapshot.value?.devices ?? []) names.set(device.id, device.name);
  const sensors = (session.value?.temperature_assignments ?? []).map(({ source_id }) => source_id);
  if (live.value && linkedGravity.value.entity) sensors.push(linkedGravity.value.entity);
  for (const id of sensors) {
    names.set(id, hass.value?.states?.[id]?.attributes?.friendly_name?.trim() || id);
  }
  return names;
});

function equipmentContext(id: string) {
  const device = snapshot.value?.devices.find((candidate) => candidate.id === id);
  const entity = device?.reading_entity ?? device?.setpoint_entity ?? id;
  return entity.includes(".") ? entity.slice(entity.indexOf(".") + 1).replaceAll("_", " ") : id;
}

function sourceLabel(id: string) {
  const name = sourceNames.value.get(id) ?? id;
  const peers = [...sourceNames.value].filter(([other, label]) => other !== id && label === name);
  if (!peers.length || name === id) return name;
  const context = equipmentContext(id);
  const unique = peers.every(([other]) => equipmentContext(other) !== context);
  return `${name} (${unique ? context : id})`;
}

const factIcons: Record<FactKind, string> = {
  pressure_reading: "mdi:gauge",
  temperature_reading: "mdi:thermometer",
  gravity_reading: "mdi:water-percent",
  regulator_setting: "mdi:tune",
  regulator_disconnected: "mdi:connection",
  spunding_setting: "mdi:valve",
  co2_added: "mdi:gas-cylinder",
};
const equipmentHistory = computed(() =>
  [
    ...(session.value?.spunding_assignments ?? []).map((item) => ({ ...item, type: "spunding" })),
    ...(session.value?.temperature_assignments ?? []).map((item) => ({
      ...item,
      type: "temperature_sensor",
    })),
  ].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)),
);
function factTitle(item: Fact) {
  if (item.kind === "co2_added") return t("co2_fact");
  if (item.kind === "gravity_reading") return t("gravity_manual");
  return t(item.kind);
}
function factContext(item: Fact) {
  const others = latest.value.filter(
    (row) => row.kind === item.kind && formatTime(row.at) === formatTime(item.at),
  );
  return [
    factTitle(item),
    ...(item.pressure_bar === undefined
      ? []
      : [`${formatNumber(item.pressure_bar, "bar")} ${pressureUnit.value}`]),
    formatTime(item.at),
    ...(others.length > 1 ? [item.id] : []),
  ].join(" · ");
}
function factMenuLabel(item: Fact) {
  return `${i18n.value.t("brew.messages.more_actions")} · ${factContext(item)}`;
}
let journalTrigger: { sessionId: string; factId: string; factKind: FactKind } | undefined;
let journalReturnPosition: CarbonationPosition | undefined;
function journalAction(action: string, trigger: HTMLElement, item: Fact) {
  if (action !== "edit") {
    confirmSessionDeletion(trigger, item);
    return;
  }
  if (!selected.value) return;
  journalTrigger = { sessionId: selected.value, factId: item.id, factKind: item.kind };
  enterFact(item.kind, item);
}

function haUpdated(at: string, compact = false) {
  const calendar = createCalendarDateFormatter(timeZone.value);
  const sameDay =
    compact &&
    journalDay.value &&
    calendar.format(new Date(at)) === calendar.format(new Date(journalDay.value));
  return `${t("ha_updated")} ${sameDay ? journalTime(at) : formatTime(at)}`;
}

const editedFact = computed(() => latest.value.find((row) => row.id === fact.value?.id));
function factValveAssignment(row: Session, kind: FactKind, at: string, previous?: Fact) {
  if (previous) {
    return row.spunding_assignments?.find(({ id }) => id === previous.spunding_assignment_id);
  }
  if (kind !== "pressure_reading" && kind !== "spunding_setting") return undefined;
  const time = Date.parse(at);
  return row.spunding_assignments?.find(
    (assignment) =>
      Date.parse(assignment.started_at) <= time &&
      (!assignment.ended_at || time < Date.parse(assignment.ended_at)),
  );
}

const factValve = computed(() => {
  const draft = fact.value;
  const row = session.value;
  if (!draft || !row) return undefined;
  if (draft.useNative) return currentValve.value;
  const previous = editedFact.value;
  try {
    const at = previous?.at ?? (draft.current ? now() : iso(draft.at));
    return factValveAssignment(row, draft.kind, at, previous);
  } catch {
    return undefined;
  }
});
const editedTemperatureOrigin = computed(() => {
  const item = editedFact.value;
  if (!item || fact.value?.temperatureEdited || item.temperature_c === undefined) return undefined;
  const assignment = session.value?.temperature_assignments?.find(
    ({ id }) => id === item.temperature_assignment_id,
  );
  return assignment && { label: sourceLabel(assignment.source_id), at: item.temperature_at };
});

function sensorStatus() {
  const sensor = currentSensor.value;
  const state = sensor && hass.value?.states?.[sensor.source_id];
  if (!sensor || !state || ["unavailable", "unknown"].includes(state.state))
    return t("sensor_unavailable");
  return Date.parse(state.last_updated ?? "") < Date.parse(sensor.started_at)
    ? t("sensor_waiting")
    : t("sensor_unavailable");
}

function factAssignments(item: Fact) {
  const row = session.value;
  return [
    row?.spunding_assignments?.find(({ id }) => id === item.spunding_assignment_id),
    row?.temperature_assignments?.find(({ id }) => id === item.temperature_assignment_id),
  ].filter((assignment) => assignment !== undefined);
}

function statusKey(row: Session) {
  return !row.started_at ? "status_legacy" : row.ended_at ? "status_finished" : "status_active";
}

const statusIcons = {
  status_active: "mdi:progress-clock",
  status_finished: "mdi:check-circle-outline",
  status_legacy: "mdi:help-circle-outline",
} as const;

function status(row: Session) {
  return t(statusKey(row));
}
function newSessionId() {
  const existing = snapshot.value?.batch.carbonations ?? [];
  let id: string;
  do {
    id = crypto.randomUUID().slice(0, 8);
  } while (existing.some((row) => row.id === id));
  return id;
}

function processFor(row: Session) {
  const processes =
    row.method === "priming"
      ? snapshot.value?.priming_processes
      : row.method === "spunding"
        ? snapshot.value?.spunding_processes
        : snapshot.value?.forced_processes;
  return processes?.[row.id];
}
const activeProcess = computed(() => session.value && processFor(session.value));

const workingStage = computed(() => {
  const row = session.value;
  return row?.started_at && !row.ended_at && row.process_execution
    ? activeProcess.value?.stage
    : undefined;
});
const stageAppearance = computed(() => carbonationStageAppearance.get(workingStage.value ?? ""));
const stageFactsShown = computed(() =>
  stageFacts(workingStage.value ?? "")
    .map((kind) => factKinds.value.find((available) => available === kind))
    .filter((kind) => kind !== undefined),
);
const regularCommands = computed(() =>
  (activeProcess.value?.commands ?? [])
    .filter(({ name }) => !supplementaryCommands.has(name))
    .sort(({ name: a }, { name: b }) => Number(b === "finish") - Number(a === "finish")),
);
const extraCommands = computed(() =>
  (activeProcess.value?.commands ?? []).filter(({ name }) => supplementaryCommands.has(name)),
);
const extraFacts = computed(() =>
  factKinds.value.filter((kind) => !stageFactsShown.value.includes(kind)),
);
const processUnavailable = computed(
  () =>
    blocked.value ||
    !connectionOnline.value ||
    Boolean(listInvalidation.value) ||
    (snapshot.value?.revision ?? -1) < parentRevisionFloor.value,
);
const listNumber = (value: number) =>
  createRegionalNumberFormatter(language.value, numberFormat.value, {}).format(value);
const chargeCount = computed(() => latest.value.filter(({ kind }) => kind === "co2_added").length);
const detailsSession = ref<string>();
const showDetails = computed(() =>
  Boolean(workingStage.value && selected.value === detailsSession.value),
);
const localPage = ref<SessionPage>();
const page = computed(
  () =>
    sessionPages.find((kind) => kind === props.navigation?.position?.editor?.kind) ??
    localPage.value,
);
const pageHeading = useTemplateRef<HTMLElement>("pageHeading");
const pageTitle = {
  charts: "charts",
  journal: "history",
  equipment_history: "equipment_group",
} as const;

function openPage(kind: SessionPage) {
  if (!selected.value || blocked.value) return;
  if (props.navigation) openPosition({ sessionId: selected.value, editor: { kind } });
  else localPage.value = kind;
}

watch(selected, () => {
  localPage.value = undefined;
});
watch(
  [page, routeRead, selected, fact, form],
  async ([next, waiting, id, reading, mode], [previous]) => {
    if (!props.visible || waiting || !id || reading || mode) return;
    const attempt = entrySequence;
    await nextTick();
    if (attempt !== entrySequence || next !== page.value || id !== selected.value) return;
    if (next && !journalReturnPosition) pageHeading.value?.focus({ preventScroll: true });
    else if (!next && previous) {
      const trigger = (
        sessionMenu.value?.$el as HTMLElement | undefined
      )?.querySelector<HTMLElement>('[slot="trigger"]');
      if (trigger)
        await restoreDeletionFocus(trigger, () => attempt === entrySequence && !page.value);
    }
  },
  { flush: "post" },
);
const detailsHeading = useTemplateRef<HTMLElement>("detailsHeading");
const sessionMenu = useTemplateRef<InstanceType<typeof MoreActions>>("sessionMenu");
const journalPanel = useTemplateRef<HTMLElement>("journalPanel");

watch(
  () => props.batchId,
  () => {
    detailsSession.value = undefined;
    journalTrigger = undefined;
    journalReturnPosition = undefined;
  },
  { flush: "sync" },
);
watch(
  () => props.navigation?.position,
  (position) => {
    if (!props.navigation) return;
    if (position?.sessionId !== detailsSession.value) detailsSession.value = undefined;
    if (position?.sessionId !== journalTrigger?.sessionId) journalTrigger = undefined;
  },
  { flush: "sync" },
);
watch(selected, (id) => {
  if (props.navigation || id === detailsSession.value) return;
  detailsSession.value = undefined;
  if (id !== journalTrigger?.sessionId) journalTrigger = undefined;
});

async function toggleDetails(visible: boolean) {
  const id = selected.value;
  if (!id) return;
  detailsSession.value = visible ? id : undefined;
  journalTrigger = undefined;
  await nextTick();
  if (!props.visible || selected.value !== id || showDetails.value !== visible) return;
  if (visible) detailsHeading.value?.focus({ preventScroll: true });
  else {
    const trigger = (sessionMenu.value?.$el as HTMLElement | undefined)?.querySelector<HTMLElement>(
      '[slot="trigger"]',
    );
    if (trigger)
      await restoreDeletionFocus(trigger, () => selected.value === id && !showDetails.value);
  }
}

async function restoreJournalFocus(id: string) {
  const origin = journalTrigger;
  if (!origin || origin.sessionId !== id) return false;
  const attempt = entrySequence;
  const current = () =>
    props.visible &&
    entrySequence === attempt &&
    journalTrigger === origin &&
    selected.value === id &&
    page.value === "journal" &&
    !form.value &&
    !fact.value;
  await nextTick();
  const panel = journalPanel.value;
  if (!panel || !current()) return false;
  const trigger = panel.querySelector<HTMLElement>(
    `#carbonation-fact-${CSS.escape(origin.factId)} [slot="trigger"]`,
  );
  if (!trigger) return false;
  await restoreDeletionFocus(trigger, current);
  return true;
}

function selectSessionAction(action: string, trigger: HTMLElement) {
  switch (action) {
    case "charts":
    case "journal":
    case "equipment_history":
      return openPage(action);
    case "details":
      return toggleDetails(true);
    case "edit":
    case "equipment":
    case "priming_mass":
    case "priming_note":
      return enter(action);
    case "forced_mass":
    case "forced_actual":
      return enterForced(action);
    case "delete":
      return confirmSessionDeletion(trigger);
  }
  if (extraCommands.value.some(({ name }) => name === action)) return offerProcess(action, trigger);
  const kind = factKinds.value.find((kind) => kind === action);
  if (kind) enterFact(kind);
}

const listClock = ref<string>();
watch(
  () =>
    props.visible &&
    (Boolean(workingStage.value) ||
      (!props.navigation?.position &&
        sessions.value.some(
          (row) => row.started_at && !row.ended_at && processFor(row)?.entered_at,
        ))),
  (visible, _, onCleanup) => {
    if (!visible) return;
    listClock.value = now();
    const update = window.setInterval(() => (listClock.value = now()), 60_000);
    onCleanup(() => window.clearInterval(update));
  },
  { immediate: true },
);

function listStatus(row: Session) {
  const process = row.started_at && !row.ended_at ? processFor(row) : undefined;
  return [
    status(row),
    row.ended_at && `${t("ended_at")} · ${formatTime(row.ended_at)}`,
    process?.stage && t(`process_${process.stage}`),
    process?.stage && process.entered_at && duration(process.entered_at, listClock.value),
  ]
    .filter(Boolean)
    .join(" · ");
}
const primerAddedAt = computed(
  () =>
    session.value?.process_execution?.entries.find(({ command }) => command === "confirm_primer")
      ?.at,
);
const spundingActive = computed(
  () => spunding.value && !!session.value?.process_execution && !session.value?.ended_at,
);
const spundingWorking = computed(() => activeProcess.value?.stage === "spunding");
const spundingChecking = computed(() => activeProcess.value?.stage === "checking");
const spundingExtraFacts = computed<FactKind[]>(() => [
  "temperature_reading",
  ...(!spundingWorking.value ? (["gravity_reading", "spunding_setting"] as const) : []),
  ...(!spundingWorking.value && !spundingChecking.value ? (["pressure_reading"] as const) : []),
]);
let processWarningDialog: AbortController | undefined;
const finishFraction = ref("");
const stageEntry = computed(() => session.value?.process_execution?.entries.at(-1)?.id);
watch([selected, stageEntry], () => (finishFraction.value = ""), { flush: "sync" });
let unconfirmed: { id: string; candidate?: Session; factId?: string; entryId?: string } | undefined;
function stableJson(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (key === "live_setpoint" || key === "live_reading" || key === "calculation")
      return undefined;
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

let readSequence = 0;
let entrySequence = 0;
function valveAssignmentKey(row?: Session) {
  const assignment = activeValve(row);
  return assignment && JSON.stringify([assignment.id, assignment.source_id, assignment.started_at]);
}
function listedValves() {
  return new Map(parentSnapshot.value.sessions?.map((row) => [row.id, valveAssignmentKey(row)]));
}
let listRead: { states: HaStates; valves: ReturnType<typeof listedValves> } | undefined;

function listReadIsStale(id: string, receipt: NonNullable<typeof listRead>) {
  if (
    receipt.valves.get(id) !==
    valveAssignmentKey(parentSnapshot.value.sessions?.find((row) => row.id === id))
  )
    return true;
  const assignment = activeValve(sessions.value.find((row) => row.id === id));
  const device = snapshot.value?.devices.find((device) => device.id === assignment?.source_id);
  const current = valveState(device, hass.value?.states);
  return valveState(device, receipt.states).some((value, index) => value !== current[index]);
}
const listInvalidation = shallowRef<symbol | undefined>(Symbol());
const connectionOnline = ref(true);
const connectionGeneration = ref(0);

watch(
  [
    () => props.batchId,
    () => props.visible,
    () => session.value?.id,
    stageEntry,
    () => snapshot.value?.revision,
    parentRevisionFloor,
  ],
  () => {
    processWarningDialog?.abort();
    if (props.navigation?.position?.editor?.kind !== "transition") processIntent.value = undefined;
  },
  { flush: "sync" },
);

watch(connectionGeneration, () => processWarningDialog?.abort(), { flush: "sync" });

function invalidateList(scopeChanged = false) {
  listInvalidation.value = Symbol();
  listRead = undefined;
  reviewedSnapshot.value = undefined;
  // Parent snapshots can invalidate background reads without replacing an explicit readback.
  if (scopeChanged || (explicitRead.value === undefined && routeRead.value !== "pending"))
    ++readSequence;
  if (scopeChanged) {
    ++entrySequence;
    explicitRead.value = undefined;
  }
}
let regularRead:
  | { sequence: number; connection: unknown; promise: Promise<boolean | undefined> }
  | undefined;
const explicitRead = shallowRef<number>();
const showReadRetry = useDelayedPending(() => explicitRead.value !== undefined);
watch(
  [() => props.batchId, () => hass.value?.connection, () => hass.value?.user?.id],
  ([, connection], _, cleanup) => {
    function reset(online: boolean) {
      connectionOnline.value = online;
      invalidateList(true);
      if (routeRead.value === "pending") routeRead.value = "failed";
      ++connectionGeneration.value;
    }
    const disconnected = () => reset(false);
    const ready = () => reset(true);
    connection?.addEventListener("disconnected", disconnected);
    connection?.addEventListener("ready", ready);
    cleanup(() => {
      connection?.removeEventListener("disconnected", disconnected);
      connection?.removeEventListener("ready", ready);
    });
    reset(connection?.connected !== false);
  },
  { immediate: true, flush: "sync" },
);
watch(
  [() => props.batchId, () => props.parent],
  ([batchId, parent], [previousBatchId]) => {
    if (batchId === previousBatchId && parent.revision <= parentSnapshot.value.revision) return;
    parentSnapshot.value = parent;
    if (batchId !== previousBatchId || parent.revision > (snapshot.value?.revision ?? -1))
      invalidateList();
  },
  { flush: "pre" },
);
function read(mode: "regular" | "refresh" | "reconcile" = "regular") {
  const clearDraft = mode === "reconcile";
  const owner = hass.value;
  if (
    !owner ||
    !connectionOnline.value ||
    explicitRead.value !== undefined ||
    (clearDraft && (!props.visible || pending.value))
  )
    return;
  if (
    mode === "regular" &&
    regularRead?.sequence === readSequence &&
    regularRead.connection === owner.connection
  )
    return regularRead.promise;
  const sequence = ++readSequence;
  if (clearDraft) {
    explicitRead.value = sequence;
    listInvalidation.value = undefined;
  }
  const promise = readSnapshot(owner, sequence, clearDraft);
  if (!clearDraft) regularRead = { sequence, connection: owner.connection, promise };
  return promise;
}

async function readSnapshot(
  owner: NonNullable<typeof hass.value>,
  sequence: number,
  clearDraft: boolean,
) {
  const parentRevision = parentSnapshot.value.revision;
  const receipt =
    !selected.value && !clearDraft ? { states: owner.states, valves: listedValves() } : undefined;
  try {
    const result = await callBreweryWS(owner, {
      type: "brewery/carbonation/get",
      batch_id: props.batchId,
    });
    if (sequence !== readSequence) return;
    // Both endpoints read the same versioned batch document.
    if (result.revision < Math.max(parentRevisionFloor.value, snapshot.value?.revision ?? 0)) {
      error.value = "failed";
      return;
    }
    snapshot.value = result;
    if (!clearDraft && listInvalidation.value) {
      listInvalidation.value = undefined;
      if (error.value === "failed" && !uncertain.value) error.value = undefined;
    }
    listRead = selected.value ? undefined : receipt;
    if (clearDraft) {
      const expected = unconfirmed;
      const saved = result.batch.carbonations?.find((row) => row.id === expected?.id);
      const confirmed = expected?.factId
        ? saved?.facts?.some((row) => row.id === expected.factId)
        : expected?.entryId
          ? saved?.process_execution?.entries.some(({ id }) => id === expected.entryId)
          : expected
            ? stableJson(saved) === stableJson(expected.candidate)
            : false;
      if (confirmed) {
        confirmPosition(saved?.id);
      } else {
        reviewedConflict.value = true;
        error.value = "reopen_conflict";
      }
    }
    return true;
  } catch (failure) {
    if (sequence === readSequence) {
      if (
        wsErrorCode(failure) === "batch_not_found" &&
        !clearDraft &&
        !pending.value &&
        parentSnapshot.value.revision === parentRevision
      )
        missingBatch?.(props.batchId);
      else error.value = "failed";
    }
  } finally {
    if (explicitRead.value === sequence) explicitRead.value = undefined;
    if (regularRead?.sequence === sequence) regularRead = undefined;
  }
}
watch(
  () => props.batchId,
  () => {
    ++readSequence;
    ++viewEpoch;
    pending.value = false;
    error.value = undefined;
    dateDefinition.value = undefined;
    draftRevision.value = undefined;
    confirmDelete.value = false;
    reviewedConflict.value = false;
    snapshot.value = undefined;
    listRead = undefined;
    selected.value = undefined;
    unconfirmed = undefined;
    uncertain.value = false;
    form.value = undefined;
    fields.value = undefined;
    registrationDraft.value = undefined;
    registrationStep.value = undefined;
    fact.value = undefined;
  },
);
watch(
  [
    () => props.visible,
    () => props.batchStale,
    connectionOnline,
    () => listInvalidation.value,
    blocked,
    draftRevision,
  ],
  ([visible, batchStale, online, dirty, busy, revision]) => {
    if (
      visible &&
      !batchStale &&
      online &&
      dirty &&
      !busy &&
      !routeRead.value &&
      revision === undefined &&
      (snapshot.value || parentSnapshot.value.sessions?.length)
    )
      void read();
  },
  { immediate: true },
);

const heading = useTemplateRef<HTMLElement>("heading");
const sessionList = useTemplateRef<HTMLElement>("sessionList");
const sessionHeading = useTemplateRef<HTMLElement>("sessionHeading");
const listActions = useTemplateRef<InstanceType<typeof BatchActionRow>>("listActions");
let listTrigger = "ha-button";
watch(
  () => props.visible,
  () => ++entrySequence,
  { flush: "sync" },
);
watch(
  [selected, form, fact, registrationStep],
  ([id, mode, reading, step], [previousId, previousMode, previousReading, previousStep]) => {
    if (!props.visible) return;
    if (!id && !mode && !step && (previousId || previousMode || previousStep)) {
      const trigger =
        (previousId &&
          sessionList.value?.querySelector<HTMLElement>(
            `[data-session-id="${CSS.escape(previousId)}"]`,
          )) ||
        (listActions.value?.$el.querySelector(listTrigger) as HTMLElement | undefined);
      const attempt = entrySequence;
      if (trigger) {
        const root = trigger.getRootNode();
        const focusOnReturn = root instanceof ShadowRoot ? root.activeElement : undefined;
        const isCurrent = () =>
          props.visible &&
          attempt === entrySequence &&
          !selected.value &&
          !form.value &&
          !registrationStep.value &&
          (actionFocusAvailable(trigger) ||
            (root instanceof ShadowRoot &&
              (root.activeElement === heading.value ||
                (previousStep !== undefined && root.activeElement === focusOnReturn))));
        if (previousId && sessionList.value?.contains(trigger)) {
          void (async () => {
            await (trigger as HTMLElement & { updateComplete?: Promise<unknown> }).updateComplete;
            if (isCurrent()) {
              const control = trigger.shadowRoot?.querySelector<HTMLElement>("button, [tabindex]");
              (control ?? trigger).focus({ preventScroll: true });
            }
          })();
        } else void restoreDeletionFocus(trigger, isCurrent);
      }
    } else if (id && !mode && !reading && (previousMode || previousReading)) {
      if (
        !props.navigation &&
        previousReading?.id === journalTrigger?.factId &&
        previousReading?.kind === journalTrigger?.factKind &&
        journalTrigger?.sessionId === id
      )
        void restoreJournalFocus(id);
      else sessionHeading.value?.focus({ preventScroll: true });
    } else if (
      (!previousId && id) ||
      (!previousMode && (mode === "forced_mass" || mode === "forced_actual")) ||
      (!previousMode && (mode === "new" || mode === "historical"))
    ) {
      heading.value?.focus({ preventScroll: true });
    }
  },
  { flush: "post" },
);

async function openSession(id: string) {
  listTrigger = "ha-button";
  if (pending.value || uncertain.value) return;
  const epoch = viewEpoch;
  const attempt = ++entrySequence;
  if (!listRead) await read();
  while (
    epoch === viewEpoch &&
    attempt === entrySequence &&
    props.visible &&
    listRead &&
    listReadIsStale(id, listRead)
  ) {
    listRead = undefined;
    await read();
  }
  if (
    epoch === viewEpoch &&
    attempt === entrySequence &&
    props.visible &&
    !listInvalidation.value &&
    sessions.value.some((row) => row.id === id)
  ) {
    listRead = undefined;
    if (props.navigation) openPosition({ sessionId: id });
    else selected.value = id;
  }
}
async function createSession(mode: "new" | "historical") {
  listTrigger = mode === "historical" ? "ha-icon-button" : "ha-button";
  if (pending.value || uncertain.value) return;
  const epoch = viewEpoch;
  const attempt = ++entrySequence;
  if (!snapshot.value || listInvalidation.value || regularRead) await read();
  if (
    epoch !== viewEpoch ||
    attempt !== entrySequence ||
    !props.visible ||
    listInvalidation.value ||
    !snapshot.value
  )
    return;
  if (!props.navigation) {
    enter(mode, true);
  } else if (mode === "historical") {
    openPosition({ editor: { kind: mode } });
  } else {
    registrationDraft.value = { method: "forced" };
    bottleVolume.value = "";
    forcedMode.value = "continuous";
    openPosition({ editor: { kind: soda.value ? "mode" : "method" } });
  }
}

function chooseRegistrationMethod(next: Session["method"]) {
  const draft = registrationDraft.value;
  if (!draft || blocked.value) return;
  registrationDraft.value = { ...draft, method: next };
  openPosition({ editor: { kind: next === "forced" ? "mode" : "new" } });
}

function chooseRegistrationMode(next: (typeof startModeOptions)[number]) {
  if (!registrationDraft.value || blocked.value) return;
  forcedMode.value = next;
  openPosition({ editor: { kind: "new" } });
}

function enter(
  mode: Exclude<NonNullable<typeof form.value>, "forced_mass" | "forced_actual">,
  routed = false,
) {
  if ((mode === "finish" || mode === "priming_note") && !editorAvailable(mode)) return;
  if (props.navigation && !routed && selected.value && mode !== "new" && mode !== "historical") {
    openPosition({ sessionId: selected.value, editor: { kind: mode } });
    return;
  }
  if (!snapshot.value || pending.value || uncertain.value) return;
  draftRevision.value = snapshot.value.revision;
  const row = mode === "new" || mode === "historical" ? undefined : session.value;
  const draft = mode === "new" ? registrationDraft.value : undefined;
  method.value = row?.method ?? draft?.method ?? "forced";
  primingDraft.value = {
    primer: "sucrose",
    source: "unknown",
    fermentation: "unknown",
    at: "",
    residual: "",
    temperature: "",
    pressure: "",
    actualMass: text(row?.priming?.actual_mass_g),
  };
  const brew = snapshot.value?.batch.brew;
  const recipeTarget = brew && "recipe" in brew ? brew.recipe.beerjson.carbonation : undefined;
  explicitTemperature.value = false;
  explicitVolume.value = false;
  fields.value = {
    started: localDate(row?.started_at ?? now()),
    ended: localDate(row?.ended_at ?? now()),
    destination: row?.destination ?? "",
    fermentationAnchor: row?.fermentation_anchor_id ?? "manual",
    volume: text(
      row
        ? row.volume_l
        : (snapshot.value?.prepared_mixture_l ??
            snapshot.value?.prepared_water_l ??
            snapshot.value?.transferred_volume_l),
    ),
    target: text(row ? row.target_vols : recipeTarget),
    temperature: "",
    sensor: currentSensor.value?.source_id ?? "",
    valve: currentValve.value?.source_id ?? "",
    finalPressure: text(row?.final_measurements?.pressure_bar),
    finalTemperature: text(row?.final_measurements?.temperature_c),
    initialGasFraction: text(row?.initial_co2_fraction),
    targetGasFraction: text(row?.target_co2_fraction),
    finalGasFraction: text(row?.final_measurements?.co2_fraction),
    note: row?.final_measurements?.note ?? "",
  };
  if (draft) {
    if (method.value === "priming") fields.value.volume = "";
    if (draft.fields) {
      const { destination, target, started, volume } = draft.fields;
      if (draft.fieldMethod === method.value) {
        fields.value = { ...draft.fields };
        explicitTemperature.value = Boolean(draft.explicitTemperature);
        if (draft.priming) primingDraft.value = draft.priming;
      } else {
        Object.assign(fields.value, { destination, target, started });
        if (draft.explicitVolume) fields.value.volume = volume;
        if (draft.fieldMethod !== "priming" && method.value !== "priming") {
          const { temperature, sensor, valve } = draft.fields;
          Object.assign(fields.value, { temperature, sensor, valve });
          explicitTemperature.value = Boolean(draft.explicitTemperature);
        }
      }
      explicitVolume.value = Boolean(draft.explicitVolume);
    }
  }
  const dates: FormDefinition = { schema: [], data: {} };
  if (
    !row?.process_execution &&
    mode !== "equipment" &&
    mode !== "finish" &&
    mode !== "priming_mass" &&
    mode !== "priming_note"
  ) {
    dates.schema.push({
      name: "started",
      label_key: "carbonation.started_at",
      selector: { datetime: {} },
      required: true,
    });
    dates.data.started = fields.value.started;
  }
  if (
    !row?.process_execution &&
    (mode === "historical" ||
      mode === "finish" ||
      (row?.ended_at && mode !== "priming_mass" && mode !== "priming_note"))
  ) {
    dates.schema.push({
      name: "ended",
      label_key: "carbonation.ended_at",
      selector: { datetime: {} },
      required: true,
    });
    dates.data.ended = fields.value.ended;
  }
  dateDefinition.value = dates;
  assignmentDates.value.clear();
  editedSpunding.value = (row?.spunding_assignments ?? []).map((assignment) => ({ ...assignment }));
  editedTemperature.value = (row?.temperature_assignments ?? []).map((assignment) => ({
    ...assignment,
  }));
  form.value = mode;
  fact.value = undefined;
  error.value = undefined;
}
const transitions = useTemplateRef<HTMLElement>("transitions");
function restoreTransitionFocus(command: string, entry?: string) {
  const id = selected.value;
  const isCurrent = () =>
    props.visible &&
    selected.value === id &&
    stageEntry.value === entry &&
    !props.navigation?.position?.editor &&
    !processIntent.value &&
    !blocked.value;
  void nextTick(() => {
    if (!isCurrent()) return;
    const trigger =
      transitions.value?.querySelector<HTMLElement>(`[data-transition="${CSS.escape(command)}"]`) ??
      (supplementaryCommands.has(command)
        ? (sessionMenu.value?.$el as HTMLElement | undefined)?.querySelector<HTMLElement>(
            '[slot="trigger"]',
          )
        : undefined);
    if (trigger) void restoreDeletionFocus(trigger, isCurrent);
  });
}

function cancelProcess() {
  if (props.navigation?.position?.editor?.kind === "transition") {
    cancelEditor();
    return;
  }
  const intent = processIntent.value;
  processIntent.value = undefined;
  if (intent && processFormCommands.some((name) => name === intent.command))
    restoreTransitionFocus(intent.command, intent.entry);
}

function offerProcess(command: string, trigger: HTMLElement) {
  const revision = snapshot.value?.revision;
  const offered = activeProcess.value?.commands.find(({ name }) => name === command);
  if (
    !offered ||
    processWarningDialog ||
    revision === undefined ||
    revision < parentRevisionFloor.value ||
    !connectionOnline.value ||
    listInvalidation.value ||
    blocked.value
  )
    return;
  const formCommand = processFormCommands.find((name) => command === name);
  if (formCommand && props.navigation && selected.value && stageEntry.value) {
    openPosition({
      sessionId: selected.value,
      editor: { kind: "transition", command: formCommand, entryId: stageEntry.value },
    });
    return;
  }
  prepareProcess(command, revision, offered);
  if (!command.startsWith("adopt_") && !formCommand) confirmProcess(trigger);
}

function confirmProcess(trigger: HTMLElement) {
  const intent = processIntent.value;
  if (!intent || processWarningDialog) return;
  const firstError = transitionErrors.value.keys().next().value;
  if (firstError) {
    showTransitionErrors.value = true;
    void focusTransitionError(firstError, intent);
    return;
  }
  if (!intent.confirmSkips) {
    submitProcess();
    return;
  }
  const dialog = (processWarningDialog = new AbortController());
  confirmBrewTransition(trigger, {
    title: i18n.value.t("process.stage_exit.title") ?? "",
    text: t("process_warning") ?? "",
    items: [t("pressure_reading") ?? ""],
    cancel: t("cancel") ?? "",
    confirm: i18n.value.t("process.stage_exit.confirm") ?? "",
    variant: "brand",
    signal: dialog.signal,
    accept: () => {
      if (intent === processIntent.value) submitProcess();
    },
    closed: (accepted) => {
      processWarningDialog = undefined;
      if (!accepted && intent === processIntent.value) {
        if (!processFormCommands.some((name) => name === intent.command)) cancelProcess();
        void nextTick(() => restoreDeletionFocus(trigger, () => !blocked.value));
      }
    },
  });
}

function prepareProcess(
  command: string,
  revision: number,
  offered: { stages?: string[]; skipped_actions?: string[] },
) {
  processIntent.value = {
    command,
    revision,
    entry: stageEntry.value,
    stages: offered.stages,
    confirmSkips: offered.skipped_actions?.includes("check_pressure") ?? false,
  };
  showTransitionErrors.value = false;
  forcedSupply.value = "unknown";
  processInputs.value = {
    pressure: "",
    before: "",
    after: "",
    temperature: "",
    fraction: command === "finish" ? finishFraction.value : "",
    mass: "",
  };
}

function transitionNumber(value: string, minimum = 0, maximum = Infinity) {
  const number = numeric(value);
  if (number !== undefined && (number < minimum || number > maximum))
    throw new Error("Invalid transition value");
  return number;
}
function transitionNumberError(value: string, minimum: number, maximum: number) {
  let number: number | undefined;
  try {
    number = numeric(value);
  } catch {
    return i18n.value.t("ui.form.number_invalid");
  }
  if (number !== undefined && (number < minimum || number > maximum))
    return numberLimitMessage(i18n.value.t, String, {
      min: Number.isFinite(minimum) ? minimum : undefined,
      max: Number.isFinite(maximum) ? maximum : undefined,
    });
}

type TransitionField = keyof typeof processInputs.value;
const transitionSurface = useTemplateRef<HTMLElement>("transitionSurface");
const showTransitionErrors = ref(false);
const transitionErrors = computed(() => {
  const command = processCommand.value;
  const applicable: TransitionField[] =
    command === "charge"
      ? ["before", "after", "temperature"]
      : command === "connect" || command === "confirm_spunding"
        ? ["pressure"]
        : command === "confirm_primer"
          ? ["mass"]
          : soda.value && (command === "finish" || command === "finish_early")
            ? ["fraction"]
            : [];
  const errors = new Map<TransitionField, string>();
  for (const field of applicable) {
    const message = transitionFieldError(field);
    if (message) errors.set(field, message);
  }
  return errors;
});

function transitionFieldError(field: TransitionField) {
  const value =
    field === "fraction" && processCommand.value !== "finish_early"
      ? finishFraction.value
      : processInputs.value[field];
  return transitionNumberError(
    value,
    field === "temperature" ? -Infinity : 0,
    field === "fraction" ? 1 : Infinity,
  );
}

async function focusTransitionError(
  field: TransitionField,
  intent: NonNullable<typeof processIntent.value>,
) {
  await nextTick();
  const host = transitionSurface.value?.querySelector<HTMLElement>(`[data-draft-focus="${field}"]`);
  const control = host && (await formControl(host));
  if (
    processIntent.value !== intent ||
    !props.visible ||
    blocked.value ||
    !control?.isConnected ||
    !transitionErrors.value.has(field)
  )
    return;
  control.focus({ preventScroll: true });
  control.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function submitProcess(stage?: string) {
  const row = session.value;
  const intent = processIntent.value;
  if (
    !row ||
    !intent ||
    intent.entry !== stageEntry.value ||
    intent.revision !== snapshot.value?.revision ||
    intent.revision < parentRevisionFloor.value ||
    !connectionOnline.value ||
    blocked.value
  )
    return;
  const { command } = intent;
  try {
    const values = processInputs.value;
    const payload: ProcessPayload = stage
      ? { stage }
      : ["connect", "confirm_spunding"].includes(command)
        ? { pressure_bar: transitionNumber(values.pressure) }
        : command === "charge"
          ? {
              pressure_before_bar: transitionNumber(values.before),
              pressure_after_bar: transitionNumber(values.after),
              temperature_c: transitionNumber(values.temperature, -Infinity),
              supply: forcedSupply.value,
            }
          : command.startsWith("switch_")
            ? { supply: forcedSupply.value }
            : command.startsWith("finish") && soda.value
              ? { co2_fraction: transitionNumber(values.fraction, 0, 1) }
              : {};
    if (command === "confirm_primer") payload.actual_mass_g = transitionNumber(values.mass);
    if (intent.entry) payload.from_entry_id = intent.entry;
    void mutate(row.id, undefined, undefined, {
      command,
      payload,
      confirm_skips: intent.confirmSkips,
      expected_revision: intent.revision,
    });
  } catch {
    error.value = "invalid";
  }
}
type AssignmentDate = "started_at" | "ended_at";
type AssignmentDateDraft = { text: string; original?: string; invalid: boolean };
const assignmentDates = ref(
  new Map<Assignment, Partial<Record<AssignmentDate, AssignmentDateDraft>>>(),
);
const invalidAssignmentDate = computed(() =>
  [...assignmentDates.value.values()].some((dates) =>
    Object.values(dates).some((date) => date.invalid),
  ),
);
function editAssignmentTime(assignment: Assignment, field: AssignmentDate, event: Event) {
  const text = (event.target as HTMLInputElement).value;
  const dates = assignmentDates.value.get(assignment) ?? {};
  const original = dates[field]?.original ?? assignment[field];
  let invalid = false;
  try {
    assignment[field] = iso(text, original);
  } catch {
    invalid = true;
  }
  assignmentDates.value.set(assignment, { ...dates, [field]: { text, original, invalid } });
}
function closeForm(confirmed = false) {
  if (!confirmed && (pending.value || (uncertain.value && !reviewedConflict.value))) return;
  processIntent.value = undefined;
  invalidateForcedPreview();
  unconfirmed = undefined;
  uncertain.value = false;
  reviewedConflict.value = false;
  draftRevision.value = undefined;
  error.value = undefined;
  fields.value = undefined;
  dateDefinition.value = undefined;
  assignmentDates.value.clear();
  form.value = undefined;
  fact.value = undefined;
  confirmDelete.value = false;
}
const deleteLifetime = new AbortController();
onScopeDispose(() => {
  ++readSequence;
  ++viewEpoch;
  ++entrySequence;
  deleteLifetime.abort();
  processWarningDialog?.abort();
});
function confirmSessionDeletion(trigger: HTMLElement, item?: Fact) {
  const row = session.value;
  if (!row || !snapshot.value || pending.value || uncertain.value || confirmDelete.value) return;
  const epoch = viewEpoch;
  const revision = snapshot.value.revision;
  const isCurrent = () =>
    !deleteLifetime.signal.aborted &&
    props.visible &&
    epoch === viewEpoch &&
    session.value?.id === row.id;
  const label = item && factContext(item);
  confirmDelete.value = true;
  confirmDeletion(trigger, {
    title: t(item ? "delete_fact" : "delete") ?? "",
    text: [identity(row), label].filter(Boolean).join(" · "),
    cancel: t("cancel") ?? "",
    confirm: t(item ? "confirm_delete_fact" : "confirm_delete") ?? "",
    signal: deleteLifetime.signal,
    waitForHistory: true,
    accept: () => {
      if (!isCurrent()) return;
      draftRevision.value = revision;
      const candidate = item
        ? { ...row, facts: row.facts?.filter(({ id }) => id !== item.id) }
        : undefined;
      void mutate(row.id, candidate).then(() => {
        if (!item || !isCurrent() || form.value || fact.value) return;
        if (session.value?.facts?.some(({ id }) => id === item.id)) {
          void restoreDeletionFocus(trigger, () => isCurrent() && !blocked.value);
        } else {
          (pageHeading.value ?? sessionHeading.value)?.focus({ preventScroll: true });
        }
      });
    },
    closed: (accepted) => {
      if (!isCurrent()) return;
      confirmDelete.value = false;
      if (accepted) return;
      journalTrigger = undefined;
      closeForm();
      void restoreDeletionFocus(trigger, () => isCurrent() && !blocked.value);
    },
  });
}
async function mutate(
  id: string,
  candidate?: Session,
  inputs?: ForcedInputs,
  transition?: {
    command: string;
    payload: ProcessPayload;
    confirm_skips: boolean;
    expected_revision?: number;
  },
  newFactId?: string,
) {
  if (!hass.value || !snapshot.value || blocked.value || pendingReadback.value?.id === id) return;
  pending.value = true;
  props.navigation?.markWrite(true);
  error.value = undefined;
  const batchId = props.batchId;
  const epoch = viewEpoch;
  const generation = connectionGeneration.value;
  const writeSequence = ++readSequence;
  const entryId = transition ? crypto.randomUUID() : undefined;
  const receipt = transition ? { id, entryId } : { id, candidate, factId: newFactId };
  unconfirmed = receipt;
  const isCurrent = () => epoch === viewEpoch && (!transition || unconfirmed === receipt);
  try {
    const target = {
      batch_id: batchId,
      session_id: id,
      expected_revision: draftRevision.value ?? snapshot.value.revision,
    };
    const result = transition
      ? await callBreweryWS(hass.value, {
          type: "brewery/carbonation/execute",
          ...target,
          ...transition,
          payload: { ...transition.payload, entry_id: entryId },
        })
      : await callBreweryWS(hass.value, {
          type: "brewery/carbonation/save",
          ...target,
          ...(candidate === undefined ? {} : { session: candidate }),
          ...(inputs === undefined ? {} : { forced_co2_inputs: inputs }),
        });
    if (!isCurrent()) return;
    if (
      transition &&
      (generation !== connectionGeneration.value ||
        !result.batch.carbonations
          ?.find((row) => row.id === id)
          ?.process_execution?.entries.some(({ id }) => id === entryId) ||
        result.revision < Math.max(parentRevisionFloor.value, snapshot.value?.revision ?? -1))
    ) {
      uncertain.value = true;
      error.value = "conflict";
      processIntent.value = undefined;
      return;
    }
    snapshot.value = result;
    if (writeSequence === readSequence) listInvalidation.value = undefined;
    listRead = undefined;
    unconfirmed = undefined;
    processIntent.value = undefined;
    confirmPosition(candidate === undefined && !transition ? undefined : id);
  } catch (failure) {
    if (!isCurrent()) return;
    const code = wsErrorCode(failure);
    error.value =
      code === "confirmation_required"
        ? "process_warning"
        : code === "spunding_assignment_conflict"
          ? "occupied"
          : code === "invalid_carbonation"
            ? "invalid"
            : code === "revision_conflict"
              ? "conflict"
              : "failed";
    uncertain.value =
      error.value === "conflict" ||
      (error.value === "failed" && code !== "unauthorized" && code !== "batch_not_found");
  } finally {
    if (isCurrent()) {
      pending.value = false;
      if (!uncertain.value) props.navigation?.markWrite(false);
    }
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
function submit(dates: FormValues) {
  const values = fields.value;
  if (!values || !form.value || invalidAssignmentDate.value || invalidPrimingTime.value) return;
  if (form.value === "finish" && !editorAvailable("finish")) {
    confirmPosition(selected.value);
    return;
  }
  if (typeof dates.started === "string") values.started = dates.started;
  if (typeof dates.ended === "string") values.ended = dates.ended;
  try {
    const mode = form.value;
    const old = mode === "new" || mode === "historical" ? undefined : session.value;
    if (mode === "priming_note") {
      if (!old?.ended_at || old.method !== "priming") return;
      void mutate(old.id, { ...old, final_measurements: { note: values.note } });
      return;
    }
    if (mode === "priming_mass") {
      if (!old?.priming) return;
      const mass = numeric(primingDraft.value.actualMass);
      if (mass === undefined || mass < 0) throw new Error("Invalid priming mass");
      void mutate(old.id, { ...old, priming: { ...old.priming, actual_mass_g: mass } });
      return;
    }
    const started =
      old?.process_execution || mode === "finish" || mode === "equipment"
        ? old?.started_at
        : iso(values.started, old?.started_at);
    if (!started) return;
    const ended = old?.process_execution
      ? old.ended_at
      : mode === "historical" || mode === "finish" || old?.ended_at
        ? iso(values.ended, old?.ended_at)
        : undefined;
    if (method.value === "priming") {
      const id = old?.id ?? newSessionId();
      const priming = old?.priming ?? primingInputs();
      const candidate: Session = old
        ? { ...old, ended_at: ended }
        : {
            id,
            method: "priming",
            started_at: started,
            ended_at: ended,
            destination: values.destination || undefined,
            volume_l: numeric(values.volume),
            target_vols: numeric(values.target),
            priming,
          };
      candidate.final_measurements = ended && values.note ? { note: values.note } : undefined;
      if (!old && !ended && snapshot.value?.priming_processes) {
        void mutate(id, candidate, undefined, {
          command: "start_priming",
          payload: { session: candidate },
          confirm_skips: false,
        });
      } else {
        void mutate(id, candidate);
      }
      return;
    }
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
      ...(soda.value ? { co2_fraction: numeric(values.finalGasFraction) } : {}),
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
      method: method.value,
      fermentation_anchor_id:
        method.value === "spunding" && values.fermentationAnchor !== "manual"
          ? values.fermentationAnchor
          : undefined,
      started_at: started,
      ended_at: ended,
      destination: values.destination || undefined,
      volume_l: numeric(values.volume),
      target_vols: numeric(values.target),
      ...(soda.value
        ? {
            initial_co2_fraction: numeric(values.initialGasFraction),
            target_co2_fraction: numeric(values.targetGasFraction),
          }
        : {}),
      facts,
      spunding_assignments: valveRows,
      temperature_assignments: sensorRows,
      final_measurements: ended ? measurements : undefined,
    };
    const startCommand =
      candidate.method === "spunding" && snapshot.value?.spunding_processes
        ? "start_spunding"
        : candidate.method === "forced" && snapshot.value?.forced_processes
          ? `start_${forcedMode.value}`
          : undefined;
    if (!old && !ended && startCommand) {
      void mutate(candidate.id, candidate, undefined, {
        command: startCommand,
        payload: { session: candidate },
        confirm_skips: false,
      });
    } else {
      void mutate(candidate.id, candidate);
    }
  } catch {
    error.value = "invalid";
  }
}
function enterFact(kind: FactKind, previous?: Fact, routed = false) {
  if (session.value?.method === "priming") return;
  if (props.navigation && !routed && selected.value) {
    openPosition({
      sessionId: selected.value,
      editor: { kind: "fact", factKind: kind, factId: previous?.id },
    });
    return;
  }
  if (!snapshot.value || pending.value || uncertain.value) return;
  draftRevision.value = snapshot.value.revision;
  const useNative =
    !previous &&
    live.value === true &&
    Boolean(currentValve.value) &&
    (kind === "spunding_setting" || kind === "pressure_reading");
  fact.value = {
    id: previous?.id ?? crypto.randomUUID(),
    kind,
    at: localDate(previous?.at ?? now()),
    pressure: text(previous?.pressure_bar),
    before: text(previous?.pressure_before_bar),
    after: text(previous?.pressure_after_bar),
    temperature: text(previous?.temperature_c),
    useNative,
    current: !previous && !!live.value,
    temperatureEdited: false,
    gravity: text(previous?.sg_20_20),
    suggestTemperature:
      !previous && ["pressure_reading", "temperature_reading", "co2_added"].includes(kind),
  };
}
function toggleNative(event: Event) {
  if (!fact.value) return;
  fact.value.useNative = (event.currentTarget as HTMLElement & { checked: boolean }).checked;
  if (fact.value.useNative) fact.value.current = true;
}
function editFactTemperature(value: string) {
  if (!fact.value) return;
  fact.value.temperature = value;
  fact.value.temperatureEdited = true;
  fact.value.suggestTemperature = false;
}
async function nativePressure(draft: NonNullable<typeof fact.value>, row: Session, value: number) {
  const owner = hass.value;
  const batchId = props.batchId;
  const epoch = viewEpoch;
  const valve = currentValve.value;
  if (!owner || !valve || !snapshot.value || blocked.value || pendingReadback.value?.id === row.id)
    return;
  ++readSequence;
  pending.value = true;
  props.navigation?.markWrite(true);
  error.value = undefined;
  unconfirmed = { id: row.id, factId: draft.id };
  try {
    const sample = suggestedTemperature.value;
    const temperature =
      draft.kind === "pressure_reading" ? (sample?.value ?? numeric(draft.temperature)) : undefined;
    await callBreweryWS(owner, {
      type: "brewery/carbonation/pressure",
      batch_id: batchId,
      session_id: row.id,
      source_id: valve.source_id,
      assignment_id: valve.id,
      expected_revision: draftRevision.value ?? snapshot.value.revision,
      fact_id: draft.id,
      kind: draft.kind === "spunding_setting" ? "setpoint" : "reading",
      pressure_bar: value,
      ...(temperature === undefined ? {} : { temperature_c: temperature }),
      ...(sample
        ? { temperature_assignment_id: sample.assignmentId, temperature_at: sample.at }
        : {}),
    });
    if (epoch !== viewEpoch) return;
    await read();
    if (epoch !== viewEpoch) return;
    if (props.navigation) {
      if (!session.value?.facts?.some((item) => item.id === draft.id))
        pendingReadback.value = { id: row.id, factId: draft.id };
      confirmPosition(row.id);
    } else if (session.value?.facts?.some((item) => item.id === draft.id)) {
      confirmPosition(row.id);
    } else {
      uncertain.value = true;
      error.value = "failed";
    }
  } catch (failure) {
    if (epoch !== viewEpoch) return;
    const code = wsErrorCode(failure);
    uncertain.value =
      !props.navigation || !(code === "invalid_carbonation" || code === "unauthorized");
    error.value =
      code === "revision_conflict"
        ? "conflict"
        : code === "spunding_assignment_conflict"
          ? "occupied"
          : "failed";
  } finally {
    if (epoch === viewEpoch) {
      pending.value = false;
      if (!uncertain.value) props.navigation?.markWrite(false);
    }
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
    const at = draft.current ? now() : iso(draft.at, previous?.at);
    const sample = suggestedTemperature.value;
    const record: Fact = {
      ...previous,
      id: draft.id,
      at,
      kind: draft.kind,
      pressure_bar: pressure,
      sg_20_20: numeric(draft.gravity),
      spunding_assignment_id: previous
        ? previous.spunding_assignment_id
        : factValveAssignment(row, draft.kind, at)?.id,
      pressure_before_bar: numeric(draft.before),
      pressure_after_bar: numeric(draft.after),
      temperature_c: ["pressure_reading", "temperature_reading", "co2_added"].includes(draft.kind)
        ? (sample?.value ?? numeric(draft.temperature))
        : undefined,
      temperature_assignment_id:
        sample?.assignmentId ??
        (!draft.temperatureEdited ? previous?.temperature_assignment_id : undefined),
      temperature_at:
        sample?.at ?? (!draft.temperatureEdited ? previous?.temperature_at : undefined),
    };
    void mutate(
      row.id,
      {
        ...row,
        facts: previous
          ? row.facts?.map((item) => (item.id === draft.id ? record : item))
          : [...(row.facts ?? []), record],
      },
      undefined,
      undefined,
      previous || !row.process_execution ? undefined : record.id,
    );
  } catch {
    error.value = "invalid";
  }
}
function readTemperature(entityId: string | undefined, start: string | undefined) {
  if (!entityId || !start) return undefined;
  const state = hass.value?.states?.[entityId];
  const at = state?.last_updated;
  if (!at || !(Date.parse(at) >= Date.parse(start) && Date.parse(at) <= Date.now()))
    return undefined;
  const value = state.state.trim()
    ? degreesC(Number(state.state), state.attributes?.unit_of_measurement)
    : undefined;
  if (value === undefined) return undefined;
  const cached = fermentationData.value.batches.some(
    (batch) => batch.roles.temperature === entityId,
  );
  return { at, entityId, value, cached };
}
const temperatureSample = computed(() => {
  const assignment = live.value ? currentSensor.value : undefined;
  return readTemperature(assignment?.source_id, assignment?.started_at);
});
const newTemperatureSample = computed(() => {
  if (form.value !== "new" || !fields.value) return undefined;
  try {
    return readTemperature(fields.value.sensor, iso(fields.value.started));
  } catch {
    return undefined;
  }
});
const suggestedTemperature = computed(() => {
  const draft = fact.value;
  const assignment = currentSensor.value;
  const sample = temperatureSample.value;
  if (!draft?.current || !draft.suggestTemperature || !assignment || !sample) return undefined;
  return { ...sample, assignmentId: assignment.id };
});
const missingStatistics = computed(() => {
  const id = fields.value?.sensor;
  return Boolean(id && hass.value?.states?.[id]?.attributes?.state_class !== "measurement");
});
const manualTemperatureReading = computed(() =>
  latest.value.find(
    (row) =>
      row.temperature_c !== undefined &&
      !row.temperature_assignment_id &&
      (row.kind === "temperature_reading" ||
        row.kind === "pressure_reading" ||
        row.kind === "co2_added"),
  ),
);
const currentTemperature = computed(() => {
  const sample = temperatureSample.value;
  const manual = manualTemperatureReading.value;
  if (sample && (!manual || Date.parse(sample.at) >= Date.parse(manual.at))) return sample;
  return manual?.temperature_c === undefined
    ? undefined
    : { value: manual.temperature_c, at: manual.at, entityId: undefined, cached: false };
});
const detailRecommendation = computed(
  () => props.visible && !form.value && !fact.value && Boolean(live.value),
);
const newRecommendation = computed(
  () => props.visible && form.value === "new" && method.value !== "priming",
);
const recommendationVisible = computed(() => detailRecommendation.value || newRecommendation.value);
const recommendationBasis = computed(() => {
  if (!recommendationVisible.value) return undefined;
  try {
    const temperature = newForm.value
      ? (numeric(fields.value?.temperature) ?? newTemperatureSample.value?.value)
      : currentTemperature.value?.value;
    const target = fields.value ? numeric(fields.value.target) : session.value?.target_vols;
    return { temperature, target };
  } catch {
    return undefined;
  }
});
const recommendationInputs = computed(() =>
  calculationKey(recommendationBasis.value?.temperature, recommendationBasis.value?.target),
);
function calculationKey(temperature?: number, target?: number) {
  const draft = fields.value?.targetGasFraction;
  const fraction = soda.value
    ? draft === undefined
      ? session.value?.target_co2_fraction
      : parseDecimal(draft)
    : undefined;
  return temperature === undefined || target === undefined
    ? undefined
    : JSON.stringify([temperature, target, fraction]);
}
const measuredInputs = computed(() =>
  props.visible && live.value
    ? calculationKey(lastPressure.value?.temperature_c, session.value?.target_vols)
    : undefined,
);
type ScalarResult = Commands["brewery/carbonation/calculate"]["result"];
type CalculationState = ScalarResult | "failed";
const calculations = shallowRef(new Map<string, Ref<CalculationState | undefined>>());
function calculationState(key?: string) {
  return calculations.value.get(key ?? "")?.value;
}
const pressureCalculation = computed(() => {
  const state = calculationState(recommendationInputs.value);
  return state === "failed" ? undefined : state;
});
const measuredCalculation = computed(() => {
  const state = calculationState(measuredInputs.value);
  return state === "failed" ? undefined : state;
});
const recommendationHint = computed(() => {
  if (!recommendationVisible.value) return undefined;
  const basis = recommendationBasis.value;
  if (!basis || calculationState(recommendationInputs.value) === "failed")
    return t("calculation_failed");
  if (basis.temperature === undefined)
    return t(basis.target === undefined ? "missing_inputs" : "missing_temperature");
  if (basis.target === undefined) return t("missing_target");
  const reason = pressureCalculation.value?.recommendation_reason;
  return reason && t(reason === "missing_inputs" ? "calculation_failed" : reason);
});
watch(
  [
    recommendationInputs,
    measuredInputs,
    () => props.visible,
    () => hass.value?.connection,
    () => hass.value?.user?.id,
    () => props.batchId,
    selected,
  ],
  ([recommendation, measured, visible, ...scope], previous) => {
    const sameOwner = scope.every((value, index) => value === previous[index + 3]);
    if (!sameOwner) calculations.value = new Map();
    if (!visible) return;
    const owner = hass.value;
    const next = new Map<string, Ref<CalculationState | undefined>>();
    for (const key of [recommendation, measured]) {
      if (!key || !owner || next.has(key)) continue;
      const previous = sameOwner ? calculations.value.get(key) : undefined;
      if (previous) {
        next.set(key, previous);
        continue;
      }
      const slot = shallowRef<CalculationState>();
      next.set(key, slot);
      const [temperature_c, target_vols, fraction] = JSON.parse(key) as [
        number,
        number,
        number | null,
      ];
      void callBreweryWS(owner, {
        type: "brewery/carbonation/calculate",
        ...(soda.value
          ? {
              batch_id: props.batchId,
              ...(fraction === null ? {} : { co2_fraction: fraction }),
            }
          : {}),
        temperature_c,
        target_vols,
      }).then(
        (result) => {
          if (calculations.value.get(key) === slot) slot.value = result;
        },
        () => {
          if (calculations.value.get(key) === slot) slot.value = "failed";
        },
      );
    }
    calculations.value = next;
  },
);
const pinnedFinalFact = computed(
  () => session.value?.process_execution?.entries.at(-1)?.final_fact,
);
function finalEstimate(row: Session) {
  return snapshot.value?.final_estimates_vols?.[row.id];
}
function finalEstimateLabel(row: Session) {
  const estimate = finalEstimate(row);
  if (estimate !== undefined) return `${formatNumber(estimate, "vols")} vols`;
  const reason = snapshot.value?.final_estimate_reasons?.[row.id];
  if (reason) return t(reason === "unknown_gas" ? "final_estimate_unknown_gas" : reason);
  return t(
    row.final_measurements?.pressure_bar === undefined ||
      row.final_measurements?.temperature_c === undefined
      ? "estimate_missing"
      : snapshot.value
        ? "outside_model"
        : "unknown",
  );
}
function submitHaForm(event: Event) {
  (event.currentTarget as HTMLElement | null)?.closest("form")?.requestSubmit();
}

function duration(start?: string, end = now()) {
  if (!start) return t("unknown");
  const elapsed = Math.max(0, relativeSeconds(start, end));
  const minutes = Math.floor(elapsed / 60);
  const number = createRegionalNumberFormatter(language.value, numberFormat.value, {});
  const part = (value: number, unit: string) =>
    [number.format(value), t(unit)].filter(Boolean).join(" ");
  if (!minutes) return `${elapsed ? "< " : ""}${part(elapsed ? 1 : 0, "minutes")}`;
  const parts = [
    [Math.floor(minutes / 1440), "days"],
    [Math.floor(minutes / 60) % 24, "hours"],
    [minutes % 60, "minutes"],
  ] as const;
  return parts.flatMap(([value, unit]) => (value ? [part(value, unit)] : [])).join(" ");
}
const journalDay = computed(() => {
  const first = journalRows.value[0]?.at;
  if (!first) return undefined;
  const calendar = createCalendarDateFormatter(timeZone.value);
  const day = calendar.format(new Date(first));
  return journalRows.value.every((item) => calendar.format(new Date(item.at)) === day)
    ? first
    : undefined;
});
const journalDate = computed(
  () =>
    journalDay.value &&
    new Intl.DateTimeFormat(language.value, {
      timeZone: timeZone.value,
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(new Date(journalDay.value)),
);
function journalTime(at: string) {
  return hass.value
    ? formatDateTime(
        at,
        hass.value,
        undefined,
        timeZone.value,
        journalDay.value ? "time" : "compact",
      )
    : t("unknown");
}
const showForcedPreview = useDelayedPending(
  () => props.visible && forcedPreviewState.value === "loading",
);
const showForcedSave = useDelayedPending(
  () =>
    props.visible &&
    pending.value &&
    (form.value === "forced_mass" || form.value === "forced_actual"),
);
function editorAvailable(kind: SessionEditor) {
  const row = session.value;
  if (!row?.started_at) return false;
  switch (kind) {
    case "equipment":
      return live.value;
    case "finish":
      return (
        !row.process_execution &&
        !((row.method === "spunding" || row.method === "priming") && activeProcess.value) &&
        (live.value || Boolean(row.priming && !row.ended_at))
      );
    case "edit":
      return row.method !== "priming";
    case "forced_mass":
    case "forced_actual":
      return row.method === "forced";
    case "priming_note":
      return row.method === "priming" && Boolean(row.ended_at);
    case "priming_mass":
      return Boolean(row.priming) && activeProcess.value?.stage !== "adding_primer";
  }
}

async function restorePosition(position = props.navigation?.position, verify = false) {
  if (pending.value && unconfirmed?.entryId) {
    if (position?.sessionId === selected.value) return;
    pending.value = false;
    props.navigation?.markWrite(false);
  }
  const attempt = ++entrySequence;
  const generation = connectionGeneration.value;
  reviewedSnapshot.value = undefined;
  if (routeRead.value === "pending") ++readSequence;
  const prepared = position !== undefined && position === preparedPosition;
  preparedPosition = undefined;
  const kind = position?.editor?.kind;
  const step = kind === "method" || kind === "mode" || kind === "new" ? kind : undefined;
  if (registrationDraft.value && step && form.value === "new" && fields.value) {
    registrationDraft.value = {
      method: method.value,
      fieldMethod: method.value,
      fields: { ...fields.value },
      explicitVolume: explicitVolume.value,
      explicitTemperature: explicitTemperature.value,
      priming: { ...primingDraft.value },
    };
  }
  const previousStep = registrationStep.value;
  registrationStep.value = undefined;
  if (!step) registrationDraft.value = undefined;
  if (step && !registrationDraft.value) {
    closeForm(true);
    props.navigation?.list();
    return;
  }
  closeForm(true);
  routeRead.value = undefined;
  missingRoute.value = false;
  if (!position && !verify) {
    selected.value = undefined;
    return;
  }
  const returningToSession =
    selected.value === position?.sessionId &&
    (!position?.editor || (kind === "journal" && Boolean(journalReturnPosition)));
  const liveSetup = step && snapshot.value && snapshot.value.revision >= parentRevisionFloor.value;
  if (verify || (!prepared && !returningToSession && !liveSetup)) {
    selected.value = undefined;
    routeRead.value = "pending";
    const result = await read(verify ? "refresh" : "regular");
    if (
      attempt !== entrySequence ||
      generation !== connectionGeneration.value ||
      position !== props.navigation?.position ||
      !props.visible
    )
      return;
    if (!result || error.value) {
      routeRead.value = "failed";
      return;
    }
  }
  // The parent can advance while the continuation of the GET is queued.
  if (!snapshot.value || snapshot.value.revision < parentRevisionFloor.value) {
    routeRead.value = "failed";
    return;
  }
  routeRead.value = undefined;
  const row = sessions.value.find((row) => row.id === position?.sessionId);
  if (position?.sessionId && !row) {
    missingRoute.value = true;
    props.navigation?.list();
    return;
  }
  selected.value = row?.id;
  const receipt = pendingReadback.value;
  if (receipt && hasReadback(receipt)) pendingReadback.value = undefined;
  if (props.navigation?.interrupted) {
    if (verify && snapshot.value && (row || !position))
      reviewedSnapshot.value = { position, snapshot: snapshot.value, generation };
    return;
  }
  const editor = position?.editor;
  if (!editor) {
    if (row && transitionReturn && transitionReturn.position === position) {
      const { command, entryId } = transitionReturn.editor;
      transitionReturn = undefined;
      restoreTransitionFocus(command, entryId);
    }
    return;
  }
  if (
    editor.kind === "charts" ||
    editor.kind === "journal" ||
    editor.kind === "equipment_history"
  ) {
    if (editor.kind !== "journal" && row?.method === "priming") props.navigation?.back();
    else if (editor.kind === "journal" && row && position === journalReturnPosition) {
      void restoreJournalFocus(row.id).then((restored) => {
        if (journalReturnPosition !== position) return;
        journalReturnPosition = undefined;
        if (!restored && props.navigation?.position === position)
          pageHeading.value?.focus({ preventScroll: true });
      });
    }
    return;
  }
  if (editor.kind === "method" || editor.kind === "mode") {
    registrationStep.value = editor.kind;
    const returningChoice =
      previousStep === "new" && editor.kind === "mode"
        ? forcedMode.value
        : previousStep && editor.kind === "method"
          ? registrationDraft.value?.method
          : undefined;
    void nextTick(async () => {
      const row =
        returningChoice &&
        selectionList.value?.querySelector<HTMLElement & { updateComplete?: Promise<unknown> }>(
          `[data-choice="${returningChoice}"]`,
        );
      if (row) await row.updateComplete;
      if (attempt === entrySequence) {
        const control = row
          ? row.shadowRoot?.querySelector<HTMLElement>("button, [tabindex]")
          : undefined;
        (control ?? selectionHeading.value)?.focus({ preventScroll: true });
      }
    });
  } else if (editor.kind === "new" || editor.kind === "historical") {
    registrationStep.value = editor.kind === "new" ? "new" : undefined;
    enter(editor.kind, true);
  } else if (pendingReadback.value?.id === row?.id && pendingReadback.value) {
    props.navigation?.back();
  } else if (editor.kind === "transition") {
    const offered = activeProcess.value?.commands.find(({ name }) => name === editor.command);
    if (!offered || stageEntry.value !== editor.entryId || !snapshot.value)
      props.navigation?.back();
    else prepareProcess(editor.command, snapshot.value.revision, offered);
  } else if (editor.kind === "fact") {
    const previous = row?.facts?.find(
      (item) => item.id === editor.factId && item.kind === editor.factKind,
    );
    if (
      !row?.started_at ||
      row.method === "priming" ||
      (editor.factId ? !previous : !live.value || !factKinds.value.includes(editor.factKind))
    )
      props.navigation?.back();
    else enterFact(editor.factKind, previous, true);
  } else if (!editorAvailable(editor.kind)) {
    if (editor.kind === "finish") confirmPosition(row?.id);
    else props.navigation?.back();
  } else if (editor.kind === "forced_mass" || editor.kind === "forced_actual")
    enterForced(editor.kind, true);
  else enter(editor.kind, true);
}
let transitionReturn:
  | {
      position: CarbonationPosition;
      editor: Extract<NonNullable<CarbonationPosition["editor"]>, { kind: "transition" }>;
    }
  | undefined;
watch(
  [() => props.navigation?.position, connectionGeneration],
  ([position, generation], [previousPosition, previousGeneration]) => {
    if (position !== previousPosition || previousGeneration === undefined) {
      const previousEditor = previousPosition?.editor;
      transitionReturn =
        position &&
        !position.editor &&
        position.sessionId === previousPosition?.sessionId &&
        previousEditor?.kind === "transition"
          ? { position, editor: previousEditor }
          : undefined;
      journalReturnPosition = undefined;
      if (
        position?.editor?.kind === "journal" &&
        position.sessionId &&
        position.sessionId === previousPosition?.sessionId &&
        previousEditor?.kind === "fact" &&
        previousEditor.factId
      ) {
        journalTrigger = {
          sessionId: position.sessionId,
          factId: previousEditor.factId,
          factKind: previousEditor.factKind,
        };
        journalReturnPosition = position;
      }
      void restorePosition(position);
    } else if (position && routeRead.value && connectionOnline.value) {
      void restorePosition(position);
    }
  },
  { immediate: true },
);

async function reviewInterrupted() {
  if (!props.visible || !props.navigation?.interrupted || routeRead.value === "pending") return;
  await restorePosition(props.navigation.position, true);
}

function acknowledgeInterrupted() {
  if (
    props.visible &&
    interruptedReadReady.value &&
    connectionOnline.value &&
    props.navigation?.interrupted
  ) {
    reviewedSnapshot.value = undefined;
    if (props.navigation.position?.editor?.kind === "finish" && !editorAvailable("finish"))
      confirmPosition(selected.value);
    else props.navigation.markWrite(false);
  }
}
</script>

<template>
  <div v-if="components !== 'ready'" ref="registrationHost">
    <ha-alert v-if="components === 'error'" alert-type="error" role="alert">
      {{ i18n.t("ui.states.component_unavailable") }}
    </ha-alert>
    <SectionPending v-else :quiet="!visible || !sessions.length" />
  </div>
  <div v-if="components === 'ready' && error">
    <p role="alert">{{ t(error) }}</p>
    <ha-button
      v-if="uncertain && (!reviewedConflict || registrationStep === 'new')"
      :disabled.prop="pending || explicitRead !== undefined"
      :aria-busy="explicitRead !== undefined"
      :loading.prop="showReadRetry"
      @click="read('reconcile')"
    >
      {{ t("retry") }}
    </ha-button>
    <ha-button
      v-if="reviewedConflict"
      @click="cancelEditor()"
      :disabled.prop="pending || explicitRead !== undefined"
    >
      {{ t("discard_draft") }}
    </ha-button>
  </div>
  <div v-if="visible && navigation?.interrupted">
    <ha-button
      v-if="!interruptedReadReady"
      :disabled.prop="routeRead === 'pending' || !connectionOnline"
      :loading.prop="routeReadable"
      @click="reviewInterrupted"
      >{{ t("retry") }}</ha-button
    >
    <ha-button v-else @click="acknowledgeInterrupted">{{
      i18n.t("ui.navigation.verified")
    }}</ha-button>
  </div>
  <ha-alert v-if="visible && selected && pendingReadback?.id === selected" alert-type="warning">
    {{ t("saved_readback_unavailable") }}
    <ha-button
      :disabled.prop="checkingReadback"
      :loading.prop="showCheckingReadback"
      @click="retryReadback"
      >{{ t("retry") }}</ha-button
    >
  </ha-alert>
  <SectionPending v-if="visible && routeReadable" />
  <ha-button
    v-if="visible && !navigation?.interrupted && routeRead === 'failed'"
    @click="restorePosition()"
    >{{ t("retry") }}</ha-button
  >
  <fieldset
    v-if="components === 'ready'"
    ref="transitionSurface"
    class="carbonation"
    :disabled="blocked || Boolean(selected && pendingReadback?.id === selected)"
  >
    <h3 ref="heading" tabindex="-1">{{ t("heading") }}</h3>
    <template v-if="!session && !form && !routeRead && !registrationStep">
      <ha-list-base v-if="sessions.length" ref="sessionList" :aria-label="t('heading')">
        <ha-list-item-button
          v-for="row in sessions"
          :key="row.id"
          v-bind="{ 'data-session-id': row.id }"
          :disabled.prop="blocked"
          @click="openSession(row.id)"
        >
          <ha-icon slot="start" :icon="statusIcons[statusKey(row)]" aria-hidden="true" />
          <span slot="headline">{{ listTitle(row) }}{{ identitySuffix(row) }}</span>
          <span slot="supporting-text" class="session-list-summary">
            <span v-if="listSummary(row)">{{ listSummary(row) }}</span>
            <span>{{ listStatus(row) }}</span>
          </span>
          <ha-icon slot="end" icon="mdi:chevron-right" aria-hidden="true" />
        </ha-list-item-button>
      </ha-list-base>
      <BreweryEmptyState
        v-else-if="emptyListConfirmed && connectionOnline && !batchStale && !error && !blocked"
        section
        icon="mdi:chart-bubble"
        :heading="t('empty')"
      />
      <BatchActionRow ref="listActions">
        <template #primary>
          <ha-button
            class="brewery-button-wrap brewery-button-wrap-roomy"
            appearance="filled"
            variant="brand"
            :disabled.prop="blocked"
            @click="createSession('new')"
            >{{ t("new") }}</ha-button
          >
        </template>
        <template #more>
          <MoreActions :disabled="blocked" @select="createSession('historical')">
            <ha-dropdown-item value="historical" :disabled="blocked">
              {{ t("historical") }}
            </ha-dropdown-item>
          </MoreActions>
        </template>
      </BatchActionRow>
    </template>
    <template v-if="registrationStep === 'method' || registrationStep === 'mode'">
      <h4 ref="selectionHeading" tabindex="-1">
        {{ t(registrationStep === "method" ? "priming_method" : "process_mode") }}
      </h4>
      <ha-list-base
        ref="selectionList"
        :aria-label="t(registrationStep === 'method' ? 'priming_method' : 'process_mode')"
      >
        <template v-if="registrationStep === 'method'">
          <ha-list-item-button
            v-for="choice in methods"
            :key="choice.value"
            v-bind="{ 'data-choice': choice.value }"
            :aria-label="t(choice.label)"
            :disabled.prop="blocked"
            @click="chooseRegistrationMethod(choice.value)"
          >
            <ha-icon slot="start" :icon="choice.icon" aria-hidden="true" />
            <span slot="headline">{{ t(choice.label) }}</span>
            <span slot="supporting-text">{{ t(`choose_${choice.value}_hint`) }}</span>
          </ha-list-item-button>
        </template>
        <template v-else>
          <ha-list-item-button
            v-for="choice in startModeOptions"
            :key="choice"
            v-bind="{ 'data-choice': choice }"
            :aria-label="t(`process_${choice}`)"
            :disabled.prop="blocked"
            @click="chooseRegistrationMode(choice)"
          >
            <span slot="headline">{{ t(`process_${choice}`) }}</span>
            <span slot="supporting-text">{{ t(`choose_${choice}_hint`) }}</span>
          </ha-list-item-button>
        </template>
      </ha-list-base>
    </template>
    <template v-if="session">
      <ha-button
        v-if="!navigation && !page"
        @click="
          selected = undefined;
          closeForm();
        "
        :disabled.prop="blocked"
      >
        <ha-icon slot="start" icon="mdi:arrow-left" aria-hidden="true" />
        {{ t("back") }}
      </ha-button>
      <h4 v-if="!page && !routeRead" ref="sessionHeading" tabindex="-1">
        {{ workingStage ? listTitle(session) + identitySuffix(session) : identity(session) }}
      </h4>
      <p v-if="!page && workingStage" class="session-status">
        {{
          [
            session.destination?.trim() && methodLabel(session),
            session.method === "forced" && forcedModeLabel(session),
            session.volume_l === undefined
              ? undefined
              : formatNumber(session.volume_l, "l") + " " + volumeUnit,
            t("duration") + " · " + duration(session.started_at, listClock),
          ]
            .filter(Boolean)
            .join(" · ")
        }}
      </p>
      <p v-else-if="!page" class="session-status">
        <ha-icon :icon="statusIcons[statusKey(session)]" aria-hidden="true" />
        {{ status(session) }}
        <template v-if="session.started_at">
          · {{ t("duration") }} · {{ duration(session.started_at, session.ended_at) }}
        </template>
      </p>
      <p v-if="!page && session.ended_at && session.started_at">
        {{ t("started_at") }} ·
        <time :datetime="session.started_at">{{ formatTime(session.started_at) }}</time>
        · {{ methodLabel(session) }}
        <template v-if="session.method === 'forced'"> · {{ forcedModeLabel(session) }}</template>
        <template v-if="session.volume_l !== undefined">
          · {{ formatNumber(session.volume_l, "l") }} {{ volumeUnit }}</template
        >
      </p>
      <p v-if="!page && session.ended_at">
        {{ t("ended_at") }} ·
        <time :datetime="session.ended_at">{{ formatTime(session.ended_at) }}</time>
      </p>

      <template v-if="!form && !fact && !page">
        <div
          v-if="workingStage && !showDetails"
          class="working-stage"
          :style="{
            /* ha-lint-disable-next-line ha-colors -- The stage heading uses the technology palette. */
            color: stageAppearance?.colors[dark ? 1 : 0],
          }"
        >
          <h5>
            <ha-icon v-if="stageAppearance" :icon="stageAppearance.icon" aria-hidden="true" />
            {{ t(`process_${workingStage}`) }}
          </h5>
          <span v-if="activeProcess?.entered_at">{{
            duration(activeProcess.entered_at, listClock)
          }}</span>
        </div>
        <div v-if="workingStage && showDetails" class="actions">
          <h5 ref="detailsHeading" tabindex="-1">{{ t("work_details") }}</h5>
          <ha-button appearance="plain" @click="toggleDetails(false)">{{
            t("work_back")
          }}</ha-button>
        </div>
        <MetricGrid
          v-if="!showDetails || session.method === 'forced'"
          class="session-metrics"
          :class="{ 'working-metrics': workingStage && !showDetails }"
        >
          <MetricCard v-if="!showDetails" :label="fieldLabel('target')">
            {{
              session.target_vols === undefined
                ? t("unknown")
                : formatNumber(session.target_vols, "vols") + " vols"
            }}
          </MetricCard>
          <template v-if="!session.ended_at && detailRecommendation && !showDetails">
            <MetricCard :label="t('recommendation')">
              {{
                pressureCalculation?.recommended_pressure_bar === undefined
                  ? workingStage
                    ? "—"
                    : t("unknown")
                  : formatNumber(pressureCalculation?.recommended_pressure_bar, "bar") +
                    " " +
                    pressureUnit
              }}
              <template #hint>
                <p
                  v-if="
                    pressureCalculation?.recommended_pressure_bar !== undefined &&
                    recommendationBasis?.temperature !== undefined
                  "
                >
                  {{ fieldLabel("temperature") }} ·
                  {{ formatNumber(recommendationBasis.temperature, "C") }} °C
                </p>
                <p v-if="soda && session.target_co2_fraction !== undefined">
                  {{ t("water_gas_fraction") }} · {{ session.target_co2_fraction }}
                </p>
                <p v-if="recommendationHint">{{ recommendationHint }}</p>
                <p
                  v-for="reason in workingStage
                    ? forcedMassWarnings.filter((warning) => warning !== recommendationHint)
                    : []"
                  :key="reason"
                >
                  {{ reason }}
                </p>
                <p v-if="spunding">{{ t("spunding_equilibrium") }}</p>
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
              </template>
            </MetricCard>
            <MetricCard
              v-if="!workingStage || !['connecting', 'setting_spunding'].includes(workingStage)"
              :label="t('last_pressure')"
            >
              {{
                lastPressure?.pressure_bar === undefined
                  ? t("unknown")
                  : formatNumber(lastPressure?.pressure_bar, "bar") + " " + pressureUnit
              }}
              <template #hint>
                <p v-if="lastPressure">
                  {{ formatTime(lastPressure.at) }} ·
                  {{ lastPressureSource ?? t("manual_temperature_source") }}
                  <template v-if="lastPressure.temperature_c !== undefined">
                    · {{ formatNumber(lastPressure.temperature_c, "C") }} °C
                  </template>
                </p>
                <p
                  v-if="
                    (!workingStage || workingStage === 'checking') &&
                    lastPressure?.pressure_bar !== undefined &&
                    measuredCalculation?.recommended_pressure_bar !== undefined
                  "
                >
                  {{ t("deviation") }} ·
                  {{
                    formatNumber(
                      lastPressure.pressure_bar - measuredCalculation.recommended_pressure_bar,
                      "bar",
                    )
                  }}
                  {{ pressureUnit }}
                  <template v-if="workingStage && lastPressure.temperature_c !== undefined">
                    · {{ formatNumber(lastPressure.temperature_c, "C") }} °C
                  </template>
                </p>
                <ha-button
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :disabled.prop="blocked"
                  v-if="!workingStage && (!spundingActive || spundingWorking || spundingChecking)"
                  @click="enterFact('pressure_reading')"
                  >{{ t("pressure_reading") }}</ha-button
                >
              </template>
            </MetricCard>
            <MetricCard :label="fieldLabel('temperature')">
              {{
                currentTemperature?.value === undefined
                  ? t("unknown")
                  : formatNumber(currentTemperature?.value, "C") + " °C"
              }}
              <template #hint>
                <p v-if="currentTemperature">
                  {{
                    currentTemperature.entityId
                      ? sourceLabel(currentTemperature.entityId)
                      : t("manual_temperature_source")
                  }}
                  ·
                  {{
                    currentTemperature.entityId
                      ? haUpdated(currentTemperature.at)
                      : formatTime(currentTemperature.at)
                  }}
                  <template v-if="currentTemperature.cached">
                    · {{ t("linked_gravity_freshness_unknown") }}</template
                  >
                </p>
                <ha-button
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :disabled.prop="blocked"
                  v-if="!workingStage && !spundingActive"
                  @click="enterFact('temperature_reading')"
                  >{{ t("temperature_reading") }}</ha-button
                >
              </template>
            </MetricCard>
            <MetricCard
              v-if="spunding && workingStage !== 'setting_spunding'"
              :label="t('gravity_linked')"
            >
              {{
                linkedGravity.sg === undefined
                  ? t("unknown")
                  : formatNumber(linkedGravity.sg, "sg") + ""
              }}
              <template #hint>
                <p v-if="linkedGravity.entity">{{ sourceLabel(linkedGravity.entity) }}</p>
                <p>{{ t(linkedGravity.status) }}</p>
              </template>
            </MetricCard>
            <MetricCard
              v-if="spunding && workingStage !== 'setting_spunding'"
              :label="t('gravity_manual')"
            >
              {{
                lastGravity?.sg_20_20 === undefined
                  ? t("unknown")
                  : formatNumber(lastGravity?.sg_20_20, "sg") + ""
              }}
              <template #hint>
                <p v-if="lastGravity">{{ formatTime(lastGravity.at) }}</p>
                <ha-button
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :disabled.prop="blocked"
                  v-if="!workingStage && (!spundingActive || spundingWorking)"
                  @click="enterFact('gravity_reading')"
                  >{{ t("gravity_reading") }}</ha-button
                >
              </template>
            </MetricCard>
            <MetricCard
              v-if="!workingStage || spunding || currentValve || spundingSetting"
              :label="t('recorded_spunding_setting')"
            >
              {{
                spundingSetting?.pressure_bar === undefined
                  ? t("unknown")
                  : formatNumber(spundingSetting?.pressure_bar, "bar") + " " + pressureUnit
              }}
              <template #hint>
                <p v-if="spundingSetting">
                  {{ formatTime(spundingSetting.at) }} ·
                  {{
                    currentValve
                      ? sourceLabel(currentValve.source_id)
                      : t("recorded_without_device")
                  }}
                </p>
                <ha-button
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :disabled.prop="blocked"
                  v-if="!workingStage && (!spundingActive || spundingWorking)"
                  @click="enterFact('spunding_setting')"
                  >{{ t("spunding_setting") }}</ha-button
                >
              </template>
            </MetricCard>
            <MetricCard v-if="!spunding && workingStage !== 'resting'" :label="t('co2_supply')">
              <template
                v-if="
                  supply
                    ? supply.state === 'disconnected'
                    : regulator?.kind === 'regulator_disconnected'
                "
                >{{ t("regulator_disconnected") }}</template
              >
              <template v-else-if="supply">{{
                supply.pressure_bar === undefined
                  ? t(supply.state === "connected" ? "process_connected" : "unknown")
                  : formatNumber(supply.pressure_bar, "bar") + " " + pressureUnit
              }}</template>
              <template v-else>{{
                regulator?.pressure_bar === undefined
                  ? t("unknown")
                  : formatNumber(regulator?.pressure_bar, "bar") + " " + pressureUnit
              }}</template>
              <template #hint>
                <p v-if="supply || regulator">
                  {{ formatTime(supply?.at ?? regulator?.at) }}
                </p>
                <p v-if="!workingStage">
                  {{ t("last_co2") }} · {{ lastCo2 ? duration(lastCo2.at) : t("unknown") }}
                </p>
                <div v-if="!workingStage" class="actions">
                  <ha-button
                    class="brewery-button-wrap brewery-button-wrap-roomy"
                    :disabled.prop="blocked"
                    @click="enterFact('regulator_setting')"
                    >{{ t("regulator_setting") }}</ha-button
                  >
                  <ha-button
                    class="brewery-button-wrap brewery-button-wrap-roomy"
                    :disabled.prop="blocked"
                    @click="enterFact('regulator_disconnected')"
                    >{{ t("regulator_disconnected") }}</ha-button
                  >
                  <ha-button
                    class="brewery-button-wrap brewery-button-wrap-roomy"
                    :disabled.prop="blocked"
                    @click="enterFact('co2_added')"
                    >{{ t("co2_added") }}</ha-button
                  >
                </div>
              </template>
            </MetricCard>
          </template>
          <template
            v-if="
              !showDetails &&
              workingStage &&
              activeProcess?.mode === 'periodic' &&
              ['resting', 'checking'].includes(workingStage)
            "
          >
            <MetricCard :label="t('last_co2')" :value="duration(lastCo2?.at, listClock)" />
            <MetricCard :label="t('charge_count')" :value="listNumber(chargeCount)" />
          </template>
          <template v-if="session.started_at && session.ended_at && session.method !== 'priming'">
            <MetricCard :label="fieldLabel('estimate')" :value="finalEstimateLabel(session)" />
            <MetricCard
              v-if="soda && session.final_measurements?.co2_fraction !== undefined"
              :label="t('water_final_gas_fraction')"
              :value="forcedBasisNumber.format(session.final_measurements.co2_fraction)"
            />
            <MetricCard
              v-if="
                session.method === 'forced' && (chargeCount || activeProcess?.mode === 'periodic')
              "
              :label="t('charge_count')"
              :value="listNumber(chargeCount)"
            />
            <MetricCard :label="fieldLabel('final_pressure')">
              {{
                session.final_measurements?.pressure_bar === undefined
                  ? t("unknown")
                  : formatNumber(session.final_measurements?.pressure_bar, "bar") +
                    " " +
                    pressureUnit
              }}
              <template #hint v-if="correctedFinalValue(session, 'pressure_bar') !== undefined">
                {{ t("corrected_final_value") }}
              </template>
              <template
                #hint
                v-else-if="
                  pinnedFinalFact && session.final_measurements?.pressure_bar !== undefined
                "
              >
                <time :datetime="pinnedFinalFact.at">{{ formatTime(pinnedFinalFact.at) }}</time>
                <span
                  v-for="assignment in factAssignments(pinnedFinalFact).filter(
                    ({ id }) => id === pinnedFinalFact?.spunding_assignment_id,
                  )"
                  :key="assignment.id"
                >
                  · {{ sourceLabel(assignment.source_id) }}
                </span>
              </template>
            </MetricCard>
            <MetricCard :label="fieldLabel('final_temperature')">
              {{
                session.final_measurements?.temperature_c === undefined
                  ? t("unknown")
                  : formatNumber(session.final_measurements?.temperature_c, "C") + " °C"
              }}
              <template #hint v-if="correctedFinalValue(session, 'temperature_c') !== undefined">
                {{ t("corrected_final_value") }}
              </template>
              <template
                #hint
                v-else-if="
                  pinnedFinalFact?.temperature_c !== undefined &&
                  session.final_measurements?.temperature_c !== undefined
                "
              >
                <template v-if="pinnedFinalFact.temperature_assignment_id">
                  <span
                    v-for="assignment in factAssignments(pinnedFinalFact).filter(
                      ({ id }) => id === pinnedFinalFact?.temperature_assignment_id,
                    )"
                    :key="assignment.id"
                  >
                    {{ sourceLabel(assignment.source_id) }} ·
                  </span>
                  {{
                    pinnedFinalFact.temperature_at
                      ? haUpdated(pinnedFinalFact.temperature_at)
                      : t("ha_update_unknown")
                  }}
                </template>
                <template v-else>{{ t("manual_temperature_source") }}</template>
              </template>
            </MetricCard>
          </template>
          <template
            v-if="
              session.method === 'forced' && session.started_at && (!workingStage || showDetails)
            "
          >
            <MetricCard
              :label="t(forcedPartial === undefined ? 'forced_required' : 'forced_liquid')"
            >
              {{ forcedGrams(session.forced_co2?.calculation.required_g ?? forcedPartial) }}
              <template #hint>
                <p v-for="reason in forcedMassWarnings" :key="reason">{{ reason }}</p>
                <ha-button
                  v-if="!workingStage && editorAvailable('forced_mass')"
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :disabled.prop="blocked"
                  @click="enterForced('forced_mass')"
                >
                  {{ t("forced_balance") }}
                </ha-button>
              </template>
            </MetricCard>
            <MetricCard
              :label="fieldLabel('forced_actual')"
              :value="forcedGrams(session.forced_actual_mass_g)"
            >
              <template v-if="!workingStage && editorAvailable('forced_actual')" #hint>
                <ha-button
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :disabled.prop="blocked"
                  @click="enterForced('forced_actual')"
                >
                  {{ t("forced_edit_actual") }}
                </ha-button>
              </template>
            </MetricCard>
          </template>
          <template v-if="session.priming">
            <MetricCard
              v-if="workingStage"
              :label="t('priming_primer')"
              :value="t(session.priming.primer)"
            />
            <MetricCard v-else :label="t('priming_residual')">
              {{
                session.priming.calculation?.residual_vols === undefined
                  ? t("unknown")
                  : formatNumber(session.priming.calculation?.residual_vols, "vols") + " vols"
              }}
            </MetricCard>
            <MetricCard
              :label="t('priming_dose')"
              :value="primingMass(session.priming.calculation)"
            >
              <template #hint>
                <p v-if="session.priming.calculation?.reason">
                  {{ t("priming_" + session.priming.calculation.reason) }}
                </p>
                <p v-if="workingStage && session.priming.calculation?.limited_estimate">
                  {{ t("priming_limited") }}
                </p>
                <p v-if="session.priming.fermentation === 'unknown'">
                  {{ t("priming_fermentation_unknown") }}
                </p>
              </template>
            </MetricCard>
            <BottleDose
              v-if="
                activeProcess?.stage === 'adding_primer' &&
                session.priming.fermentation !== 'unfinished' &&
                session.priming.calculation?.mass_g !== undefined &&
                session.volume_l !== undefined &&
                session.volume_l > 0
              "
              v-model="bottleVolume"
              v-bind="bottleLabels"
              :mass="session.priming.calculation.mass_g"
              :portion="session.volume_l"
            />
            <MetricCard
              v-if="
                session.started_at && (activeProcess?.stage !== 'adding_primer' || primerAddedAt)
              "
              :label="t('priming_since_addition')"
              :value="duration(primerAddedAt, session.ended_at ?? listClock)"
            >
              <template v-if="primerAddedAt" #hint>{{ formatTime(primerAddedAt) }}</template>
            </MetricCard>
            <MetricCard :label="t('priming_added')">
              {{
                session.priming.actual_mass_g === undefined
                  ? t("unknown")
                  : i18n.translateDynamic("carbonation.priming_grams", {
                      mass: quantities.number(session.priming.actual_mass_g, "g", "primingDetails"),
                    })
              }}
              <template v-if="!workingStage && editorAvailable('priming_mass')" #hint>
                <ha-button
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  @click="enter('priming_mass')"
                  :disabled.prop="blocked"
                >
                  {{
                    t(
                      session.priming.actual_mass_g === undefined
                        ? "priming_add_mass"
                        : "priming_correct_mass",
                    )
                  }}
                </ha-button>
              </template>
            </MetricCard>
          </template>
        </MetricGrid>

        <div v-if="session.priming && (!workingStage || showDetails)" class="equipment-summary">
          <p v-if="!workingStage">{{ t("priming_primer") }} · {{ t(session.priming.primer) }}</p>
          <MetricGrid v-if="workingStage" class="session-metrics">
            <MetricCard
              :label="t('priming_residual')"
              :value="
                session.priming.calculation?.residual_vols === undefined
                  ? t('unknown')
                  : formatNumber(session.priming.calculation.residual_vols, 'vols') + ' vols'
              "
            />
          </MetricGrid>
          <ha-expansion-panel :header="t('priming_basis')">
            <p>{{ t(session.priming.source) }} · {{ formatTime(session.priming.source_at) }}</p>
            <p v-if="session.priming.temperature_c !== undefined">
              {{ formatNumber(session.priming.temperature_c, "C") }} °C
            </p>
            <p v-if="session.priming.pressure_bar !== undefined">
              {{ formatNumber(session.priming.pressure_bar, "bar") }} {{ pressureUnit }}
            </p>
            <p>
              {{ session.priming.calculation?.model
              }}<template v-if="session.priming.calculation?.factor !== undefined">
                ·
                {{
                  quantities.number(
                    session.priming.calculation.factor,
                    "g/(L·vol)",
                    "primingDetails",
                  )
                }}
                g/(L·vol)</template
              >
            </p>
            <p v-if="session.priming.calculation?.limited_estimate">{{ t("priming_limited") }}</p>
          </ha-expansion-panel>
        </div>
        <p v-if="session.priming && (!workingStage || !showDetails)">
          {{ t("priming_assumptions") }}
        </p>
        <p v-if="session.final_measurements?.note">{{ session.final_measurements.note }}</p>
        <section v-if="!workingStage && editorAvailable('equipment')" class="equipment-summary">
          <p v-if="currentSensor">
            {{ t("temperature_sensor") }} · {{ sourceLabel(currentSensor.source_id) }}
            <template v-if="!temperatureSample"> · {{ sensorStatus() }}</template>
          </p>
          <ha-button
            class="brewery-button-wrap brewery-button-wrap-roomy"
            :disabled.prop="blocked"
            @click="enter('equipment')"
            >{{ t("equipment") }}</ha-button
          >
        </section>
        <section v-if="activeProcess && !session.ended_at && !showDetails">
          <p v-if="processUsesForm && processIntent?.revision !== snapshot?.revision" role="status">
            {{ t("reopen_conflict") }}
          </p>
          <template v-if="!processCommand || !processUsesForm">
            <ha-list-base v-if="workingStage && stageFactsShown.length">
              <ha-list-item-button
                v-for="kind in stageFactsShown"
                :key="kind"
                :disabled.prop="blocked"
                @click="enterFact(kind)"
              >
                <ha-icon slot="start" :icon="factIcons[kind]" aria-hidden="true" />
                <span slot="headline">{{ t(kind) }}</span>
              </ha-list-item-button>
            </ha-list-base>
            <p v-if="workingStage && processUnavailable && !blocked" role="status">
              {{ t("work_waiting") }}
            </p>
            <div v-if="!workingStage" class="actions">
              <ha-button
                v-for="{ name } in activeProcess.commands"
                :key="name"
                class="brewery-button-wrap brewery-button-wrap-roomy"
                :disabled.prop="blocked"
                @click="offerProcess(name, $event.currentTarget as HTMLElement)"
                >{{ t(`process_${name}`) }}</ha-button
              >
            </div>
          </template>
          <template v-else>
            <template v-if="processCommand.startsWith('adopt_')">
              <p>{{ t("process_current_stage") }}</p>
              <div class="actions">
                <ha-button
                  v-for="stage in processIntent?.stages"
                  class="brewery-button-wrap brewery-button-wrap-roomy"
                  :key="stage"
                  :disabled.prop="blocked"
                  @click="submitProcess(stage)"
                  >{{ t(`process_${stage}`) }}</ha-button
                >
              </div>
            </template>
            <template v-else>
              <ha-selector
                v-if="hass && (processCommand.startsWith('switch_') || processCommand === 'charge')"
                name="forced-supply"
                :label.prop="t('process_supply')"
                :hass.prop="hass"
                :selector.prop="{
                  select: {
                    options: supplyOptions.map((value) => ({
                      value,
                      label: t(`process_${value}`) ?? value,
                    })),
                  },
                }"
                :value.prop="forcedSupply"
                :disabled.prop="blocked"
                :required.prop="true"
                @value-changed="
                  ($event.detail.value === 'unknown' ||
                    $event.detail.value === 'connected' ||
                    $event.detail.value === 'disconnected') &&
                  (forcedSupply = $event.detail.value)
                "
              />
              <DecimalInput
                v-if="processCommand === 'connect' || processCommand === 'confirm_spunding'"
                appearance="material"
                :label="
                  t(
                    processCommand === 'confirm_spunding'
                      ? 'spunding_setting'
                      : 'regulator_setting',
                  )
                "
                :unit="pressureUnit"
                :value="processInputs.pressure"
                restore-focus
                draft-focus-name="pressure"
                :deferred-error="transitionFieldError('pressure')"
                :error="showTransitionErrors ? transitionErrors.get('pressure') : undefined"
                :disabled="blocked"
                @input="processInputs.pressure = $event"
              />
              <template v-if="processCommand === 'charge'">
                <DecimalInput
                  v-for="field in ['before', 'after', 'temperature'] as const"
                  :key="field"
                  appearance="material"
                  :label="t(`process_${field}`)"
                  :unit="field === 'temperature' ? '°C' : pressureUnit"
                  :signed="field === 'temperature'"
                  :value="processInputs[field]"
                  :restore-focus="field === 'before'"
                  :draft-focus-name="field"
                  :deferred-error="transitionFieldError(field)"
                  :error="showTransitionErrors ? transitionErrors.get(field) : undefined"
                  :disabled="blocked"
                  @input="processInputs[field] = $event"
                />
              </template>
              <DecimalInput
                v-if="soda && processCommand === 'finish_early'"
                appearance="material"
                :label="t('water_gas_fraction')"
                :value="processInputs.fraction"
                restore-focus
                draft-focus-name="fraction"
                :deferred-error="transitionFieldError('fraction')"
                :error="showTransitionErrors ? transitionErrors.get('fraction') : undefined"
                :disabled="blocked"
                @input="processInputs.fraction = $event"
              />
              <DecimalInput
                v-if="processCommand === 'confirm_primer'"
                restore-focus
                appearance="material"
                :label="t('priming_added')"
                :unit="bottleLabels.massUnit"
                :value="processInputs.mass"
                draft-focus-name="mass"
                :deferred-error="transitionFieldError('mass')"
                :error="showTransitionErrors ? transitionErrors.get('mass') : undefined"
                :disabled="blocked"
                @input="processInputs.mass = $event"
              />
              <ha-button
                class="brewery-button-wrap brewery-button-wrap-roomy"
                appearance="filled"
                variant="brand"
                :disabled.prop="
                  processUnavailable || processIntent?.revision !== snapshot?.revision
                "
                @click="confirmProcess($event.currentTarget as HTMLElement)"
              >
                {{ t(`process_${processCommand}`) }}
              </ha-button>
            </template>
            <ha-button :disabled.prop="blocked" @click="cancelProcess">{{ t("cancel") }}</ha-button>
          </template>
        </section>
        <DecimalInput
          v-if="soda && workingStage === 'checking' && !showDetails"
          :key="stageEntry"
          appearance="material"
          :label="t('water_final_gas_fraction')"
          :value="finishFraction"
          draft-focus-name="fraction"
          :deferred-error="transitionFieldError('fraction')"
          :error="showTransitionErrors ? transitionErrors.get('fraction') : undefined"
          :disabled="blocked"
          @input="finishFraction = $event"
        />
        <BatchActionRow
          v-if="!workingStage || !processCommand || !processUsesForm"
          v-show="!showDetails"
        >
          <template #primary>
            <div v-if="workingStage" ref="transitions" class="actions transitions">
              <ha-button
                v-for="{ name } in regularCommands"
                :key="name"
                class="brewery-button-wrap brewery-button-wrap-roomy"
                v-bind="{ 'data-transition': name }"
                :appearance.attr="
                  name.startsWith('continue_') || name === 'repeat_charge' ? 'outlined' : 'filled'
                "
                :variant.attr="
                  name.startsWith('continue_') || name === 'repeat_charge' ? undefined : 'brand'
                "
                :disabled.prop="processUnavailable"
                @click="offerProcess(name, $event.currentTarget as HTMLElement)"
                >{{ t(`process_${name}`) }}</ha-button
              >
            </div>
            <ha-button
              v-else-if="editorAvailable('finish')"
              class="brewery-button-wrap brewery-button-wrap-roomy"
              appearance="filled"
              variant="brand"
              @click="enter('finish')"
              :disabled.prop="blocked"
            >
              {{ t("finish") }}
            </ha-button>
          </template>
          <template #more>
            <MoreActions ref="sessionMenu" :disabled="blocked" @select="selectSessionAction">
              <ha-dropdown-item
                v-if="session.method !== 'priming'"
                value="charts"
                :disabled="blocked"
                >{{ t("open_charts") }}</ha-dropdown-item
              >
              <ha-dropdown-item value="journal" :disabled="blocked">{{
                t("open_journal")
              }}</ha-dropdown-item>
              <ha-dropdown-item
                v-if="session.method !== 'priming'"
                value="equipment_history"
                :disabled="blocked"
                >{{ t("equipment_group") }}</ha-dropdown-item
              >
              <ha-dropdown-item
                v-if="editorAvailable('forced_mass')"
                value="forced_mass"
                :disabled="blocked"
                >{{ t("forced_balance") }}</ha-dropdown-item
              >
              <ha-dropdown-item
                v-if="editorAvailable('forced_actual')"
                value="forced_actual"
                :disabled="blocked"
                >{{ t("forced_edit_actual") }}</ha-dropdown-item
              >
              <template v-if="workingStage">
                <ha-dropdown-item
                  v-if="session.method !== 'spunding'"
                  value="details"
                  :disabled="blocked"
                  >{{ t("work_details") }}</ha-dropdown-item
                >
                <ha-dropdown-item
                  v-if="editorAvailable('priming_mass')"
                  value="priming_mass"
                  :disabled="blocked"
                  >{{
                    t(
                      session.priming?.actual_mass_g === undefined
                        ? "priming_add_mass"
                        : "priming_correct_mass",
                    )
                  }}</ha-dropdown-item
                >
                <ha-dropdown-item
                  v-for="{ name } in extraCommands"
                  :key="name"
                  :value="name"
                  :disabled="processUnavailable"
                  >{{ t(`process_${name}`) }}</ha-dropdown-item
                >
              </template>
              <ha-dropdown-item v-if="editorAvailable('edit')" value="edit" :disabled="blocked">{{
                t("edit")
              }}</ha-dropdown-item>
              <ha-dropdown-item
                v-if="session.ended_at && editorAvailable('priming_mass')"
                value="priming_mass"
                :disabled="blocked"
                >{{
                  t(
                    session.priming?.actual_mass_g === undefined
                      ? "priming_add_mass"
                      : "priming_correct_mass",
                  )
                }}</ha-dropdown-item
              >
              <ha-dropdown-item
                v-if="editorAvailable('priming_note')"
                value="priming_note"
                :disabled="blocked"
                >{{ t("note") }}</ha-dropdown-item
              >
              <ha-dropdown-item
                v-for="kind in workingStage ? extraFacts : spundingActive ? spundingExtraFacts : []"
                :key="kind"
                :value="kind"
                :disabled="blocked"
                >{{ t(kind) }}</ha-dropdown-item
              >
              <template v-if="!session.process_execution || session.ended_at" #danger>
                <ha-dropdown-item value="delete" :disabled="blocked">{{
                  t("delete")
                }}</ha-dropdown-item>
              </template>
            </MoreActions>
          </template>
        </BatchActionRow>
      </template>
    </template>

    <ha-expansion-panel
      v-if="
        session?.forced_co2 &&
        session.started_at &&
        !form &&
        !fact &&
        !page &&
        (!workingStage || showDetails)
      "
      :header="t('priming_basis')"
    >
      <p>
        {{ fieldLabel("forced_liquid_initial_l") }} ·
        {{ formatNumber(session.forced_co2.inputs.liquid_initial_l, "l") }} {{ volumeUnit }}
      </p>
      <p>
        {{ fieldLabel("forced_liquid_target_l") }} ·
        {{ formatNumber(session.forced_co2.inputs.liquid_target_l, "l") }} {{ volumeUnit }}
      </p>
      <p>
        {{ fieldLabel("forced_target_vols") }} ·
        {{ formatNumber(session.forced_co2.inputs.target_vols, "vols") }} vols
      </p>
      <p v-if="session.forced_co2?.calculation.residual_vols !== undefined">
        {{ t("forced_residual_vols") }} ·
        {{ formatNumber(session.forced_co2.calculation.residual_vols, "vols") }}
      </p>
      <p v-if="session.forced_co2?.calculation.liquid_delta_g !== undefined">
        {{ t("forced_liquid") }} ·
        {{ forcedGrams(session.forced_co2.calculation.liquid_delta_g) }}
      </p>
      <p v-if="session.forced_co2?.calculation.gas_delta_g !== undefined">
        {{ t("forced_gas") }} · {{ forcedGrams(session.forced_co2.calculation.gas_delta_g) }}
      </p>
      <p v-if="session.forced_co2?.calculation.excess_g">
        {{ t("forced_excess") }} · {{ forcedGrams(session.forced_co2.calculation.excess_g) }}
      </p>
    </ha-expansion-panel>
    <div v-if="form === 'forced_mass'" class="fields forced-editor">
      <section :aria-label="t('forced_balance')">
        <p v-if="soda">{{ t("water_target_gas") }}</p>
        <p v-if="!forcedAccepted && !forcedPreviewState">
          {{
            t(
              forcedDraftChanged
                ? "forced_stale"
                : forcedResult
                  ? "forced_saved"
                  : "forced_no_result",
            )
          }}
        </p>
        <p v-if="!forcedAccepted && forcedResult && (forcedDraftChanged || forcedPreviewState)">
          {{ t("forced_saved") }}
        </p>
        <p v-if="forcedPreviewState === 'loading' && showForcedPreview" role="status">
          {{ t("forced_calculating") }}
        </p>
        <p v-else-if="forcedPreviewState && forcedPreviewState !== 'loading'" role="status">
          {{ t("forced_" + forcedPreviewState) }}
        </p>
        <template v-if="forcedResult">
          <p v-if="!matchesForcedBasis(forcedResult.inputs)">
            {{ t(soda ? "forced_water_basis_mismatch" : "forced_basis_mismatch") }}
          </p>
          <p v-if="forcedResult.calculation.required_g !== undefined">
            {{ t("forced_required") }} · {{ forcedGrams(forcedResult.calculation.required_g) }}
          </p>
          <p v-if="forcedResult.calculation.liquid_delta_g !== undefined">
            {{ t("forced_liquid") }} · {{ forcedGrams(forcedResult.calculation.liquid_delta_g) }}
          </p>
          <p v-if="forcedResult.calculation.gas_delta_g !== undefined">
            {{ t("forced_gas") }} · {{ forcedGrams(forcedResult.calculation.gas_delta_g) }}
          </p>
          <p v-if="forcedResult.calculation.excess_g">
            {{ t("forced_excess") }} · {{ forcedGrams(forcedResult.calculation.excess_g) }}
          </p>
          <p v-if="forcedResult.calculation.residual_vols !== undefined">
            {{ t("forced_residual_vols") }} ·
            {{ formatNumber(forcedResult.calculation.residual_vols, "vols") }}
          </p>
          <p v-if="forcedResult.calculation.reason">
            {{
              t(
                forcedResult.calculation.reason.startsWith("unqualified_")
                  ? forcedResult.calculation.reason
                  : "forced_" + forcedResult.calculation.reason,
              )
            }}
          </p>
          <p v-if="forcedResult.calculation.limited_estimate">{{ t("forced_limited") }}</p>
        </template>
        <p>{{ t("forced_safety") }}</p>
      </section>

      <template v-for="group in forcedGroups" :key="group.key">
        <component
          :is="group.key === 'forced_headspace' ? 'ha-expansion-panel' : 'section'"
          :header="group.key === 'forced_headspace' ? t(group.key) : undefined"
          :class="group.key === 'forced_headspace' ? 'forced-gas' : 'fields'"
          :ref="group.key === 'forced_headspace' ? bindForcedGasPanel : undefined"
        >
          <h3 v-if="group.key !== 'forced_headspace'">{{ t(group.key) }}</h3>
          <ha-checkbox
            v-if="group.key === 'forced_target'"
            :aria-label="t('forced_same_volume')"
            :checked.prop="sameVolume"
            :disabled.prop="blocked"
            @change="
              sameVolume = ($event.currentTarget as HTMLElement & { checked: boolean }).checked
            "
            >{{ t("forced_same_volume") }}</ha-checkbox
          >
          <ha-select
            v-if="group.key === 'forced_initial'"
            v-bind="{ 'data-field': 'forced-source' }"
            :label.prop="t('priming_source')"
            :options.prop="forcedSourceOptions"
            :value.prop="forcedResidual"
            :disabled.prop="blocked"
            @selected="chooseForcedSource($event.detail.value)"
          />
          <p v-if="!soda && group.key === 'forced_initial' && forcedResidual === 'equilibrium'">
            {{ t("forced_pure_co2") }}
          </p>
          <div class="forced-pairs">
            <DecimalInput
              v-for="field in group.fields"
              :key="field"
              appearance="material"
              stack-label
              :value="forcedDraft[field] ?? ''"
              :label="fieldLabel('forced_' + field)"
              :unit="forcedUnit(field)"
              :error="forcedInvalidFields.includes(field) ? t('forced_invalid_field') : undefined"
              signed
              :disabled="blocked"
              @input="forcedDraft[field] = $event"
            />
          </div>
        </component>
        <p v-if="group.key === 'forced_headspace'" class="forced-gas-summary" aria-live="polite">
          {{ forcedGasSummary }}
        </p>
      </template>
      <ha-expansion-panel :header="t('priming_basis')">
        <p>{{ t("forced_assumptions") }}</p>
        <template v-if="forcedResult">
          <p
            v-for="field in forcedFields.filter((item) => soda || item !== 'target_co2_fraction')"
            :key="field"
          >
            {{ fieldLabel("forced_" + field) }} ·
            {{
              forcedResult.inputs[field] === undefined
                ? t("unknown")
                : [forcedBasisNumber.format(forcedResult.inputs[field]), forcedUnit(field)]
                    .filter(Boolean)
                    .join(" ")
            }}
          </p>
          <p>{{ t(forcedSources[forcedResult.inputs.residual_source ?? "unknown"]) }}</p>
        </template>
      </ha-expansion-panel>
      <ha-select
        v-if="gasInventory.length"
        v-bind="{ 'data-field': 'cylinder' }"
        :label.prop="t('forced_cylinder')"
        :options.prop="cylinderOptions"
        :value.prop="cylinder || noSelection"
        :disabled.prop="blocked"
        @selected="
          cylinder = $event.detail.value === noSelection ? '' : String($event.detail.value ?? '')
        "
      />
      <p v-if="gasRemaining !== undefined" class="forced-cylinder-reading">
        {{ cylinderLabel(cylinder) }} · {{ forcedGrams(gasRemaining) }} ·
        {{ t("linked_gravity_freshness_unknown") }}
      </p>
      <p
        v-if="
          gasRemaining !== undefined &&
          forcedComparison !== undefined &&
          forcedComparison > gasRemaining
        "
        role="status"
      >
        {{ t("forced_cylinder_low") }}
      </p>
      <div class="actions">
        <ha-button
          :disabled.prop="blocked || forcedPreviewState === 'loading'"
          :loading.prop="showForcedPreview"
          @click="previewForced"
        >
          {{ t("forced_preview") }}
        </ha-button>
        <ha-button
          v-if="forcedAccepted"
          :disabled.prop="blocked"
          :loading.prop="showForcedSave"
          @click="saveForced"
        >
          {{ t("forced_accept") }}
        </ha-button>
        <ha-button :disabled.prop="blocked" @click="cancelEditor()">{{ t("cancel") }}</ha-button>
      </div>
    </div>

    <div v-if="form === 'forced_actual'" class="fields forced-actual-editor">
      <DecimalInput
        appearance="material"
        stack-label
        :value="forcedActual"
        :label="fieldLabel('forced_actual')"
        unit="g"
        :disabled="blocked"
        @input="forcedActual = $event"
      />
      <div class="actions">
        <ha-button
          :disabled.prop="blocked || !forcedActual.trim()"
          :loading.prop="showForcedSave"
          @click="saveForced"
        >
          {{ t("forced_save_actual") }}
        </ha-button>
        <ha-button :disabled.prop="blocked" @click="cancelEditor()">
          {{ t("cancel") }}
        </ha-button>
      </div>
    </div>

    <h4 v-if="registrationStep === 'new' && form === 'new'">
      {{ t(method === "spunding" ? "spunding_method" : method) }}
      <template v-if="method === 'forced'"> · {{ t(`process_${forcedMode}`) }}</template>
    </h4>
    <BreweryForm
      v-if="fields && form && dateDefinition && hass"
      :definition="dateDefinition"
      :hass="hass"
      :i18n="i18n"
      :pending="pending || uncertain"
      :confirm-disabled="
        invalidAssignmentDate ||
        invalidPrimingTime ||
        (newForm && !soda && methodControls !== 'ready')
      "
      :errors="invalidPrimingStart ? { started: 'brew.messages.invalid_local_time' } : undefined"
      wrap-actions
      :confirm-label="
        t(
          form === 'new'
            ? 'start'
            : form === 'historical'
              ? 'historical'
              : form === 'finish'
                ? 'finish'
                : 'save',
        )
      "
      :cancel-label="t('cancel')"
      @change="
        (name, values) => {
          if (fields && name === 'started')
            fields.started = typeof values.started === 'string' ? values.started : '';
        }
      "
      @confirm="submit"
      @cancel="cancelEditor()"
    >
      <template #before-fields>
        <div class="fields">
          <DecimalInput
            v-if="soda && (newForm || form === 'edit')"
            appearance="material"
            :label="t('forced_initial_co2_fraction')"
            :value="fields.initialGasFraction"
            :disabled="blocked"
            @input="fields.initialGasFraction = $event"
          />
          <DecimalInput
            v-if="soda && (newForm || form === 'edit')"
            appearance="material"
            :label="t('water_gas_fraction')"
            :value="fields.targetGasFraction"
            :disabled="blocked"
            @input="fields.targetGasFraction = $event"
          />
          <template v-if="newForm && !soda && !registrationStep">
            <p v-if="methodControls === 'error'" role="alert">
              {{ i18n.t("ui.states.component_unavailable") }}
            </p>
            <SectionPending v-else-if="methodControls === 'loading'" />
            <template v-for="control in primingControls.slice(0, 1)" :key="control.name">
              <ha-selector
                :name="control.name"
                :hass.prop="hass"
                :label.prop="control.label"
                :selector.prop="control.config"
                :value.prop="control.value"
                :required.prop="true"
                :disabled.prop="blocked || methodControls !== 'ready'"
                @value-changed="
                  typeof $event.detail.value === 'string' && control.change($event.detail.value)
                "
              />
            </template>
          </template>
          <ha-selector
            v-if="
              form === 'new' &&
              method === 'forced' &&
              snapshot?.forced_processes &&
              !registrationStep
            "
            :label.prop="t('process_mode')"
            name="forced-mode"
            :required.prop="true"
            :hass.prop="hass"
            :selector.prop="{
              select: {
                options: startModeOptions.map((value) => ({
                  value,
                  label: t(`process_${value}`) ?? value,
                })),
              },
            }"
            :value.prop="forcedMode"
            :disabled.prop="blocked"
            @value-changed="
              ($event.detail.value === 'continuous' || $event.detail.value === 'periodic') &&
              (forcedMode = $event.detail.value)
            "
          />
          <template
            v-if="
              form !== 'finish' &&
              form !== 'equipment' &&
              form !== 'priming_mass' &&
              form !== 'priming_note'
            "
          >
            <ha-input
              appearance="material"
              type="text"
              :label.prop="t('destination')"
              :invalid.prop="false"
              :required.prop="false"
              :value.prop="fields.destination"
              :disabled.prop="blocked"
              @input="fields.destination = ($event.currentTarget as HTMLInputElement).value"
            />
            <div class="paired-fields">
              <DecimalInput
                appearance="material"
                :value="fields.volume"
                :label="fieldLabel('volume')"
                :unit="volumeUnit"
                :disabled="blocked"
                @input="
                  fields.volume = $event;
                  explicitVolume = true;
                "
              />
              <DecimalInput
                appearance="material"
                :value="fields.target"
                :label="fieldLabel('target')"
                unit="vols"
                :disabled="blocked"
                @input="fields.target = $event"
              />
            </div>
            <p
              v-if="newForm && method === 'priming' && snapshot?.transferred_volume_l !== undefined"
            >
              {{
                i18n.translateDynamic("carbonation.priming_transfer_hint", {
                  volume: formatNumber(snapshot.transferred_volume_l, "l"),
                })
              }}
            </p>
            <p v-else-if="volumeFromTransfer">{{ t("volume_source") }}</p>
            <DecimalInput
              appearance="material"
              v-if="newForm && method !== 'priming'"
              :value="fields.temperature"
              :label="fieldLabel('temperature')"
              unit="°C"
              signed
              :disabled="blocked"
              @input="fields.temperature = $event"
            />
          </template>
          <template v-if="newForm">
            <template v-for="control in primingControls.slice(1)" :key="control.name">
              <ha-selector
                :name="control.name"
                :hass.prop="hass"
                :label.prop="control.label"
                :selector.prop="control.config"
                :value.prop="control.value"
                :required.prop="true"
                :disabled.prop="blocked || methodControls !== 'ready'"
                @value-changed="
                  typeof $event.detail.value === 'string' && control.change($event.detail.value)
                "
              />
            </template>
          </template>
          <p v-if="newRecommendation && method === 'spunding'">
            {{ t("spunding_equilibrium") }}
          </p>
          <p
            v-if="newRecommendation && pressureCalculation?.recommended_pressure_bar !== undefined"
          >
            {{ t("recommendation") }} ·
            {{ formatNumber(pressureCalculation.recommended_pressure_bar, "bar") }}
            {{ pressureUnit }}
          </p>
          <p v-else-if="newRecommendation && recommendationHint">
            {{ recommendationHint }}
          </p>
          <p
            v-if="
              newRecommendation &&
              pressureCalculation?.recommended_pressure_bar !== undefined &&
              draftValve?.maximum_bar !== undefined &&
              pressureCalculation.recommended_pressure_bar > draftValve.maximum_bar
            "
            role="status"
          >
            {{ t("pressure_limit") }}
          </p>
          <template v-if="newForm && method === 'priming'">
            <template v-if="primingDraft.source !== 'unknown'">
              <p>{{ t("priming_own_portion") }}</p>
              <label
                >{{ t("priming_source_at") }}
                <!-- ha-native-allow input[type=datetime-local] | T15 native local date and time for priming -->
                <input
                  v-model="primingDraft.at"
                  type="datetime-local"
                  step="1"
                  :aria-invalid="primingTimeError || undefined"
                  :aria-describedby="primingTimeError ? primingTimeErrorId : undefined"
                />
              </label>
            </template>
            <p v-if="primingTimeError" :id="primingTimeErrorId" role="alert">
              {{
                primingSourceTimeIssue?.kind === "wall"
                  ? i18n.t("brew.messages.invalid_local_time")
                  : primingSourceTimeIssue?.kind === "late"
                    ? i18n.translateDynamic("carbonation.priming_latest_source_time", {
                        limit: primingSourceTimeIssue.limit,
                      })
                    : t("priming_invalid_source_time")
              }}
            </p>
            <DecimalInput
              appearance="material"
              v-if="manualResidual"
              :value="primingDraft.residual"
              :label="t('priming_residual')"
              unit="vols"
              :disabled="blocked"
              @input="primingDraft.residual = $event"
            />
            <template v-if="equilibriumResidual">
              <DecimalInput
                appearance="material"
                :value="primingDraft.temperature"
                :label="
                  t(
                    primingDraft.source === 'atmospheric'
                      ? 'priming_effective_temperature'
                      : 'priming_measured_temperature',
                  )
                "
                unit="°C"
                signed
                :disabled="blocked"
                @input="primingDraft.temperature = $event"
              />
              <p v-if="primingDraft.source === 'atmospheric'">{{ t("priming_cold_crash") }}</p>
            </template>
            <DecimalInput
              appearance="material"
              v-if="primingDraft.source === 'closed'"
              :value="primingDraft.pressure"
              :label="t('priming_measured_pressure')"
              :unit="pressureUnit"
              :disabled="blocked"
              @input="primingDraft.pressure = $event"
            />
            <p>
              {{ t("priming_residual") }} · {{ t(primingDraft.source) }} ·
              {{
                primingPreview?.residual_vols === undefined
                  ? t("unknown")
                  : formatNumber(primingPreview.residual_vols, "vols") + " vols"
              }}
            </p>
            <p role="status">
              {{ t("priming_dose") }} · {{ primingMass(primingPreview) }}
              <template v-if="previewRequest?.volume_l !== undefined">
                · {{ formatNumber(previewRequest.volume_l, "l") }} {{ volumeUnit }}</template
              >
            </p>
            <BottleDose
              v-if="
                primingDraft.fermentation !== 'unfinished' &&
                primingPreview?.mass_g !== undefined &&
                previewRequest?.volume_l !== undefined &&
                previewRequest.volume_l > 0
              "
              v-model="bottleVolume"
              v-bind="bottleLabels"
              :mass="primingPreview.mass_g"
              :portion="previewRequest.volume_l"
            />
            <p v-if="primingPreviewFailed" role="status">{{ t("calculation_failed") }}</p>
            <p
              v-if="
                primingPreview?.reason === 'target_exceeded' &&
                primingPreview.mass_g === 0 &&
                primingDraft.fermentation !== 'unfinished'
              "
            >
              {{
                t(
                  primingDraft.fermentation === "finished"
                    ? "priming_no_primer"
                    : "priming_no_primer_conditional",
                )
              }}
            </p>
            <p v-if="primingPreview?.reason && primingPreview.reason !== 'invalid_source_time'">
              {{ t("priming_" + primingPreview.reason) }}
            </p>
            <p v-if="primingPreview?.limited_estimate">{{ t("priming_limited") }}</p>
            <p>{{ t("priming_assumptions") }}</p>
            <p v-if="primingDraft.fermentation === 'unknown'">
              {{ t("priming_fermentation_unknown") }}
            </p>
          </template>
          <template v-if="form === 'priming_mass'">
            <p>{{ t("priming_dose") }} · {{ primingMass(session?.priming?.calculation) }}</p>
            <DecimalInput
              appearance="material"
              :value="primingDraft.actualMass"
              :label="t('priming_added')"
              unit="g"
              :disabled="blocked"
              @input="primingDraft.actualMass = $event"
            />
          </template>
          <template v-if="form === 'edit'">
            <p v-if="invalidAssignmentDate" role="alert">{{ t("invalid_assignment_time") }}</p>
            <fieldset
              v-for="(assignment, index) in [...editedSpunding, ...editedTemperature]"
              :key="index"
              :disabled="blocked"
            >
              <legend>
                {{ sourceLabel(assignment.source_id) }}
              </legend>
              <label
                v-for="field in (assignment.ended_at
                  ? ['started_at', 'ended_at']
                  : ['started_at']) as AssignmentDate[]"
                :key="field"
              >
                {{ t(field) }}
                <!-- ha-native-allow input[type=datetime-local] | T15 native local date and time for valve assignment history -->
                <input
                  :value="
                    assignmentDates.get(assignment)?.[field]?.text ?? localDate(assignment[field])
                  "
                  :aria-invalid="assignmentDates.get(assignment)?.[field]?.invalid || undefined"
                  type="datetime-local"
                  step="1"
                  required
                  @input="editAssignmentTime(assignment, field, $event)"
                />
              </label>
            </fieldset>
          </template>
          <component
            :is="form === 'equipment' ? 'div' : 'ha-expansion-panel'"
            ref="equipmentPanel"
            v-if="method !== 'priming' && ['new', 'historical', 'equipment'].includes(form)"
            v-bind="
              form === 'equipment'
                ? {}
                : {
                    header: t('equipment_group'),
                    secondary: [fields.valve, fields.sensor]
                      .filter(Boolean)
                      .map(sourceLabel)
                      .join(' · '),
                  }
            "
          >
            <div class="fields">
              <ha-select
                ref="valveControl"
                v-bind="{ 'data-field': 'valve' }"
                :label.prop="t('spunding')"
                :options.prop="valveOptions"
                :value.prop="fields.valve || noSelection"
                :disabled.prop="blocked"
                @selected="chooseValve($event.detail.value)"
              />
              <ha-selector
                v-if="hass"
                name="beer-temperature-sensor"
                :disabled.prop="blocked"
                :required.prop="false"
                :hass.prop="hass"
                :selector.prop="thermostat"
                :value.prop="fields.sensor || undefined"
                :label.prop="t('temperature_sensor')"
                @value-changed="chooseTemperature($event.detail.value)"
              />
              <p
                v-if="
                  newTemperatureSample?.cached ||
                  (fields.sensor === currentSensor?.source_id && temperatureSample?.cached)
                "
              >
                {{ t("linked_gravity_freshness_unknown") }}
              </p>
              <p v-if="missingStatistics" role="status">{{ t("no_statistics") }}</p>
            </div>
          </component>
          <div
            v-if="method !== 'priming' && (form === 'historical' || form === 'finish')"
            class="paired-fields"
          >
            <DecimalInput
              appearance="material"
              :value="fields.finalPressure"
              :label="fieldLabel('final_pressure')"
              :unit="pressureUnit"
              :disabled="blocked"
              @input="fields.finalPressure = $event"
            />
            <DecimalInput
              appearance="material"
              :value="fields.finalTemperature"
              :label="fieldLabel('final_temperature')"
              unit="°C"
              signed
              :disabled="blocked"
              @input="fields.finalTemperature = $event"
            />
          </div>
        </div>
      </template>
      <template #before-actions>
        <div class="fields">
          <div
            v-if="method !== 'priming' && form === 'edit' && session?.ended_at"
            class="paired-fields"
          >
            <DecimalInput
              appearance="material"
              :value="fields.finalPressure"
              :label="fieldLabel('final_pressure')"
              :unit="pressureUnit"
              :disabled="blocked"
              @input="fields.finalPressure = $event"
            />
            <DecimalInput
              appearance="material"
              :value="fields.finalTemperature"
              :label="fieldLabel('final_temperature')"
              unit="°C"
              signed
              :disabled="blocked"
              @input="fields.finalTemperature = $event"
            />
          </div>
          <template
            v-if="
              form === 'priming_note' ||
              form === 'historical' ||
              form === 'finish' ||
              (form === 'edit' && session?.ended_at)
            "
          >
            <DecimalInput
              v-if="soda && form !== 'priming_note'"
              appearance="material"
              :label="t('water_final_gas_fraction')"
              :value="fields.finalGasFraction"
              :disabled="blocked"
              @input="fields.finalGasFraction = $event"
            />
            <ha-textarea
              :label.prop="t('note')"
              :value.prop="fields.note"
              :disabled.prop="blocked"
              @input="fields.note = ($event.currentTarget as HTMLTextAreaElement).value"
            />
          </template>
        </div>
      </template>
    </BreweryForm>

    <template v-if="session?.started_at && session.method !== 'priming' && !form">
      <form v-if="fact" class="fields" :aria-label="identity(session)" @submit.prevent="submitFact">
        <h5>{{ t(fact.kind) }}</h5>
        <p v-if="factValve">{{ t("spunding") }} · {{ sourceLabel(factValve.source_id) }}</p>
        <ha-checkbox
          v-if="
            live &&
            currentValve &&
            !session.facts?.some((item) => item.id === fact?.id) &&
            (fact.kind === 'pressure_reading' || fact.kind === 'spunding_setting')
          "
          :checked.prop="fact.useNative"
          :disabled.prop="blocked"
          :aria-label="t('live_pressure')"
          @change="toggleNative"
          >{{ t("live_pressure") }}</ha-checkbox
        >
        <ha-checkbox
          v-if="live && !fact.useNative && !session.facts?.some((item) => item.id === fact?.id)"
          :checked.prop="fact.current"
          :disabled.prop="blocked"
          :aria-label="t('current_measurement')"
          @change="
            fact.current = ($event.currentTarget as HTMLElement & { checked: boolean }).checked
          "
          >{{ t("current_measurement") }}</ha-checkbox
        >
        <DecimalInput
          appearance="material"
          v-if="['pressure_reading', 'regulator_setting', 'spunding_setting'].includes(fact.kind)"
          :value="fact.pressure"
          :label="fieldLabel('pressure')"
          :unit="pressureUnit"
          required
          :disabled="blocked"
          @input="fact.pressure = $event"
        />
        <DecimalInput
          appearance="material"
          v-if="fact.kind === 'gravity_reading'"
          :value="fact.gravity"
          :label="t('gravity_manual')"
          :disabled="blocked"
          required
          @input="fact.gravity = $event"
        />
        <div class="paired-fields" v-if="fact.kind === 'co2_added'">
          <DecimalInput
            appearance="material"
            :value="fact.before"
            :label="fieldLabel('pressure_before')"
            :unit="pressureUnit"
            :disabled="blocked"
            @input="fact.before = $event"
          />
          <DecimalInput
            appearance="material"
            :value="fact.after"
            :label="fieldLabel('pressure_after')"
            :unit="pressureUnit"
            :disabled="blocked"
            @input="fact.after = $event"
          />
        </div>
        <DecimalInput
          appearance="material"
          v-if="['pressure_reading', 'temperature_reading', 'co2_added'].includes(fact.kind)"
          :value="suggestedTemperature ? text(suggestedTemperature.value) : fact.temperature"
          :label="fieldLabel('temperature')"
          unit="°C"
          signed
          :disabled="blocked"
          :required="fact.kind === 'temperature_reading'"
          @input="editFactTemperature"
        />
        <p v-if="suggestedTemperature">
          {{ sourceLabel(suggestedTemperature.entityId) }} ·
          {{ haUpdated(suggestedTemperature.at) }}
          <template v-if="suggestedTemperature.cached">
            · {{ t("linked_gravity_freshness_unknown") }}
          </template>
          <ha-button @click="editFactTemperature('')" :disabled.prop="blocked">
            {{ t("manual_temperature") }}
          </ha-button>
        </p>
        <p v-else-if="editedTemperatureOrigin">
          {{ editedTemperatureOrigin.label }}
          <template v-if="editedTemperatureOrigin.at">
            · {{ haUpdated(editedTemperatureOrigin.at) }}</template
          >
        </p>
        <p v-else-if="fact.current && fact.suggestTemperature && currentSensor">
          {{ sourceLabel(currentSensor.source_id) }} ·
          {{
            sensorStatus() === t("sensor_waiting")
              ? t("sensor_waiting")
              : t("sensor_temperature_unavailable")
          }}
        </p>
        <label v-if="!fact.current && !fact.useNative"
          >{{
            t("fact_at")
          }}<!-- ha-native-allow input[type=datetime-local] | T15 native local date and time for the measurement fact --><input
            v-model="fact.at"
            type="datetime-local"
            step="1"
            required
        /></label>
        <div class="actions">
          <ha-button variant="brand" :disabled.prop="blocked" @click="submitHaForm($event)">{{
            t(
              fact.kind === "co2_added" && !latest.some((item) => item.id === fact?.id)
                ? "co2_added"
                : "save",
            )
          }}</ha-button>
          <ha-button appearance="plain" @click="cancelEditor()" :disabled.prop="blocked">{{
            t("cancel")
          }}</ha-button>
        </div>
      </form>
    </template>
    <section
      v-if="
        session &&
        page &&
        !form &&
        !fact &&
        !routeRead &&
        (page === 'journal' || session.method !== 'priming')
      "
    >
      <ha-button v-if="!navigation" appearance="plain" @click="localPage = undefined">{{
        i18n.t("brew.actions.back")
      }}</ha-button>
      <h4 ref="pageHeading" tabindex="-1">{{ t(pageTitle[page]) }}</h4>
      <p class="session-status">{{ identity(session) }}</p>
      <CarbonationTraces
        v-if="snapshot && page === 'charts'"
        :visible="visible"
        :session="session"
        :suppress-recommendation="Boolean(soda)"
        :source-label="sourceLabel"
        :fermentation-id="selectedFermentation?.fermentation_batch_id"
        :fermentations="fermentationData.batches"
        :recheck-fermentation="recheckFermentation"
        :recorder="fermentationRecorder"
        :regulator="snapshot?.regulator_intervals?.[session.id] ?? noRegulatorIntervals"
      />
      <section v-if="page === 'journal'" ref="journalPanel">
        <p v-if="!journalRows.length">{{ t("journal_empty") }}</p>
        <p v-if="journalDate">{{ journalDate }}</p>
        <ul class="journal">
          <template v-for="row in journalRows" :key="row.key">
            <li v-if="row.entry && !row.fact" class="journal-entry">
              <ha-icon
                :icon="carbonationStageAppearance.get(row.entry.stage)?.icon ?? 'mdi:arrow-right'"
                aria-hidden="true"
              />
              <div class="journal-content">
                <strong
                  :style="{
                    /* ha-lint-disable-next-line ha-colors -- The journal uses the stage palette. */
                    color: carbonationStageAppearance.get(row.entry.stage)?.colors[dark ? 1 : 0],
                  }"
                >
                  {{ t(`process_${row.entry.stage}`) }}
                </strong>
                <time :datetime="row.entry.at">{{ journalTime(row.entry.at) }}</time>
              </div>
            </li>
            <li
              v-else-if="row.fact"
              v-for="item in [row.fact]"
              class="journal-entry"
              :id="'carbonation-fact-' + item.id"
            >
              <ha-icon :icon="factIcons[item.kind]" aria-hidden="true" />
              <div class="journal-content">
                <strong
                  v-if="row.entry"
                  :style="{
                    /* ha-lint-disable-next-line ha-colors -- The journal uses the stage palette. */
                    color: carbonationStageAppearance.get(row.entry.stage)?.colors[dark ? 1 : 0],
                  }"
                >
                  {{ t(`process_${row.entry.stage}`) }} ·
                </strong>
                <strong>{{ factTitle(item) }}</strong>
                <time :datetime="item.at">{{ journalTime(item.at) }}</time>
                <template v-if="item.sg_20_20 !== undefined">
                  · {{ formatNumber(item.sg_20_20, "sg") }} SG
                </template>
                <template v-if="item.pressure_bar !== undefined">
                  · {{ formatNumber(item.pressure_bar, "bar") }} {{ pressureUnit }}</template
                >
                <template v-if="item.temperature_c !== undefined">
                  · {{ formatNumber(item.temperature_c, "C") }} °C</template
                >
                <template
                  v-if="
                    item.pressure_before_bar !== undefined && item.pressure_after_bar !== undefined
                  "
                >
                  · {{ formatNumber(item.pressure_before_bar, "bar") }} →
                  {{ formatNumber(item.pressure_after_bar, "bar") }} {{ pressureUnit }}
                </template>
                <template v-else-if="item.pressure_before_bar !== undefined">
                  · {{ t("before") }} {{ formatNumber(item.pressure_before_bar, "bar") }}
                  {{ pressureUnit }}
                </template>
                <template v-else-if="item.pressure_after_bar !== undefined">
                  · {{ t("after") }} {{ formatNumber(item.pressure_after_bar, "bar") }}
                  {{ pressureUnit }}
                </template>
                <template
                  v-if="item.temperature_c !== undefined && !item.temperature_assignment_id"
                >
                  · {{ t("manual_temperature_source") }}
                </template>
                <template v-for="(assignment, index) in factAssignments(item)" :key="index">
                  · {{ sourceLabel(assignment.source_id) }}
                </template>
                <template v-if="item.temperature_assignment_id && !item.temperature_at">
                  · {{ t("ha_update_unknown") }}
                </template>
                <template
                  v-else-if="
                    item.temperature_at && Date.parse(item.temperature_at) !== Date.parse(item.at)
                  "
                >
                  · {{ haUpdated(item.temperature_at, true) }}
                </template>
              </div>
              <MoreActions
                v-if="session.started_at"
                :label="factMenuLabel(item)"
                :disabled="blocked"
                @select="(action, trigger) => journalAction(action, trigger, item)"
              >
                <ha-dropdown-item value="edit" :disabled="blocked">
                  {{
                    t(
                      ["pressure_reading", "temperature_reading", "gravity_reading"].includes(
                        item.kind,
                      )
                        ? "edit_reading"
                        : "edit_entry",
                    )
                  }}
                </ha-dropdown-item>
                <template #danger>
                  <ha-dropdown-item value="delete" variant="danger" :disabled="blocked">
                    {{ t("delete_fact") }}
                  </ha-dropdown-item>
                </template>
              </MoreActions>
            </li>
          </template>
        </ul>
      </section>
      <section v-if="page === 'equipment_history'">
        <p v-if="live && currentValve">
          {{ t("spunding") }} · {{ sourceLabel(currentValve.source_id) }}
          <template v-if="!valveDevice"> · {{ t("sensor_unavailable") }}</template>
        </p>
        <p v-if="live && currentSensor">
          {{ t("temperature_sensor") }} · {{ sourceLabel(currentSensor.source_id) }}
          <template v-if="!temperatureSample"> · {{ sensorStatus() }}</template>
        </p>

        <p v-if="spunding && session.fermentation_anchor_id">
          {{ t("fermentation_source") }} ·
          {{
            selectedFermentation ? linkLabel(selectedFermentation) : session.fermentation_anchor_id
          }}
        </p>
        <ha-button
          v-if="editorAvailable('equipment')"
          class="brewery-button-wrap brewery-button-wrap-roomy"
          @click="enter('equipment')"
          :disabled.prop="blocked"
        >
          {{ t("equipment") }}
        </ha-button>
        <h5>{{ t("equipment_history") }}</h5>
        <p v-if="!equipmentHistory.length">{{ t("unknown") }}</p>
        <ul class="journal">
          <li
            v-for="item in equipmentHistory"
            :key="`${item.type}:${item.id}`"
            class="equipment-interval"
          >
            <strong>{{ t(item.type) }} · {{ sourceLabel(item.source_id) }}</strong>
            <span>
              <time :datetime="item.started_at">{{ formatTime(item.started_at) }}</time>
              <template v-if="item.ended_at ?? session.ended_at">
                –
                <time :datetime="item.ended_at ?? session.ended_at">{{
                  formatTime((item.ended_at ?? session.ended_at)!)
                }}</time>
              </template>
              <template v-else> · {{ t("status_active") }}</template>
            </span>
          </li>
        </ul>
      </section>
    </section>
  </fieldset>
</template>

<style scoped>
.working-stage {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  column-gap: var(--ha-space-3, 12px);
  font-variant-numeric: tabular-nums;
}
.working-stage h5 {
  font-size: inherit;
}
.working-stage ha-icon {
  vertical-align: middle;
}
.working-metrics {
  margin-block: 0;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 8em), 1fr));
}
.working-metrics :deep(.metric-card) {
  border: 0;
  padding-inline: 0;
}
.transitions {
  margin: 0;
}

.equipment-summary,
.equipment-interval {
  display: grid;
  gap: var(--ha-space-2, 8px);
}
.journal {
  list-style: none;
  padding: 0;
  margin-block: 0;
}
.journal > li {
  padding-block: var(--ha-space-2, 8px);
}
.journal-entry {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  column-gap: var(--ha-space-2, 8px);
  align-items: start;
}
.journal-entry :deep(.more-actions) {
  grid-column: 3;
}
.journal-content {
  min-inline-size: 0;
}
.journal-content strong,
.journal-content time {
  display: block;
}

.carbonation {
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
}
.carbonation p,
.carbonation h3,
.carbonation h4,
.carbonation h5 {
  margin: 0;
}
.forced-editor {
  overflow-wrap: anywhere;
}
.forced-editor h3 {
  margin: 0;
  font-size: inherit;
}
.forced-gas {
  min-inline-size: 0;
}
.forced-pairs {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12em), 1fr));
  gap: var(--ha-space-2, 8px);
}
.forced-pairs > * {
  min-inline-size: 0;
}
.fields,
.fields label {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ha-space-1, 4px);
  min-width: 0;
}
.fields :is(ha-selector, ha-select, ha-input, ha-textarea, input) {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
}
.fields fieldset {
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
}
.fields input[type="datetime-local"] {
  font: inherit;
  color: var(--primary-text-color);
  background: var(--card-background-color);
}
.actions {
  display: flex;
  gap: var(--ha-space-2, 8px);
  flex-wrap: wrap;
}
.actions > ha-button {
  min-width: 0;
  max-width: 100%;
}
.actions > ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
}
.actions > ha-button::part(label) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.paired-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12em), 1fr));
  gap: var(--ha-space-2, 8px);
}
.carbonation .session-metrics {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12em), 1fr));
  margin: 0;
}
.session-status ha-icon {
  vertical-align: middle;
}
.session-list-summary > span {
  display: block;
}
ha-list-item-button::part(headline),
ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
