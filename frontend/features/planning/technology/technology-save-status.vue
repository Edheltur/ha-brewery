<script setup lang="ts">
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";

defineProps<{ saving: boolean; failure?: "rejected" | "uncertain"; disabled: boolean }>();
const emit = defineEmits<{ retry: []; discard: [] }>();
const { i18n } = useRecipeScreenUi();
</script>

<template>
  <p v-if="saving" role="status">{{ i18n.t("ui.states.loading") }}</p>
  <div v-if="failure" role="alert">
    {{
      i18n.t(
        failure === "uncertain"
          ? "ui.planning.technology_uncertain"
          : "ui.planning.technology_failed",
      )
    }}
    <ha-button type="button" appearance="plain" :disabled.prop="disabled" @click="emit('retry')">
      {{ i18n.t(failure === "uncertain" ? "ui.planning.technology_check" : "ui.actions.retry") }}
    </ha-button>
    <ha-button
      v-if="failure === 'rejected'"
      type="button"
      appearance="plain"
      :disabled.prop="disabled"
      @click="emit('discard')"
    >
      {{ i18n.t("ui.actions.cancel") }}
    </ha-button>
  </div>
</template>
