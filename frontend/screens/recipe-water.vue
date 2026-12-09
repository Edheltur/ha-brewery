<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { ions } from "../water-ions";
import WaterProfilePicker from "./water-profile-picker.vue";
import BreweryForm from "../forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../forms/models.jsonschema";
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
const unitKey = "water.fields.concentration_unit";
const initial = shallowRef<FormValues>({ ...props.water.targets });
const formVersion = ref(0);
const sending = ref(false);
const failure = shallowRef<CatalogFailure>();
const form = computed<FormDefinition>(() => ({
  schema: ions.map((ion) => ({
    name: ion,
    label_key: `water.concentration_labels.${ion}`,
    selector: {
      number: {
        mode: "box",
        min: 0,
        step: "any",
        unit_of_measurement: "mg/l",
        unit_label_key: unitKey,
      },
    },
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
  <ha-expansion-panel
    v-if="hass?.user?.is_admin"
    :header="i18n.t('recipe.fields.target_ions') ?? ''"
  >
    <WaterProfilePicker :water="water" :disabled="sending" @apply="reset" />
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
      compact
      @confirm="save"
      @cancel="reset(water.targets)"
    />
  </ha-expansion-panel>
</template>
