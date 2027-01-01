<script setup lang="ts">
import BreweryEmptyState from "../../shared/components/brewery-empty-state.vue";
import { computed, nextTick, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";
import type { HopCatalogEvent } from "../../websocket/models.jsonschema";
import { callBreweryWS, wsErrorCode, type HomeAssistant } from "../../websocket/home-assistant";
import { useI18n } from "../../shared/localization/localization";
import { confirmDeletion, restoreDeletionFocus } from "../../shared/ha/ha-confirm-deletion";
import { useHaComponents } from "../../shared/ha/ha-components";
import { decimalFormatter } from "../../shared/forms/form-values";
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import ContextMessage from "../../shared/components/context-message.vue";
import { pencilIcon } from "../../shared/components/pencil-icon";
import HopPassportEditor from "./hop-passport-editor.vue";
import {
  samePassportValue,
  passportDisplayKey,
  passportNameNumbers,
  type PassportNumbers,
  PassportReadTimeout,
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
    initialName?: string;
    writable?: boolean;
    mode?: "pick" | "manage";
    isActive?: () => boolean;
    getClient?: () => HomeAssistant | undefined;
    writeMarker?: { interrupted: () => boolean; mark: (interrupted: boolean) => void };
  }>(),
  { writable: true, mode: "pick" },
);
const emit = defineEmits<{
  select: [passport: HopPassport | null];
  close: [];
  numbers: [numbers: PassportNumbers];
  editing: [];
  edited: [];
}>();
const active = () => props.isActive?.() ?? true;
const client = () => props.getClient?.() ?? props.hass;
const managing = computed(() => props.mode === "manage");
const locale = useI18n(() => props.hass.language);
const format = computed(() =>
  decimalFormatter(props.hass.language, props.hass.locale?.number_format),
);
const host = useTemplateRef<HTMLElement>("host");
const newButton = useTemplateRef<HTMLElement>("newButton");
const components = useHaComponents(
  () =>
    client().user?.is_admin && props.writable
      ? ["buttons", "lists", "dialog"]
      : ["buttons", "lists"],
  () => (active() ? props.hass : undefined),
  () => host.value,
);

const passports = shallowRef<HopPassport[]>([]);
const language = computed(() => props.hass.language);
function displayDate(fact: HopFacts["retail_repacked"] | HopFacts["purchased"]) {
  if (!fact) return undefined;
  const formatter = new Intl.DateTimeFormat(language.value, {
    timeZone: "UTC",
    year: "numeric",
    month: "2-digit",
    ...(fact.precision === "day" ? { day: "2-digit" } : {}),
  });
  return formatter.format(
    new Date(`${fact.value}${fact.precision === "month" ? "-01" : ""}T00:00:00Z`),
  );
}

const pickNumbers = computed(() =>
  passportNameNumbers(passports.value.map(({ package: pack }) => pack)),
);

const rows = computed(() => {
  const groups = new Map<string, string[]>();
  const entries = passports.value.map((row) => {
    const { id, facts } = row.package;
    const key = managing.value ? passportDisplayKey(facts) : undefined;
    if (key !== undefined) {
      const group = groups.get(key) ?? [];
      group.push(id);
      groups.set(key, group);
    }
    return { row, id, key };
  });
  for (const group of groups.values()) group.sort();
  return entries.map((entry) => {
    const group = entry.key === undefined ? undefined : groups.get(entry.key);
    const number =
      entry.key === undefined
        ? pickNumbers.value.get(entry.id)?.number
        : group && group.length > 1
          ? group.indexOf(entry.id) + 1
          : undefined;
    return { ...entry, number, ...passportDescription(entry.row.package.facts, number) };
  });
});
watch(
  passports,
  () => {
    if (!managing.value) emit("numbers", pickNumbers.value);
  },
  { flush: "sync" },
);
const editor = shallowRef<{ passport?: HopPassport }>();
const confirmation = shallowRef<AbortController>();
const finishing = ref(false);
const focusReturn = shallowRef<HTMLElement>();
const loading = ref(false);
const failure = ref<"refused" | "uncertain" | "conflict" | "review_create">();
const listReadErrors = {
  hop_packages_unavailable: "hop_passport.list_storage_unavailable",
  invalid_storage: "hop_passport.list_invalid_storage",
  unauthorized: "hop_passport.list_unauthorized",
  connection_lost: "hop_passport.list_connection_lost",
  local_timeout: "hop_passport.list_timeout",
  unknown_error: "hop_passport.list_unknown",
} as const;
type ListReadCode = keyof typeof listReadErrors;
const failedRead = shallowRef<{ version: number; code: ListReadCode }>();

function listReadCode(error: unknown): ListReadCode {
  if (error instanceof PassportReadTimeout) return "local_timeout";
  const code = wsErrorCode(error);
  if (code === "hop_packages_unavailable" || code === "invalid_storage" || code === "unauthorized")
    return code;
  // Home Assistant's WebSocket client can reject with a local error result.
  const nested = error && typeof error === "object" && "error" in error ? error.error : undefined;
  if (
    code === "connection_lost" ||
    code === "disconnected" ||
    error === 3 ||
    code === 3 ||
    wsErrorCode(nested) === 3
  )
    return "connection_lost";
  return "unknown_error";
}
const listCurrent = ref(false);
const retrying = ref(false);
const retryButton = useTemplateRef<HTMLElement>("retryButton");
const showRetry = useDelayedPending(() => retrying.value);
const connected = ref(props.hass.connection?.connected ?? true);
const canWrite = computed(() => Boolean(client().user && props.writable !== false));
const canDelete = computed(() => canWrite.value && client().user?.is_admin === true);

type Change =
  | { kind: "create"; facts: HopFacts; selection: HopSelection; knownIds: Set<string> }
  | { kind: "update"; facts: HopFacts; selection: HopSelection; previous: HopPassport }
  | { kind: "delete"; previous: HopPassport };
const attempt = shallowRef<Change>();
const pending = ref(false);
const showWriteIndicator = useDelayedPending(() => pending.value);
const writeReview = ref(props.writeMarker?.interrupted() ?? false);
const writeUnresolved = computed(() => Boolean(attempt.value) || writeReview.value);
const blocked = computed(() => loading.value || writeUnresolved.value || finishing.value);
const refreshDisabled = computed(() => !connected.value || pending.value || loading.value);
function acknowledgeWriteReview() {
  if (!writeReview.value || editor.value || !connected.value || !listCurrent.value || loading.value)
    return;
  props.writeMarker?.mark(false);
  writeReview.value = false;
}
const listBlocked = computed(() => blocked.value || !connected.value || !listCurrent.value);

const showRetryButton = computed(() =>
  Boolean((attempt.value && !pending.value) || failedRead.value || retrying.value),
);
watch(showRetryButton, async (show) => {
  const button = retryButton.value;
  const root = button?.getRootNode();
  if (show || !button || !(root instanceof Document || root instanceof ShadowRoot)) return;
  if (root.activeElement !== button) return;
  await nextTick();
  if (!(root.activeElement instanceof HTMLElement) || root.activeElement === document.body)
    (newButton.value ?? host.value)?.focus({ preventScroll: true });
});

let timer: ReturnType<typeof setTimeout> | undefined;
let live = true;
let readVersion = 0;
let snapshotVersion = 0;
let restartSubscription: ((reconcileWrite?: boolean) => void) | undefined;
let subscriptionCurrent = false;
let writeVersion = 0;
onScopeDispose(() => {
  live = false;
  closeConfirmation();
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
  },
  { flush: "sync" },
);
watch(
  [
    () => (active() ? client().connection : null),
    () => managing.value && canWrite.value,
    () => managing.value && canDelete.value,
  ],
  ([connection], [previous], cleanup) => {
    invalidateRead();
    connected.value = active() && (connection?.connected ?? true);
    if (connection !== previous) {
      writeVersion++;
      setUncertain();
    }
    let subscription: Promise<() => Promise<void>> | undefined;
    let subscriptionVersion = 0;
    let firstEventTimer: ReturnType<typeof setTimeout>;
    function stop() {
      subscriptionVersion++;
      subscriptionCurrent = false;
      clearTimeout(firstEventTimer);
      const closing = subscription;
      subscription = undefined;
      void closing?.then((unsubscribe) => unsubscribe()).catch(() => undefined);
    }
    function start(reconcileWrite = false) {
      connected.value = true;
      if (!connection || subscription) return;
      const version = ++subscriptionVersion;
      const interrupted =
        (reconcileWrite || managing.value) && !pending.value ? attempt.value : undefined;
      let acknowledged = false;
      let firstSnapshot: HopCatalogEvent | undefined;
      loading.value = !attempt.value || managing.value;
      const accept = ({ packages, error }: HopCatalogEvent) => {
        clearTimeout(firstEventTimer);
        subscriptionCurrent = true;
        snapshotVersion++;
        if (!retrying.value) loading.value = false;
        if (packages === null) {
          listCurrent.value = false;
          failedRead.value = { version: readVersion, code: error ?? "unknown_error" };
        } else {
          passports.value = packages;
          listCurrent.value = true;
          failedRead.value = undefined;
          if (interrupted && interrupted === attempt.value) reconcile(interrupted, packages);
        }
      };
      firstEventTimer = setTimeout(() => {
        if (version !== subscriptionVersion) return;
        stop();
        listCurrent.value = false;
        loading.value = false;
        failedRead.value = { version: readVersion, code: "local_timeout" };
      }, passportTimeoutMs);
      subscription = connection.subscribeMessage<HopCatalogEvent>(
        (snapshot) => {
          if (version !== subscriptionVersion) return;
          if (acknowledged) accept(snapshot);
          else firstSnapshot = snapshot;
        },
        { type: "brewery/hop_packages/subscribe" },
        { resubscribe: false },
      );
      void subscription.then(
        () => {
          if (version !== subscriptionVersion) return;
          acknowledged = true;
          if (firstSnapshot) accept(firstSnapshot);
          firstSnapshot = undefined;
        },
        (error: unknown) => {
          if (version !== subscriptionVersion) return;
          stop();
          listCurrent.value = false;
          loading.value = false;
          failedRead.value = { version: readVersion, code: listReadCode(error) };
        },
      );
    }
    const ready = () => start();
    restartSubscription = start;
    const disconnected = () => {
      const interruptedRead = loading.value;
      stop();
      invalidateRead();
      connected.value = false;
      if (managing.value) writeVersion++;
      // HA dispatches disconnected before the rejected list promise reaches its catch.
      if (interruptedRead) failedRead.value = { version: readVersion, code: "connection_lost" };
      setUncertain();
    };
    connection?.addEventListener("ready", ready);
    connection?.addEventListener("disconnected", disconnected);
    if (connected.value) ready();
    cleanup(() => {
      stop();
      restartSubscription = undefined;
      connection?.removeEventListener("ready", ready);
      connection?.removeEventListener("disconnected", disconnected);
    });
  },
  { immediate: true, flush: "sync" },
);
function invalidateRead() {
  readVersion++;
  loading.value = false;
  retrying.value = false;
  listCurrent.value = false;
}

async function load(explicit = false) {
  if (refreshDisabled.value) return;
  const version = ++readVersion;
  const snapshot = snapshotVersion;
  const unknown = attempt.value;
  loading.value = true;
  retrying.value = explicit;
  try {
    const current = await readPassportDeadline(
      callBreweryWS(client(), { type: "brewery/hop_packages/list" }),
    );
    if (!live || version !== readVersion) return;
    if (subscriptionCurrent && snapshot === snapshotVersion) {
      listCurrent.value = true;
      failedRead.value = undefined;
      passports.value = current;
    }
    if (unknown && unknown === attempt.value && listCurrent.value)
      reconcile(unknown, passports.value);
  } catch (error) {
    if (live && version === readVersion && snapshot === snapshotVersion) {
      listCurrent.value = false;
      if (!(error instanceof DOMException && error.name === "AbortError"))
        failedRead.value = { version, code: listReadCode(error) };
    }
  } finally {
    if (live && version === readVersion) {
      loading.value = false;
      retrying.value = false;
      if (explicit) restartSubscription?.(true);
    }
  }
}
function reconcile(change: Change, current: HopPassport[]) {
  // Create has no client-assigned ID. A matching new row is evidence for the
  // operator, never an identity we silently assign to this context.
  if (change.kind === "create") {
    if (managing.value) {
      // A list can overtake a create. Neither presence nor absence proves its outcome.
      writeReview.value = true;
      completeAttempt();
      finishEditor();
      return;
    }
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
    finishEditor();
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
    finishEditor();
    return;
  }
  settle();
  if (row?.revision !== before.revision) {
    failure.value = "conflict";
    closeConfirmation();
  }
}

function settle() {
  props.writeMarker?.mark(false);
  completeAttempt();
}
function completeAttempt() {
  clearTimeout(timer);
  attempt.value = undefined;
  pending.value = false;
  failure.value = undefined;
}
async function write(change: Change) {
  if (listBlocked.value || !canWrite.value || (change.kind === "delete" && !canDelete.value))
    return;
  const version = writeVersion;
  const isCurrent = () => live && attempt.value === change && version === writeVersion;
  attempt.value = change;
  pending.value = true;
  failure.value = undefined;
  props.writeMarker?.mark(true);
  timer = setTimeout(setUncertain, passportTimeoutMs);
  try {
    if (change.kind === "delete") {
      const id = change.previous.package.id;
      await callBreweryWS(client(), {
        type: "brewery/hop_packages/delete",
        package_id: id,
        expected_revision: change.previous.revision,
      });
      if (!isCurrent()) return;
      settle();
      closeConfirmation();
      finishEditor();
    } else {
      const selection = change.selection === undefined ? {} : { selection: change.selection };
      if (change.kind === "create")
        await callBreweryWS(client(), {
          type: "brewery/hop_packages/create",
          facts: change.facts,
          ...selection,
        });
      else
        await callBreweryWS(client(), {
          type: "brewery/hop_packages/update",
          package_id: change.previous.package.id,
          expected_revision: change.previous.revision,
          facts: change.facts,
          ...selection,
        });
      if (!isCurrent()) return;
      settle();
      finishEditor();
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
  if (confirmation.value) closeConfirmation();
  else if (editor.value) closeEditor();
  else emit("close");
}

function leaveEditor() {
  if (attempt.value) return false;
  if (!confirmation.value) return true;
  closeConfirmation();
  return false;
}
function finishEditor() {
  if (managing.value) {
    finishing.value = true;
    emit("edited");
  } else closeEditor();
}

defineExpose({ back, leaveEditor, closeEditor, editing: editor });

function openEditor(event: Event, passport?: HopPassport) {
  if (!canWrite.value || listBlocked.value) return;
  focusReturn.value = event.currentTarget as HTMLElement;
  failure.value = undefined;
  editor.value = { passport };
  if (managing.value) emit("editing");
}
function closeEditor() {
  if (attempt.value || !editor.value) return;
  editor.value = undefined;
  finishing.value = false;

  void nextTick(() => {
    const trigger = focusReturn.value?.isConnected ? focusReturn.value : newButton.value;
    if (trigger) void restoreDeletionFocus(trigger, () => live && !editor.value);
  });
}
function passportDescription(facts: HopFacts, number?: number) {
  const details = [
    facts.declared_aa_pct === undefined
      ? locale.value.t("hop_passport.unknown_aa")
      : `${locale.value.t("hop_passport.label_aa")} ${format.value(facts.declared_aa_pct)} %`,
    facts.growing_origin?.country_code,
    facts.harvest_year?.value,
  ]
    .filter((value) => value !== undefined)
    .join(" · ");
  return {
    displayName: number ? `${facts.name} · №${number}` : facts.name,
    details,
    retail: displayDate(facts.retail_repacked),
    purchase: displayDate(facts.purchased),
  };
}
function passportLabel(entry: ReturnType<typeof passportDescription>) {
  return [
    entry.displayName,
    entry.details,
    entry.retail && `${locale.value.t("hop_passport.retail")} · ${entry.retail}`,
    entry.purchase && `${locale.value.t("hop_passport.purchase")} · ${entry.purchase}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

watch(
  [active, managing, editor, canDelete, listBlocked, () => client().user?.id],
  closeConfirmation,
  { flush: "sync" },
);

function askDelete(event: Event, passport: HopPassport) {
  const trigger = event.currentTarget;
  const current = editor.value;
  const entry = rows.value.find(({ id }) => id === passport.package.id);
  if (
    !(trigger instanceof HTMLElement) ||
    !active() ||
    !canDelete.value ||
    components.stateOf("dialog") !== "ready" ||
    listBlocked.value ||
    confirmation.value ||
    !entry ||
    !current
  )
    return;
  const controller = new AbortController();
  const user = client().user?.id;
  const isCurrent = () =>
    live && active() && current === editor.value && user === client().user?.id;
  confirmation.value = controller;
  const focusTrigger = () => nextTick(() => restoreDeletionFocus(trigger, isCurrent));
  confirmDeletion(trigger, {
    title: locale.value.t("ui.deletion.delete") ?? "",
    text: locale.value.t("hop_passport.delete_question") ?? "",
    items: [passportLabel(passportDescription(passport.package.facts, entry.number))],
    cancel: locale.value.t("ui.actions.cancel") ?? "",
    confirm: locale.value.t("ui.deletion.delete") ?? "",
    signal: controller.signal,
    waitForHistory: true,
    accept: () => {
      if (!isCurrent() || confirmation.value !== controller || controller.signal.aborted) return;
      confirmation.value = undefined;
      void write({ kind: "delete", previous: passport }).then(() => {
        if (!attempt.value && failure.value === "refused") void focusTrigger();
      });
    },
    closed: (accepted) => {
      if (confirmation.value === controller) confirmation.value = undefined;
      if (!accepted) void focusTrigger();
    },
  });
}
function closeConfirmation() {
  const current = confirmation.value;
  confirmation.value = undefined;
  current?.abort();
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
  <section
    ref="host"
    tabindex="-1"
    class="passports"
    :aria-busy="loading || components.state.value === 'loading'"
    :aria-label="locale.t('hop_passport.title')"
  >
    <h3 v-if="managing && !editor">{{ locale.t("hop_passport.title") }}</h3>
    <p v-if="components.state.value === 'error'" role="alert">
      {{ locale.t("ui.states.component_unavailable") }}
    </p>
    <p v-if="failure" role="alert">{{ locale.t(`hop_passport.${failure}`) }}</p>
    <ContextMessage v-if="failedRead" :key="failedRead.version" severity="error" class="list-error">
      {{ locale.t(listReadErrors[failedRead.code]) }}
      {{ locale.t("hop_passport.list_diagnostic_code") }} <code>{{ failedRead.code }}</code>
    </ContextMessage>
    <p v-if="writeReview" role="alert">
      {{ locale.t("ui.navigation.passport_interrupted_write") }}
    </p>
    <div v-if="writeReview && !editor && listCurrent && connected && !loading" class="actions">
      <ha-button appearance="outlined" @click="acknowledgeWriteReview">
        {{ locale.t("ui.navigation.verified") }}
      </ha-button>
    </div>
    <ha-button
      v-if="showRetryButton"
      ref="retryButton"
      type="button"
      appearance="outlined"
      :disabled.prop="!managing && refreshDisabled"
      :aria-disabled="managing ? refreshDisabled : undefined"
      @click="load(true)"
      :loading.prop="showRetry"
    >
      {{ locale.t("hop_passport.reload") }}
    </ha-button>

    <div v-if="editor">
      <HopPassportEditor
        v-if="editor"
        :key="editor.passport?.package.id ?? 'new'"
        :hass="hass"
        :passport="editor.passport"
        :initial-name="initialName"
        :cancel-disabled="Boolean(attempt)"
        :saving="showWriteIndicator && attempt?.kind !== 'delete'"
        :save-disabled="!listCurrent"
        :disabled="
          !canWrite ||
          !connected ||
          finishing ||
          (editor.passport ? blocked : pending || Boolean(attempt)) ||
          failure === 'conflict' ||
          failure === 'review_create'
        "
        @save="save"
        @close="finishEditor"
      >
        <ha-button
          v-if="editor.passport && canDelete"
          type="button"
          appearance="plain"
          variant="danger"
          :disabled.prop="
            listBlocked || failure === 'conflict' || components.stateOf('dialog') !== 'ready'
          "
          :loading.prop="showWriteIndicator && attempt?.kind === 'delete'"
          @click="askDelete($event, editor.passport)"
          >{{ locale.t("ui.deletion.delete") }}</ha-button
        >
      </HopPassportEditor>
    </div>
    <div v-show="!editor" class="passports">
      <h3 v-if="!managing">{{ locale.t("hop_passport.title") }}</h3>
      <template v-if="!passports.length && listCurrent && connected && !loading && !failedRead">
        <BreweryEmptyState
          v-if="managing && components.state.value === 'ready'"
          section
          icon="mdi:hops"
          :heading="locale.t('hop_passport.empty')"
        />
        <p v-else-if="!managing">{{ locale.t("hop_passport.empty") }}</p>
      </template>
      <ha-list-base v-if="rows.length" :aria-label="locale.t('hop_passport.title')">
        <ul class="passports" role="presentation">
          <li v-for="entry in rows" :key="entry.id" role="presentation">
            <component
              :is="managing && !canWrite ? 'ha-list-item-base' : 'ha-list-item-button'"
              class="passport-choice"
              :aria-current="!managing && entry.id === selectedId ? 'true' : undefined"
              :aria-disabled="managing && !canWrite ? undefined : listBlocked"
              @click="
                managing ? openEditor($event, entry.row) : !listBlocked && emit('select', entry.row)
              "
            >
              <ha-icon
                slot="start"
                :icon="entry.id === selectedId ? 'mdi:check-circle' : 'mdi:hops'"
                aria-hidden="true"
              />
              <strong slot="headline">{{ entry.displayName }}</strong>
              <span slot="supporting-text" class="passport-description">
                <span>{{ entry.details }}</span>
                <span v-if="entry.retail"
                  >{{ locale.t("hop_passport.retail") }} · {{ entry.retail }}</span
                >
                <span v-if="entry.purchase"
                  >{{ locale.t("hop_passport.purchase") }} · {{ entry.purchase }}</span
                >
              </span>
            </component>
            <ha-icon-button
              v-if="canWrite && !managing"
              :path="pencilIcon"
              :label="`${locale.t('hop_passport.edit')} · ${passportLabel(entry)}`"
              :disabled.prop="listBlocked"
              @click="openEditor($event, entry.row)"
            />
          </li>
        </ul>
      </ha-list-base>
      <div class="actions">
        <ha-button
          v-if="canWrite"
          ref="newButton"
          type="button"
          appearance="outlined"
          :disabled.prop="listBlocked || Boolean(confirmation)"
          @click="openEditor($event)"
        >
          {{ locale.t("hop_passport.new") }}
        </ha-button>
        <ha-button
          v-if="!managing"
          type="button"
          appearance="plain"
          :disabled.prop="blocked || Boolean(confirmation)"
          @click="emit('select', null)"
        >
          {{ locale.t("hop_passport.none") }}
        </ha-button>
        <ha-button
          v-if="!managing"
          type="button"
          appearance="plain"
          :disabled.prop="Boolean(attempt) || Boolean(confirmation)"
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
li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  min-inline-size: 0;
  border-block-end: 1px solid var(--divider-color);
}
.passport-choice {
  min-inline-size: 0;
}
ha-list-item-button::part(headline),
ha-list-item-button::part(supporting-text) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.passport-description {
  display: grid;
  min-inline-size: 0;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-2, 8px);
}
.list-error code {
  user-select: text;
  -webkit-user-select: text;
}
h3,
p {
  margin: 0;
}
</style>
