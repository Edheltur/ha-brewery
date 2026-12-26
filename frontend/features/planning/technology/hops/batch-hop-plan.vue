<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";
import HopPassportPicker from "../../../hops/hop-passport-picker.vue";
import {
  hopAgingReason,
  readPassportDeadline,
  samePassportValue,
  type HopPassport,
} from "../../../hops/hop-passport";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import { quantityUnitLabel } from "../../../../shared/formatting/quantity-format";
import { restoreDeletionFocus } from "../../../../shared/ha/ha-confirm-deletion";
import DecimalInput from "../../../../shared/forms/decimal-input.vue";
import { decimalFormatter, parseDecimal } from "../../../../shared/forms/form-values";
import { callBreweryWS, wsErrorCode } from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";

type Batch = Commands["brewery/batches/get"]["result"];
type Plan = Commands["brewery/batches/preview_hop_aging"]["result"];
type Dose = Plan["additions"][number];
type PackageSnapshot = Plan["packages"][string];
type EditorRow = NonNullable<Batch["hop_editor_rows"]>[number];
type Row = {
  source: EditorRow;
  dose: Dose;
  grams: string;
  passport?: HopPassport["package"];
  passportRevision?: number;
  pinned?: PackageSnapshot;
};
const props = defineProps<{
  batch: Batch;
  session: ReturnType<typeof useBatchSession>;
  editable: boolean;
  pending: boolean;
}>();
const { hass, i18n, onlineContext } = useRecipeScreenUi();
const t: typeof i18n.value.t = (key, values) => i18n.value.t(key, values);
const format = computed(() =>
  decimalFormatter(hass.value?.language ?? "en", hass.value?.locale?.number_format),
);
const rows = ref<Row[]>();
const editing = computed(() => Boolean(rows.value));
const picker = shallowRef<{ index: number; returnTo: HTMLElement }>();
const passportPicker = useTemplateRef<InstanceType<typeof HopPassportPicker>>("passportPicker");
const conflictedPackage = ref<string>();
const editButton = shallowRef<HTMLElement>();
const aging = shallowRef<Plan>();
const base = shallowRef<Batch>();
const status = ref<"busy" | "uncertain" | "rejected" | "conflict">();
const attempted = shallowRef<{
  additions: Dose[];
  revision: number;
  packages: { id: string; evaluatedOn?: string; snapshot?: PackageSnapshot }[];
  acknowledged?: { revision: number; plan: Plan | undefined };
}>();
const writable = computed(() => props.editable && Boolean(hass.value?.user));
const draftLocked = computed(
  () => !writable.value || status.value === "busy" || Boolean(attempted.value),
);
const blocked = computed(
  () =>
    !writable.value ||
    props.pending ||
    props.session.reloadRequired.value ||
    !onlineContext.value ||
    status.value === "busy" ||
    Boolean(attempted.value),
);
const summary = computed(() => {
  const recipe =
    props.batch.effective_recipe ??
    ("recipe" in props.batch.batch.brew ? props.batch.batch.brew.recipe : undefined);
  return recipe?.beerjson.ingredients.hop_additions ?? [];
});
const saved = computed(() => props.batch.batch.hop_plan);
const reviewedPackages = computed(() => base.value?.batch.hop_plan?.packages);
const assignmentChanged = computed(() => rows.value?.some(pinnedAssignmentChanged) ?? false);
const historical = computed(() => "recipe" in props.batch.batch.brew);
const referenceOnly = computed(
  () =>
    props.batch.hop_plan_outdated ||
    (historical.value && props.batch.batch.hop_plan_at_start !== "plan"),
);
const basisChanged = computed(
  () =>
    base.value &&
    (base.value.revision !== props.batch.revision ||
      base.value.recipe_revision !== props.batch.recipe_revision),
);

watch(
  () => hass.value?.user?.id,
  () => {
    close(false);
    // Keep an unknown submitted write gated by a read in the new context.
    if (attempted.value) props.session.reloadRequired.value = true;
  },
  { flush: "sync" },
);
function open(event: Event) {
  if (blocked.value || !props.batch.hop_editor_rows?.length) return;
  editButton.value = event.currentTarget as HTMLElement;
  base.value = props.batch;
  rows.value = props.batch.hop_editor_rows.map((source) => ({
    source,
    dose: { ...source.dose },
    grams: source.dose.grams === undefined ? "" : format.value(source.dose.grams),
    passport: source.dose.package_id
      ? reviewedPackages.value?.[source.dose.package_id]?.passport
      : undefined,
    pinned: source.dose.package_id ? reviewedPackages.value?.[source.dose.package_id] : undefined,
  }));
}
function close(focus = true) {
  rows.value = undefined;
  conflictedPackage.value = undefined;
  picker.value = undefined;
  aging.value = undefined;
  base.value = undefined;
  if (!attempted.value) status.value = undefined;
  if (focus)
    void nextTick(() => {
      if (editButton.value) void restoreDeletionFocus(editButton.value, () => !editing.value);
    });
}
function back() {
  if (picker.value) passportPicker.value?.back();
  else if (editing.value && !attempted.value) close();
  else return false;
  return true;
}
defineExpose({ back, editing, unresolved: computed(() => Boolean(attempted.value)) });

function closePicker() {
  const target = picker.value?.returnTo;
  picker.value = undefined;
  if (target) void nextTick(() => restoreDeletionFocus(target, () => !picker.value));
}
function currentPin(row: Row) {
  const id = row.dose.package_id;
  return id ? reviewedPackages.value?.[id] : undefined;
}

function pinnedAssignmentChanged(row: Row) {
  return !samePassportValue(row.pinned, currentPin(row));
}

function assignPassport(
  packageId: string,
  passport: HopPassport["package"],
  pinned?: PackageSnapshot,
  revision?: number,
) {
  for (const assigned of rows.value ?? []) {
    if (assigned.dose.package_id !== packageId) continue;
    assigned.passport = passport;
    assigned.pinned = pinned;
    assigned.passportRevision = revision;
    assigned.dose.variety = passport.facts.name;
  }
  if (conflictedPackage.value === packageId) conflictedPackage.value = undefined;
  aging.value = undefined;
}

function confirmPin(row: Row) {
  const pinned = currentPin(row);
  if (blocked.value || basisChanged.value || !pinned || !pinnedAssignmentChanged(row)) return;
  assignPassport(pinned.passport.id, pinned.passport, pinned);
}

function selectPackage(passport: HopPassport | null) {
  const active = picker.value;
  const row = active && rows.value?.[active.index];
  if (!row || blocked.value) return;
  const previousId = row.dose.package_id;
  if (passport) {
    const packageId = passport.package.id;
    const pinned = reviewedPackages.value?.[packageId];
    if (
      pinned &&
      rows.value?.some(
        (assigned) => assigned.dose.package_id === packageId && pinnedAssignmentChanged(assigned),
      )
    ) {
      closePicker();
      return;
    }
    row.dose.package_id = packageId;
    assignPassport(
      packageId,
      pinned?.passport ?? passport.package,
      pinned,
      pinned ? undefined : passport.revision,
    );
  } else {
    delete row.dose.package_id;
    row.passport = undefined;
    row.pinned = undefined;
    row.passportRevision = undefined;
    row.dose.variety = row.source.original.name;
  }
  if (
    conflictedPackage.value === previousId &&
    !rows.value?.some((assigned) => assigned.dose.package_id === previousId)
  )
    conflictedPackage.value = undefined;
  aging.value = undefined;
  closePicker();
}

const additions = computed(() => {
  if (!rows.value) return undefined;
  const doses: Dose[] = [];
  for (const row of rows.value) {
    const variety = row.dose.variety.trim();
    if (!variety) return undefined;
    if (row.dose.unsupported_amount) {
      doses.push({ ...row.dose, variety });
    } else {
      const grams = parseDecimal(row.grams);
      if (grams === undefined || grams < 0) return undefined;
      doses.push({ ...row.dose, variety, grams });
    }
  }
  return doses;
});

function reconcile(snapshot: Batch, before: typeof attempted.value) {
  const plan = snapshot.batch.hop_plan;
  const ack = before?.acknowledged;
  if (ack && snapshot.revision < ack.revision) return;
  const confirmed =
    before &&
    snapshot.revision > before.revision &&
    (ack
      ? samePassportValue(plan, ack.plan)
      : samePassportValue(plan?.additions, before.additions) &&
        // The same passport and date alone cannot establish the evaluated snapshot.
        before.packages.every(({ id, evaluatedOn, snapshot: expected }) => {
          const actual = plan?.packages[id];
          return (
            expected !== undefined &&
            evaluatedOn !== undefined &&
            actual?.evaluated_on === evaluatedOn &&
            samePassportValue(actual, expected)
          );
        }));
  attempted.value = undefined;
  status.value = undefined;
  if (confirmed) close();
  else if (base.value) status.value = "conflict";
}

function recheck() {
  if (props.pending || !onlineContext.value) return;
  void props.session.run(async (client) => {
    const epoch = props.session.connectionEpoch;
    const before = attempted.value;
    status.value = "busy";
    try {
      await props.session.read(client, true, readPassportDeadline);
      if (props.session.disposed || epoch !== props.session.connectionEpoch) return;
      const snapshot = props.session.batch.value;
      if (!snapshot || props.session.reloadRequired.value) return;
      reconcile(snapshot, before);
    } finally {
      if (status.value === "busy") status.value = attempted.value ? "uncertain" : "conflict";
    }
  }, true);
}

function reviewChanges() {
  if (blocked.value || !canReview.value) return;
  base.value = props.batch;
  aging.value = undefined;
  status.value = undefined;
}
const canReview = computed(
  () =>
    base.value &&
    props.batch.hop_editor_rows &&
    samePassportValue(
      base.value.hop_editor_rows?.map(({ original }) => original),
      props.batch.hop_editor_rows.map(({ original }) => original),
    ),
);

const refused = new Set([
  "unauthorized",
  "invalid_format",
  "planning_unavailable",
  "invalid_planning",
  "invalid_planning_field",
  "recipe_not_found",
]);

function submit(preview: boolean) {
  const draft = additions.value;
  const snapshot = base.value;
  if (
    blocked.value ||
    conflictedPackage.value ||
    assignmentChanged.value ||
    basisChanged.value ||
    !draft ||
    snapshot?.recipe_revision === undefined
  )
    return;
  const selected = (rows.value ?? []).flatMap(({ passport, passportRevision }) =>
    passport && passportRevision !== undefined ? [{ passport, passportRevision }] : [],
  );
  const request = {
    package_revisions: Object.fromEntries(
      selected.map(({ passport, passportRevision }) => [passport.id, passportRevision]),
    ),
    batch_id: snapshot.batch.id,
    expected_revision: snapshot.revision,
    expected_recipe_revision: snapshot.recipe_revision,
    additions: draft,
  };
  void props.session.run(async (client) => {
    const epoch = props.session.connectionEpoch;
    const user = client.user?.id;
    const current = () =>
      !props.session.disposed &&
      onlineContext.value &&
      epoch === props.session.connectionEpoch &&
      hass.value?.user?.id === user;
    status.value = "busy";
    if (!preview) {
      // The form already carries the canonical calendar date in HA's zone.
      const plannedAt = snapshot.edit_form?.data.planned_at;
      const plannedDay = typeof plannedAt === "string" ? plannedAt.slice(0, 10) : undefined;
      attempted.value = {
        additions: draft,
        revision: snapshot.revision,
        packages: (rows.value ?? []).flatMap((row) => {
          const id = row.dose.package_id;
          if (!id) return [];
          const expected = aging.value?.packages[id] ?? row.pinned;
          return [
            {
              id,
              evaluatedOn: row.pinned ? expected?.evaluated_on : plannedDay,
              snapshot: expected,
            },
          ];
        }),
      };
    }
    try {
      if (preview) {
        const response = await readPassportDeadline(
          callBreweryWS(client, {
            type: "brewery/batches/preview_hop_aging",
            ...request,
          }),
        );
        if (current() && writable.value && base.value === snapshot) aging.value = response;
        return;
      }
      const ack = await readPassportDeadline(
        callBreweryWS(client, {
          type: "brewery/batches/save_hop_plan",
          ...request,
          refresh_aging: Boolean(aging.value),
        }),
      );
      if (!current() || !writable.value || !attempted.value) return;
      attempted.value.acknowledged = { revision: ack.revision, plan: ack.batch.hop_plan };
      await props.session.read(client, true, readPassportDeadline);
      if (!current() || !writable.value || props.session.reloadRequired.value) return;
      const fresh = props.session.batch.value;
      if (fresh) reconcile(fresh, attempted.value);
    } catch (error) {
      if (!current()) return;
      const code = wsErrorCode(error);
      const conflict = error as { translation_placeholders?: { package_id?: unknown } };
      const packageId = conflict?.translation_placeholders?.package_id;
      if (
        !attempted.value?.acknowledged &&
        code === "hop_plan_passport_conflict" &&
        typeof packageId === "string"
      ) {
        attempted.value = undefined;
        aging.value = undefined;
        status.value = undefined;
        conflictedPackage.value = packageId;
      } else if (!attempted.value?.acknowledged && typeof code === "string" && refused.has(code)) {
        attempted.value = undefined;
        status.value = "rejected";
      } else if (preview) {
        if (code === "planning_conflict") {
          props.session.reloadRequired.value = true;
          status.value = "uncertain";
        } else status.value = "rejected";
      }
    } finally {
      if (status.value === "busy") status.value = attempted.value ? "uncertain" : undefined;
      if (attempted.value) props.session.reloadRequired.value = true;
    }
  });
}

function timing(original: EditorRow["original"]) {
  const { use, time, duration, step, continuous, specific_gravity, pH } = original.timing ?? {};
  const timeKey =
    continuous || specific_gravity || pH || !use
      ? "time"
      : use === "add_to_boil"
        ? "before_step_end"
        : "after_step_start";
  return [
    use && t(`recipe.composition.${use}`),
    step !== undefined && t("recipe.composition.step", { value: step }),
    time && t(`recipe.composition.${timeKey}`, { value: quantity(time) }),
    duration && t("recipe.composition.duration", { value: quantity(duration) }),
    specific_gravity &&
      t("recipe.composition.specific_gravity", { value: quantity(specific_gravity) }),
    pH && t("recipe.composition.pH", { value: quantity(pH) }),
    continuous && t("recipe.composition.continuous"),
  ]
    .filter(Boolean)
    .join(" · ");
}
function quantity(value?: { unit?: string; value?: number }) {
  if (value?.value === undefined || !value.unit) return "";
  return `${format.value(value.value)} ${quantityUnitLabel(i18n.value, value.unit)}`;
}

function labelAA(passport?: HopPassport["package"]) {
  const aa = passport?.facts.declared_aa_pct;
  return aa === undefined
    ? t("hop_passport.unknown_aa")
    : `${t("hop_passport.label_aa")} ${format.value(aa)} %`;
}

function estimate(row: Row) {
  const id = row.dose.package_id;
  if (!id) return;
  return aging.value?.packages[id] ?? row.pinned;
}
function unavailableAging(row: Row) {
  const reason = hopAgingReason(estimate(row)?.unavailable_reason);
  return t(reason ? `hop_passport.${reason}` : "hop_passport.aging_unavailable");
}
</script>

<template>
  <section v-if="summary.length || saved || editing" :aria-label="t('hop_plan.title')">
    <h3>{{ t("hop_plan.title") }}</h3>
    <div v-show="!editing">
      <ul class="summary">
        <li v-for="(hop, index) in summary" :key="index">
          {{ hop.name }} · {{ quantity(hop.amount) }} · {{ timing(hop) }}
        </li>
      </ul>
      <template v-if="saved">
        <p v-if="referenceOnly">{{ t("hop_plan.reference") }}</p>
        <ul v-if="referenceOnly" class="summary">
          <li v-for="dose in saved.additions" :key="dose.recipe_addition_index">
            {{ dose.variety }} ·
            {{ quantity(dose.unsupported_amount ?? { unit: "g", value: dose.grams ?? 0 }) }}
          </li>
        </ul>
        <p v-for="(snapshot, id) in saved.packages" :key="id">
          {{ snapshot.passport.facts.name }} ·
          {{ t("hop_plan.estimated_on", { date: snapshot.evaluated_on }) }}
        </p>
      </template>
      <ha-button
        v-if="writable && batch.hop_editor_rows?.length"
        type="button"
        appearance="outlined"
        :disabled.prop="blocked"
        @click="open"
      >
        <ha-icon slot="start" icon="mdi:pencil" />
        {{ t("hop_plan.edit") }}
      </ha-button>
    </div>

    <div v-if="rows" class="editor">
      <div v-show="!picker" class="rows">
        <div v-for="(row, index) in rows" :key="row.dose.recipe_addition_index" class="dose">
          <div class="original">
            <strong>{{ row.source.original.name }}</strong>
            <div>{{ timing(row.source.original) }}</div>
            <div>{{ t("hop_plan.recipe_dose") }} · {{ quantity(row.source.original.amount) }}</div>
          </div>
          <div class="package">
            <label>
              {{ t("hop_plan.variety") }}
              <ha-input
                type="text"
                appearance="outlined"
                v-bind="{ 'accessible-label': t('hop_plan.variety') }"
                :value.prop="row.dose.variety"
                :invalid.prop="!row.dose.variety.trim()"
                :required.prop="true"
                :disabled.prop="draftLocked || Boolean(row.passport)"
                @input="row.dose.variety = ($event.currentTarget as HTMLInputElement).value"
              />
            </label>
            <ha-button
              type="button"
              appearance="outlined"
              :disabled.prop="blocked"
              @click="picker = { index, returnTo: $event.currentTarget as HTMLElement }"
            >
              {{ t("hop_plan.choose_package") }}
            </ha-button>
            <small v-if="row.passport">
              <strong class="package-name">{{ row.passport.facts.name }}</strong>
              {{ labelAA(row.passport) }}
              <span v-if="row.passport.facts.purchased">
                · {{ row.passport.facts.purchased.value }}</span
              >
              <span class="uuid">{{ row.passport.id }}</span>
            </small>
            <small v-else>{{ t("hop_passport.none") }}</small>
            <div v-if="pinnedAssignmentChanged(row)" class="package">
              <small role="alert">{{
                t(currentPin(row) ? "hop_plan.pin_changed" : "hop_plan.passport_changed")
              }}</small>
              <template v-if="currentPin(row)">
                <small>
                  {{ currentPin(row)?.passport.facts.name }} ·
                  {{ labelAA(currentPin(row)?.passport) }} ·
                  {{ t("hop_plan.estimated_on", { date: currentPin(row)?.evaluated_on ?? "" }) }}
                  <span v-if="currentPin(row)?.aging">
                    · F {{ format(currentPin(row)!.aging!.factor) }}
                  </span>
                </small>
                <ha-button
                  type="button"
                  appearance="outlined"
                  :disabled.prop="blocked || Boolean(basisChanged)"
                  @click="confirmPin(row)"
                >
                  {{ t("hop_plan.confirm_pin") }}
                </ha-button>
              </template>
            </div>
            <small v-if="estimate(row)">
              {{ t("hop_plan.estimated_on", { date: estimate(row)?.evaluated_on ?? "" }) }}
              <span v-if="estimate(row)?.aging">
                · F {{ format(estimate(row)!.aging!.factor) }}</span
              >
              <span v-else> · {{ unavailableAging(row) }}</span>
            </small>
          </div>
          <div>
            <DecimalInput
              v-if="!row.dose.unsupported_amount"
              :value="row.grams"
              :label="t('hop_plan.grams')"
              :unit="quantityUnitLabel(i18n, 'g')"
              :disabled="draftLocked"
              upgrade-ha-input
              @input="row.grams = $event"
            />
            <p v-else>{{ quantity(row.dose.unsupported_amount) }}</p>
            <ha-checkbox
              v-if="row.source.correctable"
              class="correction"
              :checked.prop="row.dose.in_correction_group"
              :disabled.prop="draftLocked"
              @change="
                row.dose.in_correction_group = ($event.currentTarget as HTMLInputElement).checked
              "
            >
              {{ t("hop_plan.correction") }}
            </ha-checkbox>
          </div>
        </div>
        <div class="actions">
          <ha-button
            type="button"
            appearance="outlined"
            :disabled.prop="
              blocked ||
              Boolean(conflictedPackage) ||
              assignmentChanged ||
              !additions ||
              Boolean(basisChanged) ||
              !rows.some((row) => row.passport)
            "
            @click="submit(true)"
            >{{ t("hop_plan.refresh") }}</ha-button
          >
          <ha-button
            type="button"
            :disabled.prop="
              blocked ||
              Boolean(conflictedPackage) ||
              assignmentChanged ||
              !additions ||
              Boolean(basisChanged)
            "
            @click="submit(false)"
            >{{ t("ui.actions.save") }}</ha-button
          >
          <ha-button
            type="button"
            appearance="plain"
            :disabled.prop="pending || Boolean(attempted)"
            @click="close()"
            >{{ t("ui.actions.cancel") }}</ha-button
          >
        </div>
      </div>
      <HopPassportPicker
        v-if="picker && hass"
        ref="passportPicker"
        :hass="hass"
        :context-key="`${batch.batch.id}:${picker.index}`"
        :selected-id="rows[picker.index]?.dose.package_id"
        :writable="!blocked"
        @close="closePicker"
        @select="selectPackage"
      />
    </div>
    <p v-if="status === 'busy'" role="status">{{ t("ui.states.loading") }}</p>
    <div v-if="status === 'uncertain'" role="alert">
      {{ t("ui.planning.technology_uncertain") }}
      <ha-button
        type="button"
        appearance="plain"
        :disabled.prop="pending || !onlineContext"
        @click="recheck"
      >
        {{ t("ui.planning.technology_check") }}
      </ha-button>
    </div>
    <p v-if="conflictedPackage" role="alert">{{ t("hop_plan.passport_changed") }}</p>
    <p v-if="status === 'rejected'" role="alert">{{ t("ui.planning.technology_failed") }}</p>
    <div v-if="editing && !attempted && (basisChanged || status === 'conflict')" role="alert">
      {{ t(canReview ? "hop_plan.changed" : "hop_plan.reopen") }}
      <ha-button
        v-if="canReview"
        type="button"
        appearance="plain"
        :disabled.prop="blocked"
        @click="reviewChanges"
      >
        {{ t("hop_plan.review") }}
      </ha-button>
    </div>
  </section>
</template>

<style scoped>
section {
  min-inline-size: 0;
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.rows,
.package,
.dose {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--ha-space-2, 8px);
  min-inline-size: 0;
}
.summary {
  padding-inline-start: var(--ha-space-4, 16px);
}
.dose {
  padding-block: var(--ha-space-2, 8px);
  border-block-end: 1px solid var(--divider-color);
}
.package label,
.package-name,
.uuid {
  display: block;
}
.package ha-input {
  inline-size: 100%;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ha-space-2, 8px);
}
ha-checkbox.correction::part(base) {
  min-block-size: 44px;
}
ha-checkbox.correction::part(label) {
  overflow-wrap: anywhere;
  white-space: normal;
}
@container (min-width: 34rem) {
  .dose {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
</style>
