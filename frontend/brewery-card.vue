<script setup lang="ts">
import { computed, shallowRef, watch } from "vue";
import { useStore } from "@nanostores/vue";
import { createNavigation } from "@ha-brewery/navigation";
import type { HomeAssistant } from "./brewery-card";
import { useHaComponents } from "./ha-components";
import { useI18n } from "./localization";
import { catalogError, recipeCatalog } from "./recipe-catalog-api";
import RecipeIngredients from "./recipe-ingredients.vue";
import type { RecipePreview, RecipeResult } from "./websocket/models.jsonschema";

const props = defineProps<{ hass?: HomeAssistant }>();

type Screen = { name: "catalog" } | { name: "import" } | { name: "recipe"; id: string };
const navigation = createNavigation<Screen>({ name: "catalog" });
const current = useStore(navigation.state);
const screen = computed(() => current.value.screen);
const i18n = useI18n(() => props.hass?.language);
const t: typeof i18n.value.t = (key, values) => i18n.value.t(key, values);
const api = computed(() => props.hass && recipeCatalog(props.hass));

const componentNames = [
  "ha-button",
  "ha-alert",
  "ha-spinner",
  "ha-file-upload",
  "ha-list-base",
  "ha-list-item-base",
  "ha-list-item-button",
  "ha-radio-group",
  "ha-radio-option",
] as const;
const available = useHaComponents(componentNames);
const buttons = computed(() => (available.has("ha-button") ? "ha-button" : "button"));
const alerts = computed(() => (available.has("ha-alert") ? "ha-alert" : "div"));
const catalogList = computed(
  () => available.has("ha-list-base") && available.has("ha-list-item-button"),
);
const ingredientList = computed(
  () => available.has("ha-list-base") && available.has("ha-list-item-base"),
);
const radios = computed(() => available.has("ha-radio-group") && available.has("ha-radio-option"));

const recipes = shallowRef<RecipeResult[]>([]);
const recipe = shallowRef<RecipeResult>();
const pending = shallowRef(false);
const failure = shallowRef<Awaited<ReturnType<typeof catalogError>>>();
const file = shallowRef<File>();
const fileInput = shallowRef<HTMLInputElement>();
const documentText = shallowRef<string>();
const previews = shallowRef<RecipePreview[]>([]);
const selected = shallowRef<number>();
let operation = 0;

async function request<T>(run: () => Promise<T>, apply: (result: T) => void) {
  const id = ++operation;
  pending.value = true;
  failure.value = undefined;
  try {
    const result = await run();
    if (id === operation) apply(result);
  } catch (error) {
    if (id === operation) {
      const message = await catalogError(props.hass, error);
      if (id === operation) failure.value = message;
    }
  } finally {
    if (id === operation) pending.value = false;
  }
}

function loadScreen() {
  const client = api.value;
  const target = screen.value;
  if (!client) return;
  if (target.name === "catalog") {
    void request(client.list, (result) => {
      recipes.value = result;
    });
  } else if (target.name === "recipe") {
    void request(
      () => client.get(target.id),
      (result) => {
        recipe.value = result;
      },
    );
  }
}

function resetFile() {
  operation++;
  pending.value = false;
  file.value = undefined;
  previews.value = [];
  selected.value = undefined;
  documentText.value = undefined;
  failure.value = undefined;
}
watch(
  [screen, () => Boolean(props.hass)],
  () => {
    resetFile();
    recipe.value = undefined;
    loadScreen();
  },
  { immediate: true },
);

function previewFile(chosen?: File) {
  const client = api.value;
  if (!client || !chosen || !props.hass?.user?.is_admin) return;
  resetFile();
  file.value = chosen;
  void request(
    async () => {
      const document = await chosen.text();
      return { document, options: await client.preview(document) };
    },
    ({ document, options }) => {
      documentText.value = document;
      previews.value = options;
      if (options.length === 1) selected.value = options[0].position;
    },
  );
}

function importSelected() {
  const client = api.value;
  const position = selected.value;
  const document = documentText.value;
  if (
    !client ||
    document === undefined ||
    position === undefined ||
    pending.value ||
    !props.hass?.user?.is_admin
  )
    return;
  void request(
    () => client.importRecipe(document, position),
    (result) => {
      navigation.replace({ name: "recipe", id: result.recipe.id });
    },
  );
}
</script>

<template>
  <section
    v-if="hass && i18n.status !== 'initial'"
    class="card"
    :aria-busy="pending || i18n.status === 'switching'"
  >
    <component
      :is="buttons"
      v-if="current.canBack"
      :disabled="screen.name === 'import' && pending"
      appearance="plain"
      @click="navigation.back()"
      >‹ {{ t("ui.catalog.back") }}</component
    >

    <template v-if="screen.name === 'catalog'">
      <h2>{{ t("ui.catalog.title") }}</h2>
      <component
        :is="buttons"
        v-if="hass?.user?.is_admin"
        appearance="filled"
        variant="brand"
        @click="navigation.push({ name: 'import' })"
        >{{ t("ui.catalog.import_file") }}</component
      >
      <component :is="buttons" appearance="plain" :disabled="pending" @click="loadScreen">
        {{ t("ui.actions.refresh") }}
      </component>
      <component
        :is="catalogList ? 'ha-list-base' : 'div'"
        v-if="recipes.length"
        class="recipes"
        :aria-label="t('ui.catalog.recipes')"
      >
        <component
          :is="catalogList ? 'ha-list-item-button' : 'button'"
          v-for="{ recipe: entry } in recipes"
          :key="entry.id"
          @click="navigation.push({ name: 'recipe', id: entry.id })"
        >
          <span :slot.attr="'headline'">{{ entry.beerjson.name }}</span>
          <span v-if="entry.beerjson.style" :slot.attr="'supporting-text'">{{
            entry.beerjson.style.name
          }}</span>
          <span v-if="catalogList" :slot.attr="'end'" aria-hidden="true">›</span>
        </component>
      </component>
      <p v-else-if="!pending && !failure">{{ t("ui.card.recipe_count", { count: 0 }) }}</p>
    </template>

    <template v-else-if="screen.name === 'import' && hass?.user?.is_admin">
      <h2>{{ t("ui.catalog.import_recipe") }}</h2>
      <component
        :is="'ha-file-upload'"
        v-if="available.has('ha-file-upload')"
        accept=".json,application/json"
        :label="t('ui.catalog.choose_file')"
        :value.prop="file"
        :disabled.prop="pending"
        @file-picked="(event: CustomEvent<{ files: File[] }>) => previewFile(event.detail.files[0])"
        @files-cleared="resetFile"
      />
      <div v-else>
        <component :is="buttons" :disabled="pending" @click="fileInput?.click()">
          {{ t("ui.catalog.choose_file") }}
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
      <p v-if="documentText !== undefined && !previews.length" role="status">
        {{ t("ui.catalog.empty_file") }}
      </p>
      <template v-if="previews.length">
        <p v-if="previews.length === 1">{{ previews[0].name }}</p>
        <component
          :is="'ha-radio-group'"
          v-else-if="radios"
          :label="t('ui.catalog.choose_recipe')"
          orientation="vertical"
          :value.prop="selected === undefined ? '' : String(selected)"
          :disabled.prop="pending"
          @change="
            (event: Event) => {
              const group = event.currentTarget as HTMLElement & { value: string };
              selected = previews.find((entry) => String(entry.position) === group.value)?.position;
            }
          "
        >
          <component
            :is="'ha-radio-option'"
            v-for="entry in previews"
            :key="entry.position"
            :value="String(entry.position)"
            >{{ entry.name }}</component
          >
        </component>
        <fieldset v-else :disabled="pending">
          <legend>{{ t("ui.catalog.choose_recipe") }}</legend>
          <label v-for="entry in previews" :key="entry.position" class="option">
            <input v-model="selected" type="radio" name="recipe" :value="entry.position" />
            {{ entry.name }}
          </label>
        </fieldset>
        <component
          :is="buttons"
          appearance="filled"
          variant="brand"
          :disabled="selected === undefined || pending"
          @click="importSelected"
          >{{ t("ui.catalog.import_recipe") }}</component
        >
      </template>
    </template>

    <RecipeIngredients
      v-else-if="recipe && hass"
      :recipe="recipe.recipe.beerjson"
      :style-ranges="recipe.style_ranges"
      :language="hass.language"
      :number-format="hass.locale?.number_format"
      :i18n="i18n"
      :lists="ingredientList"
    />

    <div v-if="pending" role="status" class="status">
      <component :is="'ha-spinner'" v-if="available.has('ha-spinner')" aria-hidden="true" />
      {{ t("ui.states.loading") }}
    </div>
    <component :is="alerts" v-if="failure" alert-type="error" role="alert" class="status">
      {{ failure.message ?? t("ui.catalog.request_failed") }}
      <code v-if="failure.path !== undefined && !failure.message">{{ failure.path }}</code>
    </component>
    <component :is="buttons" v-if="failure && screen.name === 'recipe'" @click="loadScreen">
      {{ t("ui.actions.retry") }}
    </component>
  </section>
</template>

<style scoped>
.card {
  padding: 16px;
  color: var(--primary-text-color);
  background: var(--ha-card-background, var(--card-background-color));
  border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color));
  border-radius: var(--ha-card-border-radius, 12px);
  overflow-wrap: anywhere;
}
h2 {
  margin: 0 0 12px;
  font-size: 1.25rem;
}
h3 {
  font-size: 1rem;
}
button,
.option {
  min-height: 44px;
}
button {
  font: inherit;
  color: inherit;
}
.recipes,
.status,
fieldset {
  margin-block: 12px;
}
.recipes button,
.recipes span,
label,
label span,
code {
  display: block;
}
.recipes button {
  width: 100%;
  text-align: start;
}
.file-name {
  margin-block-start: 4px;
}
.option {
  display: flex;
  gap: 8px;
  align-items: center;
}
.status ha-spinner {
  vertical-align: middle;
}
</style>
