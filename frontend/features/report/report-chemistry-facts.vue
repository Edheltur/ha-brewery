<script setup lang="ts">
import ContextMessage from "../../shared/components/context-message.vue";
import { warningDescription, type densityDiagnostic } from "../brew/brew-display";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

defineProps<{
  title: string;
  unit: string;
  facts: readonly {
    elapsed: string;
    occurredAt: string;
    localTime: string;
    stage: string;
    label?: string;
    reading?: string;
    source: string;
    diagnostics: readonly ReturnType<typeof densityDiagnostic>[];
    normalizationUnavailable?: boolean;
  }[];
}>();
const { i18n } = useRecipeScreenUi();
</script>

<template>
  <ha-expansion-panel v-if="facts.length" :header="i18n.t('brew.report.chart_values') ?? ''">
    <div class="table-region" tabindex="0" role="region" :aria-label="title">
      <table>
        <thead>
          <tr>
            <th scope="col">{{ i18n.t("brew.report.measurement_time") }}</th>
            <th scope="col">{{ i18n.t("brew.fields.stage") }}</th>
            <th scope="col">{{ unit }}</th>
            <th scope="col">{{ i18n.t("brew.report.original_reading") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(fact, index) in facts" :key="index">
            <td>
              {{ fact.elapsed }}
              <div class="hint"><time :datetime="fact.occurredAt">{{ fact.localTime }}</time></div>
            </td>
            <td>{{ fact.stage }}</td>
            <td class="reading">{{ fact.reading }}</td>
            <td>
              <strong v-if="fact.label">{{ fact.label }}</strong>
              <div>{{ fact.source || "—" }}</div>
              <ContextMessage
                v-for="message in fact.diagnostics"
                :key="message.code"
                :code="message.code"
                severity="warning"
                inline
                quiet
                :description="warningDescription(i18n, message.description)"
                >{{ message.text }}</ContextMessage
              >
              <ContextMessage
                v-if="fact.normalizationUnavailable"
                severity="warning"
                inline
                quiet
                :description="
                  warningDescription(
                    i18n,
                    i18n.t('brew.messages.normalized_density_unavailable') ?? '',
                  )
                "
                >{{ i18n.t("brew.messages.normalized_density_unavailable") }}</ContextMessage
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <slot />
  </ha-expansion-panel>
</template>

<style scoped>
table {
  inline-size: 100%;
  border-collapse: collapse;
  font-size: var(--ha-font-size-s, 12px);
}
th,
td {
  padding: var(--ha-space-1, 4px);
  text-align: start;
  overflow-wrap: normal;
  vertical-align: top;
}
.reading {
  white-space: nowrap;
}
</style>
