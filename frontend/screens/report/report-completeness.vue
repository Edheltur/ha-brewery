<script setup lang="ts">
import { computed } from "vue";
import type { BrewReport } from "../use-brew-report";
import { useReportFormat } from "./report-format";

const props = defineProps<{ report: BrewReport }>();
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
</script>

<template>
  <section v-if="groups.length">
    <h3>{{ i18n.t("brew.report.completeness") }}</h3>
    <ul>
      <li v-for="[key, { reason, subject, issues }] in groups" :key="key">
        <ha-icon icon="mdi:information-outline" aria-hidden="true" />
        <div>
          <strong>{{
            i18n.t(`brew.report.reasons.${reason}`, {
              subject: checkpointText(report, `subjects.${subject}`),
            })
          }}</strong>
          <div>
            {{
              i18n.t("brew.report.consequence", {
                metrics: issues
                  .map(
                    ({ conclusion, point }) =>
                      i18n.t(`brew.report.conclusions.${conclusion}`) +
                      (["extract_mass", "efficiency", "specific_extract_yield"].includes(conclusion)
                        ? " · " + checkpointText(report, `points.${point}`)
                        : ""),
                  )
                  .join(", "),
              })
            }}
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
ul {
  list-style: none;
  padding: 0;
}
li {
  display: flex;
  gap: 0.5rem;
}
li + li {
  margin-block-start: 0.65rem;
}
li div div {
  color: var(--secondary-text-color);
}
</style>
