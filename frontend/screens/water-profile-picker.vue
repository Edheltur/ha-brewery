<script setup lang="ts">
import { computed, ref, shallowReactive, shallowRef, useId, watch } from "vue";
import DecimalInput from "../forms/decimal-input.vue";
import { parseDecimal } from "../forms/form-values";
import { createQuantityFormatter } from "../quantity-format";
import { recipeCatalog } from "../recipe-catalog-api";
import { ions, ionScales } from "../water-ions";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi } from "./recipe-screen-ui";
import { recognizeProfile, sameTargets, type Targets } from "./water-profile-selection";

type Water = NonNullable<RecipeResult["water"]>;
const props = defineProps<{ water: Water; disabled: boolean; saveDisabled?: boolean }>();
const emit = defineEmits<{ save: [targets?: Targets]; cancel: [] }>();
const { hass, i18n } = useRecipeScreenUi();
const id = useId();
const tabs = ["functional", "historical", "custom"] as const;
type Tab = (typeof tabs)[number];

const photos = import.meta.glob<string>("../assets/cities/*.webp", {
  eager: true,
  import: "default",
  query: "?url",
});
const failedPhotos = ref(new Set<string>());
const matrix = [
  ["pale_malty", "balanced_pale", "pale_hoppy"],
  ["amber_malty", "balanced_amber", "amber_hoppy"],
  ["dark_malty", "balanced_dark", "dark_hoppy"],
] as const;
const rowLabels = ["pale", "amber", "dark"] as const;
const columnLabels = ["malty", "balanced", "hoppy"] as const;

const recognized = recognizeProfile(props.water.targets, props.water.catalog);
const initialTab =
  recognized?.kind ?? (Object.keys(props.water.targets).length ? "custom" : "functional");
const tab = ref<Tab>(initialTab);
const selected = ref(recognized?.name ?? (initialTab === "custom" ? "custom" : undefined));
const targets = shallowRef<Targets>(props.water.targets);
const draftSelected = ref(selected.value === "custom");
const selectedTargetsInvalid = ref(false);
const draft = shallowRef<Partial<Record<(typeof ions)[number], string>>>();
const authorIndex = ref(0);
const readingWidths = shallowReactive<Partial<Record<(typeof ions)[number], number>>>({});
const format = computed(() =>
  createQuantityFormatter(
    i18n.value,
    hass.value?.language ?? "en",
    hass.value?.locale?.number_format,
  ),
);
const exactDecimal = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 17,
});
const catalog = computed(() =>
  props.water.catalog.map((entry) => ({
    ...entry,
    title: i18n.value.translateOptional(`water_profiles.${entry.name}.title`) ?? entry.name,
    description: i18n.value.translateOptional(`water_profiles.${entry.name}.description`),
  })),
);
type Entry = (typeof catalog.value)[number];
const functional = computed(() => catalog.value.filter((entry) => entry.kind === "functional"));
const historical = computed(() => catalog.value.filter((entry) => entry.kind === "historical"));
const rows = computed(() =>
  matrix.map((row) => row.map((name) => functional.value.find((entry) => entry.name === name))),
);
const other = computed(() =>
  functional.value.filter((entry) => !rows.value.some((row) => row.includes(entry))),
);
const selectedProfile = computed(() => catalog.value.find(({ name }) => name === selected.value));

function copyToDraft(values: Targets) {
  draft.value = Object.fromEntries(
    ions.flatMap((ion) =>
      values[ion] === undefined ? [] : [[ion, exactDecimal.format(values[ion])]],
    ),
  );
}

function openTab(next: Tab) {
  tab.value = next;
  if (next === "custom" && !draft.value) copyToDraft(targets.value);
}
openTab(initialTab);

function changeTab(event: KeyboardEvent) {
  const index = tabs.indexOf(tab.value);
  const next = {
    ArrowLeft: tabs[(index + tabs.length - 1) % tabs.length],
    ArrowRight: tabs[(index + 1) % tabs.length],
    Home: tabs[0],
    End: tabs[tabs.length - 1],
  }[event.key];
  if (!next || props.disabled) return;
  event.preventDefault();
  openTab(next);
  (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`[id="${id}-${next}"]`)?.focus();
}

function choose(entry: Entry) {
  if (selected.value === entry.name) return;
  selected.value = entry.name;
  draftSelected.value = false;
  targets.value = entry.values;
  selectedTargetsInvalid.value = false;
}

const custom = computed(() => {
  const values: Targets = {};
  const invalid = new Set<(typeof ions)[number]>();
  for (const ion of ions) {
    const raw = draft.value?.[ion]?.trim();
    if (!raw) continue;
    const value = parseDecimal(raw);
    if (value === undefined || value < 0) invalid.add(ion);
    else values[ion] = value;
  }
  return { values, invalid };
});

function edit(ion: (typeof ions)[number], raw: string) {
  if (raw === (draft.value?.[ion] ?? "")) return;
  draft.value = { ...draft.value, [ion]: raw };
  chooseCustom();
}

function chooseCustom() {
  selected.value = "custom";
  draftSelected.value = true;
  targets.value = custom.value.values;
  selectedTargetsInvalid.value = !customReady.value;
}

function copyAuthor() {
  copyToDraft(props.water.author[authorIndex.value].values);
  draftSelected.value = false;
}

const customReady = computed(
  () => !custom.value.invalid.size && Object.keys(custom.value.values).length > 0,
);
const diagnosis = shallowRef<Targets>();
const status = ref<"insufficient" | "checking" | "reachable" | "unreachable" | "unavailable">(
  "insufficient",
);
watch(
  [
    () => (tab.value === "custom" && customReady.value ? custom.value.values : undefined),
    () => hass.value?.callWS,
  ],
  ([values], _, onCleanup) => {
    diagnosis.value = undefined;
    const client = hass.value;
    if (!values || !client) {
      status.value = "insufficient";
      return;
    }
    status.value = "checking";
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const result = await recipeCatalog(client).diagnoseWaterTargets(values);
        if (stale) return;
        diagnosis.value = result;
        status.value = Object.keys(result).length ? "unreachable" : "reachable";
      } catch {
        if (!stale) status.value = "unavailable";
      }
    }, 250);
    onCleanup(() => {
      stale = true;
      clearTimeout(timer);
    });
  },
  { immediate: true },
);

function save() {
  if (props.disabled || props.saveDisabled || selectedTargetsInvalid.value) return;
  const values = targets.value;
  emit("save", sameTargets(values, props.water.targets) ? undefined : values);
}

function quantity(value: number | undefined, precise = false) {
  return value === undefined
    ? "—"
    : format.value.quantity({ value, unit: "mg/l" }, precise ? "source" : "waterProfile");
}

function photo(name: string) {
  return failedPhotos.value.has(name) ? undefined : photos[`../assets/cities/${name}.webp`];
}
</script>

<template>
  <form class="picker" :lang="hass?.language" @submit.prevent>
    <div
      class="tabs"
      role="tablist"
      :aria-label="i18n.t('water.profiles.select')"
      @keydown="changeTab"
    >
      <button
        v-for="name in tabs"
        :id="`${id}-${name}`"
        :key="name"
        type="button"
        role="tab"
        :disabled="disabled"
        :tabindex="tab === name ? 0 : -1"
        :aria-selected="tab === name"
        :aria-controls="`${id}-panel`"
        @click="openTab(name)"
      >
        {{ i18n.t(`water.profiles.${name}`) }}
      </button>
    </div>

    <div :id="`${id}-panel`" role="tabpanel" :aria-labelledby="`${id}-${tab}`">
      <span :id="`${id}-recommended`" class="visually-hidden">{{
        i18n.t("water.messages.profile_matches_style")
      }}</span>
      <div v-if="tab === 'functional'" role="radiogroup" :aria-labelledby="`${id}-functional`">
        <div class="matrix">
          <span></span>
          <strong v-for="column in columnLabels" :key="column" class="column-label">{{
            i18n.t(`water.profiles.${column}`)
          }}</strong>
          <template v-for="(row, index) in rows" :key="index">
            <strong class="row-label">{{ i18n.t(`water.profiles.${rowLabels[index]}`) }}</strong>
            <template v-for="(entry, column) in row" :key="column">
              <label v-if="entry" class="tile cell" :class="`row-${index}`">
                <input
                  class="visually-hidden"
                  type="radio"
                  :name="id"
                  :aria-label="entry.title"
                  :aria-describedby="entry.matches_style ? `${id}-recommended` : undefined"
                  :checked="selected === entry.name"
                  :disabled="disabled"
                  @change="choose(entry)"
                />
                <span v-if="column !== 2" class="malt" aria-hidden="true"
                  ><ha-icon icon="mdi:barley"
                /></span>
                <span v-if="column !== 0" class="hop" aria-hidden="true"
                  ><ha-icon icon="mdi:hops"
                /></span>
                <span
                  v-if="entry.matches_style"
                  class="star"
                  aria-hidden="true"
                  :title="i18n.t('water.messages.profile_matches_style')"
                  >★</span
                >
              </label>
              <span v-else></span>
            </template>
          </template>
        </div>
        <div v-if="other.length" class="special">
          <label v-for="entry in other" :key="entry.name" class="tile">
            <input
              class="visually-hidden"
              type="radio"
              :name="id"
              :checked="selected === entry.name"
              :disabled="disabled"
              :aria-describedby="entry.matches_style ? `${id}-recommended` : undefined"
              @change="choose(entry)"
            />
            <strong>{{ entry.title }}</strong>
            <span
              v-if="entry.matches_style"
              class="star"
              aria-hidden="true"
              :title="i18n.t('water.messages.profile_matches_style')"
              >★</span
            >
          </label>
        </div>
      </div>

      <div
        v-else-if="tab === 'historical'"
        class="cities"
        role="radiogroup"
        :aria-labelledby="`${id}-historical`"
      >
        <label v-for="entry in historical" :key="entry.name" class="tile city">
          <input
            class="visually-hidden"
            type="radio"
            :name="id"
            :checked="selected === entry.name"
            :disabled="disabled"
            :aria-labelledby="`${id}-${entry.name}-title`"
            :aria-describedby="
              [
                entry.description && `${id}-${entry.name}-description`,
                entry.matches_style && `${id}-recommended`,
              ]
                .filter(Boolean)
                .join(' ') || undefined
            "
            @change="choose(entry)"
          />
          <span class="thumbnail" aria-hidden="true">
            <img
              v-if="photo(entry.name)"
              :src="photo(entry.name)"
              alt=""
              loading="lazy"
              @error="failedPhotos.add(entry.name)"
            />
          </span>
          <span class="city-copy">
            <strong :id="`${id}-${entry.name}-title`">{{ entry.title }}</strong>
            <span v-if="entry.description" :id="`${id}-${entry.name}-description`">
              {{ entry.description }}
            </span>
          </span>
          <span
            v-if="entry.matches_style"
            class="star"
            aria-hidden="true"
            :title="i18n.t('water.messages.profile_matches_style')"
            >★</span
          >
        </label>
      </div>

      <div v-else class="custom">
        <div v-if="water.author.length" class="author">
          <label :for="`${id}-author`">{{ i18n.t("water.profiles.author") }}</label>
          <select :id="`${id}-author`" v-model="authorIndex" :disabled="disabled">
            <option v-for="(entry, index) in water.author" :key="index" :value="index">
              {{ entry.name }}
            </option>
          </select>
          <ha-button type="button" appearance="plain" :disabled.prop="disabled" @click="copyAuthor">
            {{ i18n.t("water.actions.copy_profile") }}
          </ha-button>
        </div>
        <div class="concentrations">
          <DecimalInput
            v-for="ion in ions"
            :key="ion"
            :field-id="`${id}-${ion}`"
            :label="i18n.t(`water.concentration_labels.${ion}`)"
            :unit="i18n.t('water.fields.concentration_unit')"
            :value="draft?.[ion] ?? ''"
            :disabled="disabled"
            :error="custom.invalid.has(ion) ? i18n.t('ui.form.invalid') : undefined"
            :described-by="`${id}-unit`"
            :style="{ '--reading-width': `${readingWidths[ion] ?? 0}px` }"
            @input="edit(ion, $event)"
            @reading-width="readingWidths[ion] = $event"
          />
        </div>
        <span :id="`${id}-unit`" class="visually-hidden">{{
          i18n.t("water.fields.concentration_unit")
        }}</span>
        <div class="diagnosis">
          <span role="status">{{ i18n.t(`water.messages.${status}`) }}</span>
          <ha-expansion-panel
            v-if="diagnosis && status === 'unreachable'"
            :header="i18n.t('water.profiles.deviations') ?? ''"
          >
            <ul>
              <li v-for="(actual, ion) in diagnosis" :key="ion">
                {{ ionScales[ion].symbol }} · {{ i18n.t("water.fields.target") }}
                {{ quantity(custom.values[ion]) }} · {{ i18n.t("water.fields.actual") }}
                {{ quantity(actual) }}
              </li>
            </ul>
          </ha-expansion-panel>
        </div>
        <span v-if="draftSelected" role="status">{{
          i18n.t("water.messages.custom_selected")
        }}</span>
        <ha-button
          v-else
          type="button"
          appearance="plain"
          :disabled.prop="disabled || !customReady"
          @click="chooseCustom"
        >
          {{ i18n.t("water.actions.apply_profile") }}
        </ha-button>
      </div>

      <section v-if="tab !== 'custom'" class="profile-summary" aria-live="polite">
        <div class="summary-title">
          <strong>{{
            selectedProfile?.title ??
            i18n.t(selected === "custom" ? "water.profiles.custom" : "water.messages.no_targets")
          }}</strong>
          <template v-if="tab === 'functional'">
            <strong
              v-for="entry in functional"
              :key="entry.name"
              class="summary-sizer"
              aria-hidden="true"
            >
              {{ entry.title }}
            </strong>
          </template>
        </div>
        <div v-if="tab === 'functional'" class="summary-description">
          <p
            v-for="entry in functional"
            :key="entry.name"
            :class="{ 'summary-sizer': selected !== entry.name }"
            :aria-hidden="selected !== entry.name ? true : undefined"
          >
            {{ entry.description }}
          </p>
        </div>
        <dl>
          <div v-for="ion in ions" :key="ion" class="reading">
            <dt>{{ ionScales[ion].symbol }}</dt>
            <dd>{{ quantity(targets[ion], true) }}</dd>
          </div>
        </dl>
      </section>
    </div>

    <div class="actions">
      <ha-button type="button" appearance="plain" :disabled.prop="disabled" @click="emit('cancel')">
        {{ i18n.t("ui.actions.cancel") }}
      </ha-button>
      <ha-button
        type="button"
        appearance="filled"
        @click="save"
        :disabled.prop="disabled || saveDisabled || selectedTargetsInvalid"
      >
        {{ i18n.t("ui.actions.save") }}
      </ha-button>
    </div>
  </form>
</template>

<style scoped>
.picker,
.custom,
.cities,
.special,
.concentrations {
  display: grid;
  gap: 8px;
}
.picker ha-button::part(button) {
  /* Keep wrapped labels inside the actual HA button at larger text scales. */
  block-size: auto;
  min-block-size: 40px;
  padding-block: 4px;
}

.picker {
  margin-block: 12px;
  container-type: inline-size;
  grid-template-columns: minmax(0, 1fr);
}
.custom {
  grid-template-columns: minmax(0, 1fr);
}
.tabs,
.matrix {
  display: grid;
  gap: 4px;
  align-items: stretch;
}
.tabs {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
@container (width < 13.5rem) {
  .tabs {
    grid-template-columns: minmax(0, 1fr);
  }
}
.matrix {
  grid-template-columns: minmax(0, 1.15fr) repeat(3, minmax(0, 1fr));
  align-items: center;
}
.column-label {
  text-align: center;
}
.column-label,
.row-label {
  hyphens: auto;
  overflow-wrap: anywhere;
}
.special {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 7.5rem), 1fr));
}
.concentrations {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  --decimal-reading-padding: 3px;
}
.concentrations > * {
  flex: 1 1 min(100%, max(8em, 42%, var(--reading-width)));
}
button,
select,
.tile {
  box-sizing: border-box;
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  border: 2px solid var(--divider-color);
  border-radius: 8px;
  min-height: 44px;
  min-width: 0;
  padding: 4px 6px;
  font: inherit;
  overflow-wrap: anywhere;
}
button[aria-selected="true"],
.tile:has(input:checked) {
  border-color: var(--primary-color);
}
.tile {
  position: relative;
  display: grid;
  align-items: center;
  cursor: pointer;
  padding-inline-end: 1.4em;
}
.tile:has(input:checked) {
  box-shadow: inset 0 0 0 1px var(--primary-text-color);
}
.tile:has(input:focus-visible) {
  outline: 2px solid var(--primary-color);
  outline-offset: 1px;
}
.tile:has(input:disabled),
button:disabled {
  color: var(--disabled-text-color);
  cursor: default;
}
.cell {
  --star-size: 0.8em;
  min-height: 58px;
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  padding: 4px;
  padding-block-start: calc(var(--star-size) + 4px);
}
.cell ha-icon {
  --mdc-icon-size: 19px;
  --iron-icon-width: 19px;
  --iron-icon-height: 19px;
}
.row-0 {
  background: #f8d674;
}
.row-1 {
  background: #da8c39;
}
.row-2 {
  background: #a54b37;
}
.malt {
  color: #482600;
}
.hop {
  color: #073517;
}
.row-2 .malt {
  color: #ffe4a3;
}
.row-2 .hop {
  color: #c9ffc7;
}
.star {
  position: absolute;
  inset-block-start: 2px;
  inset-inline-end: 4px;
}
.cell .star {
  color: #161616;
  font-size: var(--star-size);
  line-height: 1;
}
.row-2 .star {
  color: white;
}
.special {
  margin-block-start: 8px;
}
.city {
  grid-template-columns: min(25%, 80px) minmax(0, 1fr);
  gap: 8px;
}
.city-copy {
  display: grid;
  gap: 2px;
}
.thumbnail {
  aspect-ratio: 4 / 3;
  overflow: hidden;
  border-radius: 4px;
  background: var(--divider-color);
}
.thumbnail img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.profile-summary {
  margin-block-start: 8px;
  border-block-start: 1px solid var(--divider-color);
  padding-block-start: 8px;
}
.summary-title,
.summary-description {
  display: grid;
  overflow-wrap: anywhere;
}
.summary-title > *,
.summary-description > * {
  grid-area: 1 / 1;
}
/* The longest localized option sets the height at the current width and font size. */
.summary-sizer {
  visibility: hidden;
}
.summary-description {
  min-block-size: 2lh;
  margin-block: 4px;
}
.summary-description p {
  align-self: start;
  margin: 0;
}
dl {
  margin: 4px 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
  gap: 4px 12px;
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.reading,
.actions,
.author {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.reading {
  justify-content: space-between;
}
select {
  max-inline-size: 100%;
}
.diagnosis {
  min-block-size: 3em;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.diagnosis ha-expansion-panel[expanded] {
  flex-basis: 100%;
}
.actions {
  justify-content: flex-end;
}
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
