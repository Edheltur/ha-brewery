<script setup lang="ts">
import ContextMessage from "../../shared/components/context-message.vue";
import { computed, useTemplateRef, watch } from "vue";
import type { BrewReport } from "./use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
const emit = defineEmits<{ focusedPanelRemoved: [] }>();
const section = useTemplateRef<HTMLElement>("section");
const { i18n, checkpointText } = useReportFormat();
const groups = computed(() => {
  type Issue = BrewReport["conclusion_issues"][number];
  type Reason = Exclude<Issue["reason"], "not_applicable" | "future_stage" | "stage_in_progress">;
  const grouped = new Map<string, { reason: Reason; subject: Issue["subject"]; issues: Issue[] }>();
  for (const issue of props.report.conclusion_issues) {
    const { reason, subject } = issue;
    if (reason === "not_applicable" || reason === "future_stage" || reason === "stage_in_progress")
      continue;
    const key = `${reason}:${subject}`;
    const group = grouped.get(key);
    if (group) group.issues.push(issue);
    else grouped.set(key, { reason, subject, issues: [issue] });
  }
  return [...grouped];
});
const hoppingStatus = computed(() => {
  const hopping = props.report.factual_ibu;
  if (!hopping || hopping.actual?.status === "complete") return undefined;
  return i18n.value.t(
    hopping.actual?.status === "partial"
      ? "brew.report.hops.summary_partial"
      : "brew.report.hops.summary_unavailable",
  );
});
const visible = computed(() => groups.value.length > 0 || Boolean(hoppingStatus.value));
watch(
  visible,
  (visible) => {
    const panel = section.value;
    if (visible || !panel) return;
    const root = panel.getRootNode() as Document | ShadowRoot;
    if (panel.contains(root.activeElement)) emit("focusedPanelRemoved");
  },
  { flush: "pre" },
);
const summary = computed(() => {
  const subjects = [...new Set(groups.value.map(([, { subject }]) => subject))];
  const other = groups.value.length
    ? i18n.value.t("brew.report.completeness_summary", {
        count: groups.value.length,
        subjects: subjects
          .map((subject) => checkpointText(props.report, `subjects.${subject}`))
          .join(", "),
      })
    : undefined;
  return [other, hoppingStatus.value].filter(Boolean).join(" · ");
});
</script>

<template>
  <section v-if="visible" ref="section" class="report-limitations">
    <ha-expansion-panel
      :header="i18n.t('brew.report.completeness') ?? ''"
      :secondary="summary ?? ''"
    >
      <ul>
        <li v-if="hoppingStatus">{{ hoppingStatus }}</li>
        <li v-for="[key, { reason, subject, issues }] in groups" :key="key">
          <ContextMessage severity="info" inline quiet :code="reason">
            <strong>{{
              i18n.t(`brew.report.reasons.${reason}`, {
                subject: checkpointText(report, `subjects.${subject}`),
              })
            }}</strong>
            <span class="consequence">
              {{
                i18n.t("brew.report.consequence", {
                  metrics: issues
                    .map(
                      ({ conclusion, point }) =>
                        i18n.t(
                          `brew.report.conclusions.${conclusion === "final_density" && report.volumes.final_output_l !== undefined ? "final_og" : conclusion}`,
                        ) +
                        ([
                          "extract_mass",
                          "extract_potential",
                          "efficiency",
                          "specific_extract_yield",
                        ].includes(conclusion)
                          ? " · " + checkpointText(report, `points.${point}`)
                          : ""),
                    )
                    .join(", "),
                })
              }}
            </span>
          </ContextMessage>
        </li>
      </ul>
    </ha-expansion-panel>
  </section>
</template>

<style scoped>
ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
li + li {
  margin-block-start: var(--ha-space-2, 8px);
}
.consequence {
  display: block;
}
</style>
