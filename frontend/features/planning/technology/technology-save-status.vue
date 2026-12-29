<script setup lang="ts">
import { useRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";

defineProps<{ failure?: "rejected" | "uncertain"; disabled: boolean }>();
const emit = defineEmits<{ retry: []; discard: [] }>();
const { i18n } = useRecipeScreenUi();
</script>

<template>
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
