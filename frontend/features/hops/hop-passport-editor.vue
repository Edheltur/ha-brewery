<script setup lang="ts">
import countrySchema from "../../../custom_components/brewery/schemas/hop-package.json";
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
  type HopDate,
  type HopFacts,
  type HopPassport,
  type HopSelection,
} from "./hop-passport";

const props = defineProps<{
  hass: HomeAssistant;
  passport?: HopPassport;
  initialName?: string;
  disabled: boolean;
  cancelDisabled?: boolean;
  saving?: boolean;
  saveDisabled?: boolean;
}>();
const emit = defineEmits<{
  save: [facts: HopFacts, selection: HopSelection];
  close: [];
}>();
const nameInput = useTemplateRef<HTMLElement>("nameInput");
const editorHost = useTemplateRef<HTMLElement>("editorHost");
const searchButton = useTemplateRef<HTMLElement>("searchButton");
onMounted(() => nameInput.value?.focus({ preventScroll: true }));
const { state: textInputsState } = useHaComponents(
  () => ["textInputs"],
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
    : {
        name: props.initialName ?? "",
        observed_on: passportDateToday(props.hass.config?.time_zone),
      },
);
const aa = ref(facts.declared_aa_pct === undefined ? "" : format.value(facts.declared_aa_pct));
const year = ref(facts.harvest_year?.value.toString() ?? "");
const currentYear = computed(() =>
  Number(
    (existing ? passportDateToday(props.hass.config?.time_zone) : facts.observed_on).slice(0, 4),
  ),
);
const harvestYears = computed(() => {
  const current = currentYear.value;
  const first = Math.max(1, current - 15);
  const years = Array.from({ length: current - first + 1 }, (_, index) => current - index);
  return [
    { value: "", label: t("hop_passport.unknown") },
    ...years.map((value) => ({ value: String(value), label: String(value) })),
  ];
});
const countryPicker = useTemplateRef<HTMLElement>("countryPicker");
type CountryCode = NonNullable<NonNullable<HopFacts["growing_origin"]>["country_code"]>;
function isCountryCode(value: string): value is CountryCode {
  return countrySchema.$defs.HopCountryCode.enum.includes(value);
}
const country = ref<CountryCode | "">(facts.growing_origin?.country_code ?? "");
let countryEdited = Boolean(existing);
const automaticHemisphere = computed(() => {
  const { NorthernHopCountry, SouthernHopCountry } = countrySchema.$defs;
  if (NorthernHopCountry.enum.includes(country.value)) return "north";
  if (SouthernHopCountry.enum.includes(country.value)) return "south";
  return undefined;
});
const clearIcon =
  "M18 7.41 16.59 6 12 10.59 7.41 6 6 7.41 10.59 12 6 16.59 7.41 18 12 13.41 16.59 18 18 16.59 13.41 12z";
const unlinkIcon =
  "M17 7h-3v2h3a3 3 0 0 1 0 6h-1l2 2a5 5 0 0 0-1-10M3.3 2 2 3.3l4 4A5 5 0 0 0 7 17h3v-2H7a3 3 0 0 1 .7-5.9l11 11L20 18.8 3.3 2z";
function clearCountry() {
  changeCountry("");
  countryPicker.value?.focus();
}
function changeCountry(value: string) {
  countryEdited = true;
  setCountry(value);
}
function setDate(key: "purchased" | "industrial_packed" | "retail_repacked", value?: HopDate) {
  if (!value) delete facts[key];
  else if (key === "purchased" && value.precision === "day") facts[key] = value;
  else if (key !== "purchased" && value.precision === "month") facts[key] = value;
}
function setCountry(value: string) {
  if (value === country.value) return;
  country.value = isCountryCode(value) ? value : "";
  hemisphere.value = "";
}
const { state: countryPickerState } = useHaComponents(
  () => ["countryPicker"],
  () => props.hass,
  () => editorHost.value,
);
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
  if (card && !countryEdited) {
    const [name] = card.countries;
    setCountry(
      card.countries.length === 1 && Object.hasOwn(catalogCountries, name)
        ? catalogCountries[name]
        : "",
    );
  }
}

const card = computed(() =>
  selection.value === undefined ? existing?.catalog?.card : chosen.value,
);
const catalogCountries: Readonly<Record<string, string>> = {
  "Afrique du Sud": "ZA",
  Allemagne: "DE",
  Argentine: "AR",
  Australie: "AU",
  Belgique: "BE",
  Canada: "CA",
  Danemark: "DK",
  France: "FR",
  Japon: "JP",
  "Nouvelle-Zélande": "NZ",
  Pologne: "PL",
  "Royaume-Uni": "GB",
  Russie: "RU",
  "République tchèque": "CZ",
  Serbie: "RS",
  Slovénie: "SI",
  Suisse: "CH",
  "États-Unis": "US",
};
const regionNames = computed(
  () =>
    new Intl.DisplayNames(props.hass.language.replaceAll("_", "-"), {
      type: "region",
      fallback: "none",
    }),
);
function localizedCountry(value: string) {
  return Object.hasOwn(catalogCountries, value)
    ? regionNames.value.of(catalogCountries[value])
    : undefined;
}
function countryName(value: string) {
  return localizedCountry(value) ?? value;
}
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
    (form.value === "unsupported" && !formLabel.value.trim()) ||
    (result.purchased &&
      (!validCalendar(result.purchased.value) || result.purchased.value.length !== 10)) ||
    [result.industrial_packed, result.retail_repacked].some(
      (date) => date && (!validCalendar(date.value) || date.value.length !== 7),
    )
  )
    return undefined;
  if (number === undefined) delete result.declared_aa_pct;
  else result.declared_aa_pct = number;
  if (year.value) result.harvest_year = { value: harvest, source: "reported" };
  else delete result.harvest_year;
  const manual = automaticHemisphere.value ? "" : hemisphere.value;
  if (country.value || manual) {
    result.growing_origin = {
      ...(country.value ? { country_code: country.value } : {}),
      ...(manual ? { hemisphere: manual } : {}),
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
const settledPreview = ref<{ result: Preview; facts: HopFacts }>();
const preview = computed(() => settledPreview.value?.result);
const previewFacts = computed(() => settledPreview.value?.facts);
const previewPending = ref(false);
const previewSpinner = ref(false);
const previewFailed = ref(false);
const observationRefreshed = ref(false);
const refreshingObservation = computed(
  () => observationRefreshed.value && Boolean(checkedFacts.value) && previewPending.value,
);
const issue = computed(() => hopAgingReason(preview.value?.unavailable_reason));
watch(
  [checkedFacts, selection, () => props.disabled, () => props.hass.connection],
  ([data, key, disabled], _, cleanup) => {
    previewFailed.value = false;
    previewSpinner.value = false;
    previewPending.value = Boolean(data && !disabled);
    if (!data || disabled) return;
    const spinner = setTimeout(() => {
      previewSpinner.value = true;
    }, 500);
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
        if (current) settledPreview.value = { result, facts: data };
      } catch {
        if (current) {
          settledPreview.value = undefined;
          previewFailed.value = true;
        }
      } finally {
        if (current) {
          clearTimeout(spinner);
          previewSpinner.value = false;
          previewPending.value = false;
        }
      }
    }, 350);
    cleanup(() => {
      current = false;
      clearTimeout(timer);
      clearTimeout(spinner);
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
function setNotes(value: string) {
  if (value !== (facts.notes ?? "")) facts.notes = value;
}
function setHomePackaging(value: "" | "vacuum" | "air") {
  const next: { packaging?: "vacuum" | "air" } = { ...facts.home_storage };
  if (value) next.packaging = value;
  else delete next.packaging;
  facts.home_storage = next;
}
function save() {
  if (props.disabled || props.saveDisabled) return;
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
  if (previewPending.value) return;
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
      <ha-icon-button
        :path="unlinkIcon"
        :label="t('hop_passport.remove_card')"
        :title="t('hop_passport.remove_card')"
        :disabled.prop="disabled"
        @click="select(null)"
      />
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
      <div class="country-row">
        <ha-country-picker
          v-if="countryPickerState === 'ready'"
          ref="countryPicker"
          :label.prop="t('hop_passport.origin')"
          :value.prop="country || undefined"
          :disabled.prop="disabled"
          @value-changed="
            changeCountry(($event as CustomEvent<{ value?: string }>).detail.value ?? '')
          "
        />
        <span v-else>{{ t("hop_passport.origin") }}</span>
        <ha-icon-button
          :path="clearIcon"
          :label="t('hop_passport.clear_country')"
          :title="t('hop_passport.clear_country')"
          :disabled.prop="disabled || !country"
          @click="clearCountry"
        />
      </div>
      <PassportSelect
        v-if="!automaticHemisphere"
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
        :precision="entry[0] === 'purchased' ? 'day' : 'month'"
        :format-hint="
          t(entry[0] === 'purchased' ? 'hop_passport.calendar_day' : 'hop_passport.month_year')
        "
        @validity="dateValidity[entry[0]] = $event"
        :hint="entry[0] === 'retail_repacked' ? t('hop_passport.retail_date_hint') : undefined"
        :disabled="disabled"
        @change="setDate(entry[0], $event)"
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
    <div class="estimate-row">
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
      <span v-else></span>
      <ha-spinner v-if="previewSpinner" aria-hidden="true" />
    </div>
    <ha-expansion-panel v-if="preview?.aging && previewFacts" :header="t('hop_passport.basis')">
      <div class="storage">
        <p v-if="!previewFacts.retail_repacked">{{ t("hop_passport.unknown_repacking_basis") }}</p>
        <p v-if="preview.aging.reported_intervals.length">{{ t("hop_passport.month_basis") }}</p>
        <p>{{ t("hop_passport.storage_start") }} · {{ displayDay(preview.aging.start) }}</p>
        <p v-if="preview.aging.retail">
          {{ t("hop_passport.retail") }} · {{ displayDay(preview.aging.retail) }}
        </p>
        <p>{{ t("hop_passport.purchase") }} · {{ displayDay(preview.aging.purchase) }}</p>
        <p>
          {{ t("hop_passport.in_store") }} ·
          {{ previewFacts.retail_storage?.temperature_c ?? "+4" }} °C
          <template v-if="previewFacts.retail_storage?.temperature_c === undefined"
            >({{ t("hop_passport.assumption") }})</template
          >
          · {{ t("hop_passport.retail_vacuum_assumption") }}
        </p>
        <p>
          {{ t("hop_passport.at_home") }} ·
          {{ previewFacts.home_storage?.temperature_c ?? "−18" }} °C
          <template v-if="previewFacts.home_storage?.temperature_c === undefined"
            >({{ t("hop_passport.assumption") }})</template
          >
          · {{ t(`hop_passport.${previewFacts.home_storage?.packaging ?? "vacuum"}`) }}
          <template v-if="!previewFacts.home_storage?.packaging"
            >({{ t("hop_passport.assumption") }})</template
          >
        </p>
      </div>
    </ha-expansion-panel>
    <ha-textarea
      v-if="textInputsState === 'ready' && !nativeNotesFocused"
      :label.prop="t('hop_passport.notes')"
      :value.prop="facts.notes ?? ''"
      :disabled.prop="disabled"
      @input="setNotes(($event.currentTarget as HTMLTextAreaElement).value)"
    />
    <label v-else class="native-notes">
      <span>{{ t("hop_passport.notes") }}</span>
      <!-- ha-native-allow textarea | Keeps passport notes editable while the HA textarea is unavailable -->
      <textarea
        v-model="facts.notes"
        :disabled="disabled"
        @focus="nativeNotesFocused = true"
        @blur="nativeNotesFocused = false"
      />
    </label>

    <p v-if="observationRefreshed && !refreshingObservation" role="status">
      {{
        t(
          previewFailed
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
        :loading.prop="Boolean(saving)"
        :disabled.prop="disabled || saveDisabled || previewPending"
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
.estimate-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 16px;
  gap: var(--ha-space-2, 8px);
  align-items: center;
}
.estimate-row ha-spinner {
  --ha-spinner-size: 16px;
  grid-column: 2;
}
.country-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
.country-row > :first-child {
  /* Home Assistant's country picker has a 200px minimum. */
  flex: 1 1 200px;
  min-inline-size: 0;
}
.selected-card {
  display: flex;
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
