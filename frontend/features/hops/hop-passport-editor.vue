<script setup lang="ts">
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import {
  computed,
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
}>();
const emit = defineEmits<{
  save: [facts: HopFacts, selection: HopSelection];
  close: [];
}>();
const nameInput = useTemplateRef<HTMLElement>("nameInput");
onMounted(() => nameInput.value?.focus({ preventScroll: true }));
const { state: selectorState } = useHaComponents(
  () => ["selector"],
  () => props.hass,
);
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
const place = ref(facts.growing_origin?.place ?? "");
const hemisphere = ref<"north" | "south" | "">(facts.growing_origin?.hemisphere ?? "");
const form = ref<NonNullable<HopFacts["form"]>["kind"] | "">(facts.form?.kind ?? "");
const formLabel = ref(facts.form?.kind === "unsupported" ? facts.form.label : "");
const selection = ref<HopSelection>(undefined);
const chosen = ref<HopCandidate>();
const list = ref<HopCandidate[]>();
const searching = ref(false);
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

function select(card: HopCandidate | null) {
  chosen.value = card ?? undefined;
  selection.value = card?.key ?? null;
}

const card = computed(() =>
  selection.value === undefined ? existing?.catalog?.card : chosen.value,
);
const catalogAA = computed(() => {
  const value = card.value?.aa_pct;
  if (value?.kind === "point") return `${format.value(value.value)} %`;
  if (value?.kind === "range") return `${format.value(value.min)}–${format.value(value.max)} %`;
  return undefined;
});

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
      (date) =>
        date &&
        (!validCalendar(date.value) || date.value.length !== (date.precision === "month" ? 7 : 10)),
    )
  )
    return undefined;
  if (number === undefined) delete result.declared_aa_pct;
  else result.declared_aa_pct = number;
  if (year.value)
    result.harvest_year = {
      value: harvest,
      source:
        harvest === existing?.facts.harvest_year?.value
          ? existing.facts.harvest_year.source
          : "reported",
    };
  else delete result.harvest_year;
  const previousOrigin = existing?.facts.growing_origin;
  if (
    previousOrigin?.place === place.value &&
    previousOrigin.hemisphere === (hemisphere.value || undefined)
  ) {
    result.growing_origin = previousOrigin;
  } else if (place.value.trim()) {
    result.growing_origin = {
      place: place.value.trim(),
      source: "reported",
      ...(hemisphere.value ? { hemisphere: hemisphere.value } : {}),
    };
  } else delete result.growing_origin;
  const previousForm = existing?.facts.form;
  if (
    previousForm?.kind === form.value &&
    (previousForm.kind !== "unsupported" || previousForm.label === formLabel.value)
  ) {
    result.form = previousForm;
  } else if (form.value === "unsupported") {
    result.form = { kind: form.value, label: formLabel.value.trim(), source: "reported" };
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
  () =>
    !facts.retail_repacked ||
    preview.value?.aging?.period_days[1] === 0 ||
    (facts.retail_repacked.precision === "day" &&
      facts.purchased?.precision === "day" &&
      facts.retail_repacked.value === facts.purchased.value),
);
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
  const data = checkedFacts.value;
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
  <div class="passport-editor">
    <h3>{{ t(passport ? "hop_passport.edit" : "hop_passport.new") }}</h3>
    <label>
      {{ t("hop_passport.name") }}
      <ha-input
        ref="nameInput"
        type="text"
        appearance="outlined"
        v-bind="{ 'accessible-label': t('hop_passport.name') }"
        :value.prop="facts.name"
        :invalid.prop="false"
        :required.prop="true"
        :disabled.prop="disabled"
        @input="facts.name = ($event.currentTarget as HTMLInputElement).value"
      />
    </label>
    <div class="actions">
      <ha-button
        type="button"
        appearance="outlined"
        :disabled.prop="disabled || searching || !facts.name.trim()"
        @click="search"
      >
        {{ t("hop_passport.search") }}
      </ha-button>
      <ha-button
        v-if="card"
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="select(null)"
      >
        {{ t("hop_passport.no_card") }}
      </ha-button>
    </div>
    <p v-if="searching" role="status">{{ t("ui.states.loading") }}</p>
    <p v-if="searchFailed" role="alert">{{ t("hop_passport.refused") }}</p>
    <div v-if="list">
      <p v-if="!list.length">{{ t("hop_passport.no_matches") }}</p>
      <p v-else-if="list.length > 1">{{ t("hop_passport.ambiguous") }}</p>
      <div v-for="candidate in list" :key="candidate.key.slug" class="candidate">
        <ha-button
          type="button"
          appearance="outlined"
          :disabled.prop="disabled"
          @click="select(candidate)"
        >
          <span class="candidate-label">
            {{ candidate.name }}
            <template v-if="candidate.countries.length">
              · {{ candidate.countries.join(", ") }}</template
            >
            · {{ candidate.key.slug }}
          </span>
        </ha-button>
        <span v-if="candidate.warning">{{ candidate.warning }}</span>
      </div>
    </div>
    <p v-if="card">
      {{ t("hop_passport.suggestion") }} · {{ card.name }}
      <template v-if="catalogAA"> · {{ t("hop_passport.catalog_aa") }} {{ catalogAA }}</template>
    </p>
    <p v-else>{{ t("hop_passport.no_card") }}</p>
    <div class="fields">
      <DecimalInput
        :value="aa"
        :label="t('hop_passport.label_aa')"
        unit="%"
        upgrade-ha-input
        :helper="!aa.trim() ? t('hop_passport.unknown_aa') : undefined"
        :disabled="disabled"
        @input="aa = $event"
      />
      <div class="field-stack">
        <label>
          {{ t("hop_passport.harvest") }}
          <ha-input
            type="text"
            appearance="outlined"
            v-bind="{ 'accessible-label': t('hop_passport.harvest') }"
            :value.prop="year"
            :invalid.prop="false"
            :required.prop="false"
            :disabled.prop="disabled"
            @input="year = ($event.currentTarget as HTMLInputElement).value"
          />
        </label>
      </div>
      <PassportDate
        v-for="entry in [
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
            else if (entry[0] === 'retail_repacked') facts.retail_repacked = value;
            else if (value.source !== 'retail_manufacture_assumption')
              facts.purchased = { ...value, source: value.source };
          }
        "
      />
      <div v-if="!retailZero || facts.retail_storage?.temperature_c !== undefined">
        <PassportSelect
          :hass="hass"
          :label="t('hop_passport.retail_temp')"
          :value="String(facts.retail_storage?.temperature_c ?? '')"
          :options="temperatures([4, 12, 20])"
          :disabled="disabled"
          @change="setTemperature('retail_storage', $event)"
        />
        <p v-if="!retailZero && facts.retail_storage?.temperature_c === undefined">
          {{ t("hop_passport.retail_default") }}
        </p>
      </div>
      <p v-if="retailZero">{{ t("hop_passport.zero_retail") }}</p>
      <div v-if="facts.purchased || facts.home_storage?.temperature_c !== undefined">
        <PassportSelect
          :hass="hass"
          :label="t('hop_passport.home_temp')"
          :value="String(facts.home_storage?.temperature_c ?? '')"
          :options="temperatures([-18, 4, 20])"
          :disabled="disabled"
          @change="setTemperature('home_storage', $event)"
        />
        <p v-if="facts.home_storage?.temperature_c === undefined">
          {{ t("hop_passport.home_default") }}
        </p>
      </div>
    </div>
    <p v-if="preview?.unavailable_reason || previewFailed" role="status">
      {{ t("hop_passport.aging_unavailable") }}.
      {{ issue ? t(`hop_passport.${issue}`) : "" }}
    </p>
    <p v-else-if="preview?.aging" role="status">
      {{ t("hop_passport.aging_estimate") }} · {{ preview.evaluated_on }} · F
      {{ quantities.number(preview.aging.factor, "1", "hopAgingFactor") }}
      <template v-if="preview.aging.remaining_aa !== null">
        · {{ t("hop_passport.remaining_aa") }}
        {{ quantities.number(preview.aging.remaining_aa * 100, "%", "hopRemainingAlpha") }} %
      </template>
    </p>
    <template v-if="preview?.aging">
      <p v-if="preview.aging.purchase">{{ t("hop_passport.month_basis") }}</p>
      <p v-if="facts.retail_repacked?.source === 'retail_manufacture_assumption'">
        {{ t("hop_passport.retail_manufacture_assumption") }}
      </p>
      <p v-if="preview.aging.period_days[1] > 0">
        {{ t("hop_passport.retail_packaging") }} ·
        {{
          facts.retail_storage?.packaging
            ? t(`hop_passport.${facts.retail_storage.packaging}`)
            : t("hop_passport.retail_vacuum_assumption")
        }}
      </p>
    </template>
    <ha-expansion-panel :header="t('hop_passport.more')">
      <div class="fields">
        <PassportSelect
          :hass="hass"
          :label="t('hop_passport.form')"
          :value="form"
          :options="translatedOptions(['pellet', 'cone', 'unsupported'])"
          :disabled="disabled"
          @change="form = $event"
        />
        <label v-if="form === 'unsupported'">
          {{ t("hop_passport.form_label") }}
          <ha-input
            type="text"
            appearance="outlined"
            v-bind="{ 'accessible-label': t('hop_passport.form_label') }"
            :value.prop="formLabel"
            :invalid.prop="false"
            :required.prop="true"
            :disabled.prop="disabled"
            @input="formLabel = ($event.currentTarget as HTMLInputElement).value"
          />
        </label>
        <label>
          {{ t("hop_passport.origin") }}
          <ha-input
            type="text"
            appearance="outlined"
            v-bind="{ 'accessible-label': t('hop_passport.origin') }"
            :value.prop="place"
            :invalid.prop="false"
            :required.prop="false"
            :disabled.prop="disabled"
            @input="place = ($event.currentTarget as HTMLInputElement).value"
          />
        </label>
        <PassportSelect
          :hass="hass"
          :label="t('hop_passport.hemisphere')"
          :value="hemisphere"
          :options="translatedOptions(['north', 'south'])"
          :disabled="disabled"
          @change="hemisphere = $event"
        />
        <PassportDate
          :clear-label="t('hop_passport.clear_date')"
          :format-hint="t('hop_passport.month_year')"
          @validity="dateValidity.industrial_packed = $event"
          :label="t('hop_passport.industrial')"
          :value="facts.industrial_packed"
          :disabled="disabled"
          @change="
            (value) => {
              if (!value) delete facts.industrial_packed;
              else if (value.source !== 'retail_manufacture_assumption')
                facts.industrial_packed = { ...value, source: value.source };
            }
          "
        />
        <label>
          {{ t("hop_passport.observed") }}
          <!-- ha-native-allow input[type=date] | T15 native civil date for the alpha observation -->
          <input v-model="facts.observed_on" type="date" :disabled="disabled" />
        </label>
        <PassportSelect
          v-if="facts.purchased || facts.home_storage?.packaging"
          :hass="hass"
          :label="t('hop_passport.home_packaging')"
          :value="facts.home_storage?.packaging ?? ''"
          :options="translatedOptions(['vacuum', 'air'])"
          :disabled="disabled"
          @change="setHomePackaging($event)"
        />
        <p
          v-if="
            (!retailZero && !facts.retail_storage?.packaging) ||
            (facts.purchased && !facts.home_storage?.packaging)
          "
        >
          {{ t("hop_passport.packaging_default") }}
        </p>
      </div>
      <ha-selector
        v-if="selectorState === 'ready'"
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
      <label v-else>
        {{ t("hop_passport.notes") }}
        <!-- ha-native-allow textarea | Keeps passport notes editable while the HA multiline selector is unavailable -->
        <textarea v-model="facts.notes" :disabled="disabled" />
      </label>
    </ha-expansion-panel>
    <p v-if="invalid && !checkedFacts" role="alert">{{ t("hop_passport.invalid") }}</p>
    <div class="actions">
      <ha-button type="button" variant="brand" :disabled.prop="disabled" @click="save">{{
        t("ui.actions.save")
      }}</ha-button>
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
.fields,
.field-stack,
label,
.candidate {
  display: grid;
  min-inline-size: 0;
  gap: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.fields {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  align-items: start;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
input,
textarea {
  box-sizing: border-box;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 44px;
  font: inherit;
  color: var(--primary-text-color);
  background: var(--card-background-color);
}
.candidate ha-button {
  justify-self: start;
  max-inline-size: 100%;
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
