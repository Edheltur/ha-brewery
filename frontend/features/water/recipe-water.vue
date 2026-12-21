<script setup lang="ts">
import IngredientIcon from "../recipe/ingredient-icon.vue";
import { computed, ref, shallowRef } from "vue";
import WaterProfilePicker from "./water-profile-picker.vue";
import { recognizeProfile, type Targets } from "./water-profile-selection";
import { recipeCatalog } from "../catalog/recipe-catalog-api";
import { breweryWsError } from "../../websocket/home-assistant";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import { useRecipeScreenUi, type CatalogFailure } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  recipeId: string;
  revision: number;
  stale?: boolean;
  water: NonNullable<RecipeResult["water"]>;
}>();
const emit = defineEmits<{ saved: [recipe: RecipeResult]; sending: [pending: boolean] }>();
const { hass, i18n } = useRecipeScreenUi();
const savedProfile = computed(() => {
  const { targets, catalog } = props.water;
  if (!Object.keys(targets).length) return i18n.value.t("water.profiles.not_set");
  const profile = recognizeProfile(targets, catalog);
  return profile
    ? (i18n.value.translateOptional(`water_profiles.${profile.name}.title`) ?? profile.name)
    : i18n.value.t("water.profiles.custom_composition");
});
const expanded = ref(false);
const editor = shallowRef<{ water: typeof props.water; revision: number }>();
const admin = computed<boolean>((previous) =>
  hass.value ? Boolean(hass.value.user?.is_admin) : Boolean(previous),
);
const stale = computed(
  () => !hass.value || props.stale || hass.value.connection?.connected === false,
);
const sending = ref(false);
const failure = shallowRef<CatalogFailure>();
let editorSession = 0;

function mountBeforeMeasurement(open: boolean) {
  // HA measures the slot before expanded-changed. Keep its expanded property
  // under HA's control until then so it can animate from the collapsed height.
  // Keep the draft and its expected revision together across background reads.
  if (open) editor.value ??= { water: props.water, revision: props.revision };
}

function setExpanded(open: boolean) {
  if (expanded.value !== open) editorSession++;
  expanded.value = open;
  if (open) mountBeforeMeasurement(true);
  else {
    editor.value = undefined;
    failure.value = undefined;
  }
}

async function save(targets?: Targets) {
  const client = hass.value;
  const draft = editor.value;
  if (!client?.user?.is_admin || !draft || stale.value || sending.value) return;
  if (!targets) {
    setExpanded(false);
    return;
  }
  const session = editorSession;
  sending.value = true;
  emit("sending", true);
  failure.value = undefined;
  try {
    const result = await recipeCatalog(client).setWaterTargets(
      props.recipeId,
      draft.revision,
      targets,
    );
    setExpanded(false);
    emit("saved", result);
  } catch (error) {
    const message = await breweryWsError(client, error);
    if (session === editorSession) failure.value = message;
  } finally {
    sending.value = false;
    emit("sending", false);
  }
}
</script>

<template>
  <ha-expansion-panel
    v-if="admin"
    :header="i18n.t('water.fields.profile')"
    :secondary="savedProfile"
    :expanded.prop="expanded"
    @expanded-will-change="mountBeforeMeasurement($event.detail.expanded)"
    @expanded-changed="setExpanded($event.detail.expanded)"
  >
    <IngredientIcon slot="leading-icon" kind="water" />
    <WaterProfilePicker
      v-if="editor"
      :water="editor.water"
      :disabled="sending"
      :save-disabled="stale"
      @save="save"
      @cancel="setExpanded(false)"
    />
    <ha-alert v-if="failure" alert-type="error" role="alert">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path && !failure.message">{{ failure.path }}</code>
    </ha-alert>
  </ha-expansion-panel>
</template>
