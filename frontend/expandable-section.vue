<script setup lang="ts">
import { nextTick, ref, useTemplateRef, watch } from "vue";

const props = defineProps<{ open: boolean; animate: boolean }>();
const section = useTemplateRef<HTMLElement>("section");
const moving = ref(false);

function heightTransition(element: Element) {
  return element
    .getAnimations?.()
    .find(
      (animation) =>
        "transitionProperty" in animation && animation.transitionProperty === "grid-template-rows",
    );
}

watch(
  () => props.open,
  async (_, __, onCleanup) => {
    let current = true;
    onCleanup(() => (current = false));
    // An ancestor already changing this content's height takes precedence.
    let parent = section.value?.parentElement?.closest(".expandable-section");
    while (parent && !heightTransition(parent))
      parent = parent.parentElement?.closest(".expandable-section");
    moving.value = props.animate && !parent;
    if (!moving.value) return;
    await nextTick();
    const animation = section.value && heightTransition(section.value);
    await animation?.finished.catch(() => {});
    if (current) moving.value = false;
  },
);

function leave(element: Element, done: () => void) {
  (element as HTMLElement).inert = true;
  element.setAttribute("aria-hidden", "true");
  if (!moving.value) {
    done();
    return;
  }
  // Vue unmounts the slot immediately. Only its inert DOM remains during collapse.
  void nextTick(() => {
    const animation = section.value && heightTransition(section.value);
    if (animation) void animation.finished.then(done, done);
    else done();
  });
}
</script>

<template>
  <div ref="section" class="expandable-section" :class="{ open, moving }">
    <Transition :css="false" @leave="leave">
      <div v-if="open" class="expandable-content"><slot /></div>
    </Transition>
  </div>
</template>

<style scoped>
.expandable-section {
  display: grid;
  grid-template-rows: 0fr;
  min-inline-size: 0;
}
.expandable-section.open {
  grid-template-rows: 1fr;
}
.expandable-section.moving {
  transition: grid-template-rows 300ms cubic-bezier(0.4, 0, 0.2, 1);
}
.expandable-content {
  display: flow-root;
  min-block-size: 0;
  min-inline-size: 0;
}
.expandable-section:not(.open) > .expandable-content {
  overflow: clip;
}
.expandable-section.open.moving > .expandable-content {
  overflow: clip;
}
/* Closing a parent also stops any motion still running in retained child DOM. */
.expandable-section:not(.open) :deep(.expandable-section.moving) {
  transition: none;
}
@media (prefers-reduced-motion: reduce) {
  .expandable-section.moving {
    transition: none;
  }
}
</style>
