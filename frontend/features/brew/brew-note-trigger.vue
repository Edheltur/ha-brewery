<script setup lang="ts">
import { useTemplateRef, watchEffect } from "vue";
import { useBrewNoteReading } from "./brew-note-reading";

const props = defineProps<{ area: string; controls: string; label?: string }>();
const reading = useBrewNoteReading();
const trigger = useTemplateRef<HTMLElement>("trigger");
watchEffect((cleanup) => {
  const area = props.area;
  if (!reading) return;
  reading.triggers.set(area, () => trigger.value ?? undefined);
  cleanup(() => reading.triggers.delete(area));
});
// HA forwards the label to its nested button, but not aria-expanded or
// aria-controls. Associate the native button with the region across shadow roots.
watchEffect(
  async (cleanup) => {
    const host = trigger.value as (HTMLElement & { updateComplete?: Promise<unknown> }) | null;
    const expanded = reading?.opened.value === props.area;
    const controls = props.controls;
    if (!host) return;
    let current = true;
    cleanup(() => {
      current = false;
    });
    await host.updateComplete;
    const button = host.shadowRoot?.querySelector("ha-button") as
      | (HTMLElement & { updateComplete?: Promise<unknown> })
      | null
      | undefined;
    await button?.updateComplete;
    if (!current) return;
    const native = button?.shadowRoot?.querySelector<HTMLElement>('[part~="base"]');
    if (!native) return;
    native.setAttribute("aria-expanded", String(expanded));
    const root = host.getRootNode();
    if (root instanceof ShadowRoot || root instanceof Document) {
      const region = root.getElementById(controls);
      if (region) native.ariaControlsElements = [region];
    }
  },
  { flush: "post" },
);

const icon =
  "M14,2H6C4.89,2 4,2.89 4,4V20C4,21.11 4.89,22 6,22H18A2,2 0 0,0 20,20V8L14,2M18,20H6V4H13V9H18V20M8,12H16V14H8V12M8,16H13V18H8V16Z";
</script>

<template>
  <ha-icon-button
    v-if="reading"
    ref="trigger"
    :path="icon"
    :label="label"
    :aria-controls="controls"
    :aria-expanded="reading.opened.value === area"
    @click="reading.toggle(area, $event.currentTarget as HTMLElement)"
  />
</template>
