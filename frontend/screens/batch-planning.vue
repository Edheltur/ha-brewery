<script setup lang="ts">
import { useStore } from "@nanostores/vue";
import type { BatchCreation, RecipeCreation } from "../card-navigation";
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import saltCatalog from "../../custom_components/brewery/data/salts.json";
import { formatDateTime } from "../date-time-format";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import {
  breweryWsError,
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import { planningTimestamp } from "./planning-date";
import type { CardDeletion } from "../card-navigation";
import { deleteIcon, useDeletion } from "./use-deletion";
import RecipeIngredients from "../recipe-ingredients.vue";
import RecipeShopping from "./recipe-shopping.vue";
import RecipeExportActions from "./recipe-export-actions.vue";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_water_plan"]["request"]["calculation"];
type Scaling = Commands["brewery/batches/preview_scaling"]["result"];
type WaterField = "mash_water_volume" | "sparge_water_volume";
type Preview = Commands["brewery/batches/preview_water_plan"]["result"];

const props = defineProps<{
  recipeId: string;
  batchId?: string;
  reportOnOpen?: boolean;
  canBack: boolean;
  deletion: CardDeletion;
  creation: BatchCreation;
  recipeCreation?: RecipeCreation;
}>();
const emit = defineEmits<{
  openBrew: [batchId: string, recipeName?: string];
  openCompletedReport: [batchId: string, recipeName: string | undefined, replace: boolean];
  back: [];
  catalog: [uncertain?: boolean];
}>();
const { hass, i18n } = useRecipeScreenUi();
const id = props.batchId;
const batch = shallowRef<Batch>();
const createForm = shallowRef<FormDefinition>();
const attempt = useStore(props.creation.state);
const uncertainCreate = computed(() =>
  attempt.value?.phase === "uncertain" ? attempt.value.request : undefined,
);
const entry = ref<"date" | "volumes" | "direct" | "inverse" | "start">();
const quote = shallowRef<{ calculation: Calculation; preview: Preview }>();
const running = ref(false);
const shopping = ref(false);
const exportPending = ref(false);
const busy = computed(
  () =>
    running.value || shopping.value || exportPending.value || attempt.value?.phase === "pending",
);
const pending = computed(() => busy.value || deletePending.value);
defineExpose({ pending });
const reloadRequired = ref(false);
const failure = shallowRef<CatalogFailure>();
const reason = ref<"invalid_date" | "conflict" | "outdated">();
let disposed = false;
onScopeDispose(() => (disposed = true));
const canDelete = computed(() => Boolean(id && !reloadRequired.value && batch.value?.edit_form));
const {
  ask,
  components: dialog,
  confirming,
  failure: deleteFailure,
  pending: deletePending,
  uncertain,
  leave: leaveAfterMissing,
} = useDeletion({
  operation: props.deletion,
  kind: "batch",
  available: () => canDelete.value,
  busy: () => busy.value,
  refresh: async (client) => {
    try {
      await read(client);
    } catch (error) {
      failure.value = await breweryWsError(client, error);
      throw error;
    }
  },
  leave: (uncertain) => emit("catalog", uncertain),
});

function askDelete(event: MouseEvent) {
  const current = batch.value;
  const client = hass.value;
  const plannedAt = current?.batch.brew.planned_at;
  if (!current || !client || current.recipe_name === undefined || !plannedAt) return;
  const text = i18n.value.t("ui.deletion.batch_prompt", {
    name: current.recipe_name,
    date: formatDateTime(plannedAt, client) ?? plannedAt,
  });
  ask(event, text, (client) =>
    callBreweryWS(client, {
      type: "brewery/batches/delete",
      ...revision(current),
    }),
  );
}

const status = computed(() => batch.value?.water_plan_status);
const canStart = computed(
  () =>
    !batch.value?.scaling_outdated && (status.value === "manual" || status.value === "accepted"),
);
const canCalculate = computed(() => status.value && status.value !== "volumes_required");
const volumes = [
  "mash_water_volume",
  "sparge_water_volume",
  "sparge_water_reserve_volume",
] as const;
const masses = computed(() => {
  const accepted = batch.value?.batch.water_plan?.salt_additions;
  if (quote.value) {
    return {
      mash: Object.entries(quote.value.preview.mash?.masses_g ?? {}).map(([name, value]) => ({
        name,
        value,
        unit: "g",
      })),
      sparge: Object.entries(quote.value.preview.sparge?.masses_g ?? {}).map(([name, value]) => ({
        name,
        value,
        unit: "g",
      })),
    };
  }
  if (status.value !== "accepted" || !accepted) return undefined;
  const entries = Object.entries(accepted);
  return {
    mash: entries.flatMap(([name, salt]) => (salt.mash ? [{ name, ...salt.mash }] : [])),
    sparge: entries.flatMap(([name, salt]) => (salt.sparge ? [{ name, ...salt.sparge }] : [])),
  };
});
const formatter = computed(() =>
  createQuantityFormatter(i18n.value, hass.value!.language, hass.value?.locale?.number_format),
);

function ionRows(vessel: NonNullable<Preview["mash"]>) {
  return Object.entries(vessel.concentrations_mg_l).map(([ion, concentration]) => ({
    ion,
    concentration,
    deviation: vessel.deviations_mg_l[ion],
  }));
}

const form = computed<FormDefinition | undefined>(() => {
  if (!id) return createForm.value;
  if (entry.value === "start") return batch.value?.start_form;
  const edit = batch.value?.edit_form;
  if (!edit || !entry.value) return undefined;
  if (entry.value === "date" || entry.value === "volumes") {
    return {
      data: edit.data,
      schema: edit.schema.filter(
        (field) => (field.name === "planned_at") === (entry.value === "date"),
      ),
    };
  }
  if (entry.value === "direct") {
    return {
      data: {},
      schema: saltCatalog.salts
        .filter(({ ions }) => ions !== null)
        .map(({ name }) => ({
          name,
          label_key: `salts.${name}.title`,
          selector: { number: { min: 0, mode: "box", step: "any", unit_of_measurement: "g/l" } },
        })),
    };
  }
  return {
    data: {},
    schema: [
      {
        name: "preferred_forms",
        label_key: "ui.planning.available_salts",
        required: true,
        selector: {
          select: {
            multiple: true,
            options: saltCatalog.salts
              .filter(({ ions }) => ions !== null)
              .map(({ name }) => ({ value: name, label_key: `salts.${name}.title` })),
          },
        },
      },
    ],
  };
});

const formView = shallowRef<InstanceType<typeof BreweryForm>>();
const scaling = shallowRef<Scaling>();
const scaleError = shallowRef<CatalogFailure>();
const scaleWaiting = ref(false);
const scaleRequired = ref(false);
const planningVolumes = computed(() => !id || entry.value === "volumes");
const scaledDraft = shallowRef<FormValues>({});
let scaleRequest = 0;
let anchor: WaterField = "mash_water_volume";

const originalVolumes = computed(() => {
  const basis = batch.value?.original_water_volumes;
  return id
    ? { mash_water_volume: basis?.mash, sparge_water_volume: basis?.sparge }
    : (createForm.value?.data ?? {});
});

function positiveOriginal(field: WaterField) {
  const volume = originalVolumes.value[field];
  return typeof volume === "number" && volume > 0;
}

function defaultAnchor(): WaterField {
  return positiveOriginal("mash_water_volume") ? "mash_water_volume" : "sparge_water_volume";
}

watch(
  [formView, () => props.recipeId, () => batch.value?.revision],
  () => {
    scaleRequest++;
    scaling.value = undefined;
    scaleWaiting.value = false;
    scaleError.value = undefined;
    scaledDraft.value = planningVolumes.value ? { ...form.value?.data } : {};
    scaleRequired.value = scaledDraft.value.scale_recipe === true;
    anchor = defaultAnchor();
    if (formView.value && scaleRequired.value) void previewScale();
  },
  { flush: "post" },
);

function changePlanningForm(name: string, values: FormValues) {
  if (!planningVolumes.value) return;
  scaledDraft.value = values;
  if (name === "scale_recipe") anchor = defaultAnchor();
  else if (name === "mash_water_volume" || name === "sparge_water_volume") {
    if (values.scale_recipe && !positiveOriginal(name)) {
      if (originalVolumes.value[name] === 0 && values[name] === 0) {
        void previewScale();
        return;
      }
      scaleRequest++;
      scaling.value = undefined;
      scaleWaiting.value = false;
      scaleError.value = {};
      return;
    }
    anchor = name;
  } else if (name !== "sparge_water_reserve_volume") return;

  if (name === "scale_recipe" || values.scale_recipe || scaleRequired.value || scaling.value) {
    void previewScale();
  }
}

async function previewScale(restore = false) {
  const request = ++scaleRequest;
  scaling.value = undefined;
  scaleError.value = undefined;
  scaleWaiting.value = false;
  scaleRequired.value = true;
  const client = hass.value;
  const view = formView.value;
  const values = scaledDraft.value;
  const recipeId = props.recipeId;
  const enabled = values.scale_recipe === true;
  const volume = values[anchor];
  const reserve = values.sparge_water_reserve_volume;
  if (!client || !view) return;
  if (
    typeof reserve !== "number" ||
    (enabled && !restore && (typeof volume !== "number" || !positiveOriginal(anchor)))
  ) {
    scaleError.value = {};
    return;
  }

  const current = batch.value;
  const brew = current?.batch.brew;
  scaleWaiting.value = true;
  try {
    const result = await callBreweryWS(client, {
      type: "brewery/batches/preview_scaling",
      recipe_id: brew && "recipe_id" in brew ? brew.recipe_id : recipeId,
      ...(current ? revision(current) : {}),
      expected_recipe_revision: current?.recipe_revision,
      enabled,
      anchor: restore
        ? "restore"
        : enabled
          ? anchor === "mash_water_volume"
            ? "mash"
            : "sparge"
          : "manual",
      ...(typeof volume === "number" ? { volume } : {}),
      ...(typeof values.mash_water_volume === "number" ? { mash: values.mash_water_volume } : {}),
      ...(typeof values.sparge_water_volume === "number"
        ? { sparge: values.sparge_water_volume }
        : {}),
      reserve,
    });
    if (
      disposed ||
      request !== scaleRequest ||
      view !== formView.value ||
      recipeId !== props.recipeId
    )
      return;
    if (result.volumes) {
      const patch: Record<string, number | undefined> = {};
      if (restore || anchor === "sparge_water_volume")
        patch.mash_water_volume = result.volumes.mash ?? undefined;
      if (restore || anchor === "mash_water_volume")
        patch.sparge_water_volume = result.volumes.sparge ?? undefined;
      view.setNumbers(patch);
      const next = { ...scaledDraft.value };
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined) delete next[field];
        else next[field] = value;
      }
      scaledDraft.value = next;
    }
    scaling.value = result;
  } catch (error) {
    const localized = await breweryWsError(client, error);
    if (!disposed && request === scaleRequest && view === formView.value)
      scaleError.value = localized;
  } finally {
    if (request === scaleRequest) scaleWaiting.value = false;
  }
}

function cancelForm() {
  scaleRequest++;
  if (entry.value) entry.value = undefined;
  else emit("back");
}

const savedRecipe = computed(() => {
  const brew = batch.value?.batch.brew;
  return brew && "recipe" in brew ? brew.recipe : batch.value?.effective_recipe;
});
const recipeName = computed(() => savedRecipe.value?.beerjson.name ?? batch.value?.recipe_name);

async function read(client: HomeAssistant) {
  reloadRequired.value = true;
  if (id) {
    const result = await callBreweryWS(client, { type: "brewery/batches/get", batch_id: id });
    if (disposed) return;
    batch.value = result;
    if (props.reportOnOpen && result.completed_brew)
      emit("openCompletedReport", id, recipeName.value, true);
  } else
    createForm.value = await callBreweryWS(client, {
      type: "brewery/batches/create_form",
      recipe_id: props.recipeId,
    });
  reloadRequired.value = false;
}

async function run(action: (client: HomeAssistant) => Promise<void>, loading = false) {
  const client = hass.value;
  if (!client || running.value || (!loading && pending.value)) return;
  running.value = true;
  failure.value = undefined;
  reason.value = undefined;
  try {
    await action(client);
  } catch (error) {
    if (disposed) return;
    const errorCode = wsErrorCode(error);
    if (id && errorCode === "batch_not_found") {
      leaveAfterMissing();
      return;
    }
    failure.value = await breweryWsError(client, error);
    if (
      errorCode === "planning_conflict" ||
      errorCode === "water_plan_outdated" ||
      errorCode === "recipe_scale_outdated"
    ) {
      if (errorCode !== "recipe_scale_outdated")
        reason.value = errorCode === "planning_conflict" ? "conflict" : "outdated";
      entry.value = undefined;
      quote.value = undefined;
      try {
        await read(client);
      } catch (readError) {
        if (!disposed && wsErrorCode(readError) === "batch_not_found") leaveAfterMissing();
        // Keep the rejection visible and require an explicit successful reload before writing.
      }
    }
  } finally {
    running.value = false;
  }
}

watch(
  () => Boolean(hass.value),
  (enabled) => {
    if (enabled && !deletePending.value) void run(read, true);
  },
  { immediate: true },
);

function refreshAfterExport(error: unknown) {
  void run(() => Promise.reject(error), true);
}

function revision(current: Batch) {
  return { batch_id: current.batch.id, expected_revision: current.revision };
}

function date(values: FormValues, client: HomeAssistant) {
  const value = values.planned_at;
  const result =
    typeof value === "string" ? planningTimestamp(value, client.config?.time_zone) : undefined;
  if (!result) reason.value = "invalid_date";
  return result;
}

function waterVolumes(values: FormValues) {
  const { mash_water_volume, sparge_water_volume, sparge_water_reserve_volume } = values;
  if (
    typeof mash_water_volume === "number" &&
    typeof sparge_water_volume === "number" &&
    typeof sparge_water_reserve_volume === "number"
  ) {
    return { mash_water_volume, sparge_water_volume, sparge_water_reserve_volume };
  }
}

function repeatCreate() {
  const request = uncertainCreate.value;
  if (!request || id || reloadRequired.value) return;
  void run(async (client) => {
    if (client.user?.is_admin) await props.creation.create(client, request, true);
  });
}

function submit(values: FormValues) {
  if (entry.value === "start") {
    start(values);
    return;
  }
  void run(async (client) => {
    if (!client.user?.is_admin || reloadRequired.value) return;
    const current = batch.value;
    const scalingFields =
      scaling.value && planningVolumes.value
        ? {
            expected_recipe_revision: scaling.value.recipe_revision,
            ...(values.scale_recipe === true ? { recipe_scale: scaling.value.recipe_scale } : {}),
          }
        : {};
    if (planningVolumes.value && scaleRequired.value && !scaling.value) return;
    if (!id) {
      const planned_at = date(values, client);
      const water = waterVolumes(values);
      if (!planned_at || !water) return;
      if (uncertainCreate.value) return;
      await props.creation.create(client, {
        recipe_id: props.recipeId,
        planned_at,
        ...water,
        ...scalingFields,
      });
      return;
    } else if (current && entry.value === "date") {
      const planned_at = date(values, client);
      if (!planned_at) return;
      await callBreweryWS(client, {
        type: "brewery/batches/reschedule",
        ...revision(current),
        planned_at,
      });
    } else if (current && entry.value === "volumes") {
      const water = waterVolumes(values);
      if (!water) return;
      await callBreweryWS(client, {
        type: "brewery/batches/set_water_volumes",
        ...revision(current),
        ...water,
        ...scalingFields,
      });
    } else if (current) {
      const preferred = values.preferred_forms;
      const calculation: Calculation =
        entry.value === "inverse" && Array.isArray(preferred)
          ? { preferred_forms: preferred }
          : {
              doses_g_l: Object.fromEntries(
                Object.entries(values).filter(
                  (pair): pair is [string, number] => typeof pair[1] === "number",
                ),
              ),
            };
      const preview = await callBreweryWS(client, {
        type: "brewery/batches/preview_water_plan",
        ...revision(current),
        calculation,
      });
      quote.value = { preview, calculation };
      entry.value = undefined;
      return;
    }
    entry.value = undefined;
    await read(client);
  });
}

function accept() {
  const current = batch.value;
  const reviewed = quote.value;
  if (!current || !reviewed || reloadRequired.value) return;
  void run(async (client) => {
    await callBreweryWS(client, {
      type: "brewery/batches/accept_water_plan",
      ...revision(current),
      calculation: reviewed.calculation,
      confirmation: reviewed.preview.confirmation,
    });
    quote.value = undefined;
    await read(client);
  });
}

function start(values: FormValues) {
  const current = batch.value;
  if (!current || current.recipe_revision === undefined || reloadRequired.value || !canStart.value)
    return;
  const expected_recipe_revision = current.recipe_revision;
  let startedId: string | undefined;
  void run(async (client) => {
    const result = await callBreweryWS(client, {
      type: "brewery/batches/start",
      ...revision(current),
      expected_recipe_revision,
      ...(typeof values.instrument === "string" ? { instrument: values.instrument } : {}),
    });
    batch.value = result;
    entry.value = undefined;
    startedId = result.batch.id;
  }).then(() => {
    if (startedId && !disposed) emit("openBrew", startedId, recipeName.value);
  });
}
</script>

<template>
  <RecipeScreen
    :title="i18n.t('ui.planning.title')"
    :pending="pending"
    :block-actions="deletePending"
    :failure="deleteFailure ?? (reason && !failure?.message ? undefined : failure)"
    :can-back="canBack"
    :back-disabled="pending"
    @back="emit('back')"
  >
    <template #heading-action>
      <ha-icon-button
        v-if="canDelete && hass?.user?.is_admin"
        :label="i18n.t('ui.deletion.batch')"
        :path="deleteIcon"
        :disabled="pending || confirming || dialog !== 'ready'"
        @click="askDelete"
      />
    </template>
    <ha-alert v-if="uncertain" alert-type="error" role="alert">
      {{ i18n.t("ui.deletion.uncertain") }}
    </ha-alert>
    <ha-alert v-if="dialog === 'error'" alert-type="error" role="alert">
      {{ i18n.t("ui.states.component_unavailable") }}
    </ha-alert>
    <p v-if="reason && !failure?.message" role="alert">{{ i18n.t(`ui.planning.${reason}`) }}</p>
    <button v-if="reloadRequired && !pending" type="button" @click="run(read)">
      {{ i18n.t("ui.actions.retry") }}
    </button>
    <RecipeExportActions
      v-if="batch && !reloadRequired"
      source="batch"
      :id="batch.batch.id"
      :creation="recipeCreation"
      :completed="batch.completed_brew"
      :disabled="running || shopping || deletePending || confirming"
      @pending="exportPending = $event"
      @scale-outdated="refreshAfterExport"
    />
    <template v-if="!reloadRequired">
      <div v-if="uncertainCreate">
        <p role="alert">{{ i18n.t("ui.planning.create_uncertain") }}</p>
        <button v-if="hass?.user?.is_admin" type="button" :disabled="pending" @click="repeatCreate">
          {{ i18n.t("ui.planning.repeat_create") }}
        </button>
      </div>
      <BreweryForm
        ref="formView"
        v-if="form && hass?.user?.is_admin"
        :key="entry ?? 'create'"
        :definition="form"
        :hass="hass"
        :i18n="i18n"
        :pending="pending || Boolean(uncertainCreate)"
        :compact="!id || entry === 'volumes'"
        style="--brewery-compact-number-width: max(7rem, 7em); --brewery-compact-unit-width: 1.25em"
        :show-datetime-time-zone="!id || entry === 'date'"
        :confirm-disabled="planningVolumes && scaleRequired && !scaling"
        @change="changePlanningForm"
        @confirm="submit"
        @cancel="cancelForm"
      />
      <template v-else-if="batch?.edit_form">
        <p v-if="batch.batch.brew.planned_at && hass" class="planned-start">
          {{ i18n.t("brew.fields.planned_at") }}:
          <time :datetime="batch.batch.brew.planned_at">
            {{ formatDateTime(batch.batch.brew.planned_at, hass) }}
          </time>
        </p>
        <ul class="water-volumes">
          <li v-for="name in volumes" :key="name">
            {{ i18n.t(`batch.fields.${name}`) }}:
            {{
              typeof batch.edit_form.data[name] === "number"
                ? formatter.quantity({ value: batch.edit_form.data[name], unit: "l" }, "waterPlan")
                : i18n.t("ui.planning.unknown")
            }}
          </li>
        </ul>
        <p v-if="batch.scaling_outdated" role="alert">
          {{ i18n.t("ui.planning.scaling_outdated") }}
        </p>
        <p v-if="status" role="status">{{ i18n.t(`ui.planning.status.${status}`) }}</p>
        <template v-if="masses">
          <section v-for="vessel in ['mash', 'sparge'] as const" :key="vessel">
            <h3>{{ i18n.t(`water.vessels.${vessel}.title`) }}</h3>
            <ul v-if="masses[vessel].length">
              <li v-for="mass in masses[vessel]" :key="mass.name">
                {{ i18n.translateDynamic(`salts.${mass.name}.title`) ?? mass.name }} ·
                {{ formatter.quantity(mass, "saltDose") }}
              </li>
            </ul>
            <p v-else>{{ i18n.t("ui.planning.no_salts") }}</p>
            <table v-if="quote?.preview[vessel]">
              <thead>
                <tr>
                  <th scope="col">{{ i18n.t("ui.planning.ion") }}</th>
                  <th scope="col">{{ i18n.t("water.fields.actual") }}</th>
                  <th scope="col">{{ i18n.t("water.fields.deviation") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in ionRows(quote.preview[vessel])" :key="row.ion">
                  <th scope="row">
                    {{ i18n.translateDynamic(`water.ions.${row.ion}.title`) ?? row.ion }}
                  </th>
                  <td>
                    {{ formatter.quantity({ value: row.concentration, unit: "mg/l" }, "source") }}
                  </td>
                  <td>
                    {{
                      row.deviation === undefined
                        ? i18n.t("ui.planning.no_ion_target")
                        : formatter.quantity({ value: row.deviation, unit: "mg/l" }, "source")
                    }}
                  </td>
                </tr>
              </tbody>
            </table>
          </section>
        </template>
        <template v-if="quote">
          <div class="actions">
            <button type="button" :disabled="pending" @click="quote = undefined">
              {{ i18n.t("ui.actions.cancel") }}
            </button>
            <button v-if="hass?.user?.is_admin" type="button" :disabled="pending" @click="accept">
              {{ i18n.t("water.actions.accept_salt_additions") }}
            </button>
          </div>
        </template>
        <div v-else-if="hass?.user?.is_admin" class="actions">
          <button type="button" :disabled="pending" @click="entry = 'date'">
            {{ i18n.t("ui.planning.reschedule") }}
          </button>
          <button type="button" :disabled="pending" @click="entry = 'volumes'">
            {{ i18n.t("ui.planning.edit_volumes") }}
          </button>
          <button v-if="canCalculate" type="button" :disabled="pending" @click="entry = 'direct'">
            {{ i18n.t("ui.planning.enter_doses") }}
          </button>
          <button
            v-if="canCalculate && status !== 'manual'"
            type="button"
            :disabled="pending"
            @click="entry = 'inverse'"
          >
            {{ i18n.t("water.actions.calculate_dosages") }}
          </button>
          <button type="button" :disabled="pending || !canStart" @click="entry = 'start'">
            {{ i18n.t("ui.planning.start") }}
          </button>
        </div>
      </template>
      <ha-button
        v-else-if="batch?.completed_brew"
        :disabled="pending"
        @click="emit('openCompletedReport', batch.batch.id, recipeName, false)"
      >
        {{ i18n.t("brew.report.title") }}
      </ha-button>
      <template v-else-if="batch">
        <p role="status">{{ i18n.t("ui.planning.started") }}</p>
        <ha-button :disabled="pending" @click="emit('openBrew', batch.batch.id, recipeName)">
          {{ i18n.t("brew.actions.open") }}
        </ha-button>
      </template>
      <template v-if="form && planningVolumes && hass?.user?.is_admin">
        <ha-button :disabled="pending" @click="previewScale(true)">
          {{ i18n.t("ui.planning.restore_original_volumes") }}
        </ha-button>
        <p v-if="scaleWaiting" role="status">{{ i18n.t("ui.states.loading") }}</p>
        <p v-else-if="scaleError" role="alert">
          {{ scaleError.message ?? i18n.t("ui.planning.scaling_error") }}
        </p>
        <div v-if="scaling">
          <p>{{ i18n.t("ui.planning.scale_factor", { scale: scaling.recipe_scale }) }}</p>
          <p v-if="scaling.preparation_l !== undefined">
            {{
              i18n.t("ui.planning.preparation_volume", {
                volume:
                  formatter.quantity({ value: scaling.preparation_l, unit: "l" }, "waterPlan") ??
                  "",
              })
            }}
          </p>
          <p v-if="scaling.mash_ratio_l_kg !== undefined">
            {{ i18n.t("ui.planning.mash_ratio", { ratio: scaling.mash_ratio_l_kg }) }}
          </p>
          <p>
            {{ formatter.quantity(scaling.original.beerjson.batch_size, "waterPlan") }} →
            {{ formatter.quantity(scaling.effective.beerjson.batch_size, "waterPlan") }}
          </p>
          <details>
            <summary>{{ i18n.t("ui.planning.original_recipe") }}</summary>
            <RecipeIngredients
              :recipe="scaling.original.beerjson"
              :language="hass.language"
              :number-format="hass.locale?.number_format"
              :i18n="i18n"
            />
          </details>
          <details open>
            <summary>{{ i18n.t("ui.planning.effective_recipe") }}</summary>
            <RecipeIngredients
              :recipe="scaling.effective.beerjson"
              :language="hass.language"
              :number-format="hass.locale?.number_format"
              :i18n="i18n"
            />
          </details>
        </div>
      </template>
      <template v-else-if="!entry && savedRecipe && hass">
        <RecipeIngredients
          :recipe="savedRecipe.beerjson"
          :language="hass.language"
          :number-format="hass.locale?.number_format"
          :i18n="i18n"
        />
        <RecipeShopping
          :key="batch?.revision"
          :recipe="savedRecipe.beerjson"
          @sending="shopping = $event"
        />
      </template>
    </template>
  </RecipeScreen>
</template>

<style scoped>
.planned-start,
.water-volumes {
  overflow-wrap: anywhere;
}
.water-volumes {
  list-style: none;
  padding: 0;
}

table {
  border-collapse: collapse;
  margin-block: 12px;
}
th,
td {
  padding: 4px 8px;
  text-align: start;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
button {
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  min-height: 44px;
  padding: 0 12px;
  font: inherit;
}
button:disabled {
  color: var(--disabled-text-color);
}
</style>
