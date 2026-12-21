<script setup lang="ts">
import { computed } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import type { BrewReport } from "./use-brew-report";
import { journalDisplay } from "../brew/brew-display";
import { stageAppearance } from "../brew/brew-stage-appearance";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import ReportBar from "./report-bar.vue";

const props = defineProps<{ report: BrewReport; state: BrewState }>();
const { i18n, formatting, dark } = useRecipeScreenUi();
const display = computed(() => journalDisplay(i18n.value, formatting.value, props.state.time_zone));
const segments = computed(() =>
  props.report.stages.map((stage) => {
    const appearance = stageAppearance(stage.stage);
    return {
      ...stage,
      value: stage.finished ? stage.elapsed_seconds : 0,
      color: dark.value ? appearance?.dark : appearance?.light,
    };
  }),
);
const total = computed(() => segments.value.reduce((sum, segment) => sum + segment.value, 0));
</script>

<template>
  <section>
    <h3>{{ i18n.t("brew.report.timing") }}</h3>
    <dl>
      <dt>{{ i18n.t("brew.fields.started_at") }}</dt>
      <dd><time :datetime="state.started_at">{{ display.eventTime(state.started_at) }}</time></dd>
      <template v-if="['completed', 'cancelled'].includes(report.stage)">
        <dt>{{ i18n.t("brew.report.ended_at") }}</dt>
        <dd>
          <time :datetime="state.stage_started_at">{{
            display.eventTime(state.stage_started_at)
          }}</time>
        </dd>
      </template>
    </dl>
    <ReportBar v-if="total > 0" :segments="segments" :maximum="total" />
    <dl>
      <template v-for="stage in segments" :key="stage.stage">
        <dt>
          <span
            class="swatch"
            :style="{
              /* ha-lint-disable-next-line ha-colors -- Legend matches the stage series. */
              background: stage.color,
            }"
            aria-hidden="true"
          />{{ display.stage(stage.stage) }}
        </dt>
        <dd>
          {{
            stage.finished
              ? display.duration(stage.elapsed_seconds)
              : i18n.t("brew.report.in_progress")
          }}
        </dd>
      </template>
    </dl>
  </section>
</template>

<style scoped>
.swatch {
  display: inline-block;
  inline-size: 0.65em;
  block-size: 0.65em;
  margin-inline-end: var(--ha-space-2, 8px);
  border-radius: 50%;
}
</style>
