<script setup lang="ts">
import { computed, nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from "vue";
import { createRegionalNumberFormatter } from "../../shared/formatting/quantity-format";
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
  mutate: (request: BrewRequest) => Promise<BrewMutation>;
  readSnapshot: () => Promise<BrewState>;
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
onScopeDispose(invalidate);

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
}
watch(() => props.state, confirm, { flush: "sync" });
watch(
  () => props.state.batch_id,
  () => {
    uncertain.value = undefined;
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
  if (!props.live || !uncertain.value) return;
  try {
    confirm(await props.readSnapshot());
  } catch {
    // The next live snapshot or explicit check can still confirm the write.
  }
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
  action.value = "save";
  notice.value = undefined;
  clearResult();
  const focusInside = heading.value?.getRootNode() as Document | ShadowRoot | undefined;
  const focused = focusInside?.activeElement;
  try {
    const reply = await props.mutate(
      proposal
        ? { type: "brewery/brews/apply_hop_refinement", ...request, proposal_id: proposal }
        : { type: "brewery/brews/reset_hop_refinement", ...request },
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
    await nextTick();
    if (focused && !focused.isConnected && !focusInside?.activeElement)
      heading.value?.focus({ preventScroll: true });
  }
}

async function leave() {
  const wasFocused = (heading.value?.getRootNode() as ShadowRoot | undefined)?.activeElement;
  clearResult();
  await nextTick();
  if (wasFocused && !wasFocused.isConnected) search.value?.focus({ preventScroll: true });
}
</script>

<template>
  <section v-if="context" class="refinement" :aria-label="i18n.t('brew.hop_refinement.title')">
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
          <td v-if="result?.proposal_id">{{ number(result.proposed_grams?.[index], 1) }}</td>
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
    <p v-if="action || uncertain || notice || result?.reason || context.reason" role="status">
      {{
        action
          ? i18n.t(`brew.hop_refinement.${action}`)
          : uncertain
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
        @click="calculate"
      >
        {{ i18n.t("brew.hop_refinement.search") }}
      </ha-button>
      <ha-button
        v-if="state.hop_correction"
        appearance="plain"
        :disabled="!enabled || Boolean(action || uncertain)"
        @click="save(true)"
      >
        {{ i18n.t("brew.hop_refinement.reset") }}
      </ha-button>
      <ha-button v-if="uncertain && !action" :disabled="!live" @click="readBack">
        {{ i18n.t("brew.hop_refinement.check") }}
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
