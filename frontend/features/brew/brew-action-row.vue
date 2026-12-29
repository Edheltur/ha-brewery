<script setup lang="ts">
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { computed, useTemplateRef, watchEffect } from "vue";
import { vDescribe } from "../../shared/ha/ha-button-description";
import ContextMessage from "../../shared/components/context-message.vue";
import type { BrewActionDetail } from "./brew-display";

const props = defineProps<{
  id: string;
  label?: string;
  accessibleLabel?: string;
  icon?: string;
  details: BrewActionDetail[];
  temperature?: string;
  sparge: boolean;
  canBrew: boolean;
  disabled: boolean;
  pending: boolean;
  indicator: boolean;
  expanded?: boolean;
  controls?: string;
}>();
defineEmits<{ activate: [Event] }>();

const description = computed(() =>
  props.details
    .map(({ text, due, diagnostic }) =>
      [diagnostic?.description ?? text, due?.label].filter(Boolean).join(" · "),
    )
    .join(" · "),
);
const trigger = useTemplateRef<HTMLElement & { updateComplete?: Promise<unknown> }>("trigger");
watchEffect(
  async (cleanup) => {
    const host = trigger.value;
    const { expanded, controls } = props;
    if (!host || expanded === undefined || !controls) return;
    let current = true;
    cleanup(() => (current = false));
    await customElements.whenDefined("ha-button");
    await host.updateComplete;
    if (!current) return;
    const button = host.shadowRoot?.querySelector<HTMLButtonElement>('button[part~="base"]');
    button?.setAttribute("aria-expanded", String(expanded));
    const root = host.getRootNode();
    if (button && (root instanceof ShadowRoot || root instanceof Document)) {
      const region = root.getElementById(controls);
      if (region) button.ariaControlsElements = [region];
    }
  },
  { flush: "post" },
);
const showPending = useDelayedPending(() => props.pending);
</script>

<template>
  <div class="command" :class="{ 'sparge-command': sparge }">
    <div :class="{ 'sparge-portion': temperature }">
      <ha-button
        class="brewery-button-wrap brewery-button-wrap-roomy"
        v-if="canBrew"
        ref="trigger"
        :id="id"
        v-describe="description"
        appearance="plain"
        :class="{ explained: details.length }"
        :accessible-label="accessibleLabel ?? (details.length ? label : undefined)"
        :disabled="disabled"
        :aria-busy="pending"
        :aria-expanded="expanded"
        :aria-controls="controls"
        @click="$emit('activate', $event)"
      >
        <ha-icon v-if="icon" :icon="icon" slot="start" aria-hidden="true" />
        <span class="command-label">{{ label }}</span>
        <span v-if="details.length" class="command-details">
          <span
            v-for="({ text, due, diagnostic, blockingReason }, index) in details"
            :key="index"
            class="command-detail"
          >
            <span
              v-if="blockingReason && diagnostic"
              class="command-blocking-reason"
              v-bind="{ 'data-code': diagnostic.code }"
              aria-hidden="true"
              >{{ text }}</span
            >
            <ContextMessage
              v-else-if="diagnostic"
              inline
              quiet
              severity="warning"
              :code="diagnostic.code"
              :description="diagnostic.description"
              >{{ text }}</ContextMessage
            >
            <template v-else>{{ text }}</template><template v-if="text && due"> · </template
            ><time v-if="due" :datetime="due.datetime">{{ due.label }}</time>
          </span>
        </span>
        <span v-if="indicator" slot="end" class="command-indicator" aria-hidden="true">
          <ha-spinner v-if="showPending" />
        </span>
      </ha-button>
      <span v-if="temperature" class="sparge-secondary">{{ temperature }}</span>
    </div>
    <div v-if="!canBrew && details.length" class="command-details">
      <span
        v-for="({ text, due, diagnostic }, index) in details"
        :key="index"
        class="command-detail"
      >
        <ContextMessage
          v-if="diagnostic"
          inline
          quiet
          severity="warning"
          :code="diagnostic.code"
          :description="diagnostic.description"
          >{{ text }}</ContextMessage
        >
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
}
ha-button::part(base) {
  justify-content: flex-start;
  text-align: start;
}
/* Keep the action icon beside the title when the explanation wraps. */
:where(ha-button).explained::part(start) {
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
}
.command-label,
.command-detail {
  display: block;
}
.command-details {
  display: grid;
  gap: calc(var(--ha-space-1, 4px) / 2);
  margin-block-start: calc(var(--ha-space-1, 4px) / 2);
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
  overflow-wrap: anywhere;
}
.command-blocking-reason {
  color: var(--ha-color-on-warning-quiet, inherit);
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
  gap: 0 var(--ha-space-2, 8px);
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
