<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import saltCatalog from "../../custom_components/brewery/data/salts.json";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";
import type { Commands } from "../websocket/models.jsonschema";
import { planningTimestamp } from "./planning-date";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_water_plan"]["request"]["calculation"];
type Preview = Commands["brewery/batches/preview_water_plan"]["result"];

const props = defineProps<{ recipeId: string; batchId?: string; canBack: boolean }>();
const emit = defineEmits<{ back: []; created: [id: string] }>();
const { hass, i18n } = useRecipeScreenUi();
const id = ref(props.batchId);
const batch = shallowRef<Batch>();
const createForm = shallowRef<FormDefinition>();
const entry = ref<"date" | "volumes" | "direct" | "inverse">();
const quote = shallowRef<{ calculation: Calculation; preview: Preview }>();
const pending = ref(false);
const reloadRequired = ref(false);
const failure = shallowRef<CatalogFailure>();
const reason = ref<"invalid_date" | "conflict" | "outdated">();
const status = computed(() => batch.value?.water_plan_status);
const canStart = computed(() => status.value === "manual" || status.value === "accepted");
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

const form = computed<FormDefinition | undefined>(() => {
  if (!id.value) return createForm.value;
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

async function read(client: HomeAssistant) {
  reloadRequired.value = true;
  if (id.value)
    batch.value = await callBreweryWS(client, { type: "brewery/batches/get", batch_id: id.value });
  else
    createForm.value = await callBreweryWS(client, {
      type: "brewery/batches/create_form",
      recipe_id: props.recipeId,
    });
  reloadRequired.value = false;
}

function code(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

async function run(action: (client: HomeAssistant) => Promise<void>) {
  const client = hass.value;
  if (!client || pending.value) return;
  pending.value = true;
  failure.value = undefined;
  reason.value = undefined;
  try {
    await action(client);
  } catch (error) {
    failure.value = await breweryWsError(client, error);
    const errorCode = code(error);
    if (errorCode === "planning_conflict" || errorCode === "water_plan_outdated") {
      reason.value = errorCode === "planning_conflict" ? "conflict" : "outdated";
      entry.value = undefined;
      quote.value = undefined;
      try {
        await read(client);
      } catch {
        // Keep the rejection visible and require an explicit successful reload before writing.
      }
    }
  } finally {
    pending.value = false;
  }
}

watch(
  () => Boolean(hass.value),
  (enabled) => {
    if (enabled) void run(read);
  },
  { immediate: true },
);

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

function submit(values: FormValues) {
  void run(async (client) => {
    if (!client.user?.is_admin || reloadRequired.value) return;
    const current = batch.value;
    if (!id.value) {
      const planned_at = date(values, client);
      const water = waterVolumes(values);
      if (!planned_at || !water) return;
      const result = await callBreweryWS(client, {
        type: "brewery/batches/create",
        recipe_id: props.recipeId,
        planned_at,
        ...water,
      });
      id.value = result.batch.id;
      emit("created", id.value);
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

function start() {
  const current = batch.value;
  if (!current || current.recipe_revision === undefined || reloadRequired.value || !canStart.value)
    return;
  const expected_recipe_revision = current.recipe_revision;
  void run(async (client) => {
    const result = await callBreweryWS(client, {
      type: "brewery/batches/start",
      ...revision(current),
      expected_recipe_revision,
    });
    batch.value = result;
  });
}
</script>

<template>
  <RecipeScreen
    :title="i18n.t('ui.planning.title')"
    :pending="pending"
    :failure="reason && !failure?.message ? undefined : failure"
    :can-back="canBack"
    :back-disabled="pending"
    @back="emit('back')"
  >
    <p v-if="reason && !failure?.message" role="alert">{{ i18n.t(`ui.planning.${reason}`) }}</p>
    <button v-if="reloadRequired && !pending" type="button" @click="run(read)">
      {{ i18n.t("ui.actions.retry") }}
    </button>
    <template v-if="!reloadRequired">
      <p v-if="form && (!id || entry === 'date') && hass?.config?.time_zone">
        {{ i18n.t("brew.fields.planned_at") }} · {{ hass.config.time_zone }}
      </p>
      <BreweryForm
        v-if="form && hass?.user?.is_admin"
        :key="entry ?? 'create'"
        :definition="form"
        :hass="hass"
        :i18n="i18n"
        :pending="pending"
        @confirm="submit"
        @cancel="entry ? (entry = undefined) : emit('back')"
      />
      <template v-else-if="batch?.edit_form">
        <p>
          {{ i18n.t("brew.fields.planned_at") }} · {{ batch.edit_form.data.planned_at }} ({{
            hass?.config?.time_zone
          }})
        </p>
        <dl>
          <template v-for="name in volumes" :key="name">
            <dt>{{ i18n.t(`batch.fields.${name}`) }}</dt>
            <dd>
              {{
                typeof batch.edit_form.data[name] === "number"
                  ? formatter.quantity(
                      { value: batch.edit_form.data[name], unit: "l" },
                      "waterPlan",
                    )
                  : i18n.t("ui.planning.unknown")
              }}
            </dd>
          </template>
        </dl>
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
          <button type="button" :disabled="pending || !canStart" @click="start">
            {{ i18n.t("ui.planning.start") }}
          </button>
        </div>
      </template>
      <p v-else-if="batch" role="status">{{ i18n.t("ui.planning.started") }}</p>
    </template>
  </RecipeScreen>
</template>

<style scoped>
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
