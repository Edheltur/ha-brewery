<script setup lang="ts">
import { inject, useTemplateRef, watch } from "vue";
import FermentationPortionList from "./fermentation-portion-list.vue";
import { fermentationOutletKey, type FermentationAnchor } from "./fermentation-portions";

const props = defineProps<{
  batchId: string;
  anchors: readonly FermentationAnchor[];
  report?: boolean;
  visible: boolean;
  stale?: boolean;
  onLinked?: (ids: readonly string[]) => void;
}>();
const register = inject(fermentationOutletKey, undefined);
const outlet = useTemplateRef<HTMLElement>("outlet");

if (register) {
  watch(
    [outlet, () => props.visible, () => props.batchId, () => props.anchors, () => props.stale],
    ([target, visible, batchId, anchors, stale], _, cleanup) => {
      if (target && visible)
        cleanup(
          register({
            target,
            batchId,
            anchors,
            stale,
            report: !!props.report,
            onLinked: props.onLinked,
          }),
        );
    },
    { flush: "post" },
  );
}
</script>

<template>
  <div v-if="register" ref="outlet" />
  <FermentationPortionList v-else-if="visible" v-bind="props" />
</template>
