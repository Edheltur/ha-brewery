<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { useStore } from "@nanostores/vue";
import { computed, nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from "vue";
import { recipeCatalog } from "./recipe-catalog-api";
import type { RecipeImportOperation, ReimportTarget } from "./write-operations";
import { breweryWsError, callBreweryWS, wsErrorCode } from "../../websocket/home-assistant";
import type { RecipePreview } from "../../websocket/models.jsonschema";
import RecipeScreen from "../../shared/components/recipe-screen.vue";
import { useRecipeScreenUi, type CatalogFailure } from "../../shared/components/recipe-screen-ui";

const closeIcon =
  "M18 7.41 16.59 6 12 10.59 7.41 6 6 7.41 10.59 12 6 16.59 7.41 18 12 13.41 16.59 18 18 16.59 13.41 12Z";

const folderOpenIcon =
  "M19 20H4A2 2 0 0 1 2 18V6C2 4.89 2.89 4 4 4H10L12 6H20C21.11 6 22 6.89 22 8H4V18L6.5 10H23L19 20Z";

const props = defineProps<{
  canBack: boolean;
  target?: ReimportTarget;
  operation: RecipeImportOperation;
  confirmImport?: (id: string) => void;
}>();
const emit = defineEmits<{ back: []; reimported: [] }>();
const { hass, onlineContext, i18n, language } = useRecipeScreenUi();
const allowed = computed(() => Boolean(hass.value?.user));

type Draft = {
  file: File;
  document: string;
  options: RecipePreview[];
  position?: number;
  planned?: number;
};
type ImportState =
  | { phase: "empty" }
  | { phase: "previewing"; file: File }
  | { phase: "preview-failed"; file: File; failure: CatalogFailure }
  | { phase: "ready"; draft: Draft; failure?: CatalogFailure }
  | { phase: "submitting"; draft: Draft }
  | { phase: "verify"; draft: Draft; failure: CatalogFailure };

const state = shallowRef<ImportState>({ phase: "empty" });
const draft = computed(() => ("draft" in state.value ? state.value.draft : undefined));
const file = computed(() => ("file" in state.value ? state.value.file : draft.value?.file));
const fileInput = useTemplateRef<HTMLInputElement>("fileInput");
const chooseButton = useTemplateRef<HTMLElement>("chooseButton");
const fileSize = computed(() => {
  if (!file.value) return "";
  const size = file.value.size;
  const [unit, scale] =
    size >= 1_000_000 ? ["megabyte", 1_000_000] : size >= 1_000 ? ["kilobyte", 1_000] : ["byte", 1];
  return new Intl.NumberFormat(language.value, {
    style: "unit",
    unit,
    unitDisplay: "narrow",
    maximumFractionDigits: 1,
  }).format(size / scale);
});
const attempts = useStore(props.operation.active);
const pending = computed(
  () => state.value.phase === "previewing" || props.operation.pending(attempts.value),
);
const saving = useDelayedPending(() => props.operation.pending(attempts.value));
const fileDisabled = computed(() => pending.value || state.value.phase === "verify");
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

async function clearPreview() {
  if (fileDisabled.value) return;
  state.value = { phase: "empty" };
  await nextTick();
  chooseButton.value?.focus();
}

function pickFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const chosen = input.files?.[0];
  input.value = "";
  if (!fileDisabled.value) void previewFile(chosen);
}

function acceptDrop(event: DragEvent) {
  const transfer = event.dataTransfer;
  if (!transfer?.types.includes("Files")) return;
  event.preventDefault();
  const canDrop =
    !fileDisabled.value && window.matchMedia("(any-hover: hover) and (any-pointer: fine)").matches;
  transfer.dropEffect = canDrop ? "copy" : "none";
  if (event.type === "drop" && canDrop) void previewFile(transfer.files[0]);
}

watch(
  onlineContext,
  (attached) => {
    if (attached || state.value.phase !== "previewing") return;
    state.value = { phase: "preview-failed", file: state.value.file, failure: {} };
  },
  { flush: "sync" },
);
watch(allowed, (canImport) => {
  if (!canImport && state.value.phase !== "submitting") state.value = { phase: "empty" };
});

async function previewFile(chosen?: File) {
  const client = hass.value;
  if (
    !client ||
    !onlineContext.value ||
    !allowed.value ||
    !chosen ||
    props.operation.locked() ||
    state.value.phase === "submitting" ||
    state.value.phase === "verify"
  )
    return;

  const preview = { phase: "previewing", file: chosen } as const;
  state.value = preview;
  const isCurrent = () => !disposed && allowed.value && state.value === preview;
  try {
    const document = await chosen.text();
    if (!isCurrent()) return;
    const target = props.target;
    const [options, batches] = await Promise.all([
      recipeCatalog(client).preview(document),
      target ? callBreweryWS(client, { type: "brewery/batches/list" }) : [],
    ]);
    if (isCurrent()) {
      state.value = {
        phase: "ready",
        draft: {
          file: chosen,
          document,
          options,
          planned: target
            ? batches.filter((batch) => batch.recipe_id === target.id && batch.status === "planned")
                .length
            : undefined,
          position: options.length === 1 ? options[0].position : undefined,
        },
      };
      if (!target && options.length === 1) await importSelected();
    }
  } catch (error) {
    if (!isCurrent()) return;
    const failure = await breweryWsError(hass.value, error);
    if (isCurrent()) state.value = { phase: "preview-failed", file: chosen, failure };
  }
}

async function importSelected() {
  const client = hass.value;
  const current = state.value;
  if (
    !client ||
    !onlineContext.value ||
    client.connection?.connected === false ||
    !allowed.value ||
    current.phase !== "ready"
  )
    return;
  const { draft } = current;
  if (draft.position === undefined) return;

  const { operation, confirmImport } = props;
  const finish = operation.start();
  if (!finish) return;
  state.value = { phase: "submitting", draft };
  try {
    const catalog = recipeCatalog(client);
    const target = props.target;
    const result = target
      ? await catalog.reimportRecipe({
          document: draft.document,
          position: draft.position,
          recipe_id: target.id,
          expected_revision: target.revision,
        })
      : await catalog.importRecipe(draft.document, draft.position);
    finish(false, () => {
      if (!disposed) state.value = { phase: "empty" };
      if (confirmImport) confirmImport(result.recipe.id);
      else if (!disposed && allowed.value) emit("reimported");
    });
  } catch (error) {
    const code = wsErrorCode(error);
    const uncertain = typeof code !== "string" || code === "unknown_error";
    finish(uncertain);
    if (disposed) return;
    const failure = await breweryWsError(hass.value, error);
    if (disposed) return;
    if (code === "revision_conflict" || typeof code !== "string" || code === "unknown_error") {
      state.value = {
        phase: "verify",
        draft,
        failure: {
          path: undefined,
          message:
            i18n.value.t(
              code === "revision_conflict"
                ? "ui.catalog.reimport_conflict"
                : "ui.catalog.import_uncertain",
            ) ?? "",
        },
      };
      return;
    }
    if (!disposed)
      state.value = allowed.value ? { phase: "ready", draft, failure } : { phase: "empty" };
  }
}
defineExpose({ pending });
</script>

<template>
  <RecipeScreen
    :requires="allowed && draft && draft.options.length > 1 ? ['radios'] : []"
    :title="
      allowed
        ? i18n.t(target ? 'recipe.actions.reimport_recipe' : 'ui.catalog.import_recipe')
        : undefined
    "
    :pending="pending"
    :failure="failure"
    :can-back="canBack"
    :back-disabled="pending"
    @back="!pending && emit('back')"
  >
    <template v-if="allowed">
      <p v-if="target">{{ i18n.t("ui.catalog.reimport_target", { name: target.name }) }}</p>
      <div
        class="file-picker"
        :class="{ 'drop-target': !file }"
        @dragover="acceptDrop"
        @drop="acceptDrop"
      >
        <!-- ha-native-allow input[type=file][hidden] | Hidden BeerJSON file picker opened by the HA import action -->
        <input
          ref="fileInput"
          type="file"
          accept=".json,application/json"
          hidden
          :disabled="fileDisabled"
          @change="pickFile"
        />
        <div v-if="file" class="selected-file">
          <span class="file-name" :title="file.name" dir="auto">{{ file.name }}</span>
          <span class="file-size">{{ fileSize }}</span>
          <ha-icon-button
            :label="i18n.t('ui.catalog.choose_file')"
            :path="folderOpenIcon"
            :disabled="fileDisabled"
            @click="fileInput?.click()"
          />
          <ha-icon-button
            :label="i18n.t('ui.catalog.remove_file')"
            :path="closeIcon"
            :disabled="fileDisabled"
            @click="clearPreview"
          />
        </div>
        <template v-else>
          <ha-button
            ref="chooseButton"
            appearance="outlined"
            :disabled="fileDisabled"
            @click="fileInput?.click()"
          >
            {{ i18n.t("ui.catalog.choose_file") }}
          </ha-button>
          <span class="drop-hint">{{ i18n.t("ui.catalog.drop_file") }}</span>
        </template>
      </div>
      <p v-if="draft && !draft.options.length" role="status">
        {{ i18n.t("ui.catalog.empty_file") }}
      </p>
      <template v-if="draft?.options.length">
        <p v-if="draft.options.length === 1">{{ draft.options[0].name }}</p>
        <ha-radio-group
          v-else
          :label="i18n.t('ui.catalog.choose_recipe')"
          orientation="vertical"
          :value.prop="selected === undefined ? '' : String(selected)"
          :disabled.prop="pending"
          @change="
            selected = draft.options.find(
              (entry) => String(entry.position) === $event.currentTarget.value,
            )?.position
          "
        >
          <ha-radio-option
            v-for="entry in draft.options"
            :key="entry.position"
            :value="String(entry.position)"
            >{{ entry.name }}</ha-radio-option
          >
        </ha-radio-group>
        <p v-if="target && draft.planned !== undefined">
          {{
            draft.planned === 0
              ? i18n.t("ui.catalog.reimport_snapshot")
              : i18n.t("ui.catalog.reimport_effect", { count: draft.planned })
          }}
        </p>
        <ha-button
          appearance="filled"
          variant="brand"
          :disabled="selected === undefined || pending || state.phase === 'verify'"
          :loading.prop="saving"
          @click="importSelected"
          >{{
            i18n.t(target ? "recipe.actions.reimport_recipe" : "ui.catalog.import_recipe")
          }}</ha-button
        >
      </template>
    </template>
  </RecipeScreen>
</template>

<style scoped>
.drop-hint {
  display: none;
}

@media (any-hover: hover) and (any-pointer: fine) {
  .drop-target {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--ha-space-2, 8px);
    padding: var(--ha-space-2, 8px);
    border: 1px dashed var(--divider-color);
    border-radius: var(--ha-border-radius-md, 8px);
  }

  .drop-hint {
    display: inline;
    color: var(--secondary-text-color);
  }
}

.selected-file {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto auto;
  align-items: center;
  column-gap: var(--ha-space-1, 4px);
}

.selected-file ha-icon-button {
  --ha-icon-button-size: 44px;
  inline-size: var(--ha-icon-button-size);
}

.file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-size {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}

ha-radio-group {
  margin-block: var(--ha-space-3, 12px);
}
</style>
