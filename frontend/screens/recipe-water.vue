<script setup lang="ts">
import { ref, shallowRef, watch } from "vue";
import WaterProfilePicker from "./water-profile-picker.vue";
import type { Targets } from "./water-profile-selection";
import { recipeCatalog } from "../recipe-catalog-api";
import { breweryWsError } from "../websocket/home-assistant";
import type { RecipeResult } from "../websocket/models.jsonschema";
import { useRecipeScreenUi, type CatalogFailure } from "./recipe-screen-ui";

const props = defineProps<{
  recipeId: string;
  revision: number;
  stale?: boolean;
  water: NonNullable<RecipeResult["water"]>;
}>();
const emit = defineEmits<{ saved: [recipe: RecipeResult]; sending: [pending: boolean] }>();
const { hass, i18n } = useRecipeScreenUi();
const expanded = ref(false);
const editorMounted = ref(false);
const sending = ref(false);
const failure = shallowRef<CatalogFailure>();
let editorSession = 0;

function mountBeforeMeasurement(open: boolean) {
  // HA measures the slot before expanded-changed. Keep its expanded property
  // under HA's control until then so it can animate from the collapsed height.
  if (open) editorMounted.value = true;
}

function setExpanded(open: boolean) {
  if (expanded.value !== open) editorSession++;
  expanded.value = open;
  editorMounted.value = open;
  if (!open) failure.value = undefined;
}

watch(
  () => props.revision,
  () => setExpanded(false),
);

async function save(targets?: Targets) {
  const client = hass.value;
  if (
    !client?.user?.is_admin ||
    client.connection?.connected === false ||
    props.stale ||
    sending.value
  )
    return;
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
      props.revision,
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
    v-if="hass?.user?.is_admin"
    :header="i18n.t('recipe.fields.target_ions') ?? ''"
    :expanded.prop="expanded"
    @expanded-will-change="mountBeforeMeasurement($event.detail.expanded)"
    @expanded-changed="setExpanded($event.detail.expanded)"
  >
    <WaterProfilePicker
      v-if="editorMounted"
      :water="water"
      :disabled="sending || stale"
      @save="save"
      @cancel="setExpanded(false)"
    />
    <ha-alert v-if="failure" alert-type="error" role="alert">
      {{ failure.message ?? i18n.t("ui.catalog.request_failed") }}
      <code v-if="failure.path && !failure.message">{{ failure.path }}</code>
    </ha-alert>
  </ha-expansion-panel>
</template>
