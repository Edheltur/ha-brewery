<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from "vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
import { createQuantityFormatter } from "../quantity-format";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError } from "../websocket/home-assistant";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

type Options = NonNullable<RecipeResult["water"]>;

const props = defineProps<{
  recipeId: string;
  revision: number;
  water: Options;
}>();
const emit = defineEmits<{ saved: [recipe: RecipeResult]; sending: [pending: boolean] }>();
const { hass, i18n } = useRecipeScreenUi();
const id = useId();
const ions = ["calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate"] as const;
const selected = ref("");
const initial = shallowRef<FormValues>({ ...props.water.targets });
const formVersion = ref(0);
const sending = ref(false);
const failure = shallowRef<CatalogFailure>();
const options = computed(() =>
  (["author", "catalog"] as const).map((source) => ({
    source,
    profiles: props.water[source].map(({ name, values, matches_style }, index) => {
      const format = createQuantityFormatter(
        i18n.value,
        hass.value?.language ?? "en",
        hass.value?.locale?.number_format,
      );
      const title =
        source === "author"
          ? name
          : (i18n.value.translateDynamic(`water_profiles.${name}.title`) ?? name);
      const composition = ions.flatMap((ion) =>
        values[ion] === undefined
          ? []
          : [
              `${i18n.value.t(`water.ions.${ion}.title`)} ${format.quantity({ value: values[ion], unit: "mg/l" }, "source")}`,
            ],
      );
      const label = matches_style
        ? `${title} · ${i18n.value.t("water.messages.profile_matches_style")}`
        : title;
      return { key: `${source}-${index}`, values, label: `${label} — ${composition.join(", ")}` };
    }),
  })),
);
const profile = computed(() =>
  options.value.flatMap(({ profiles }) => profiles).find(({ key }) => key === selected.value),
);
const form = computed<FormDefinition>(() => ({
  schema: ions.map((ion) => ({
    name: ion,
    label_key: `water.ions.${ion}.title`,
    selector: { number: { mode: "box", min: 0, step: "any", unit_of_measurement: "mg/l" } },
  })),
  data: initial.value,
}));

function reset(values: Options["targets"]) {
  initial.value = { ...values };
  formVersion.value++;
  failure.value = undefined;
}

watch(
  () => props.revision,
  () => reset(props.water.targets),
);

function applyProfile() {
  if (profile.value && !sending.value) reset(profile.value.values);
}

async function save(values: FormValues) {
  const client = hass.value;
  if (!client?.user?.is_admin || sending.value) return;
  const targets = Object.fromEntries(
    ions.flatMap((ion) => {
      const value = values[ion];
      return typeof value === "number" ? [[ion, value]] : [];
    }),
  );
  sending.value = true;
  emit("sending", true);
  failure.value = undefined;
  try {
    emit(
      "saved",
      await recipeCatalog(client).setWaterTargets(props.recipeId, props.revision, targets),
    );
  } catch (error) {
    failure.value = await breweryWsError(client, error);
  } finally {
    sending.value = false;
    emit("sending", false);
  }
}
</script>

<template>
  <details v-if="hass?.user?.is_admin">
    <summary>{{ i18n.t("recipe.fields.target_ions") }}</summary>
    <div class="profile">
      <label :for="id">{{ i18n.t("water.fields.profile") }}</label>
      <select :id="id" v-model="selected" :disabled="sending">
        <option value="">{{ i18n.t("water.profiles.select") }}</option>
        <template v-for="{ source, profiles } in options" :key="source">
          <optgroup v-if="profiles.length" :label="i18n.t(`water.profiles.${source}`)">
            <option v-for="option in profiles" :key="option.key" :value="option.key">
              {{ option.label }}
            </option>
          </optgroup>
        </template>
      </select>
      <ha-button :disabled="!profile || sending" @click="applyProfile">
        {{ i18n.t("water.actions.apply_profile") }}
      </ha-button>
    </div>
    <ha-alert v-if="failure" alert-type="error" role="alert">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path && !failure.message">{{ failure.path }}</code>
    </ha-alert>
    <BreweryForm
      :key="formVersion"
      :definition="form"
      :hass="hass"
      :i18n="i18n"
      :pending="sending"
      @confirm="save"
      @cancel="reset(water.targets)"
    />
  </details>
</template>

<style scoped>
.profile {
  display: grid;
  gap: 8px;
  margin-block: 12px;
}
select {
  min-width: 0;
  padding: 8px;
  color: var(--primary-text-color);
  background: var(--card-background-color);
}
</style>
