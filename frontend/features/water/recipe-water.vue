<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from "vue";
import IngredientIcon from "../recipe/ingredient-icon.vue";
import WaterProfilePicker from "./water-profile-picker.vue";
import { recognizeProfile, sameTargets, type Targets } from "./water-profile-selection";
import { ions, ionScales } from "./water-ions";
import { recipeCatalog } from "../catalog/recipe-catalog-api";
import { breweryWsError, wsErrorCode } from "../../websocket/home-assistant";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { useRecipeScreenUi, type CatalogFailure } from "../../shared/components/recipe-screen-ui";

type Water = NonNullable<RecipeResult["water"]>;
const props = defineProps<{
  recipeId: string;
  revision: number;
  stale?: boolean;
  readVersion: number;
  readFailed: boolean;
  blocked?: boolean;
  water: Water;
  refresh: () => void;
}>();
const emit = defineEmits<{ sending: [pending: boolean] }>();
const { hass, i18n, language, numberFormat, onlineContext } = useRecipeScreenUi();
const id = useId();
const action = useTemplateRef<HTMLElement>("action");
const pencilIcon =
  "M3 17.25V21h3.75l11.06-11.06-3.75-3.75L3 17.25M20.71 7.04a1 1 0 0 0 0-1.42l-2.34-2.34a1 1 0 0 0-1.42 0l-1.83 1.83 3.75 3.75z";
const heading = useTemplateRef<HTMLElement>("heading");
const savedTargets = computed<Targets>(() => props.water.targets);
const hasTargets = computed(() => Object.keys(savedTargets.value).length > 0);
const savedProfile = computed(() => {
  if (!hasTargets.value) return i18n.value.t("water.profiles.not_set");
  const profile = recognizeProfile(props.water.targets, props.water.catalog);
  return profile
    ? (i18n.value.translateOptional(`water_profiles.${profile.name}.title`) ?? profile.name)
    : i18n.value.t("water.profiles.custom_composition");
});
const format = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);

function concentration(ion: (typeof ions)[number]) {
  const value = savedTargets.value[ion];
  return value === undefined ? "—" : format.value.number(value, "mg/l", "source");
}

const expanded = ref(false);
const dirty = ref(false);
const editor = shallowRef<{ water: Water; revision: number }>();
const account = computed<string | undefined>((previous) =>
  hass.value ? hass.value.user?.id : previous,
);
const admin = computed<boolean>((previous) =>
  hass.value ? Boolean(hass.value.user?.is_admin) : Boolean(previous),
);
const stale = computed(
  () => !onlineContext.value || props.stale || hass.value?.connection?.connected === false,
);
type WriteRequest = { targets: Targets; revision: number };
type Write = { request: WriteRequest } & (
  | { phase: "sending" }
  | { phase: "interrupted" }
  | { phase: "unconfirmed" }
  | { phase: "checking"; acknowledged: boolean; timedOut: boolean }
);
const write = shallowRef<Write>();
const pending = computed(() => Boolean(write.value && write.value.phase !== "unconfirmed"));
const failure = shallowRef<CatalogFailure>();
const notice = ref<"profile_conflict" | "profile_unconfirmed">();
const conflicted = computed(() => notice.value === "profile_conflict");
watch(pending, (pending) => emit("sending", pending), { flush: "sync" });
onBeforeUnmount(() => {
  write.value = undefined;
  editor.value = undefined;
});

function discardEditor() {
  expanded.value = false;
  editor.value = undefined;
  dirty.value = false;
  failure.value = undefined;
  notice.value = undefined;
}

watch(
  [account, () => props.recipeId],
  () => {
    write.value = undefined;
    discardEditor();
  },
  { flush: "sync" },
);
watch(
  admin,
  (allowed) => {
    if (!allowed) discardEditor();
  },
  { flush: "sync" },
);

async function focus(element: typeof action) {
  await nextTick();
  if (onlineContext.value && element.value?.isConnected) element.value.focus();
}

function toggle() {
  if (!admin.value || !onlineContext.value || props.blocked || pending.value) return;
  if (expanded.value) {
    expanded.value = false;
    void focus(action);
  } else {
    if (!editor.value && stale.value) return;
    editor.value ??= { water: props.water, revision: props.revision };
    expanded.value = true;
    void focus(heading);
  }
}

function finish() {
  discardEditor();
  void focus(action);
}

function cancel() {
  if (!pending.value && onlineContext.value) finish();
}

function check(request: WriteRequest, acknowledged: boolean, timedOut = false) {
  write.value = { request, phase: "checking", acknowledged, timedOut };
  props.refresh();
}

watch(
  () => {
    const current = write.value;
    return current?.phase === "sending" || current?.phase === "interrupted"
      ? current.request
      : undefined;
  },
  (request, _, onCleanup) => {
    if (!request) return;
    // Keep the original deadline even if an earlier reconnect read still sees the old revision.
    const timeout = setTimeout(() => check(request, false, true), 15_000);
    onCleanup(() => clearTimeout(timeout));
  },
  { flush: "sync" },
);

watch(
  [onlineContext, () => hass.value?.connection],
  ([online, connection], [wasOnline, previousConnection], onCleanup) => {
    const interrupted = () => {
      const current = write.value;
      if (current?.phase === "sending") write.value = { ...current, phase: "interrupted" };
    };
    if (
      !online ||
      connection?.connected === false ||
      (wasOnline && previousConnection !== connection)
    )
      interrupted();
    if (!online || !connection) return;
    connection.addEventListener("disconnected", interrupted);
    onCleanup(() => connection.removeEventListener("disconnected", interrupted));
  },
  { immediate: true, flush: "sync" },
);

watch(
  () => props.readVersion,
  () => {
    const current = write.value;
    if (
      stale.value ||
      !current ||
      (current.phase !== "checking" && current.phase !== "interrupted")
    )
      return;
    // A read can confirm the requested targets before the ACK, but the old revision can
    // still be visible while the write is running.
    if (sameTargets(props.water.targets, current.request.targets)) {
      write.value = undefined;
      finish();
      return;
    }
    if (current.phase === "interrupted") return;
    write.value = current.timedOut ? { request: current.request, phase: "unconfirmed" } : undefined;
    if (editor.value)
      notice.value =
        current.acknowledged || props.revision !== current.request.revision
          ? "profile_conflict"
          : "profile_unconfirmed";
  },
);

function writePhase(request: WriteRequest) {
  const current = write.value;
  return current?.request === request ? current.phase : undefined;
}

async function save(targets?: Targets) {
  const client = hass.value;
  const draft = editor.value;
  if (
    !client?.user?.is_admin ||
    !draft ||
    stale.value ||
    props.blocked ||
    pending.value ||
    conflicted.value
  )
    return;
  if (!targets) {
    finish();
    return;
  }
  failure.value = undefined;
  notice.value = undefined;
  const request: WriteRequest = { targets, revision: draft.revision };
  write.value = { request, phase: "sending" };
  try {
    await recipeCatalog(client).setWaterTargets(props.recipeId, draft.revision, targets);
    const phase = writePhase(request);
    if (!phase) return;
    if (phase === "unconfirmed") {
      // The timeout read released the UI. A late ACK refreshes the summary without
      // taking ownership of any editor opened since then.
      write.value = undefined;
      props.refresh();
      return;
    }
    check(request, true);
  } catch (error) {
    const phase = writePhase(request);
    if (!phase) return;
    if (phase === "unconfirmed") {
      write.value = undefined;
      return;
    }
    const code = wsErrorCode(error);
    if (typeof code !== "string" || code === "unknown_error") {
      check(request, false);
      return;
    }
    if (!editor.value) {
      check(request, false);
      return;
    }
    if (code === "revision_conflict") {
      write.value = undefined;
      notice.value = "profile_conflict";
      props.refresh();
      return;
    }
    const message = await breweryWsError(client, error);
    if (!writePhase(request)) return;
    if (editor.value) {
      failure.value = message;
      write.value = undefined;
    } else {
      check(request, false);
    }
  }
}
</script>

<template>
  <section class="recipe-water" :aria-labelledby="`${id}-heading`">
    <div class="profile-heading">
      <h3 :id="`${id}-heading`" ref="heading" tabindex="-1">
        <IngredientIcon kind="water" />
        {{ i18n.t("water.fields.profile") }}
      </h3>
      <ha-icon-button
        v-if="admin && hasTargets && !expanded"
        ref="action"
        :label="i18n.t('water.profiles.edit')"
        :path="pencilIcon"
        :aria-expanded="false"
        :aria-controls="editor ? id : undefined"
        :disabled.prop="pending || blocked || (!editor && stale)"
        @click="toggle"
      />
      <ha-button
        v-else-if="admin"
        ref="action"
        class="brewery-button-wrap"
        appearance="plain"
        :aria-expanded="expanded"
        :aria-controls="editor ? id : undefined"
        :disabled.prop="pending || blocked || (!editor && stale)"
        @click="toggle"
      >
        {{ i18n.t(expanded ? "water.profiles.collapse" : "ui.actions.select") }}
      </ha-button>
    </div>

    <div v-if="!expanded" class="profile-overview">
      <div class="profile-heading">
        <span>{{ savedProfile }}</span>
        <span v-if="hasTargets" class="secondary">{{
          i18n.t("water.fields.concentration_unit")
        }}</span>
      </div>
      <dl v-if="hasTargets">
        <div v-for="ion in ions" :key="ion">
          <dt>{{ ionScales[ion].symbol }}</dt>
          <dd>{{ concentration(ion) }}</dd>
        </div>
      </dl>
      <span v-if="dirty" class="secondary" role="status">{{
        i18n.t("ui.planning.unsaved_water_changes")
      }}</span>
    </div>

    <div v-if="editor" :id="id" :hidden="!expanded" :inert="!expanded">
      <WaterProfilePicker
        :water="editor.water"
        :visible="expanded && onlineContext"
        :disabled="pending || Boolean(blocked)"
        :save-disabled="stale || conflicted"
        @dirty="dirty = $event"
        @save="save"
        @cancel="cancel"
      />
      <ha-alert v-if="notice || failure" alert-type="error" role="alert">
        {{
          notice
            ? i18n.t(`water.messages.${notice}`)
            : (failure?.message ?? i18n.t("ui.catalog.request_failed"))
        }}
        <code v-if="failure?.path && !failure.message">{{ failure.path }}</code>
      </ha-alert>
    </div>

    <template v-if="expanded || !editor">
      <p v-if="write?.phase === 'checking'" role="status">
        {{ i18n.t("water.messages.profile_checking") }}
      </p>
      <ha-button
        v-if="
          write?.phase === 'checking' &&
          readFailed &&
          onlineContext &&
          hass?.connection?.connected !== false
        "
        appearance="plain"
        @click="refresh"
      >
        {{ i18n.t("ui.actions.retry") }}
      </ha-button>
    </template>
  </section>
</template>

<style scoped>
.recipe-water {
  margin-block: var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
}
.profile-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
h3 {
  display: flex;
  align-items: center;
  gap: var(--ha-space-2, 8px);
  margin: 0;
}
.secondary {
  color: var(--secondary-text-color);
}
dl {
  margin: var(--ha-space-1, 4px) 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 4em), 1fr));
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
}
dd {
  margin: 0;
}
</style>
