<script setup lang="ts">
import { computed } from "vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { formatDateTime } from "../../shared/formatting/date-time-format";
import type { HomeAssistant } from "../../websocket/home-assistant";

const props = defineProps<{
  state: "planned" | "active" | "completed" | "cancelled";
  dates: { planned_at?: string; started_at?: string; ended_at?: string };
  preparation: boolean;
  hass?: HomeAssistant;
  timeZone?: string;
}>();
const { i18n } = useRecipeScreenUi();
const icons = {
  planned: "mdi:calendar-clock",
  active: "mdi:timer-outline",
  completed: "mdi:check-circle-outline",
  cancelled: "mdi:cancel",
};
function timestamp(value?: string) {
  return value && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}
const from = computed(() =>
  timestamp(props.state === "planned" ? props.dates.planned_at : props.dates.started_at),
);
const until = computed(() =>
  props.state === "completed" || props.state === "cancelled"
    ? timestamp(props.dates.ended_at)
    : undefined,
);
const time = computed(() => {
  const { hass, timeZone, state } = props;
  if (!hass) return undefined;
  const start = from.value;
  const end = until.value;
  const now = new Date();
  const format = (value: string) => formatDateTime(value, hass, now, timeZone);
  if (start && end) return formatDateTime(start, hass, now, timeZone, "default", end);
  if (end) return format(end);
  if (!start) return undefined;
  const text = format(start);
  return state === "completed" || state === "cancelled"
    ? i18n.value.t("ui.planning.heading_started_at", { date: text ?? "" })
    : text;
});
</script>

<template>
  <div class="brew-heading" :class="state">
    <ha-icon :icon="icons[state]" aria-hidden="true" />
    <div class="brew-heading-text">
      <div>
        {{
          i18n.t(
            preparation
              ? `ui.planning.preparation_states.${state}`
              : `ui.planning.brew_states.${state}`,
          )
        }}
      </div>
      <time v-if="time" :datetime="until && from ? undefined : (until ?? from)">{{ time }}</time>
      <div v-else class="unknown-time">{{ i18n.t("ui.states.no_data") }}</div>
    </div>
    <slot />
  </div>
</template>

<style scoped>
.brew-heading {
  display: flex;
  align-items: center;
  gap: var(--ha-space-2, 8px);
  margin-block-end: var(--ha-space-3, 12px);
  overflow-wrap: anywhere;
}
.brew-heading-text {
  flex: 1;
  min-width: 0;
}
.brew-heading ha-icon,
time,
.unknown-time {
  color: var(--secondary-text-color);
}
.brew-heading ha-icon {
  flex: none;
  --mdc-icon-size: 24px;
}
.active ha-icon {
  color: var(--primary-color);
}
.completed ha-icon {
  color: var(--success-color);
}
.brew-heading :slotted(ha-icon-button) {
  flex: none;
  --ha-icon-button-size: 44px;
}
</style>
