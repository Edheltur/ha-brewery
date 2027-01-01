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

function number(value: number | null | undefined, digits = 1) {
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
const proposal = computed(() => (result.value?.proposal_id ? result.value : undefined));
const doses = computed(() => {
  const offer = proposal.value;
  if (!offer) return [];
  return (context.value?.rows ?? []).map((row, index) => {
    const current = offer.current_grams[index];
    const proposed = offer.proposed_grams?.[index];
    return { ...row, current, proposed, changed: current !== proposed };
  });
});
const diagnostics = computed(() => {
  const basis = result.value?.basis ?? context.value?.basis;
  if (!basis) return [];
  const { t } = i18n.value;
  const messages = [
    basis.ph_source === "default"
      ? t("brew.hop_refinement.default_ph", { value: number(basis.post_boil_ph, 2) })
      : undefined,
    basis.volume_source === "plan" ||
    basis.volume_issue === "plan_pre_boil_volume" ||
    basis.density_issue === "plan_pre_boil_volume"
      ? t("brew.hop_refinement.planned_volume")
      : undefined,
    basis.density_source === "plan" ? t("brew.hop_refinement.planned_density") : undefined,
  ];
  const shown = new Set([context.value?.reason, result.value?.reason, notice.value]);
  for (const issue of [basis.volume_issue, basis.density_issue, basis.ph_issue]) {
    if (!issue || shown.has(issue) || issue === "no_control" || issue === "plan_pre_boil_volume")
      continue;
    messages.push(reason(issue));
  }
  return [...new Set(messages.filter((message) => message !== undefined))];
});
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
        v-if="context && !proposal"
        id="brew-hop-refinement-search"
        :label="i18n.t('brew.hop_refinement.search')"
        :accessible-label="i18n.t('brew.hop_refinement.search')"
        icon="mdi:scale"
        :details="rowDetails"
        :sparge="false"
        :can-brew="canBrew"
        :disabled="!enabled || Boolean(action || uncertain || context.reason)"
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
    <div
      v-if="
        result ||
        diagnostics.length ||
        abandoned ||
        showSave ||
        uncertain ||
        notice ||
        (context && state.hop_correction)
      "
      :class="proposal ? 'proposal-card' : 'refinement-details'"
    >
      <template v-if="proposal">
        <h3 class="proposal-title">
          <ha-icon icon="mdi:scale" aria-hidden="true" />
          {{ i18n.t("brew.hop_refinement.title") }}
        </h3>
        <div class="dose-layout">
          <ul class="dose-list" role="list">
            <li v-for="row in doses" :key="row.index" class="dose-row">
              <div class="dose-name">
                {{ row.name }}
                <div class="secondary">{{ display.authorCondition(row.timing) }}</div>
              </div>
              <div
                class="dose-values"
                role="group"
                :aria-label="
                  i18n.t('brew.hop_refinement.dose_comparison', {
                    before: number(row.current),
                    after: number(row.proposed),
                  })
                "
              >
                <span class="dose-before" aria-hidden="true">{{ number(row.current) }}</span>
                <span class="dose-arrow" aria-hidden="true">→</span>
                <span class="dose-after" :class="{ accent: row.changed }" aria-hidden="true">
                  {{ number(row.proposed) }}&nbsp;{{ i18n.t("brew.hop_refinement.grams") }}
                </span>
              </div>
            </li>
          </ul>
        </div>
        <div class="bitterness">
          <div class="bitterness-heading">
            <h4>{{ i18n.t("brew.hop_refinement.bitterness") }}</h4>
            <span class="secondary">{{ i18n.t("brew.hop_refinement.day_42") }}</span>
          </div>
          <dl class="forecasts">
            <div>
              <dt :aria-label="i18n.t('brew.hop_refinement.before_accessible')">
                {{ i18n.t("brew.hop_refinement.before") }}
              </dt>
              <dd>{{ ibu(proposal.current.ibu_42) }}</dd>
            </div>
            <div>
              <dt :aria-label="i18n.t('brew.hop_refinement.after_accessible')">
                {{ i18n.t("brew.hop_refinement.after") }}
              </dt>
              <dd class="accent">{{ ibu(proposal.proposed_ibu_42) }}</dd>
            </div>
            <div>
              <dt>{{ i18n.t("brew.hop_refinement.goal") }}</dt>
              <dd>{{ ibu(target) }}</dd>
            </div>
          </dl>
        </div>
      </template>
      <dl v-else-if="result" class="forecasts">
        <div>
          <dt>{{ i18n.t("brew.hop_refinement.current_forecast") }}</dt>
          <dd>{{ ibu(result.current.ibu_42) }}</dd>
        </div>
        <div>
          <dt>{{ i18n.t("brew.hop_refinement.target") }}</dt>
          <dd>{{ ibu(target) }}</dd>
        </div>
      </dl>
      <ul v-if="diagnostics.length" class="diagnostics" aria-live="polite">
        <li v-for="message in diagnostics" :key="message">{{ message }}</li>
      </ul>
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
        v-if="proposal || (context && state.hop_correction) || (uncertain && action !== 'save')"
      >
        <template v-if="proposal">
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
    </div>
  </section>
</template>

<style scoped>
.refinement,
.refinement-focus,
.refinement-details,
.proposal-card {
  display: grid;
  gap: var(--ha-space-2);
  min-width: 0;
  overflow-wrap: anywhere;
}
.proposal-card {
  padding: var(--ha-space-3);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-card-border-radius);
}
p,
dl,
dd,
ul,
h3,
h4 {
  margin: 0;
}
.proposal-title,
.bitterness-heading {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--ha-space-1) var(--ha-space-2);
}
.proposal-title ha-icon {
  align-self: center;
}
.dose-layout {
  container-type: inline-size;
}
.dose-list {
  list-style: none;
  padding: 0;
  display: grid;
  gap: var(--ha-space-2);
  grid-template-columns: minmax(0, 1fr) max-content max-content max-content;
}
.dose-row {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  align-items: baseline;
}
.dose-values {
  display: grid;
  grid-column: 2 / -1;
  grid-template-columns: subgrid;
  text-align: end;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
@container (inline-size < 17em) {
  .dose-name {
    grid-column: 1 / -1;
  }
}
.bitterness,
.proposal-card .actions {
  border-block-start: 1px solid var(--divider-color);
  padding-block-start: var(--ha-space-2);
}
.forecasts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ha-space-1) var(--ha-space-2);
  font-variant-numeric: tabular-nums;
}
.bitterness .forecasts {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.secondary,
.forecasts dt {
  color: var(--secondary-text-color);
}
.accent {
  font-weight: 700;
}
.diagnostics {
  padding-inline-start: var(--ha-space-4);
}
.refinement ha-spinner {
  --ha-spinner-size: 24px;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1);
}
</style>
