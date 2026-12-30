<script setup lang="ts">
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { computed, nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from "vue";
import { createRegionalNumberFormatter } from "../../shared/formatting/quantity-format";
import { actionFocusAvailable } from "../../shared/ha/ha-confirm-deletion";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { callBreweryWS, wsErrorCode } from "../../websocket/home-assistant";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import BrewActionRow from "./brew-action-row.vue";
import { brewDisplay, type BrewActionDetail } from "./brew-display";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

type Result = Commands["brewery/brews/calculate_hop_refinement"]["result"];
type Attempt = { batch: string; revision: number; proposal?: string };

const props = defineProps<{
  state: BrewState;
  live: boolean;
  disabled: boolean;
  hidden: boolean;
  offered: boolean;
  stageFocus: () => HTMLElement | null;
  mutate: (request: BrewRequest, isCurrent?: () => boolean) => Promise<BrewMutation>;
  readSnapshot: (isCurrent?: () => boolean) => Promise<BrewState>;
}>();
const { hass, i18n, formatting, language, numberFormat, canBrew } = useRecipeScreenUi();
const display = computed(() => brewDisplay(i18n.value, formatting.value, props.state.time_zone));
const expired = shallowRef(false);
watch(
  () => props.state,
  (state, _, onCleanup) => {
    expired.value = false;
    const deadline = state.hop_refinement?.deadline;
    if (!deadline) return;
    const delay = Date.parse(deadline) - Date.parse(state.observed_at);
    if (delay <= 0) {
      expired.value = true;
      return;
    }
    const timer = setTimeout(() => {
      expired.value = true;
    }, delay);
    onCleanup(() => clearTimeout(timer));
  },
  { immediate: true },
);
const context = computed(() =>
  props.offered && !expired.value ? props.state.hop_refinement : undefined,
);
const enabled = computed(() => props.live && !props.disabled && !props.hidden && canBrew.value);
const result = shallowRef<Result>();
const action = shallowRef<"calculate" | "save">();
const notice = shallowRef<string>();
const readFailed = shallowRef(false);
const uncertain = shallowRef<Attempt>();
const checked = shallowRef<Attempt>();
const checking = shallowRef<symbol>();
const abandoned = shallowRef(false);
const heading = useTemplateRef<HTMLElement>("heading");
const section = useTemplateRef<HTMLElement>("section");
const search = () => section.value?.querySelector<HTMLElement>("#brew-hop-refinement-search");
const apply = useTemplateRef<HTMLElement>("apply");
let generation = 0;
let writing: Attempt | undefined;

function clearResult() {
  result.value = undefined;
}

function invalidate() {
  generation++;
  clearResult();
  if (action.value === "calculate") action.value = undefined;
  notice.value = undefined;
  checked.value = undefined;
  checking.value = undefined;
  readFailed.value = false;
  restoreFocus();
}

watch(
  [
    () => props.state.batch_id,
    () => props.state.stage,
    () => props.state.revision,
    () => props.live,
    () => hass.value?.connection,
    () => hass.value?.user?.id,
    canBrew,
    () => Boolean(context.value),
  ],
  invalidate,
  { flush: "sync" },
);
function detachWrite() {
  writing = undefined;
  if (action.value === "save") action.value = undefined;
}

watch(
  () => Boolean(context.value),
  (open) => {
    // Keep the unresolved attempt available when the server or the deadline closes the window.
    if (!open) detachWrite();
  },
  { flush: "sync" },
);
watch([() => props.live, () => hass.value?.connection, () => props.state.stage], detachWrite, {
  flush: "sync",
});
watch(
  () => hass.value?.connection,
  (connection, _, onCleanup) => {
    // A disconnect and ready can be coalesced into one unchanged live prop.
    function disconnected() {
      invalidate();
      detachWrite();
    }
    connection?.addEventListener("disconnected", disconnected);
    onCleanup(() => connection?.removeEventListener("disconnected", disconnected));
  },
  { immediate: true, flush: "sync" },
);
onScopeDispose(() => {
  invalidate();
  uncertain.value = undefined;
});

function confirm(snapshot: BrewState) {
  const attempt = uncertain.value;
  if (!attempt || snapshot.batch_id !== attempt.batch || snapshot.revision <= attempt.revision)
    return;
  const matches = attempt.proposal
    ? snapshot.hop_correction?.proposal_id === attempt.proposal
    : !snapshot.hop_correction;
  uncertain.value = undefined;
  if (!matches) notice.value = "revision_conflict";
  if (writing === attempt) {
    writing = undefined;
    action.value = undefined;
  }
  restoreFocus();
}
watch(() => props.state, confirm, { flush: "sync" });
watch(
  [() => props.state.batch_id, () => hass.value?.user?.id, canBrew],
  () => {
    uncertain.value = undefined;
    abandoned.value = false;
    detachWrite();
  },
  { flush: "sync" },
);

function reason(code: string | undefined) {
  return code && i18n.value.translateOptional(`brew.hop_refinement.reasons.${code}`);
}

const quantities = computed(() =>
  createQuantityFormatter(i18n.value, language.value, numberFormat.value),
);
function ibu(value: number | null | undefined) {
  return quantities.value.hopForecast(value, false);
}

function number(value: number | null | undefined, digits = 2) {
  return value == null
    ? "—"
    : createRegionalNumberFormatter(language.value, numberFormat.value, {
        maximumFractionDigits: digits,
      }).format(value);
}

function showError(error: unknown) {
  const code = wsErrorCode(error);
  const detail =
    error && typeof error === "object" && "message" in error ? error.message : undefined;
  notice.value =
    code === "brew_action_unavailable" && typeof detail === "string"
      ? detail
      : typeof code === "string"
        ? code
        : "failed";
}

async function calculate() {
  const client = hass.value;
  if (
    !client ||
    !enabled.value ||
    action.value ||
    uncertain.value ||
    !context.value ||
    context.value.reason
  )
    return;
  const epoch = ++generation;
  const { batch_id, revision } = props.state;
  const trigger = search();
  const root = trigger?.getRootNode() as ShadowRoot | undefined;
  const hadFocus = root?.activeElement === trigger;
  clearResult();
  action.value = "calculate";
  notice.value = undefined;
  try {
    const response = await callBreweryWS(client, {
      type: "brewery/brews/calculate_hop_refinement",
      batch_id,
      expected_revision: revision,
    });
    if (generation !== epoch || response.batch_id !== batch_id || response.revision !== revision)
      return;
    result.value = response;
    if (response.proposal_id && hadFocus) {
      void nextTick(() => {
        if (
          generation === epoch &&
          apply.value &&
          (root?.activeElement === trigger || actionFocusAvailable(apply.value))
        )
          apply.value.focus({ preventScroll: true });
      });
    }
  } catch (error) {
    if (generation === epoch) showError(error);
  } finally {
    if (generation === epoch) action.value = undefined;
  }
}

async function readBack() {
  const attempt = uncertain.value;
  if (!enabled.value || !attempt || action.value === "save" || checking.value) return;
  checked.value = undefined;
  readFailed.value = false;
  const check = Symbol();
  checking.value = check;
  const isCurrent = () => uncertain.value === attempt && checking.value === check;
  try {
    const snapshot = await props.readSnapshot(isCurrent);
    if (!isCurrent()) return;
    confirm(snapshot);
    if (
      uncertain.value === attempt &&
      snapshot.batch_id === attempt.batch &&
      snapshot.revision === attempt.revision
    )
      checked.value = attempt;
  } catch {
    if (isCurrent()) readFailed.value = true;
  } finally {
    if (checking.value === check) checking.value = undefined;
  }
}

function stopWaiting() {
  const attempt = uncertain.value;
  if (
    !enabled.value ||
    !attempt ||
    checked.value !== attempt ||
    props.state.batch_id !== attempt.batch ||
    props.state.revision !== attempt.revision
  )
    return;
  uncertain.value = undefined;
  checked.value = undefined;
  abandoned.value = true;
  if (writing === attempt) {
    writing = undefined;
    action.value = undefined;
  }
  restoreFocus();
}

function restoreFocus(preferSearch = false) {
  const panel = section.value;
  const root = panel?.getRootNode() as Document | ShadowRoot | undefined;
  const focused = root?.activeElement;
  if (!focused || !panel?.contains(focused)) return;
  void nextTick(() => {
    const active = root?.activeElement;
    if (
      (focused.isConnected && !props.hidden && actionFocusAvailable(focused as HTMLElement)) ||
      (active && active !== focused && active !== focused.ownerDocument.body)
    )
      return;
    const target = [
      preferSearch && !props.hidden ? search() : undefined,
      props.hidden ? undefined : heading.value,
      props.stageFocus(),
    ].find((element) => element?.isConnected && actionFocusAvailable(element));
    if (target) {
      target.focus({ preventScroll: true });
    }
  });
}

async function save(reset: boolean) {
  if (!enabled.value || !context.value || action.value || uncertain.value) return;
  const proposal = reset ? undefined : result.value?.proposal_id;
  if (reset ? !props.state.hop_correction : !proposal) return;
  const { batch_id, revision } = props.state;
  const attempt = { batch: batch_id, revision, proposal };
  const request = { batch_id, expected_revision: revision };
  writing = attempt;
  uncertain.value = attempt;
  abandoned.value = false;
  action.value = "save";
  notice.value = undefined;
  clearResult();
  const target = heading.value;
  const root = target?.getRootNode() as Document | ShadowRoot | undefined;
  if (target?.parentElement?.contains(root?.activeElement ?? null)) {
    target.focus({ preventScroll: true });
  }
  try {
    const reply = await props.mutate(
      proposal
        ? { type: "brewery/brews/apply_hop_refinement", ...request, proposal_id: proposal }
        : { type: "brewery/brews/reset_hop_refinement", ...request },
      () => writing === attempt && uncertain.value === attempt,
    );
    if (writing === attempt && uncertain.value === attempt) {
      if (reply.outcome === "revision_conflict") {
        uncertain.value = undefined;
        notice.value = "revision_conflict";
      } else {
        confirm(reply.state);
      }
    }
  } catch (error) {
    if (writing !== attempt || uncertain.value !== attempt) return;
    const code = wsErrorCode(error);
    if (
      code === "hop_calculation_stale" ||
      code === "brew_action_unavailable" ||
      code === "revision_conflict" ||
      code === "unauthorized"
    ) {
      uncertain.value = undefined;
      showError(error);
    }
  } finally {
    if (writing === attempt) {
      writing = undefined;
      action.value = undefined;
    }
  }
}

function leave() {
  clearResult();
  restoreFocus(true);
}
const showSave = useDelayedPending(() => action.value === "save");
const showCheck = useDelayedPending(() => Boolean(checking.value));
const basis = computed(() => result.value?.basis ?? context.value?.basis);
const target = computed(() => result.value?.target_ibu_42 ?? context.value?.target_ibu_42);
const rowDetails = computed<BrewActionDetail[]>(() => {
  const code = context.value?.reason;
  if (code) {
    const text = reason(code) ?? code;
    return [{ text, blockingReason: true, diagnostic: { code, text, description: text } }];
  }
  if (target.value === undefined || result.value !== undefined) return [];
  const details = [
    { text: `${i18n.value.t("brew.hop_refinement.target")} · ${ibu(target.value)}` },
  ];
  const current = context.value?.current;
  if (current?.status === "available") {
    details.push({
      text: `${i18n.value.t("brew.hop_refinement.current_forecast")} · ${ibu(current.ibu_42)}`,
    });
  }
  return details;
});
const visible = computed(() =>
  Boolean(context.value || uncertain.value || notice.value || abandoned.value),
);
</script>

<template>
  <section
    v-if="visible"
    v-show="!hidden"
    ref="section"
    class="refinement"
    :aria-busy="Boolean(action || checking)"
    :aria-label="i18n.t('brew.hop_refinement.title')"
  >
    <div ref="heading" tabindex="-1" class="refinement-focus">
      <BrewActionRow
        v-if="context"
        id="brew-hop-refinement-search"
        :label="i18n.t('brew.hop_refinement.search')"
        :accessible-label="i18n.t('brew.hop_refinement.search')"
        icon="mdi:scale"
        :details="rowDetails"
        :sparge="false"
        :can-brew="canBrew"
        :disabled="
          !enabled || Boolean(action || uncertain || context.reason || result?.proposal_id)
        "
        :pending="action === 'calculate'"
        :indicator="action === 'calculate'"
        @activate="calculate"
      />
      <p v-if="context && state.hop_correction" role="status">
        {{ i18n.t("brew.hop_refinement.accepted") }} ·
        {{ i18n.t("brew.hop_refinement.saved_forecast") }} ·
        {{ ibu(state.hop_correction.forecast.baseline_ibu) }}
        <template v-if="context.reason && target !== undefined">
          · {{ i18n.t("brew.hop_refinement.target") }} · {{ ibu(target) }}
        </template>
      </p>
    </div>
    <component
      :is="result?.proposal_id ? 'div' : 'ha-expansion-panel'"
      v-if="basis"
      :header="result?.proposal_id ? undefined : i18n.t('brew.hop_refinement.inputs')"
    >
      <dl class="basis">
        <template v-for="field in ['volume', 'density', 'ph'] as const" :key="field">
          <dt>{{ i18n.t(`brew.hop_refinement.${field}`) }}</dt>
          <dd>
            {{
              number(
                field === "volume"
                  ? basis.post_boil_l
                  : field === "density"
                    ? basis.post_boil_sg
                    : basis.post_boil_ph,
                field === "density" ? 4 : 2,
              )
            }}
            <span v-if="basis[`${field}_source`]">
              ·
              {{ i18n.translateOptional(`brew.hop_refinement.${basis[`${field}_source`]}`) }}
            </span>
            <span
              v-if="
                !(
                  field === 'ph' &&
                  basis.ph_source === 'default' &&
                  basis.ph_issue === 'no_control'
                ) && reason(basis[`${field}_issue`])
              "
            >
              · {{ reason(basis[`${field}_issue`]) }}
            </span>
          </dd>
        </template>
      </dl>

      <table v-if="context?.rows?.length">
        <thead>
          <tr>
            <th scope="col">{{ i18n.t("brew.hop_refinement.current") }}</th>
            <th v-if="result?.proposal_id" scope="col">
              {{ i18n.t("brew.hop_refinement.proposed") }}
            </th>
          </tr>
        </thead>
        <tbody v-for="(row, index) in context.rows" :key="row.index">
          <tr>
            <th scope="rowgroup" :colspan="result?.proposal_id ? 2 : 1">
              {{ row.name }}
              <div class="timing">{{ display.authorCondition(row.timing) }}</div>
            </th>
          </tr>
          <tr>
            <td>{{ number(result ? result.current_grams[index] : row.grams, 1) }}</td>
            <td v-if="result?.proposal_id">{{ number(result.proposed_grams?.[index], 1) }}</td>
          </tr>
        </tbody>
      </table>
    </component>
    <dl v-if="result" class="basis forecasts">
      <dt>{{ i18n.t("brew.hop_refinement.target") }}</dt>
      <dd>{{ ibu(target) }}</dd>
      <dt>{{ i18n.t("brew.hop_refinement.current_forecast") }}</dt>
      <dd>{{ ibu(result.current.ibu_42) }}</dd>
      <template v-if="result?.proposal_id">
        <dt>{{ i18n.t("brew.hop_refinement.proposed_forecast") }}</dt>
        <dd>{{ ibu(result.proposed_ibu_42) }}</dd>
      </template>
    </dl>
    <p v-if="abandoned" role="status">{{ i18n.t("brew.hop_refinement.abandoned") }}</p>
    <ha-spinner v-if="showSave" :aria-label="i18n.t('brew.hop_refinement.save')" />
    <p v-if="action !== 'save' && (uncertain || notice || result?.reason)" role="status">
      {{
        uncertain
          ? i18n.t("brew.hop_refinement.unknown")
          : (reason(notice ?? result?.reason) ?? i18n.t("brew.hop_refinement.failed"))
      }}
    </p>
    <p v-if="readFailed && uncertain" role="status">
      {{ i18n.t("brew.hop_refinement.check_failed") }}
    </p>
    <div
      class="actions"
      v-if="
        result?.proposal_id || (context && state.hop_correction) || (uncertain && action !== 'save')
      "
    >
      <template v-if="result?.proposal_id">
        <ha-button
          class="brewery-button-wrap brewery-button-wrap-roomy"
          ref="apply"
          appearance="filled"
          variant="brand"
          :disabled="!enabled || Boolean(action || uncertain)"
          @click="save(false)"
        >
          {{ i18n.t("brew.hop_refinement.apply") }}
        </ha-button>
        <ha-button
          class="brewery-button-wrap brewery-button-wrap-roomy"
          appearance="plain"
          @click="leave"
          >{{ i18n.t("brew.hop_refinement.leave") }}</ha-button
        >
      </template>
      <ha-button
        class="brewery-button-wrap brewery-button-wrap-roomy"
        v-if="context && state.hop_correction"
        appearance="plain"
        :disabled="!enabled || Boolean(action || uncertain)"
        @click="save(true)"
      >
        {{ i18n.t("brew.hop_refinement.reset") }}
      </ha-button>
      <ha-button
        class="brewery-button-wrap brewery-button-wrap-roomy"
        v-if="uncertain && action !== 'save'"
        :disabled="!enabled || Boolean(checking)"
        :loading.prop="showCheck"
        @click="readBack"
      >
        {{ i18n.t("brew.hop_refinement.check") }}
      </ha-button>
      <ha-button
        class="brewery-button-wrap brewery-button-wrap-roomy"
        v-if="uncertain && checked === uncertain"
        :disabled="!enabled"
        @click="stopWaiting"
      >
        {{ i18n.t("brew.hop_refinement.stop_waiting") }}
      </ha-button>
    </div>
  </section>
</template>

<style scoped>
.refinement {
  display: grid;
  gap: var(--ha-space-2);
  min-width: 0;
  overflow-wrap: anywhere;
}
p,
dl,
dd {
  margin: 0;
}
.basis {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--ha-space-1) var(--ha-space-2);
}
.forecasts {
  grid-template-columns: minmax(0, 1fr) max-content;
}
dd,
th {
  overflow-wrap: anywhere;
}
table {
  width: 100%;
  table-layout: fixed;
  border-spacing: 0;
}
th {
  text-align: start;
  font-weight: 500;
}
.refinement ha-spinner {
  --ha-spinner-size: 24px;
}
.timing {
  font-size: var(--ha-font-size-s, 12px);
  color: var(--secondary-text-color);
}
td {
  padding-block-end: var(--ha-space-2, 8px);
  font-variant-numeric: tabular-nums;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1);
}
</style>
