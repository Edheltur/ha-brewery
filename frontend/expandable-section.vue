<script setup lang="ts">
import { nextTick, onBeforeUnmount, useTemplateRef, watch } from "vue";

const props = defineProps<{ open: boolean; animate: boolean; swap?: boolean }>();
const section = useTemplateRef<HTMLElement>("section");
const content = useTemplateRef<HTMLElement>("content");
let animation: Animation | undefined;
let observer: ResizeObserver | undefined;
let revision = 0;

function finish() {
  revision++;
  observer?.disconnect();
  observer = undefined;
  animation = undefined;
  section.value?.classList.remove("moving");
  section.value?.style.removeProperty("height");
}

function followHeight() {
  const box = section.value;
  const inner = content.value;
  if (!box || !inner) {
    finish();
    return;
  }
  const height = `${inner.getBoundingClientRect().height}px`;
  if (box.style.height === height && animation) return;
  box.style.height = height;
  const transition = box
    .getAnimations?.()
    .find(
      (candidate) => "transitionProperty" in candidate && candidate.transitionProperty === "height",
    );
  if (!transition) {
    finish();
    return;
  }
  animation = transition;
  const settle = () => {
    if (animation === transition) finish();
  };
  void transition.finished.then(settle, settle);
}

watch(
  () => props.open,
  async () => {
    const box = section.value;
    if (!box) return;
    if (!props.animate || box.parentElement?.closest(".expandable-section.moving")) {
      finish();
      return;
    }
    // Read the outgoing layout (or the current interpolated height on reversal)
    // before Vue patches the slot. The outgoing controls are removed in that patch.
    const from = box.getBoundingClientRect().height;
    finish();
    const turn = revision;
    box.style.height = `${from}px`;
    box.getBoundingClientRect(); // Commit the starting height before enabling the transition.
    box.classList.add("moving");
    await nextTick();
    if (turn !== revision) return;
    followHeight();
    if (animation && content.value && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (animation) followHeight();
      });
      observer.observe(content.value);
    }
  },
);

function yieldToPanel(event: Event) {
  // HA emits this from the host before starting its own height transition.
  if ((event.target as Element | null)?.localName === "ha-expansion-panel") finish();
}

defineExpose({ finish });
onBeforeUnmount(finish);
</script>

<template>
  <div ref="section" class="expandable-section" @expanded-will-change="yieldToPanel">
    <Transition :css="false">
      <div v-if="open || swap" ref="content" class="expandable-content"><slot /></div>
    </Transition>
  </div>
</template>

<style scoped>
.expandable-section,
.expandable-content {
  display: flow-root;
  min-inline-size: 0;
}
.expandable-section.moving {
  overflow: clip;
  transition: height 300ms cubic-bezier(0.4, 0, 0.2, 1);
}
@media (prefers-reduced-motion: reduce) {
  .expandable-section.moving {
    transition: none;
  }
}
</style>
