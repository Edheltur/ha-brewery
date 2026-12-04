<script setup lang="ts">
import { computed, onScopeDispose, shallowRef, watch } from "vue";
import { useHaComponents } from "../ha-components";
import { catalogError, recipeCatalog } from "../recipe-catalog-api";
import type { RecipePreview } from "../websocket/models.jsonschema";
import RecipeScreen from "./recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{ canBack: boolean }>();
const emit = defineEmits<{ back: []; imported: [id: string] }>();
const { hass, i18n, button } = useRecipeScreenUi();
const { has } = useHaComponents(["ha-file-upload", "ha-radio-group", "ha-radio-option"]);
const allowed = computed(() => Boolean(hass.value?.user?.is_admin));
const radios = computed(() => has("ha-radio-group") && has("ha-radio-option"));

type Draft = { file: File; document: string; options: RecipePreview[]; position?: number };
type ImportState =
  | { phase: "empty" }
  | { phase: "previewing"; file: File }
  | { phase: "preview-failed"; file: File; failure: CatalogFailure }
  | { phase: "ready"; draft: Draft; failure?: CatalogFailure }
  | { phase: "submitting"; draft: Draft };

const state = shallowRef<ImportState>({ phase: "empty" });
const fileInput = shallowRef<HTMLInputElement>();
const draft = computed(() => ("draft" in state.value ? state.value.draft : undefined));
const file = computed(() => ("file" in state.value ? state.value.file : draft.value?.file));
const pending = computed(
  () => state.value.phase === "previewing" || state.value.phase === "submitting",
);
const failure = computed(() => ("failure" in state.value ? state.value.failure : undefined));
const selected = computed({
  get: () => draft.value?.position,
  set(position: number | undefined) {
    const current = state.value;
    if (current.phase === "ready") {
      state.value = { ...current, draft: { ...current.draft, position } };
    }
  },
});

let disposed = false;
onScopeDispose(() => (disposed = true));

function clearPreview() {
  if (state.value.phase !== "submitting") state.value = { phase: "empty" };
}

watch(allowed, (canImport) => {
  if (!canImport) clearPreview();
});

async function previewFile(chosen?: File) {
  const client = hass.value;
  if (!client || !allowed.value || !chosen || state.value.phase === "submitting") return;

  const preview = { phase: "previewing", file: chosen } as const;
  state.value = preview;
  const isCurrent = () => !disposed && allowed.value && state.value === preview;
  try {
    const document = await chosen.text();
    if (!isCurrent()) return;
    const options = await recipeCatalog(client).preview(document);
    if (isCurrent()) {
      state.value = {
        phase: "ready",
        draft: {
          file: chosen,
          document,
          options,
          position: options.length === 1 ? options[0].position : undefined,
        },
      };
    }
  } catch (error) {
    if (!isCurrent()) return;
    const failure = await catalogError(hass.value, error);
    if (isCurrent()) state.value = { phase: "preview-failed", file: chosen, failure };
  }
}

async function importSelected() {
  const client = hass.value;
  const current = state.value;
  if (!client || !allowed.value || current.phase !== "ready") return;
  const { draft } = current;
  if (draft.position === undefined) return;

  state.value = { phase: "submitting", draft };
  try {
    const result = await recipeCatalog(client).importRecipe(draft.document, draft.position);
    if (disposed) return;
    if (allowed.value) emit("imported", result.recipe.id);
    else state.value = { phase: "empty" };
  } catch (error) {
    if (disposed) return;
    const failure = await catalogError(hass.value, error);
    if (!disposed)
      state.value = allowed.value ? { phase: "ready", draft, failure } : { phase: "empty" };
  }
}
</script>

<template>
  <RecipeScreen
    :title="allowed ? i18n.t('ui.catalog.import_recipe') : undefined"
    :pending="pending"
    :failure="failure"
    :can-back="canBack"
    :back-disabled="pending"
    @back="!pending && emit('back')"
  >
    <template v-if="allowed">
      <component
        :is="'ha-file-upload'"
        v-if="has('ha-file-upload')"
        accept=".json,application/json"
        :label="i18n.t('ui.catalog.choose_file')"
        :value.prop="file"
        :disabled.prop="pending"
        @file-picked="(event: CustomEvent<{ files: File[] }>) => previewFile(event.detail.files[0])"
        @files-cleared="clearPreview"
      />
      <div v-else>
        <component :is="button" :disabled="pending" @click="fileInput?.click()">
          {{ i18n.t("ui.catalog.choose_file") }}
        </component>
        <input
          ref="fileInput"
          type="file"
          hidden
          accept=".json,application/json"
          :disabled="pending"
          @change="
            (event) => {
              const input = event.target as HTMLInputElement;
              previewFile(input.files?.[0]);
              input.value = '';
            }
          "
        />
        <div v-if="file" class="file-name">{{ file.name }}</div>
      </div>
      <p v-if="draft && !draft.options.length" role="status">
        {{ i18n.t("ui.catalog.empty_file") }}
      </p>
      <template v-if="draft?.options.length">
        <p v-if="draft.options.length === 1">{{ draft.options[0].name }}</p>
        <component
          :is="'ha-radio-group'"
          v-else-if="radios"
          :label="i18n.t('ui.catalog.choose_recipe')"
          orientation="vertical"
          :value.prop="selected === undefined ? '' : String(selected)"
          :disabled.prop="pending"
          @change="
            (event: Event) => {
              const group = event.currentTarget as HTMLElement & { value: string };
              selected = draft?.options.find(
                (entry) => String(entry.position) === group.value,
              )?.position;
            }
          "
        >
          <component
            :is="'ha-radio-option'"
            v-for="entry in draft.options"
            :key="entry.position"
            :value="String(entry.position)"
            >{{ entry.name }}</component
          >
        </component>
        <fieldset v-else :disabled="pending">
          <legend>{{ i18n.t("ui.catalog.choose_recipe") }}</legend>
          <label v-for="entry in draft.options" :key="entry.position" class="option">
            <input v-model="selected" type="radio" name="recipe" :value="entry.position" />
            {{ entry.name }}
          </label>
        </fieldset>
        <component
          :is="button"
          appearance="filled"
          variant="brand"
          :disabled="selected === undefined || pending"
          @click="importSelected"
          >{{ i18n.t("ui.catalog.import_recipe") }}</component
        >
      </template>
    </template>
  </RecipeScreen>
</template>

<style scoped>
fieldset {
  margin-block: 12px;
}
.file-name {
  margin-block-start: 4px;
}
.option {
  display: flex;
  gap: 8px;
  min-height: 44px;
  align-items: center;
}
</style>
