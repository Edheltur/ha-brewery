<script setup lang="ts">
import { pencilIcon } from "../../shared/components/pencil-icon";
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import {
  computed,
  nextTick,
  onMounted,
  onScopeDispose,
  reactive,
  ref,
  toRaw,
  useTemplateRef,
  watch,
} from "vue";
import { callBreweryWS, type HomeAssistant } from "../../websocket/home-assistant";
import { useI18n } from "../../shared/localization/localization";
import { useHaComponents } from "../../shared/ha/ha-components";
import DecimalInput from "../../shared/forms/decimal-input.vue";
import { decimalFormatter, parseDecimal } from "../../shared/forms/form-values";
import type { Commands } from "../../websocket/models.jsonschema";
import PassportDate from "./passport-date.vue";
import PassportSelect from "./passport-select.vue";
import {
  passportDateToday,
  hopAgingReason,
  readPassportDeadline,
  validCalendar,
  type HopCandidate,
  type HopFacts,
  type HopPassport,
  type HopSelection,
} from "./hop-passport";

const props = defineProps<{
  hass: HomeAssistant;
  passport?: HopPassport;
  disabled: boolean;
  cancelDisabled?: boolean;
  saving?: boolean;
}>();
const emit = defineEmits<{
  save: [facts: HopFacts, selection: HopSelection];
  close: [];
}>();
const nameInput = useTemplateRef<HTMLElement>("nameInput");
const editorHost = useTemplateRef<HTMLElement>("editorHost");
const searchButton = useTemplateRef<HTMLElement>("searchButton");
onMounted(() => nameInput.value?.focus({ preventScroll: true }));
const { state: selectorState } = useHaComponents(
  () => ["selector", "textInputs"],
  () => props.hass,
  () => editorHost.value,
);
const nativeNotesFocused = ref(false);
const locale = useI18n(() => props.hass.language);
const format = computed(() =>
  decimalFormatter(props.hass.language, props.hass.locale?.number_format),
);
const existing = props.passport?.package;
const facts = reactive<HopFacts>(
  existing
    ? structuredClone(toRaw(existing.facts))
    : { name: "", observed_on: passportDateToday(props.hass.config?.time_zone) },
);
const aa = ref(facts.declared_aa_pct === undefined ? "" : format.value(facts.declared_aa_pct));
const year = ref(facts.harvest_year?.value.toString() ?? "");
const earliestYear = ref<number>();
const currentYear = computed(() =>
  Number(
    (existing ? passportDateToday(props.hass.config?.time_zone) : facts.observed_on).slice(0, 4),
  ),
);
const harvestYears = computed(() => {
  const current = currentYear.value;
  const first = earliestYear.value ?? Math.max(1, current - 15);
  const known = Number(year.value);
  const years = Array.from({ length: current - first + 1 }, (_, index) => current - index);
  if (known && !years.includes(known)) years.push(known);
  return [
    { value: "", label: t("hop_passport.unknown") },
    ...years.sort((a, b) => b - a).map((value) => ({ value: String(value), label: String(value) })),
  ];
});
function showEarlierYears() {
  const current = currentYear.value;
  earliestYear.value = Math.max(1, (earliestYear.value ?? current - 15) - 25);
}
const place = ref(facts.growing_origin?.place ?? "");
const hemisphere = ref<"north" | "south" | "">(facts.growing_origin?.hemisphere ?? "");
const form = ref<NonNullable<HopFacts["form"]>["kind"] | "">(facts.form?.kind ?? "");
const formLabel = ref(facts.form?.kind === "unsupported" ? facts.form.label : "");
const selection = ref<HopSelection>(undefined);
const chosen = ref<HopCandidate>();
const list = ref<HopCandidate[]>();
const searching = ref(false);
const searchIndicator = useDelayedPending(() => searching.value);
const searchFailed = ref(false);
const invalid = ref(false);
const dateValidity = reactive({ purchased: true, retail_repacked: true, industrial_packed: true });
let searchVersion = 0;
const t = <Key extends Parameters<typeof locale.value.t>[0]>(key: Key) =>
  locale.value.t(key) ?? key;
const translatedOptions = <
  Value extends "north" | "south" | "pellet" | "cone" | "unsupported" | "air" | "vacuum",
>(
  values: readonly Value[],
) => [
  { value: "" as const, label: t("hop_passport.unknown") },
  ...values.map((value) => ({ value, label: t(`hop_passport.${value}`) })),
];
const temperatures = (values: number[]) => [
  { value: "", label: t("hop_passport.unknown") },
  ...values.map((value) => ({ value: String(value), label: `${value} °C` })),
];

function clearSearch() {
  searchVersion++;
  searching.value = false;
  list.value = undefined;
  searchFailed.value = false;
}
watch(() => facts.name, clearSearch, { flush: "sync" });
watch(() => props.disabled, clearSearch, { flush: "sync" });
onScopeDispose(clearSearch);

async function search() {
  if (!facts.name.trim() || searching.value || props.disabled) return;
  const version = ++searchVersion;
  searching.value = true;
  searchFailed.value = false;
  try {
    const matches = await readPassportDeadline(
      callBreweryWS(props.hass, {
        type: "brewery/hop_packages/search",
        name: facts.name.trim(),
      }),
    );
    if (version === searchVersion) list.value = matches;
  } catch {
    if (version === searchVersion) searchFailed.value = true;
  } finally {
    if (version === searchVersion) searching.value = false;
  }
}

function finishSearch() {
  clearSearch();
  void nextTick(() => searchButton.value?.focus({ preventScroll: true }));
}

function select(card: HopCandidate | null) {
  finishSearch();
  chosen.value = card ?? undefined;
  selection.value = card?.key ?? null;
}

const card = computed(() =>
  selection.value === undefined ? existing?.catalog?.card : chosen.value,
);
const catalogCountries: Readonly<Record<string, { en: string; ru: string }>> = {
  "Afrique du Sud": { en: "South Africa", ru: "ЮАР" },
  Allemagne: { en: "Germany", ru: "Германия" },
  Argentine: { en: "Argentina", ru: "Аргентина" },
  Australie: { en: "Australia", ru: "Австралия" },
  Belgique: { en: "Belgium", ru: "Бельгия" },
  Canada: { en: "Canada", ru: "Канада" },
  Danemark: { en: "Denmark", ru: "Дания" },
  France: { en: "France", ru: "Франция" },
  Japon: { en: "Japan", ru: "Япония" },
  "Nouvelle-Zélande": { en: "New Zealand", ru: "Новая Зеландия" },
  Pologne: { en: "Poland", ru: "Польша" },
  "Royaume-Uni": { en: "United Kingdom", ru: "Великобритания" },
  Russie: { en: "Russia", ru: "Россия" },
  "République tchèque": { en: "Czechia", ru: "Чехия" },
  Serbie: { en: "Serbia", ru: "Сербия" },
  Slovénie: { en: "Slovenia", ru: "Словения" },
  Suisse: { en: "Switzerland", ru: "Швейцария" },
  "États-Unis": { en: "United States", ru: "США" },
};
function countryName(value: string) {
  const language = locale.value.locale?.split("-")[0] === "ru" ? "ru" : "en";
  return Object.hasOwn(catalogCountries, value) ? catalogCountries[value][language] : value;
}
const proposedPlace = computed(() => {
  const countries = card.value?.countries;
  return countries?.length === 1 && Object.hasOwn(catalogCountries, countries[0])
    ? countryName(countries[0])
    : undefined;
});
function catalogAlpha(value: HopCandidate["aa_pct"] | undefined) {
  if (value?.kind === "point") return `${format.value(value.value)} %`;
  if (value?.kind === "range") return `${format.value(value.min)}–${format.value(value.max)} %`;
  return undefined;
}
const catalogAA = computed(() => catalogAlpha(card.value?.aa_pct));

const checkedFacts = computed(() => {
  const result: HopFacts = JSON.parse(JSON.stringify(facts));
  result.name = result.name.trim();
  const number = parseDecimal(aa.value);
  const harvest = Number(year.value);
  if (
    !result.name ||
    Object.values(dateValidity).includes(false) ||
    result.observed_on.length !== 10 ||
    !validCalendar(result.observed_on) ||
    (aa.value.trim() && (number === undefined || number < 0 || number > 100)) ||
    (year.value && (!/^\d{1,4}$/.test(year.value) || harvest < 1)) ||
    (hemisphere.value && !place.value.trim()) ||
    (form.value === "unsupported" && !formLabel.value.trim()) ||
    [result.industrial_packed, result.retail_repacked, result.purchased].some(
      (date) => date && (!validCalendar(date.value) || date.value.length !== 7),
    )
  )
    return undefined;
  if (number === undefined) delete result.declared_aa_pct;
  else result.declared_aa_pct = number;
  if (year.value) result.harvest_year = { value: harvest, source: "reported" };
  else delete result.harvest_year;
  if (place.value.trim()) {
    result.growing_origin = {
      place:
        place.value === existing?.facts.growing_origin?.place ? place.value : place.value.trim(),
      source: "reported",
      ...(hemisphere.value ? { hemisphere: hemisphere.value } : {}),
    };
  } else delete result.growing_origin;
  if (form.value === "unsupported") {
    result.form = {
      kind: form.value,
      label:
        existing?.facts.form?.kind === "unsupported" &&
        formLabel.value === existing.facts.form.label
          ? formLabel.value
          : formLabel.value.trim(),
      source: "reported",
    };
  } else if (form.value) {
    result.form = { kind: form.value, source: "reported" };
  } else delete result.form;
  for (const key of ["retail_storage", "home_storage"] as const) {
    if (result[key] && !Object.keys(result[key]).length) delete result[key];
  }
  return result;
});
type Preview = Commands["brewery/hop_packages/preview"]["result"];
const preview = ref<Preview>();
const previewFailed = ref(false);
const observationRefreshed = ref(false);
const refreshingObservation = computed(
  () =>
    observationRefreshed.value &&
    Boolean(checkedFacts.value) &&
    !preview.value &&
    !previewFailed.value,
);
const refreshIndicator = useDelayedPending(() => refreshingObservation.value);
const issue = computed(() => hopAgingReason(preview.value?.unavailable_reason));
watch(
  [checkedFacts, selection, () => props.disabled],
  ([data, key, disabled], _, cleanup) => {
    preview.value = undefined;
    previewFailed.value = false;
    if (!data || disabled) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const result = await readPassportDeadline(
          callBreweryWS(props.hass, {
            type: "brewery/hop_packages/preview",
            facts: data,
            ...(existing && props.passport
              ? { package_id: existing.id, expected_revision: props.passport.revision }
              : {}),
            ...(key === undefined ? {} : { selection: key }),
          }),
        );
        if (current) preview.value = result;
      } catch {
        if (current) previewFailed.value = true;
      }
    }, 350);
    cleanup(() => {
      current = false;
      clearTimeout(timer);
    });
  },
  { immediate: true, flush: "sync" },
);
const retailZero = computed(
  () => !facts.retail_repacked || preview.value?.aging?.period_days[1] === 0,
);
const showRetailTemperature = computed(
  () => !retailZero.value || facts.retail_storage?.temperature_c !== undefined,
);
const showHomeTemperature = computed(
  () => Boolean(facts.purchased) || facts.home_storage?.temperature_c !== undefined,
);
const dateFormat = computed(
  () =>
    new Intl.DateTimeFormat(props.hass.language, {
      dateStyle: "medium",
      timeZone: "UTC",
    }),
);
function displayDay(value: string) {
  return dateFormat.value.format(new Date(`${value}T00:00:00Z`));
}
const quantities = computed(() =>
  createQuantityFormatter(locale.value, props.hass.language, props.hass.locale?.number_format),
);
function setTemperature(key: "home_storage" | "retail_storage", value: string) {
  if (key === "home_storage") {
    const next = { ...facts.home_storage };
    if (value) next.temperature_c = Number(value) as -18 | 4 | 20;
    else delete next.temperature_c;
    facts.home_storage = next;
  } else {
    const next = { ...facts.retail_storage };
    if (value) next.temperature_c = Number(value) as 4 | 12 | 20;
    else delete next.temperature_c;
    facts.retail_storage = next;
  }
}
function setHomePackaging(value: "" | "vacuum" | "air") {
  const next: { packaging?: "vacuum" | "air" } = { ...facts.home_storage };
  if (value) next.packaging = value;
  else delete next.packaging;
  facts.home_storage = next;
}
function save() {
  if (props.disabled) return;
  if (!existing) {
    const today = passportDateToday(props.hass.config?.time_zone);
    if (today !== facts.observed_on) {
      // Refresh the preview before submitting a draft left open over midnight.
      observationRefreshed.value = true;
      facts.observed_on = today;
      return;
    }
  }
  const data = checkedFacts.value;
  if (observationRefreshed.value && data && !preview.value && !previewFailed.value) return;
  invalid.value = !data;
  if (data)
    emit(
      "save",
      data,
      selection.value === undefined ? undefined : structuredClone(toRaw(selection.value)),
    );
}
</script>

<template>
  <div ref="editorHost" class="passport-editor">
    <h3>{{ t(passport ? "hop_passport.edit" : "hop_passport.new") }}</h3>
    <label>
      <ha-input
        ref="nameInput"
        type="text"
        appearance="material"
        :label.prop="t('hop_passport.name')"
        v-bind="{ 'accessible-label': t('hop_passport.name') }"
        :value.prop="facts.name"
        :invalid.prop="false"
        :required.prop="true"
        :disabled.prop="disabled"
        @input="facts.name = ($event.currentTarget as HTMLInputElement).value"
      />
    </label>
    <div v-if="card" class="selected-card">
      <div>
        <strong>{{ card.name }}</strong>
        <div v-if="card.countries.length">{{ card.countries.map(countryName).join(", ") }}</div>
        <div v-if="catalogAA">{{ t("hop_passport.catalog_aa") }} {{ catalogAA }}</div>
      </div>
      <ha-icon-button
        ref="searchButton"
        :path="searchIndicator ? '' : pencilIcon"
        :label="t('hop_passport.search')"
        :title="t('hop_passport.search')"
        :disabled.prop="disabled || searching || !facts.name.trim()"
        @click="search"
      >
        <ha-spinner v-if="searchIndicator" aria-hidden="true" />
      </ha-icon-button>
      <ha-button type="button" appearance="plain" :disabled.prop="disabled" @click="select(null)">
        {{ t("hop_passport.remove_card") }}
      </ha-button>
    </div>
    <div v-else class="actions">
      <ha-button
        type="button"
        appearance="outlined"
        ref="searchButton"
        :loading.prop="searchIndicator"
        :disabled.prop="disabled || searching || !facts.name.trim()"
        @click="search"
      >
        {{ t("hop_passport.search") }}
      </ha-button>
    </div>
    <p v-if="searchFailed" role="alert">{{ t("hop_passport.refused") }}</p>
    <div v-if="list">
      <p v-if="!list.length">{{ t("hop_passport.no_matches") }}</p>
      <p v-else-if="list.length > 1">{{ t("hop_passport.ambiguous") }}</p>
      <ha-list-base v-if="list.length" :aria-label="t('hop_passport.search')">
        <ul class="candidates" role="presentation">
          <li v-for="(candidate, index) in list" :key="candidate.key.slug" role="presentation">
            <ha-list-item-button :aria-disabled="disabled" @click="!disabled && select(candidate)">
              <span slot="headline" class="candidate-label">
                {{ candidate.name }}
                <template v-if="candidate.countries.length">
                  · {{ candidate.countries.map(countryName).join(", ") }}
                </template>
                <template v-if="list.filter((item) => item.name === candidate.name).length > 1">
                  · №{{ index + 1 }}
                </template>
              </span>
              <span slot="supporting-text">
                <template v-if="candidate.aa_pct.kind !== 'unknown'">
                  {{ t("hop_passport.catalog_aa") }} {{ catalogAlpha(candidate.aa_pct) }}
                </template>
                <span v-if="candidate.warning">{{ candidate.warning }}</span>
              </span>
            </ha-list-item-button>
          </li>
        </ul>
      </ha-list-base>
      <ha-button type="button" appearance="plain" @click="finishSearch">
        {{ t("ui.actions.cancel") }}
      </ha-button>
    </div>
    <div class="fields">
      <DecimalInput
        :value="aa"
        :label="t('hop_passport.label_aa')"
        unit="%"
        appearance="material"
        upgrade-ha-input
        :disabled="disabled"
        @input="aa = $event"
      />
      <PassportSelect
        :hass="hass"
        :label="t('hop_passport.form')"
        :value="form"
        :options="translatedOptions(['pellet', 'cone', 'unsupported'])"
        :disabled="disabled"
        @change="form = $event"
      />
      <label v-if="form === 'unsupported'">
        <ha-input
          type="text"
          appearance="material"
          :label.prop="t('hop_passport.form_label')"
          v-bind="{ 'accessible-label': t('hop_passport.form_label') }"
          :value.prop="formLabel"
          :invalid.prop="false"
          :required.prop="true"
          :disabled.prop="disabled"
          @input="formLabel = ($event.currentTarget as HTMLInputElement).value"
        />
      </label>
      <label>
        <ha-input
          type="text"
          appearance="material"
          :label.prop="t('hop_passport.origin')"
          v-bind="{ 'accessible-label': t('hop_passport.origin') }"
          :value.prop="place"
          :invalid.prop="false"
          :required.prop="false"
          :disabled.prop="disabled"
          @input="place = ($event.currentTarget as HTMLInputElement).value"
        />
      </label>
      <ha-button
        v-if="proposedPlace && !place.trim()"
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="place = proposedPlace"
      >
        {{ t("hop_passport.use_place") }} {{ proposedPlace }}
      </ha-button>
      <PassportSelect
        :hass="hass"
        :label="t('hop_passport.hemisphere')"
        :value="hemisphere"
        :options="translatedOptions(['north', 'south'])"
        :disabled="disabled"
        @change="hemisphere = $event"
      />
      <PassportSelect
        :hass="hass"
        :label="t('hop_passport.harvest')"
        :value="year"
        :options="harvestYears"
        :disabled="disabled"
        @change="year = $event"
      />
      <ha-button
        v-if="earliestYear !== 1"
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="showEarlierYears"
      >
        {{ t("hop_passport.earlier_years") }}
      </ha-button>
      <PassportDate
        v-for="entry in [
          ['industrial_packed', 'industrial'],
          ['retail_repacked', 'retail'],
          ['purchased', 'purchase'],
        ] as const"
        :key="entry[0]"
        :value="facts[entry[0]]"
        :label="t(`hop_passport.${entry[1]}`)"
        :clear-label="t('hop_passport.clear_date')"
        :format-hint="t('hop_passport.month_year')"
        @validity="dateValidity[entry[0]] = $event"
        :hint="entry[0] === 'retail_repacked' ? t('hop_passport.retail_date_hint') : undefined"
        :disabled="disabled"
        @change="
          (value) => {
            if (!value) delete facts[entry[0]];
            else facts[entry[0]] = value;
          }
        "
      />
    </div>
    <div
      v-if="showRetailTemperature || showHomeTemperature || facts.home_storage?.packaging"
      class="storage"
    >
      <span v-if="showRetailTemperature || showHomeTemperature">
        {{ t("hop_passport.storage_temperature") }}
      </span>
      <div v-if="showRetailTemperature || showHomeTemperature" class="storage-fields">
        <PassportSelect
          v-if="showRetailTemperature"
          :hass="hass"
          :label="t('hop_passport.retail_temp')"
          :value="String(facts.retail_storage?.temperature_c ?? '')"
          :options="temperatures([4, 12, 20])"
          :disabled="disabled"
          @change="setTemperature('retail_storage', $event)"
        />
        <PassportSelect
          v-if="showHomeTemperature"
          :hass="hass"
          :label="t('hop_passport.home_temp')"
          :value="String(facts.home_storage?.temperature_c ?? '')"
          :options="temperatures([-18, 4, 20])"
          :disabled="disabled"
          @change="setTemperature('home_storage', $event)"
        />
      </div>
      <PassportSelect
        v-if="facts.purchased || facts.home_storage?.packaging"
        :hass="hass"
        :label="t('hop_passport.home_packaging')"
        :value="facts.home_storage?.packaging ?? ''"
        :options="translatedOptions(['vacuum', 'air'])"
        :disabled="disabled"
        @change="setHomePackaging($event)"
      />
    </div>
    <p v-if="preview?.unavailable_reason || previewFailed" role="status">
      {{ t("hop_passport.aging_unavailable") }}.
      {{ issue ? t(`hop_passport.${issue}`) : "" }}
    </p>
    <p v-else-if="preview?.aging" role="status">
      {{ t("hop_passport.aging_estimate") }} ·
      {{ displayDay(preview.evaluated_on) }}
      · F
      {{ quantities.number(preview.aging.factor, "1", "hopAgingFactor") }}
      <template v-if="preview.aging.remaining_aa !== null">
        · {{ t("hop_passport.remaining_aa") }}
        {{ quantities.number(preview.aging.remaining_aa * 100, "%", "hopRemainingAlpha") }} %
      </template>
      <template v-else> · {{ t("hop_passport.unknown_aa") }}</template>
    </p>
    <ha-expansion-panel v-if="preview?.aging" :header="t('hop_passport.basis')">
      <div class="storage">
        <p v-if="!facts.retail_repacked">{{ t("hop_passport.unknown_repacking_basis") }}</p>
        <p>{{ t("hop_passport.month_basis") }}</p>
        <p>{{ t("hop_passport.storage_start") }} · {{ displayDay(preview.aging.start) }}</p>
        <p v-if="preview.aging.retail">
          {{ t("hop_passport.retail") }} · {{ displayDay(preview.aging.retail) }}
        </p>
        <p>{{ t("hop_passport.purchase") }} · {{ displayDay(preview.aging.purchase) }}</p>
        <p v-if="preview.aging.period_days[1] > 0">
          {{ t("hop_passport.retail_packaging") }} ·
          {{ t("hop_passport.retail_vacuum_assumption") }}
        </p>
        <p
          v-if="
            preview.aging.period_days[1] > 0 && facts.retail_storage?.temperature_c === undefined
          "
        >
          {{ t("hop_passport.retail_default") }}
        </p>
        <p
          v-if="preview.aging.period_days[2] > 0 && facts.home_storage?.temperature_c === undefined"
        >
          {{ t("hop_passport.home_default") }}
        </p>
        <p v-if="preview.aging.period_days[2] > 0 && !facts.home_storage?.packaging">
          {{ t("hop_passport.packaging_default") }}
        </p>
      </div>
    </ha-expansion-panel>
    <ha-selector
      v-if="selectorState === 'ready' && !nativeNotesFocused"
      :hass.prop="hass"
      :selector.prop="{ text: { multiline: true } }"
      :label.prop="t('hop_passport.notes')"
      name="notes"
      :required.prop="false"
      :value.prop="facts.notes ?? ''"
      :disabled.prop="disabled"
      @value-changed="
        facts.notes = typeof $event.detail?.value === 'string' ? $event.detail.value : ''
      "
    />
    <label v-else class="native-notes">
      <span>{{ t("hop_passport.notes") }}</span>
      <!-- ha-native-allow textarea | Keeps passport notes editable while the HA multiline selector is unavailable -->
      <textarea
        v-model="facts.notes"
        :disabled="disabled"
        @focus="nativeNotesFocused = true"
        @blur="nativeNotesFocused = false"
      />
    </label>

    <p v-if="observationRefreshed" role="status">
      {{
        t(
          refreshingObservation
            ? "hop_passport.observation_refreshing"
            : previewFailed
              ? "hop_passport.observation_manual_save"
              : "hop_passport.observation_refreshed",
        )
      }}
    </p>
    <p v-if="invalid && !checkedFacts" role="alert">{{ t("hop_passport.invalid") }}</p>
    <div class="actions">
      <ha-button
        type="button"
        variant="brand"
        :loading.prop="Boolean(saving || refreshIndicator)"
        :disabled.prop="disabled || refreshingObservation"
        @click="save"
        >{{ t("ui.actions.save") }}</ha-button
      >
      <ha-button
        type="button"
        appearance="plain"
        :disabled.prop="cancelDisabled ?? false"
        @click="emit('close')"
        >{{ t("ui.actions.cancel") }}</ha-button
      >
      <slot />
    </div>
  </div>
</template>

<style scoped>
.passport-editor,
.storage,
.storage-fields,
.fields,
label {
  display: grid;
  min-inline-size: 0;
  gap: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.fields {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  align-items: start;
}
.storage-fields {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr));
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
ha-input {
  display: block;
  min-inline-size: 0;
  inline-size: 100%;
}
.native-notes {
  padding-inline: var(--ha-space-2, 8px);
  background: var(--secondary-background-color);
  border-block-end: 1px solid var(--divider-color);
  border-start-start-radius: var(--ha-border-radius-sm, 4px);
  border-start-end-radius: var(--ha-border-radius-sm, 4px);
}
.native-notes:focus-within {
  border-block-end-color: var(--primary-color);
}
.native-notes span {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
textarea {
  box-sizing: border-box;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 44px;
  font: inherit;
  color: var(--primary-text-color);
  background: transparent;
  border: 0;
}
.selected-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ha-space-2, 8px);
}
.selected-card > div {
  flex: 1;
  min-inline-size: 0;
}
.candidates {
  margin: 0;
  padding: 0;
  list-style: none;
}
.candidate-label {
  display: block;
  white-space: normal;
  overflow-wrap: anywhere;
}
ha-button::part(base) {
  white-space: normal;
  overflow-wrap: anywhere;
}
h3,
p {
  margin: 0;
}
</style>
