<script setup lang="ts">
import BreweryForm from "../../../shared/forms/brewery-form.vue";
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import type { FormValues } from "../../../shared/forms/models.jsonschema";
import type { PlanningDraft } from "../session/planning-draft";
import type { useBatchCreation } from "./use-batch-creation";

defineProps<{
  creationFields?: ReturnType<typeof useBatchCreation>["creationFields"]["value"];
  restored?: PlanningDraft;
  uncertainCreate: boolean;
  canRepeatCreate: boolean;
  pending: boolean;
  confirmDisabled: boolean;
}>();
const emit = defineEmits<{
  draftChange: [NonNullable<PlanningDraft["form"]>];
  draftFocus: [string | undefined];
  confirm: [FormValues];
  cancel: [];
  repeat: [];
}>();
const { hass, i18n } = useRecipeScreenUi();
</script>

<template>
  <div v-if="uncertainCreate">
    <p role="alert">{{ i18n.t("ui.planning.create_uncertain") }}</p>
    <ha-button
      v-if="hass?.user"
      type="button"
      appearance="filled"
      :disabled.prop="!canRepeatCreate"
      @click="emit('repeat')"
    >
      {{ i18n.t("ui.planning.repeat_create") }}
    </ha-button>
  </div>
  <BreweryForm
    v-if="creationFields && hass?.user"
    v-show="!uncertainCreate"
    :key="creationFields.key"
    :definition="creationFields.definition"
    disable-invalid
    hide-date-marker
    :initial-draft="restored?.form ?? {}"
    :restore-focus="restored?.focus"
    :hass="hass"
    :i18n="i18n"
    :pending="pending"
    :confirm-disabled="confirmDisabled || uncertainCreate"
    :confirm-label="i18n.t('ui.planning.create_batch')"
    @draft-change="emit('draftChange', $event)"
    @draft-focus="emit('draftFocus', $event)"
    @confirm="emit('confirm', $event)"
    @cancel="emit('cancel')"
  />
</template>
