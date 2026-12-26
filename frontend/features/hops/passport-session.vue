<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";
import { callBreweryWS, wsErrorCode, type HomeAssistant } from "../../websocket/home-assistant";
import { useI18n } from "../../shared/localization/localization";
import { restoreDeletionFocus } from "../../shared/ha/ha-confirm-deletion";
import { useHaComponents } from "../../shared/ha/ha-components";
import { decimalFormatter } from "../../shared/forms/form-values";
import HopPassportEditor from "./hop-passport-editor.vue";
import {
  samePassportValue,
  passportTimeoutMs,
  readPassportDeadline,
  type HopFacts,
  type HopPassport,
  type HopSelection,
} from "./hop-passport";

const props = withDefaults(
  defineProps<{
    hass: HomeAssistant;
    selectedId?: string;
    writable?: boolean;
  }>(),
  { writable: true },
);
const emit = defineEmits<{ select: [passport: HopPassport | null]; close: [] }>();
const locale = useI18n(() => props.hass.language);
const format = computed(() =>
  decimalFormatter(props.hass.language, props.hass.locale?.number_format),
);
const host = useTemplateRef<HTMLElement>("host");
const components = useHaComponents(
  () => ["buttons"],
  () => props.hass,
  () => host.value,
);

const passports = shallowRef<HopPassport[]>([]);
const editor = shallowRef<{ passport?: HopPassport }>();
const confirmation = shallowRef<HopPassport>();
const focusReturn = shallowRef<HTMLElement>();
const deleting = shallowRef<HTMLElement>();
const loading = ref(false);
const failure = ref<"refused" | "uncertain" | "conflict" | "review_create">();
const loadFailed = ref(false);
const connected = ref(props.hass.connection?.connected ?? true);
const canWrite = computed(() => Boolean(props.hass.user && props.writable !== false));
const canDelete = computed(() => canWrite.value && props.hass.user?.is_admin === true);

type Change =
  | { kind: "create"; facts: HopFacts; selection: HopSelection; knownIds: Set<string> }
  | { kind: "update"; facts: HopFacts; selection: HopSelection; previous: HopPassport }
  | { kind: "delete"; previous: HopPassport };
const attempt = shallowRef<Change>();
const pending = ref(false);
const blocked = computed(() => pending.value || loading.value || Boolean(attempt.value));

let timer: ReturnType<typeof setTimeout> | undefined;
let live = true;
let readVersion = 0;
let writeVersion = 0;
onScopeDispose(() => {
  live = false;
  clearTimeout(timer);
});

function setUncertain() {
  clearTimeout(timer);
  if (!attempt.value) return;
  pending.value = false;
  failure.value = "uncertain";
}
watch(
  [canWrite, canDelete],
  () => {
    writeVersion++;
    setUncertain();
    if (!attempt.value && !canDelete.value) closeConfirmation();
  },
  { flush: "sync" },
);
watch(
  () => props.hass.connection,
  (connection, previous, cleanup) => {
    invalidateRead();
    connected.value = connection?.connected ?? true;
    if (connection !== previous) {
      writeVersion++;
      setUncertain();
    }
    const ready = () => {
      connected.value = true;
      if (!attempt.value && !editor.value) void load();
    };
    const disconnected = () => {
      invalidateRead();
      connected.value = false;
      setUncertain();
    };
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnected);
    if (connected.value) ready();
    cleanup(() => {
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnected);
    });
  },
  { immediate: true },
);
function invalidateRead() {
  readVersion++;
  loading.value = false;
}

async function load() {
  if (loading.value || pending.value || !connected.value) return;
  const version = ++readVersion;
  const unknown = attempt.value;
  loading.value = true;
  loadFailed.value = false;
  try {
    const current = await readPassportDeadline(
      callBreweryWS(props.hass, { type: "brewery/hop_packages/list" }),
    );
    if (!live || version !== readVersion) return;
    if (unknown && unknown !== attempt.value) return;
    passports.value = current;
    if (unknown && unknown === attempt.value) reconcile(unknown, current);
  } catch {
    if (live && version === readVersion) loadFailed.value = true;
  } finally {
    if (live && version === readVersion) loading.value = false;
  }
}
function reconcile(change: Change, current: HopPassport[]) {
  // Create has no client-assigned ID. A matching new row is evidence for the
  // operator, never an identity we silently assign to this context.
  if (change.kind === "create") {
    const matching = current.some(
      (row) =>
        !change.knownIds.has(row.package.id) &&
        samePassportValue(row.package.facts, change.facts) &&
        samePassportValue(row.package.catalog?.key, change.selection ?? undefined),
    );
    settle();
    failure.value = matching ? "review_create" : undefined;
    return;
  }
  const before = change.previous;
  const row = current.find((item) => item.package.id === before.package.id);
  if (change.kind === "delete" && !row) {
    settle();
    closeConfirmation();
    return;
  }
  if (
    change.kind === "update" &&
    row &&
    row.revision !== before.revision &&
    samePassportValue(row.package.facts, change.facts) &&
    samePassportValue(
      row.package.catalog?.key,
      change.selection === undefined
        ? before.package.catalog?.key
        : (change.selection ?? undefined),
    )
  ) {
    settle();
    closeEditor();
    return;
  }
  settle();
  if (row?.revision !== before.revision) {
    failure.value = "conflict";
    closeConfirmation();
  }
}

function settle() {
  clearTimeout(timer);
  attempt.value = undefined;
  pending.value = false;
  failure.value = undefined;
}
function replace(row: HopPassport) {
  const rest = passports.value.filter((item) => item.package.id !== row.package.id);
  passports.value = [...rest, row];
}
async function write(change: Change) {
  if (
    blocked.value ||
    !connected.value ||
    !canWrite.value ||
    (change.kind === "delete" && !canDelete.value)
  )
    return;
  const version = writeVersion;
  const isCurrent = () => live && attempt.value === change && version === writeVersion;
  attempt.value = change;
  pending.value = true;
  failure.value = undefined;
  timer = setTimeout(setUncertain, passportTimeoutMs);
  try {
    if (change.kind === "delete") {
      const id = change.previous.package.id;
      await callBreweryWS(props.hass, {
        type: "brewery/hop_packages/delete",
        package_id: id,
        expected_revision: change.previous.revision,
      });
      if (!isCurrent()) return;
      passports.value = passports.value.filter((row) => row.package.id !== id);
      settle();
      closeConfirmation();
    } else {
      const selection = change.selection === undefined ? {} : { selection: change.selection };
      const row =
        change.kind === "create"
          ? await callBreweryWS(props.hass, {
              type: "brewery/hop_packages/create",
              facts: change.facts,
              ...selection,
            })
          : await callBreweryWS(props.hass, {
              type: "brewery/hop_packages/update",
              package_id: change.previous.package.id,
              expected_revision: change.previous.revision,
              facts: change.facts,
              ...selection,
            });
      if (!isCurrent()) return;
      replace(row);
      settle();
      closeEditor();
    }
  } catch (error) {
    if (!isCurrent()) return;
    const code = wsErrorCode(error);
    if (code === "revision_conflict" || code === "hop_package_not_found") {
      setUncertain();
      void load();
    } else if (
      typeof code === "string" &&
      [
        "hop_packages_unavailable",
        "hop_card_unavailable",
        "invalid_hop_package",
        "invalid_storage",
        "unauthorized",
        "invalid_format",
      ].includes(code)
    ) {
      settle();
      failure.value = "refused";
    } else {
      setUncertain();
    }
  }
}

function back() {
  if (attempt.value) return;
  if (editor.value) closeEditor();
  else if (confirmation.value) closeConfirmation();
  else if (!loading.value) emit("close");
}

defineExpose({ back });

function openEditor(event: Event, passport?: HopPassport) {
  if (!canWrite.value || blocked.value) return;
  focusReturn.value = event.currentTarget as HTMLElement;
  failure.value = undefined;
  editor.value = { passport };
}
function closeEditor() {
  if (attempt.value) return;
  editor.value = undefined;
  void nextTick(() => {
    if (focusReturn.value) void restoreDeletionFocus(focusReturn.value, () => live);
  });
}
function askDelete(event: Event, passport: HopPassport) {
  if (!canDelete.value || blocked.value) return;
  deleting.value = event.currentTarget as HTMLElement;
  confirmation.value = passport;
  failure.value = undefined;
}
function closeConfirmation() {
  if (attempt.value) return;
  confirmation.value = undefined;
  void nextTick(() => {
    if (deleting.value) void restoreDeletionFocus(deleting.value, () => live);
  });
}
function save(facts: HopFacts, selection: HopSelection) {
  const previous = editor.value?.passport;
  if (failure.value === "conflict" || failure.value === "review_create") return;
  void write(
    previous
      ? { kind: "update", facts, selection, previous }
      : {
          kind: "create",
          facts,
          selection,
          knownIds: new Set(passports.value.map((row) => row.package.id)),
        },
  );
}
</script>

<template>
  <section ref="host" class="passports" :aria-label="locale.t('hop_passport.title')">
    <p v-if="components.state.value === 'loading'" role="status">
      {{ locale.t("ui.states.loading") }}
    </p>
    <p v-if="pending || loading" role="status">{{ locale.t("ui.states.loading") }}</p>
    <p v-if="failure" role="alert">{{ locale.t(`hop_passport.${failure}`) }}</p>
    <p v-if="loadFailed" role="alert">{{ locale.t("hop_passport.refused") }}</p>
    <ha-button
      v-if="(attempt && !pending) || loadFailed"
      type="button"
      appearance="outlined"
      :disabled.prop="!connected || pending || loading"
      @click="load"
    >
      {{ locale.t("hop_passport.reload") }}
    </ha-button>

    <HopPassportEditor
      v-if="editor"
      :hass="hass"
      :passport="editor.passport"
      :cancel-disabled="Boolean(attempt)"
      :disabled="
        !canWrite || !connected || blocked || failure === 'conflict' || failure === 'review_create'
      "
      @save="save"
      @close="closeEditor"
    />
    <div v-show="!editor" class="passports">
      <h3>{{ locale.t("hop_passport.title") }}</h3>
      <p v-if="!passports.length && !loading && !loadFailed">
        {{ locale.t("hop_passport.empty") }}
      </p>
      <ul class="passports">
        <li v-for="row in passports" :key="row.package.id">
          <strong>{{ row.package.facts.name }}</strong>
          <div>
            {{
              row.package.facts.declared_aa_pct === undefined
                ? locale.t("hop_passport.unknown_aa")
                : `${locale.t("hop_passport.label_aa")} ${format(row.package.facts.declared_aa_pct)} %`
            }}
          </div>
          <div v-if="row.package.facts.harvest_year">
            {{ locale.t("hop_passport.harvest") }} · {{ row.package.facts.harvest_year.value }}
          </div>
          <div v-if="row.package.facts.retail_repacked">
            {{ locale.t("hop_passport.retail") }} · {{ row.package.facts.retail_repacked.value }}
          </div>
          <div v-if="row.package.facts.purchased">
            {{ locale.t("hop_passport.purchase") }} · {{ row.package.facts.purchased.value }}
          </div>
          <div v-if="row.package.facts.growing_origin">
            {{ row.package.facts.growing_origin.place }}
          </div>
          <div v-if="row.package.catalog">
            {{ row.package.catalog.card.name }} · {{ row.package.catalog.key.slug }}
          </div>
          <code>{{ row.package.id }}</code>
          <div class="actions">
            <ha-button
              type="button"
              :appearance="row.package.id === selectedId ? 'filled' : 'outlined'"
              :aria-pressed="row.package.id === selectedId"
              :disabled.prop="blocked || Boolean(confirmation)"
              @click="emit('select', row)"
            >
              {{ locale.t("hop_passport.select") }}
            </ha-button>
            <ha-button
              v-if="canWrite"
              type="button"
              appearance="plain"
              :disabled.prop="blocked || Boolean(confirmation)"
              @click="openEditor($event, row)"
            >
              {{ locale.t("hop_passport.edit") }}
            </ha-button>
            <ha-button
              v-if="canDelete"
              type="button"
              appearance="plain"
              variant="danger"
              :disabled.prop="blocked || Boolean(confirmation)"
              @click="askDelete($event, row)"
            >
              {{ locale.t("ui.deletion.delete") }}
            </ha-button>
          </div>
        </li>
      </ul>
      <div
        v-if="confirmation"
        class="confirmation"
        role="group"
        :aria-label="locale.t('hop_passport.delete_question')"
      >
        <p>{{ locale.t("hop_passport.delete_question") }}</p>
        <p>{{ confirmation.package.facts.name }} · {{ confirmation.package.id }}</p>
        <div class="actions">
          <ha-button
            type="button"
            appearance="plain"
            :disabled.prop="Boolean(attempt)"
            @click="closeConfirmation"
            >{{ locale.t("ui.actions.cancel") }}</ha-button
          >
          <ha-button
            type="button"
            variant="danger"
            :disabled.prop="blocked || !connected || !canDelete"
            @click="write({ kind: 'delete', previous: confirmation })"
          >
            {{ locale.t("ui.deletion.delete") }}
          </ha-button>
        </div>
      </div>
      <div class="actions">
        <ha-button
          v-if="canWrite"
          type="button"
          appearance="outlined"
          :disabled.prop="blocked || !connected || loadFailed || Boolean(confirmation)"
          @click="openEditor($event)"
        >
          {{ locale.t("hop_passport.new") }}
        </ha-button>
        <ha-button
          type="button"
          appearance="plain"
          :disabled.prop="blocked || Boolean(confirmation)"
          @click="emit('select', null)"
        >
          {{ locale.t("hop_passport.none") }}
        </ha-button>
        <ha-button
          type="button"
          appearance="plain"
          :disabled.prop="blocked || Boolean(confirmation)"
          @click="emit('close')"
        >
          {{ locale.t("ui.actions.cancel") }}
        </ha-button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.passports {
  display: grid;
  min-inline-size: 0;
  gap: var(--ha-space-2, 8px);
  overflow-wrap: anywhere;
}
ul {
  list-style: none;
  padding: 0;
  margin: 0;
}
li,
.confirmation {
  min-inline-size: 0;
  padding: var(--ha-space-2, 8px);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-md, 8px);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
h3,
p {
  margin: 0;
}
</style>
