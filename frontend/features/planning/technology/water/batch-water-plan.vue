<script setup lang="ts">
import TechnologyHeadingIcon from "../technology-heading-icon.vue";
import { computed, useTemplateRef } from "vue";
import { useDelayedPending } from "../../../../shared/components/use-delayed-pending";
import BreweryForm from "../../../../shared/forms/brewery-form.vue";
import ContextMessage from "../../../../shared/components/context-message.vue";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import type { FormValues } from "../../../../shared/forms/models.jsonschema";
import {
  volumeInLiters,
  type createQuantityFormatter,
} from "../../../../shared/formatting/quantity-format";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { PlanningDraft } from "../../session/planning-draft";
import type { useTechnologyWrites } from "../use-technology-writes";
import type { useWaterVolumeEditor } from "./use-water-volume-editor";
import TechnologySaveStatus from "../technology-save-status.vue";
import { volumes } from "./water-volumes";
import { pencilIcon } from "../../../../shared/components/pencil-icon";
import ExpandableSection from "../../../../shared/components/expandable-section.vue";
import MineralizationFields from "../../../water/mineralization-fields.vue";
import WaterPlanDetails from "../../../water/water-plan-details.vue";
import WaterTargets from "../../../water/water-targets.vue";
import IngredientTable from "../../../recipe/ingredient-table.vue";
import WaterSaltTable from "../../../water/water-salt-table.vue";

const props = defineProps<{
  batch: Commands["brewery/batches/get"]["result"];
  id?: string;
  editor: ReturnType<typeof useWaterVolumeEditor>;
  entry?: "date" | "volumes" | "start";
  animationIntent?: "volumes" | "mineralization" | "quote";
  formatter: ReturnType<typeof createQuantityFormatter>;
  restored?: PlanningDraft;
  hasDrafts: boolean;
  pending: boolean;
  running: boolean;
  savedRecipe?: Commands["brewery/batches/get"]["result"]["effective_recipe"];
  reloadRequired: boolean;
  uncertainCreate: boolean;
  technologyEditable: boolean;
  technologyFailure?: ReturnType<typeof useTechnologyWrites>["technologyFailure"]["value"];
  technologyReview?: boolean;
}>();
const emit = defineEmits<{
  edit: [];
  draftChange: [NonNullable<PlanningDraft["form"]>];
  draftFocus: [string | undefined];
  editorChange: [];
  confirm: [FormValues];
  cancel: [];
  retryTechnology: [];
}>();
const { hass, i18n } = useRecipeScreenUi();
const {
  formView,
  planningVolumes,
  waterEditTrigger,
  scaleRequired,
  failedScale,
  scaling,
  mineralizationPending,
  waterDirty,
  status,
  calculation,
  currentQuote,
  removeLegacySalts,
  quote,
  savedDoses,
  previewScale,
  waterEditLabel,
  closeIcon,
  targets,
  hasTargets,
  waterVolumeLabels,
  mineralizationApplicable,
  usesTotalWater,
  vesselLabels,
  form,
  unavailableScale,
  scaleReasonId,
  scaleUnavailableReason,
  scaleControlState,
  waterNumber,
  scaleError,
  scaleWaiting,
  mineralization,
  mineralizationFailure,
  mineralizationStale,
  setMineralization,
  toggleMineralization,
  replacesSalts,
  canPreviewMineralization,
  previewMineralization,
  changePlanningForm,
  changeVolumeText,
  restoreWaterVolumes,
  displayVolumes,
  savedWater,
  draftWater,
  draftTotal,
  waterSegments,
  savedWaterStatus,
  originalPreview,
  effectivePreview,
  draftRatio,
  draftKettleVolumes,
  totalWater,
  liters,
  ratio,
  scaleLabel,
  vesselVolumes,
  mashRatio,
  legacySalts,
  chooseLegacySaltRemoval,
  scaleUnavailableView,
  mineralizationHeading,
  mineralizationTrigger,
  restoreIcon,
} = props.editor;
const showMineralizationRetry = useDelayedPending(() =>
  Boolean(mineralizationFailure.value && mineralizationPending.value),
);
const heading = useTemplateRef<HTMLElement>("heading");
function focusRecoveryOwner() {
  heading.value?.focus();
  return Boolean(heading.value);
}
defineExpose({ focusRecoveryOwner });
const soda = computed(() => props.savedRecipe?.beerjson.type === "soda");
const juiceLiters = computed(() =>
  soda.value
    ? (props.savedRecipe?.beerjson.ingredients.fermentable_additions.reduce(
        (total, addition) => total + (addition.amount ? (volumeInLiters(addition.amount) ?? 0) : 0),
        0,
      ) ?? 0)
    : 0,
);
const nominalMixture = computed(() => {
  const water = savedWater.value?.mash_water_volume;
  return water !== undefined && juiceLiters.value > 0 ? water + juiceLiters.value : undefined;
});
</script>

<template>
  <section v-if="batch.edit_form || displayVolumes || hasTargets">
    <ExpandableSection
      swap
      :open="Boolean(form && hass?.user)"
      :animate="animationIntent === 'volumes'"
    >
      <div v-if="id" class="editor-heading">
        <h3 ref="heading" tabindex="-1" class="technology-heading">
          <TechnologyHeadingIcon kind="water" />
          {{ i18n.t("ui.planning.water_preparation") }}
        </h3>
        <ha-icon-button
          v-if="batch?.edit_form && !planningVolumes && hass?.user"
          ref="waterEditTrigger"
          :path="pencilIcon"
          :label="waterEditLabel"
          :title="waterEditLabel"
          :disabled.prop="pending || reloadRequired || Boolean(entry)"
          class="edit-trigger"
          :class="{ 'inactive-edit-trigger': entry }"
          @click="emit('edit')"
        />
        <ha-icon-button
          v-if="form && hass?.user"
          :path="restoreIcon"
          :label="i18n.t('ui.planning.restore_original_volumes')"
          :title="i18n.t('ui.planning.restore_original_volumes')"
          :disabled.prop="pending || reloadRequired"
          @click="restoreWaterVolumes"
        />
      </div>
      <p v-if="batch && entry !== 'volumes' && savedWater" class="water-total">
        {{ i18n.t("ui.planning.water_total") }}
        <strong>{{ liters(totalWater(savedWater)) }}</strong>
      </p>
      <div v-if="waterSegments && entry !== 'volumes'" class="water-proportions" aria-hidden="true">
        <span v-for="(volume, index) in waterSegments" :key="index" :style="{ flexGrow: volume }" />
      </div>
      <dl v-if="entry !== 'volumes'" class="water-volumes">
        <div
          v-for="(name, index) in volumes"
          v-show="!soda || index === 0 || (juiceLiters > 0 && index === 2)"
          :key="name"
        >
          <dt>
            <span v-if="waterSegments" aria-hidden="true" />
            {{
              i18n.t(soda && !juiceLiters ? "ui.planning.water_total" : waterVolumeLabels[index])
            }}
          </dt>
          <dd>
            {{
              batch.edit_form
                ? typeof batch.edit_form.data[name] === "number"
                  ? formatter.quantity(
                      { value: batch.edit_form.data[name], unit: "l" },
                      "waterPlan",
                    )
                  : i18n.t("ui.planning.unknown")
                : displayVolumes?.[name]
                  ? formatter.quantity(displayVolumes[name].volume, "waterPlan")
                  : i18n.t("ui.planning.unknown")
            }}
          </dd>
        </div>
      </dl>
      <dl v-if="nominalMixture !== undefined && entry !== 'volumes'" class="water-metrics">
        <div>
          <dt>{{ i18n.translateDynamic("carbonation.juice_volume") }}</dt>
          <dd>{{ liters(juiceLiters) }}</dd>
        </div>
        <div>
          <dt>{{ i18n.translateDynamic("carbonation.mixture_nominal") }}</dt>
          <dd>
            {{ liters(nominalMixture) }} ·
            {{ formatter.number((nominalMixture - juiceLiters) / juiceLiters, "", "waterPlan") }}:1
          </dd>
        </div>
      </dl>
      <ha-alert v-if="juiceLiters > 0 && entry !== 'volumes'" alert-type="warning">
        {{ i18n.translateDynamic("carbonation.juice_storage") }}
      </ha-alert>
      <dl v-if="batch && entry !== 'volumes'" class="water-metrics">
        <div v-if="!usesTotalWater">
          <dt>{{ i18n.t("ui.planning.water_ratio") }}</dt>
          <dd>{{ ratio(mashRatio(savedWater, savedRecipe)) }}</dd>
        </div>
        <template v-else-if="batch.non_grain_ratios">
          <div>
            <dt>{{ i18n.t("brew.report.initial_ratio") }}</dt>
            <dd>{{ ratio(batch.non_grain_ratios.initial ?? undefined) }}</dd>
          </div>
          <div>
            <dt>{{ i18n.t("brew.report.final_ratio") }}</dt>
            <dd>{{ ratio(batch.non_grain_ratios.final ?? undefined) }}</dd>
          </div>
        </template>
        <div>
          <dt>{{ i18n.t("ui.planning.water_scale") }}</dt>
          <dd>{{ scaleLabel(batch.batch.recipe_scale ?? 1) }}</dd>
        </div>
      </dl>
      <dl
        v-if="
          !form &&
          id &&
          (batch.fermenter_target_l !== undefined ||
            batch.scaling_outdated ||
            batch.batch.clarifications?.expected_kettle_residual_volume)
        "
        class="water-metrics"
      >
        <div v-if="entry !== 'volumes'">
          <dt>{{ i18n.t("ui.planning.expected_kettle_residual_volume") }}</dt>
          <dd>
            {{ liters(batch.batch.clarifications?.expected_kettle_residual_volume?.volume.value) }}
          </dd>
        </div>
        <div>
          <dt>{{ i18n.t("ui.planning.fermenter_target") }}</dt>
          <dd>
            {{
              batch.fermenter_target_l === undefined
                ? i18n.t("ui.states.unavailable")
                : liters(batch.fermenter_target_l)
            }}
          </dd>
        </div>
        <div>
          <dt>{{ i18n.t("ui.planning.kettle_post_boil") }}</dt>
          <dd>
            {{
              batch.planned_kettle_post_boil_l === undefined
                ? i18n.t("ui.states.unavailable")
                : liters(batch.planned_kettle_post_boil_l)
            }}
          </dd>
        </div>
      </dl>
      <p
        v-if="
          !form &&
          id &&
          batch.fermenter_target_l !== undefined &&
          !batch.batch.clarifications?.expected_kettle_residual_volume
        "
      >
        {{ i18n.t("ui.planning.kettle_residual_unknown") }}
      </p>
      <ContextMessage v-if="batch?.scaling_outdated" severity="warning">
        {{ i18n.t("ui.planning.scaling_outdated") }}
      </ContextMessage>
      <ContextMessage
        v-if="status && entry !== 'volumes'"
        :severity="status === 'outdated' || status === 'volumes_required' ? 'warning' : 'info'"
      >
        {{
          status === "required" || status === "manual"
            ? i18n.t("ui.planning.mineralization_not_calculated")
            : i18n.t(`ui.planning.status.${status}`)
        }}
      </ContextMessage>
      <BreweryForm
        v-if="form && hass?.user"
        ref="formView"
        :format-number="waterNumber"
        :aria-busy="scaleWaiting"
        :key="entry ?? 'create'"
        :definition="form"
        :initial-draft="hasDrafts ? (restored?.form ?? {}) : undefined"
        :restore-focus="restored?.focus"
        @draft-change="emit('draftChange', $event)"
        @draft-focus="emit('draftFocus', $event)"
        :hass="hass"
        :i18n="i18n"
        :pending="pending || Boolean(uncertainCreate)"
        :confirm-label="i18n.t('ui.planning.save_water_preparation')"
        :cancel-label="i18n.t('ui.planning.cancel_water_changes')"
        stacked-actions
        :confirm-disabled="
          (technologyFailure?.group === 'volumes' && technologyFailure.uncertain) ||
          reloadRequired ||
          running ||
          (scaleRequired && !scaling) ||
          (calculation && !currentQuote)
        "
        @change="
          (name, values) => {
            emit('editorChange');
            changePlanningForm(name, values);
          }
        "
        @number-text-change="
          (name, values) => {
            emit('editorChange');
            changeVolumeText(name, values);
          }
        "
        @confirm="emit('confirm', $event)"
        @cancel="emit('cancel')"
      >
        <template #before-field="{ fieldName }">
          <div
            v-if="fieldName === volumes[0] && unavailableScale"
            ref="scaleUnavailableView"
            class="scale-unavailable"
            role="group"
            :aria-label="i18n.t('ui.planning.scale_recipe')"
            :aria-describedby="scaleUnavailableReason ? scaleReasonId : undefined"
          >
            <ha-selector
              v-if="scaleControlState('selector') === 'ready'"
              :hass.prop="hass"
              name=""
              :selector.prop="{ boolean: {} }"
              :required.prop="false"
              :value.prop="false"
              :label.prop="i18n.t('ui.planning.scale_recipe')"
              :disabled.prop="true"
            />
            <span v-else>{{ i18n.t("ui.planning.scale_recipe") }}</span>
            <small v-if="scaleUnavailableReason" :id="scaleReasonId">
              {{ i18n.t(scaleUnavailableReason) }}
            </small>
          </div>
        </template>
        <template #before-actions>
          <div class="planning-group water-editor">
            <p v-if="form.schema.some(({ name }) => name === 'expected_kettle_residual_volume')">
              {{ i18n.t("ui.planning.kettle_residual_hint") }}
            </p>
            <ha-button
              v-if="batch.scaling_outdated && !scaleRequired"
              type="button"
              appearance="plain"
              :disabled="pending || reloadRequired"
              @click="previewScale()"
            >
              {{ i18n.t("ui.planning.reconfirm_scale") }}
            </ha-button>
            <p v-if="scaleError && !scaleWaiting" role="alert">
              {{ scaleError.message ?? i18n.t("ui.planning.scaling_error") }}
            </p>
            <ha-button
              v-if="failedScale === 'preview' && scaleError"
              type="button"
              appearance="plain"
              :disabled="pending || reloadRequired"
              @click="previewScale()"
            >
              {{ i18n.t("ui.actions.retry") }}
            </ha-button>

            <dl
              v-if="form.schema.some(({ name }) => name === 'expected_kettle_residual_volume')"
              class="water-metrics"
              :aria-busy="scaleWaiting"
            >
              <div>
                <dt>{{ i18n.t("ui.planning.fermenter_target") }}</dt>
                <dd v-if="draftKettleVolumes">{{ liters(draftKettleVolumes.fermenters) }}</dd>
                <dd v-else>
                  {{ scaleWaiting ? "—" : i18n.t("ui.states.unavailable") }}
                </dd>
              </div>
              <div>
                <dt>{{ i18n.t("ui.planning.kettle_post_boil") }}</dt>
                <dd v-if="draftKettleVolumes">{{ liters(draftKettleVolumes.kettle) }}</dd>
                <dd v-else>
                  {{ scaleWaiting ? "—" : i18n.t("ui.states.unavailable") }}
                </dd>
              </div>
            </dl>
            <p v-if="draftKettleVolumes?.residualUnknown && id">
              {{ i18n.t("ui.planning.kettle_residual_unknown") }}
            </p>
            <dl class="water-metrics">
              <div>
                <dt>{{ i18n.t("ui.planning.water_total") }}</dt>
                <dd>{{ liters(draftTotal) }}</dd>
              </div>
              <div v-if="!usesTotalWater">
                <dt>{{ i18n.t("ui.planning.water_ratio") }}</dt>
                <dd>{{ ratio(draftRatio) }}</dd>
              </div>
              <div>
                <dt>{{ i18n.t("ui.planning.batch_volume") }}</dt>
                <dd v-if="originalPreview && effectivePreview">
                  {{ formatter.quantity(originalPreview.beerjson.batch_size, "waterPlan") }} →
                  {{ formatter.quantity(effectivePreview.beerjson.batch_size, "waterPlan") }}
                </dd>
                <dd v-else>—</dd>
              </div>
              <div>
                <dt>{{ i18n.t("ui.planning.water_scale") }}</dt>
                <dd>
                  {{ scaleLabel(scaling?.recipe_scale ?? (!scaleRequired ? 1 : undefined)) }}
                </dd>
              </div>
            </dl>
            <ha-expansion-panel
              v-if="originalPreview && effectivePreview"
              :header="i18n.t('ui.planning.recipe_comparison')"
            >
              <IngredientTable
                :recipe="originalPreview.beerjson"
                :comparison="effectivePreview.beerjson"
                :language="hass.language"
                :number-format="hass.locale?.number_format"
                :i18n="i18n"
              />
            </ha-expansion-panel>
            <section
              v-if="mineralizationApplicable"
              class="mineralization"
              :aria-busy="mineralizationPending"
            >
              <ExpandableSection
                swap
                :open="Boolean(mineralization)"
                :animate="animationIntent === 'mineralization'"
              >
                <div class="editor-heading">
                  <h4 ref="mineralizationHeading" tabindex="-1">
                    {{ i18n.t("ui.planning.mineralization") }}
                  </h4>
                  <ha-icon-button
                    v-if="mineralization"
                    :path="closeIcon"
                    :label="i18n.t('ui.planning.cancel_mineralization')"
                    :title="i18n.t('ui.planning.cancel_mineralization')"
                    :disabled.prop="pending || Boolean(uncertainCreate)"
                    @click="toggleMineralization"
                  />
                </div>
                <ContextMessage v-if="!hasTargets && !legacySalts" severity="info">
                  {{ i18n.t("ui.planning.no_water_target") }}
                </ContextMessage>
                <template v-if="legacySalts">
                  <WaterSaltTable
                    :doses="savedDoses"
                    :volumes="vesselVolumes(savedWater)"
                    :vessel-labels="vesselLabels"
                  />
                  <ContextMessage v-if="removeLegacySalts" severity="warning">
                    {{ i18n.t("ui.planning.remove_salts_on_save") }}
                  </ContextMessage>
                  <ha-button
                    class="brewery-button-wrap"
                    type="button"
                    appearance="plain"
                    :disabled.prop="pending || reloadRequired"
                    @click="chooseLegacySaltRemoval(!removeLegacySalts)"
                  >
                    {{
                      i18n.t(removeLegacySalts ? "ui.actions.cancel" : "ui.planning.remove_salts")
                    }}
                  </ha-button>
                </template>
                <ContextMessage
                  v-if="
                    hasTargets &&
                    (!mineralization ||
                      (savedWaterStatus === 'outdated' && !(mineralizationStale && !currentQuote)))
                  "
                  :severity="
                    savedWaterStatus === 'outdated' || savedWaterStatus === 'required'
                      ? 'warning'
                      : 'info'
                  "
                >
                  {{ i18n.t(`ui.planning.status.${savedWaterStatus}`) }}
                </ContextMessage>
                <template v-if="hasTargets && mineralization">
                  <WaterTargets v-if="hasTargets" :targets="targets" inline />
                  <MineralizationFields
                    :has-potassium-target="targets.potassium !== undefined"
                    :model-value="mineralization"
                    :disabled="pending || reloadRequired || Boolean(uncertainCreate)"
                    @update:model-value="setMineralization"
                  />
                  <ContextMessage v-if="mineralizationStale && !currentQuote" severity="warning">
                    {{ i18n.t("ui.planning.preview_outdated") }}
                  </ContextMessage>
                  <ContextMessage v-if="mineralizationFailure" severity="error">
                    {{
                      mineralizationFailure.message ?? i18n.t("ui.planning.mineralization_error")
                    }}
                  </ContextMessage>
                  <ha-button
                    class="brewery-button-wrap"
                    v-if="mineralizationFailure && canPreviewMineralization"
                    type="button"
                    appearance="outlined"
                    :disabled.prop="pending || mineralizationPending"
                    :loading.prop="showMineralizationRetry"
                    @click="previewMineralization"
                  >
                    {{ i18n.t("ui.actions.retry") }}
                  </ha-button>
                  <template v-if="replacesSalts">
                    <ContextMessage severity="warning">
                      {{ i18n.t("ui.planning.replace_salts_on_save") }}
                    </ContextMessage>
                    <WaterSaltTable
                      :doses="savedDoses"
                      :volumes="vesselVolumes(savedWater)"
                      :vessel-labels="vesselLabels"
                    />
                  </template>
                  <WaterPlanDetails
                    live-preview
                    :animate-preview="animationIntent === 'quote'"
                    :preview="currentQuote?.preview"
                    :targets="targets"
                    :volumes="vesselVolumes(draftWater)"
                    :vessel-labels="vesselLabels"
                  />
                </template>
                <ha-button
                  class="brewery-button-wrap"
                  v-if="hasTargets && !mineralization"
                  ref="mineralizationTrigger"
                  type="button"
                  appearance="plain"
                  :disabled.prop="pending || reloadRequired || Boolean(uncertainCreate)"
                  @click="toggleMineralization"
                >
                  {{ i18n.t("ui.planning.edit_mineralization") }}
                </ha-button>
              </ExpandableSection>
            </section>
          </div>
        </template>
        <template #action-note>
          <small v-if="waterDirty" class="water-dirty">
            {{ i18n.t("ui.planning.unsaved_water_changes") }}
          </small>
        </template>
      </BreweryForm>
      <WaterTargets v-if="batch && hasTargets && !(form && hass?.user)" :targets="targets" />
      <WaterPlanDetails
        v-if="
          entry !== 'volumes' &&
          displayVolumes?.salt_additions &&
          (status === 'accepted' || legacySalts || !batch?.edit_form)
        "
        :plan="displayVolumes"
        :targets="targets"
        :volumes="vesselVolumes(savedWater)"
        :vessel-labels="vesselLabels"
      />
    </ExpandableSection>
    <TechnologySaveStatus
      v-if="technologyEditable && technologyFailure?.group === 'volumes'"
      failure="uncertain"
      :disabled="pending"
      @retry="emit('retryTechnology')"
    />
  </section>
</template>

<style scoped>
.planning-group {
  grid-column: 1 / -1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.editor-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--ha-space-2, 8px);
  --ha-icon-button-size: 44px;
}

.editor-heading ha-icon-button {
  flex-shrink: 0;
}

/* Keep neighboring groups in place while another editor owns the actions. */
.edit-trigger {
  display: flex;
  width: fit-content;
  max-width: 100%;
  margin-inline-start: auto;
}

.inactive-edit-trigger {
  visibility: hidden;
}

.water-editor {
  flex: 0 0 100%;
}

.water-proportions {
  display: flex;
  block-size: var(--ha-space-2, 8px);
  border-radius: var(--ha-border-radius-sm, 4px);
  overflow: hidden;
}

.water-proportions > span:first-child {
  background: var(--primary-color);
}

.water-proportions > span:nth-child(2) {
  background: var(--primary-color);
  opacity: 0.65;
}

.water-proportions > span:last-child {
  background: var(--primary-color);
  opacity: 0.35;
}

.water-volumes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-2, 8px);
}

.water-volumes dt {
  color: var(--secondary-text-color);
  overflow-wrap: anywhere;
}

.water-volumes dd {
  margin-inline-start: 0;
  overflow-wrap: anywhere;
}

.water-volumes dt span {
  display: inline-block;
  inline-size: var(--ha-space-2, 8px);
  block-size: var(--ha-space-2, 8px);
  border-radius: 50%;
  background: var(--primary-color);
}

.water-volumes > :nth-child(2) dt span {
  opacity: 0.65;
}

.water-volumes > :last-child dt span {
  opacity: 0.35;
}

.water-metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ha-space-2, 8px);
  margin-block: var(--ha-space-3, 12px);
}

.water-metrics dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}

.water-metrics dt {
  color: var(--secondary-text-color, inherit);
}

.water-total,
.water-metrics {
  overflow-wrap: anywhere;
}

.scale-unavailable {
  display: grid;
  gap: var(--ha-space-1, 4px);
  margin-block-end: calc(var(--ha-space-5, 20px) / 2);
}

.scale-unavailable small,
.water-dirty {
  color: var(--secondary-text-color, inherit);
}

.mineralization {
  margin-block-start: var(--ha-space-3, 12px);
  border-block-start: 1px solid var(--divider-color);
}

.mineralization h4 {
  margin-block: var(--ha-space-2, 8px);
}
</style>
