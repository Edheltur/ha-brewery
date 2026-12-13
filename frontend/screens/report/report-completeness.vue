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
  <section>
    <h3>{{ i18n.t("brew.report.completeness") }}</h3>
    <p v-if="!groups.length">
      {{
        i18n.t(
          report.stage === "completed" || report.stage === "cancelled"
            ? "brew.report.sufficient"
            : "brew.report.sufficient_partial",
        )
      }}
    </p>
    <ul v-else>
      <li v-for="[key, { reason, subject, issues }] in groups" :key="key">
        <strong>{{
          issues
            .map(
              ({ conclusion, point }) =>
                i18n.t(`brew.report.conclusions.${conclusion}`) +
                (["extract_mass", "efficiency", "specific_extract_yield"].includes(conclusion)
                  ? " · " + checkpointText(report, `points.${point}`)
                  : ""),
            )
            .join(", ")
        }}</strong>
        <div>
          {{
            i18n.t(`brew.report.reasons.${reason}`, {
              subject: checkpointText(report, `subjects.${subject}`) ?? "",
            })
          }}
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
ul {
  padding-inline-start: 1.2rem;
}
li + li {
  margin-block-start: 0.65rem;
}
li div {
  color: var(--secondary-text-color);
}
</style>
