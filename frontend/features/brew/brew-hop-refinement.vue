<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { computed, nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from "vue";
import { createRegionalNumberFormatter } from "../../shared/formatting/quantity-format";
import { actionFocusAvailable } from "../../shared/ha/ha-confirm-deletion";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { callBreweryWS, wsErrorCode } from "../../websocket/home-assistant";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import { brewDisplay } from "./brew-display";
import type { BrewMutation, BrewRequest } from "./use-brew-state";

type Result = Commands["brewery/brews/calculate_hop_refinement"]["result"];
type Attempt = { batch: string; revision: number; proposal?: string };

const props = defineProps<{
  state: BrewState;
  live: boolean;
  disabled: boolean;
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
const context = computed(() => (expired.value ? undefined : props.state.hop_refinement));
const enabled = computed(() => props.live && !props.disabled && canBrew.value);
const result = shallowRef<Result>();
const action = shallowRef<"calculate" | "save">();
const notice = shallowRef<string>();
const uncertain = shallowRef<Attempt>();
const checked = shallowRef<Attempt>();
const checking = shallowRef<symbol>();
const abandoned = shallowRef(false);
const heading = useTemplateRef<HTMLElement>("heading");
const search = useTemplateRef<HTMLElement>("search");
const apply = useTemplateRef<HTMLElement>("apply");
let generation = 0;
let writing: Attempt | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;

function clearResult() {
  clearTimeout(expiry);
  result.value = undefined;
}

function invalidate() {
  generation++;
  clearResult();
  if (action.value === "calculate") action.value = undefined;
  notice.value = undefined;
  checked.value = undefined;
  checking.value = undefined;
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
  [() => props.state.batch_id, () => props.state.stage, () => hass.value?.user?.id],
  () => {
    uncertain.value = undefined;
    abandoned.value = false;
    writing = undefined;
    if (action.value === "save") action.value = undefined;
  },
  { flush: "sync" },
);

function reason(code: string | undefined) {
  return code && i18n.value.translateOptional(`brew.hop_refinement.reasons.${code}`);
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
  if (!client || !enabled.value || action.value || uncertain.value || context.value?.reason) return;
  const epoch = ++generation;
  const { batch_id, revision } = props.state;
  const started = performance.now();
  const trigger = search.value;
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
    if (response.proposal_id) {
      if (hadFocus && root?.activeElement === trigger) {
        void nextTick(() => apply.value?.focus({ preventScroll: true }));
      }
      // The server owns expiry. Use the request start as the conservative UI deadline.
      expiry = setTimeout(
        () => {
          clearResult();
          notice.value = "hop_calculation_stale";
          restoreFocus();
        },
        Math.max(0, 15_000 - (performance.now() - started)),
      );
    }
  } catch (error) {
    if (generation === epoch) showError(error);
  } finally {
    if (generation === epoch) action.value = undefined;
  }
}

async function readBack() {
  const attempt = uncertain.value;
  if (!props.live || !attempt || checking.value) return;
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
    // The next live snapshot or explicit check can still confirm the write.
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
  const panel = heading.value?.parentElement;
  const root = panel?.getRootNode() as Document | ShadowRoot | undefined;
  const focused = root?.activeElement;
  if (!focused || !panel?.contains(focused)) return;
  void nextTick(() => {
    if (focused.isConnected || root?.activeElement) return;
    const target = (preferSearch ? search.value : heading.value) ?? props.stageFocus();
    if (target?.isConnected && actionFocusAvailable(target)) {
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
  const epoch = generation;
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
      () => uncertain.value === attempt,
    );
    if (uncertain.value === attempt) {
      if (reply.outcome === "revision_conflict") {
        uncertain.value = undefined;
        notice.value = "revision_conflict";
      } else {
        confirm(reply.state);
      }
    }
  } catch (error) {
    if (uncertain.value !== attempt) return;
    const code = wsErrorCode(error);
    if (
      code === "hop_calculation_stale" ||
      code === "brew_action_unavailable" ||
      code === "revision_conflict" ||
      code === "unauthorized"
    ) {
      uncertain.value = undefined;
      if (generation === epoch) showError(error);
    } else {
      await readBack();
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
const showAction = useDelayedPending(() => action.value);
const showCheck = useDelayedPending(() => Boolean(checking.value));
</script>

<template>
  <section
    v-if="context"
    class="refinement"
    :aria-busy="Boolean(action || checking)"
    :aria-label="i18n.t('brew.hop_refinement.title')"
  >
    <h3 ref="heading" tabindex="-1">{{ i18n.t("brew.hop_refinement.title") }}</h3>
    <dl v-if="context.basis" class="basis">
      <template v-for="field in ['volume', 'density', 'ph'] as const" :key="field">
        <dt>{{ i18n.t(`brew.hop_refinement.${field}`) }}</dt>
        <dd>
          {{
            number(
              field === "volume"
                ? context.basis.post_boil_l
                : field === "density"
                  ? context.basis.post_boil_sg
                  : context.basis.post_boil_ph,
              field === "density" ? 4 : 2,
            )
          }}
          <span v-if="context.basis[`${field}_source`]">
            ·
            {{ i18n.translateOptional(`brew.hop_refinement.${context.basis[`${field}_source`]}`) }}
          </span>
          <span v-if="reason(context.basis[`${field}_issue`])">
            · {{ reason(context.basis[`${field}_issue`]) }}
          </span>
        </dd>
      </template>
    </dl>
    <table v-if="context.rows?.length">
      <thead>
        <tr>
          <th scope="col">{{ i18n.t("brew.hop_refinement.hop") }}</th>
          <th scope="col">{{ i18n.t("brew.hop_refinement.current") }}</th>
          <th v-if="result?.proposal_id" scope="col">
            {{ i18n.t("brew.hop_refinement.proposed") }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, index) in context.rows" :key="row.index">
          <th scope="row">
            {{ row.name }}
            <div class="timing">{{ display.authorCondition(row.timing) }}</div>
          </th>
          <td>{{ number(row.grams) }}</td>
          <td v-if="result?.proposal_id">{{ number(result.proposed_grams?.[index]) }}</td>
        </tr>
      </tbody>
    </table>
    <dl v-if="context.target_ibu_42 !== undefined" class="basis">
      <dt>{{ i18n.t("brew.hop_refinement.target") }}</dt>
      <dd>{{ number(context.target_ibu_42, 1) }}</dd>
      <template v-if="result || state.hop_correction">
        <dt>
          {{
            i18n.t(
              result
                ? "brew.hop_refinement.current_forecast"
                : "brew.hop_refinement.saved_forecast",
            )
          }}
        </dt>
        <dd>
          {{
            number(result ? result.current.ibu_42 : state.hop_correction?.forecast.baseline_ibu, 1)
          }}
        </dd>
      </template>
      <template v-if="result?.proposal_id">
        <dt>{{ i18n.t("brew.hop_refinement.proposed_forecast") }}</dt>
        <dd>{{ number(result.proposed_ibu_42, 1) }}</dd>
      </template>
    </dl>
    <p v-if="abandoned" role="status">{{ i18n.t("brew.hop_refinement.abandoned") }}</p>
    <p v-if="uncertain || notice || result?.reason || context.reason" role="status">
      {{
        uncertain
          ? i18n.t("brew.hop_refinement.unknown")
          : (reason(notice ?? result?.reason ?? context.reason) ??
            i18n.t("brew.hop_refinement.failed"))
      }}
    </p>
    <div class="actions">
      <template v-if="result?.proposal_id">
        <ha-button
          ref="apply"
          :disabled="!enabled || Boolean(action || uncertain)"
          :loading.prop="showAction && action === 'save' && writing?.proposal !== undefined"
          @click="save(false)"
        >
          {{ i18n.t("brew.hop_refinement.apply") }}
        </ha-button>
        <ha-button @click="leave">{{ i18n.t("brew.hop_refinement.leave") }}</ha-button>
      </template>
      <ha-button
        v-else
        ref="search"
        :disabled="!enabled || Boolean(action || uncertain || context.reason)"
        :loading.prop="showAction && action === 'calculate'"
        @click="calculate"
      >
        {{ i18n.t("brew.hop_refinement.search") }}
      </ha-button>
      <ha-button
        v-if="state.hop_correction"
        appearance="plain"
        :disabled="!enabled || Boolean(action || uncertain)"
        :loading.prop="showAction && action === 'save' && writing?.proposal === undefined"
        @click="save(true)"
      >
        {{ i18n.t("brew.hop_refinement.reset") }}
      </ha-button>
      <ha-button
        v-if="uncertain"
        :disabled="!live || Boolean(checking)"
        :loading.prop="showCheck"
        @click="readBack"
      >
        {{ i18n.t("brew.hop_refinement.check") }}
      </ha-button>
      <ha-button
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
  padding: var(--ha-space-3);
  border: 1px solid var(--divider-color);
  border-radius: var(--ha-border-radius-sm);
}
h3,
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
dd,
th {
  overflow-wrap: anywhere;
}
table {
  width: 100%;
}
th {
  text-align: start;
  font-weight: 500;
}
.timing {
  color: var(--secondary-text-color);
}
td {
  font-variant-numeric: tabular-nums;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ha-space-1);
}
</style>
