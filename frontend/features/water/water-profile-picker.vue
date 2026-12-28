<script setup lang="ts">
import "../../shared/ha/ha-tabs.css";
import { computed, nextTick, ref, shallowRef, useId, useTemplateRef, watch } from "vue";
import DecimalInput from "../../shared/forms/decimal-input.vue";
import { parseDecimal } from "../../shared/forms/form-values";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { recipeCatalog } from "../catalog/recipe-catalog-api";
import WaterIonGrid from "./water-ion-grid.vue";
import { ions, ionScales } from "./water-ions";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { recognizeProfile, sameTargets, type Targets } from "./water-profile-selection";

type Water = NonNullable<RecipeResult["water"]>;
const props = defineProps<{
  water: Water;
  disabled: boolean;
  saveDisabled?: boolean;
  visible?: boolean;
}>();
const emit = defineEmits<{ save: [targets?: Targets]; cancel: []; dirty: [changed: boolean] }>();
const { hass, i18n, onlineContext, canBrew, admin } = useRecipeScreenUi();
const id = useId();
type Tab = "functional" | "historical" | "custom";
const tabs = computed<Tab[]>(() => {
  const sections: Tab[] = [];
  if (props.water.catalog.some(({ kind }) => kind === "functional")) sections.push("functional");
  if (props.water.catalog.some(({ kind }) => kind === "historical")) sections.push("historical");
  return [...sections, "custom"];
});

const photos = import.meta.glob<string>("../../assets/cities/*.webp", {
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
  recognized?.kind ??
  (Object.keys(props.water.targets).length ? "custom" : (tabs.value[0] ?? "custom"));
const tab = ref<Tab>(initialTab);
const selected = ref(recognized?.name ?? (initialTab === "custom" ? "custom" : undefined));
type Ion = (typeof ions)[number];
const ionReadingWidths = ref<Partial<Record<Ion, number>>>({});
const ionReadingWidth = computed(() => Math.max(0, ...Object.values(ionReadingWidths.value)));
const ionLabelHeights = ref<Partial<Record<Ion, number>>>({});
const ionLabelHeight = computed(() => Math.max(0, ...Object.values(ionLabelHeights.value)));
const draft = shallowRef<Partial<Record<Ion, string>>>({});
const appliedAuthorIndex = ref<number>();
const authorIndex = ref(0);
const author = computed(() => props.water.author[authorIndex.value]);
const form = useTemplateRef<HTMLFormElement>("form");
const focusError = ref<Ion>();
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
  focusError.value = undefined;
}
copyToDraft(props.water.targets);
const initialDraft = draft.value;
watch(
  () =>
    authorIndex.value !== 0 ||
    ions.some((ion) => (draft.value[ion] ?? "") !== (initialDraft[ion] ?? "")),
  (changed) => emit("dirty", changed),
);

function selectTab(name: string) {
  const next = tabs.value.find((entry) => entry === name);
  if (!props.disabled && next && next !== tab.value) openTab(next);
}

function choose(entry: Entry) {
  if (selected.value === entry.name) return;
  selected.value = entry.name;
  appliedAuthorIndex.value = undefined;
  copyToDraft(entry.values);
}

const custom = computed(() => {
  const values: Targets = {};
  const invalid = new Map<Ion, "number_invalid" | "number_min">();
  for (const ion of ions) {
    const raw = draft.value[ion]?.trim();
    if (!raw) continue;
    const value = parseDecimal(raw);
    if (value === undefined) invalid.set(ion, "number_invalid");
    else if (value < 0) invalid.set(ion, "number_min");
    else values[ion] = value;
  }
  return { values, invalid };
});

const targets = computed(() => custom.value.values);
const customReady = computed(
  () => !custom.value.invalid.size && Object.keys(targets.value).length > 0,
);
const firstError = computed(() => {
  if (selected.value !== "custom" || customReady.value) return undefined;
  return ions.find((ion) => custom.value.invalid.has(ion)) ?? ions[0];
});
function inputError(ion: Ion) {
  const { t } = i18n.value;
  const error = custom.value.invalid.get(ion);
  if (error === "number_invalid") return t("ui.form.number_invalid");
  if (error === "number_min")
    return t("ui.form.number_min", { min: `0 ${t("water.fields.concentration_unit")}` });
  if (firstError.value === ion) return t("water.messages.insufficient");
}
const showAuthorPreview = computed(
  () =>
    author.value &&
    (appliedAuthorIndex.value !== authorIndex.value ||
      custom.value.invalid.size > 0 ||
      !sameTargets(targets.value, author.value.values)),
);
const authorOptions = computed(() =>
  props.water.author.map(({ name }, index, entries) => {
    const matches = entries.filter((entry) => entry.name === name);
    const ordinal = matches.indexOf(entries[index]) + 1;
    return { value: index, label: matches.length > 1 ? `${name} (${ordinal})` : name };
  }),
);

async function edit(ion: Ion, raw: string) {
  if (raw === (draft.value[ion] ?? "")) return;
  const wasPreviewVisible = showAuthorPreview.value;
  draft.value = { ...draft.value, [ion]: raw };
  selected.value = "custom";
  if (!wasPreviewVisible && showAuthorPreview.value) {
    await nextTick();
    // Inserting the proposal above the fields can move the input below the keyboard.
    // Keep the mounted control and its caret, scrolling only if it left the viewport.
    const focused = form.value?.querySelector(".decimal:focus-within");
    const viewport = window.visualViewport;
    const rect = focused?.getBoundingClientRect();
    const top = viewport?.offsetTop ?? 0;
    if (rect && (rect.top < top || rect.bottom > top + (viewport?.height ?? innerHeight))) {
      focused?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
}

function inspectAuthor(event: CustomEvent<{ value?: string | number }>) {
  const { value } = event.detail;
  if (!props.disabled && typeof value === "number" && props.water.author[value]) {
    authorIndex.value = value;
  }
}

async function useAuthor(event: MouseEvent) {
  if (props.disabled || !author.value) return;
  copyToDraft(author.value.values);
  selected.value = "custom";
  appliedAuthorIndex.value = authorIndex.value;

  const button = event.currentTarget as HTMLElement;
  const root = button.getRootNode() as Document | ShadowRoot;
  if (event.detail !== 0 || showAuthorPreview.value || root.activeElement !== button) return;

  // Move keyboard focus before Vue removes the button. The active tab stays mounted.
  const customTab = root.getElementById(`${id}-custom`);
  if (!customTab) return;
  customTab.focus({ preventScroll: true });
  await nextTick();
  if (root.activeElement === customTab)
    customTab.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function fixInput() {
  openTab("custom");
  focusError.value = firstError.value;
}

const diagnosis = shallowRef<Targets>();
const status = ref<"insufficient" | "checking" | "reachable" | "unreachable" | "unavailable">(
  "insufficient",
);
const diagnosisTargets = computed<Targets | undefined>((previous) => {
  if (
    props.visible === false ||
    tab.value !== "custom" ||
    selected.value !== "custom" ||
    !customReady.value
  )
    return undefined;
  return previous && sameTargets(previous, targets.value) ? previous : targets.value;
});
const connection = computed(() => hass.value?.connection);
const connected = ref(false);
const connectionEpoch = ref(0);
watch(
  [onlineContext, connection],
  ([online, current], _, onCleanup) => {
    connected.value = online && current?.connected !== false;
    if (!online || !current) return;
    const ready = () => {
      connectionEpoch.value++;
      connected.value = true;
    };
    const disconnected = () => {
      connectionEpoch.value++;
      connected.value = false;
    };
    current.addEventListener("ready", ready);
    current.addEventListener("disconnected", disconnected);
    onCleanup(() => {
      current.removeEventListener("ready", ready);
      current.removeEventListener("disconnected", disconnected);
    });
  },
  { immediate: true, flush: "sync" },
);
watch(
  [
    diagnosisTargets,
    connected,
    connection,
    connectionEpoch,
    canBrew,
    () => hass.value?.user?.id,
    admin,
  ],
  ([values, online, , , allowed], _, onCleanup) => {
    diagnosis.value = undefined;
    if (!values || !allowed || !online) {
      status.value = values && allowed ? "unavailable" : "insufficient";
      return;
    }
    status.value = "checking";
    let stale = false;
    const timer = setTimeout(async () => {
      const client = hass.value;
      if (!client) return;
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
  { immediate: true, flush: "sync" },
);

function save() {
  if (props.disabled || props.saveDisabled || firstError.value) return;
  const values = targets.value;
  emit("save", sameTargets(values, props.water.targets) ? undefined : values);
}

function quantity(value: number | undefined) {
  return value === undefined ? "—" : format.value.quantity({ value, unit: "mg/l" }, "waterProfile");
}

function photo(name: string) {
  return failedPhotos.value.has(name) ? undefined : photos[`../../assets/cities/${name}.webp`];
}
</script>

<template>
  <form ref="form" class="picker" :lang="hass?.language" @submit.prevent>
    <ha-tab-group
      role="group"
      :aria-label="i18n.t('water.profiles.select')"
      :active="tab"
      :inert="disabled"
      @wa-tab-show="selectTab($event.detail.name)"
    >
      <ha-tab-group-tab
        v-for="name in tabs"
        :id="`${id}-${name}`"
        :key="name"
        slot="nav"
        :panel="name"
        :aria-controls="`${id}-panel`"
      >
        {{ i18n.t(`water.profiles.${name}`) }}
      </ha-tab-group-tab>
    </ha-tab-group>

    <div :id="`${id}-panel`" role="tabpanel" :aria-labelledby="`${id}-${tab}`">
      <span :id="`${id}-recommended`" class="visually-hidden">{{
        i18n.t("water.messages.profile_matches_style")
      }}</span>
      <div v-if="tab === 'functional'" role="radiogroup" :aria-labelledby="`${id}-functional`">
        <div v-if="rows.some((row) => row.some(Boolean))" class="matrix">
          <span></span>
          <strong v-for="column in columnLabels" :key="column" class="column-label">{{
            i18n.t(`water.profiles.${column}`)
          }}</strong>
          <template v-for="(row, index) in rows" :key="index">
            <strong class="row-label">{{ i18n.t(`water.profiles.${rowLabels[index]}`) }}</strong>
            <template v-for="(entry, column) in row" :key="column">
              <label v-if="entry" class="tile cell" :class="`row-${index}`">
                <!-- ha-native-allow input[type=radio][class~=visually-hidden] | Visually hidden radio preserves native group keyboard and selection semantics -->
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
            <!-- ha-native-allow input[type=radio][class~=visually-hidden] | Visually hidden radio preserves native group keyboard and selection semantics -->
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
          <!-- ha-native-allow input[type=radio][class~=visually-hidden] | Visually hidden radio preserves native group keyboard and selection semantics -->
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
        <section v-if="author" class="author">
          <ha-select
            v-if="water.author.length > 1"
            :label="i18n.t('water.profiles.author')"
            :options.prop="authorOptions"
            :value.prop="authorIndex"
            :disabled.prop="disabled"
            @selected="inspectAuthor"
          />
          <template v-else>
            <strong>{{ i18n.t("water.profiles.author") }}</strong>
            <span>{{ author.name }}</span>
          </template>
          <div v-if="showAuthorPreview" class="author-preview">
            <div aria-live="polite">
              <div class="author-unit">{{ i18n.t("water.fields.concentration_unit") }}</div>
              <WaterIonGrid :targets="author.values" />
            </div>
            <ha-button
              class="brewery-profile-button"
              type="button"
              appearance="outlined"
              :disabled.prop="disabled"
              @click="useAuthor"
            >
              {{ i18n.t("water.actions.use_profile") }}
            </ha-button>
          </div>
        </section>
        <div class="target-heading">
          <strong>{{ i18n.t("water.profiles.target_composition") }}</strong>
          <span :id="`${id}-unit`">{{ i18n.t("water.fields.concentration_unit") }}</span>
        </div>
        <div
          class="concentrations"
          :style="{
            '--ion-reading-width': `${ionReadingWidth}px`,
          }"
        >
          <DecimalInput
            v-for="ion in ions"
            :key="ion"
            :field-id="`${id}-${ion}`"
            :heading-height="ionLabelHeight"
            stack-label
            :label="i18n.t(`water.concentration_labels.${ion}`)"
            :value="draft[ion] ?? ''"
            :disabled="disabled"
            :deferred-error="inputError(ion)"
            :restore-focus="focusError === ion"
            :described-by="`${id}-unit`"
            @input="edit(ion, $event)"
            @reading-width="ionReadingWidths[ion] = $event"
            @label-height="ionLabelHeights[ion] = $event"
          />
        </div>
        <div v-if="selected === 'custom' || !selected" class="diagnosis">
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
      </div>

      <section v-if="tab !== 'custom'" class="profile-summary" aria-live="polite">
        <div class="summary-heading">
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
          <span>{{ i18n.t("water.fields.concentration_unit") }}</span>
        </div>
        <div v-if="tab === 'functional' && selectedProfile" class="summary-description">
          <p
            v-for="entry in functional"
            :key="entry.name"
            :class="{ 'summary-sizer': selected !== entry.name }"
            :aria-hidden="selected !== entry.name ? true : undefined"
          >
            {{ entry.description }}
          </p>
        </div>
        <WaterIonGrid :targets="targets" />
      </section>
    </div>

    <div class="actions">
      <div v-if="tab !== 'custom' && firstError" class="save-reason">
        <span role="status">{{ i18n.t("water.messages.fix_concentrations_to_save") }}</span>
        <ha-button
          class="brewery-profile-button"
          type="button"
          appearance="plain"
          :disabled.prop="disabled"
          @click="fixInput"
        >
          {{ i18n.t("water.actions.fix_concentrations") }}
        </ha-button>
      </div>
      <ha-button
        class="brewery-profile-button"
        type="button"
        appearance="plain"
        :disabled.prop="disabled"
        @click="emit('cancel')"
      >
        {{ i18n.t("ui.actions.cancel") }}
      </ha-button>
      <ha-button
        class="brewery-profile-button"
        type="button"
        appearance="filled"
        @click="save"
        :disabled.prop="disabled || saveDisabled || Boolean(firstError)"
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
.special {
  display: grid;
  gap: var(--ha-space-2, 8px);
}

:where(ha-button).brewery-profile-button::part(base) {
  min-block-size: 40px;
  padding-block: var(--ha-space-1, 4px);
}

.picker {
  margin-block: var(--ha-space-3, 12px);
  container-type: inline-size;
  grid-template-columns: minmax(0, 1fr);
}
.custom {
  grid-template-columns: minmax(0, 1fr);
}
.matrix {
  display: grid;
  gap: var(--ha-space-1, 4px);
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
.target-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
.target-heading span {
  color: var(--secondary-text-color);
}
.concentrations {
  display: grid;
  grid-template-columns: repeat(
    auto-fit,
    minmax(min(100%, max(11em, 42%, var(--ion-reading-width))), 1fr)
  );
  gap: var(--ha-space-2, 8px);
}
.tile {
  box-sizing: border-box;
  background: var(--secondary-background-color);
  color: var(--primary-text-color);
  border: 2px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
  min-height: 44px;
  min-width: 0;
  padding: var(--ha-space-1, 4px) calc(var(--ha-space-3, 12px) / 2);
  font: inherit;
  overflow-wrap: anywhere;
}
.tile:has(input:checked) {
  border-color: var(--primary-color);
}
.tile {
  position: relative;
  display: grid;
  align-items: center;
  cursor: pointer;
  /* ha-lint-disable-next-line ha-spacing -- Reserve the absolute star glyph and its inset at enlarged text. */
  padding-inline-end: 1.4em;
}
.tile:has(input:checked) {
  box-shadow: inset 0 0 0 1px var(--primary-text-color);
}
.tile:has(input:focus-visible) {
  outline: 2px solid var(--primary-color);
  outline-offset: 1px;
}
.tile:has(input:disabled) {
  color: var(--disabled-text-color);
  cursor: default;
}
.cell {
  --star-size: 0.8em;
  min-height: 58px;
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  padding: var(--ha-space-1, 4px);
  /* ha-lint-disable-next-line ha-spacing -- The star occupies its own measured line above the tile. */
  padding-block-start: calc(var(--star-size) + var(--ha-space-1, 4px));
}
.cell ha-icon {
  --mdc-icon-size: 19px;
  --iron-icon-width: 19px;
  --iron-icon-height: 19px;
}
.row-0 {
  /* ha-lint-disable-next-line ha-colors -- Water matrix encodes malt shade. */
  background: #f8d674;
}
.row-1 {
  /* ha-lint-disable-next-line ha-colors -- Water matrix encodes malt shade. */
  background: #da8c39;
}
.row-2 {
  /* ha-lint-disable-next-line ha-colors -- Water matrix encodes malt shade. */
  background: #a54b37;
}
.malt {
  /* ha-lint-disable-next-line ha-colors -- Contrast on the malt shade of the water matrix. */
  color: #482600;
}
.hop {
  /* ha-lint-disable-next-line ha-colors -- Contrast on the malt shade of the water matrix. */
  color: #073517;
}
.row-2 .malt {
  /* ha-lint-disable-next-line ha-colors -- Contrast on the malt shade of the water matrix. */
  color: #ffe4a3;
}
.row-2 .hop {
  /* ha-lint-disable-next-line ha-colors -- Contrast on the malt shade of the water matrix. */
  color: #c9ffc7;
}
.star {
  position: absolute;
  inset-block-start: 2px;
  inset-inline-end: 4px;
}
.cell .star {
  /* ha-lint-disable-next-line ha-colors -- Contrast on the malt shade of the water matrix. */
  color: #161616;
  /* ha-lint-disable-next-line ha-typography -- Star glyph must use the same height as its positioning reserve. */
  font-size: var(--star-size);
  line-height: 1;
}
.row-2 .star {
  /* ha-lint-disable-next-line ha-colors -- Contrast on the malt shade of the water matrix. */
  color: white;
}
.special {
  margin-block-start: var(--ha-space-2, 8px);
}
.city {
  grid-template-columns: min(25%, 80px) minmax(0, 1fr);
  gap: var(--ha-space-2, 8px);
}
.city-copy {
  display: grid;
  gap: calc(var(--ha-space-1, 4px) / 2);
}
.thumbnail {
  aspect-ratio: 4 / 3;
  overflow: hidden;
  border-radius: var(--ha-border-radius-sm, 4px);
  background: var(--divider-color);
}
.thumbnail img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.profile-summary {
  margin-block-start: var(--ha-space-2, 8px);
  border-block-start: 1px solid var(--divider-color);
  padding-block-start: var(--ha-space-2, 8px);
}
.summary-heading {
  display: flex;
  justify-content: space-between;
  gap: var(--ha-space-2, 8px);
}
.summary-heading > span {
  color: var(--secondary-text-color);
  white-space: nowrap;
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
  margin-block: var(--ha-space-1, 4px);
}
.summary-description p {
  align-self: start;
  margin: 0;
}
.author-unit {
  text-align: end;
  color: var(--secondary-text-color);
}
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.author,
.author-preview {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ha-space-1, 4px);
  overflow-wrap: anywhere;
}
.author {
  border-block-end: 1px solid var(--divider-color);
  padding-block-end: var(--ha-space-2, 8px);
  overflow-anchor: none;
}
.save-reason {
  display: flex;
  flex: 1 0 100%;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
.diagnosis {
  min-block-size: 3em;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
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
