<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from "vue";
import { useHaComponents } from "../ha-components";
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
const symbols = {
  calcium: "Ca²⁺",
  magnesium: "Mg²⁺",
  sodium: "Na⁺",
  chloride: "Cl⁻",
  sulfate: "SO₄²⁻",
  bicarbonate: "HCO₃⁻",
} as const;
const ions = Object.keys(symbols) as (keyof typeof symbols)[];
const unitKey = "water.fields.concentration_unit";
const { state: dropdown } = useHaComponents(
  () => (hass.value?.user?.is_admin ? ["dropdown"] : []),
  () => hass.value,
);
const selected = ref("");
const initial = shallowRef<FormValues>({ ...props.water.targets });
const formVersion = ref(0);
const sending = ref(false);
const failure = shallowRef<CatalogFailure>();
const options = computed(() => {
  const format = createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  );
  return (["author", "catalog"] as const).map((source) => ({
    source,
    profiles: props.water[source].map(({ name, values, matches_style }, index) => {
      const title =
        source === "author"
          ? name
          : (i18n.value.translateDynamic(`water_profiles.${name}.title`) ?? name);
      const composition = ions.flatMap((ion) =>
        values[ion] === undefined
          ? []
          : [
              {
                ion,
                text: `${symbols[ion]} ${format.quantity({ value: values[ion], unit: "1" }, "source")}`,
              },
            ],
      );
      return { key: `${source}-${index}`, values, title, composition, matches_style };
    }),
  }));
});
const profile = computed(() =>
  options.value.flatMap(({ profiles }) => profiles).find(({ key }) => key === selected.value),
);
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
  <ha-expansion-panel
    v-if="hass?.user?.is_admin"
    :header="i18n.t('recipe.fields.target_ions') ?? ''"
  >
    <div class="profile">
      <span :id="`${id}-label`">{{ i18n.t("water.fields.profile") }}</span>
      <ha-dropdown
        v-if="dropdown === 'ready'"
        @wa-select="!sending && (selected = $event.detail.item.value)"
      >
        <button
          :id="`${id}-trigger`"
          slot="trigger"
          type="button"
          :aria-labelledby="`${id}-label ${id}-trigger`"
          :disabled="sending"
        >
          {{ profile?.title ?? i18n.t("water.profiles.select") }}
        </button>
        <template v-for="{ source, profiles } in options" :key="source">
          <template v-if="profiles.length">
            <h4 :id="`${id}-${source}`">{{ i18n.t(`water.profiles.${source}`) }}</h4>
            <ha-dropdown-item
              v-for="option in profiles"
              :key="option.key"
              :value.prop="option.key"
              :selected.prop="option.key === selected"
              :aria-current="option.key === selected ? 'true' : undefined"
              :aria-describedby="`${id}-${source}`"
              :disabled.prop="sending"
            >
              <strong>{{ option.title }}</strong>
              <small v-if="option.matches_style">
                {{ i18n.t("water.messages.profile_matches_style") }}
              </small>
              <div v-if="option.composition.length" class="composition">
                <span v-for="({ ion, text }, index) in option.composition" :key="ion">
                  {{ text }}{{ index + 1 < option.composition.length ? "," : "" }}
                </span>
                <span>({{ i18n.t(unitKey) }})</span>
              </div>
            </ha-dropdown-item>
          </template>
        </template>
      </ha-dropdown>
      <p v-else-if="dropdown === 'error'" role="alert">
        {{ i18n.t("ui.states.component_unavailable") }}
      </p>
      <p v-else role="status">{{ i18n.t("ui.states.loading") }}</p>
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
      compact
      @confirm="save"
      @cancel="reset(water.targets)"
    />
  </ha-expansion-panel>
</template>

<style scoped>
.profile {
  display: grid;
  gap: 8px;
  margin-block: 12px;
}
button {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 8px 12px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  color: var(--primary-text-color);
  background: var(--secondary-background-color);
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
}
button:disabled {
  color: var(--disabled-text-color);
}
ha-dropdown-item {
  overflow-wrap: anywhere;
}
ha-dropdown-item small {
  display: block;
  color: var(--secondary-text-color);
}
.composition {
  display: flex;
  flex-wrap: wrap;
  column-gap: 0.4em;
  color: var(--secondary-text-color);
}
.composition span {
  min-width: 0;
}
</style>
