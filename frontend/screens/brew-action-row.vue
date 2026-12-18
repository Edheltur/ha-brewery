<script setup lang="ts">
import { computed, type ObjectDirective } from "vue";
import ContextMessage from "../context-message.vue";
import type { BrewActionDetail } from "./brew-display";

const props = defineProps<{
  id: string;
  label?: string;
  accessibleLabel?: string;
  icon?: string;
  details: BrewActionDetail[];
  temperature?: string;
  sparge: boolean;
  admin: boolean;
  disabled: boolean;
  pending: boolean;
  indicator: boolean;
}>();
defineEmits<{ activate: [Event] }>();

const description = computed(() =>
  props.details.map(({ text, due }) => [text, due?.label].filter(Boolean).join(" · ")).join(" · "),
);

async function describe(
  button: HTMLElement & { updateComplete?: Promise<unknown> },
  value: string,
) {
  // HA forwards accessible-label to its native button but has no corresponding description prop.
  await customElements.whenDefined("ha-button");
  await button.updateComplete;
  const control = button.shadowRoot?.querySelector('button[part~="base"]');
  if (value) control?.setAttribute("aria-description", value);
  else control?.removeAttribute("aria-description");
}

const vDescribe: ObjectDirective<HTMLElement, string> = {
  mounted: (button, { value }) => void describe(button, value),
  updated: (button, { value, oldValue }) => {
    if (value !== oldValue) void describe(button, value);
  },
};
</script>

<template>
  <div class="command" :class="{ 'sparge-command': sparge }">
    <div :class="{ 'sparge-portion': temperature }">
      <ha-button
        v-if="admin"
        :id="id"
        v-describe="description"
        appearance="plain"
        :class="{ explained: details.length }"
        :accessible-label="accessibleLabel ?? (details.length ? label : undefined)"
        :disabled="disabled"
        :aria-busy="pending"
        @click="$emit('activate', $event)"
      >
        <ha-icon v-if="icon" :icon="icon" slot="start" aria-hidden="true" />
        <span class="command-label">{{ label }}</span>
        <span v-if="details.length" class="command-details">
          <span
            v-for="({ text, due, status, warning }, index) in details"
            :key="index"
            class="command-detail"
            :role="status ? 'status' : undefined"
          >
            <ContextMessage v-if="warning" inline severity="warning">{{ text }}</ContextMessage>
            <template v-else>{{ text }}</template><template v-if="text && due"> · </template
            ><time v-if="due" :datetime="due.datetime">{{ due.label }}</time>
          </span>
        </span>
        <span v-if="indicator" slot="end" class="command-indicator" aria-hidden="true">
          <ha-spinner v-if="pending" />
        </span>
      </ha-button>
      <span v-if="temperature" class="sparge-secondary">{{ temperature }}</span>
    </div>
    <div v-if="!admin && details.length" class="command-details">
      <span
        v-for="({ text, due, status, warning }, index) in details"
        :key="index"
        class="command-detail"
        :role="status ? 'status' : undefined"
      >
        <ContextMessage v-if="warning" inline severity="warning">{{ text }}</ContextMessage>
        <template v-else>{{ text }}</template><template v-if="text && due"> · </template
        ><time v-if="due" :datetime="due.datetime">{{ due.label }}</time>
      </span>
    </div>
  </div>
</template>

<style scoped>
.command {
  min-width: 0;
}
ha-button {
  width: 100%;
  --ha-button-height: 44px;
}
ha-button::part(base) {
  height: auto;
  min-height: var(--ha-button-height);
  justify-content: flex-start;
  text-align: start;
}
/* Keep the action icon beside the title when the explanation wraps. */
.explained::part(start) {
  align-self: flex-start;
  display: grid;
  place-items: center;
  min-block-size: 1.25em;
}
/* HA keeps disabled semantics and title color. The explanation needs full contrast. */
.explained[disabled] {
  opacity: 1;
}
ha-button::part(label) {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.25;
}
.command-label,
.command-detail {
  display: block;
}
.command-details {
  display: grid;
  gap: 0.125em;
  margin-block-start: 0.125em;
  color: var(--secondary-text-color);
  font-size: 0.875em;
  overflow-wrap: anywhere;
}
.command-indicator {
  display: grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
}
ha-spinner {
  --ha-spinner-size: 24px;
}
.sparge-command {
  grid-column: 1 / -1;
}
.sparge-portion {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 0.5rem;
}
.sparge-portion ha-button {
  flex: 1 1 10ch;
  min-inline-size: 0;
}
.sparge-secondary {
  color: var(--secondary-text-color);
  margin-inline-start: auto;
  text-align: end;
  overflow-wrap: anywhere;
}
</style>
