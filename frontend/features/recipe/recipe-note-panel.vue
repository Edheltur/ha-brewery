<script setup lang="ts">
import { ref, useTemplateRef, watchEffect } from "vue";

const props = defineProps<{ header: string; expanded?: boolean; collapseLabel?: string }>();
const emit = defineEmits<{ "update:expanded": [boolean] }>();
const content = useTemplateRef<HTMLElement>("content");
const panel = useTemplateRef<HTMLElementTagNameMap["ha-expansion-panel"]>("panel");
const long = ref(false);
let anchor: number | undefined;

function scrollParent(element: HTMLElement): HTMLElement {
  let node: Element | null = element;
  while (node) {
    const root = node.getRootNode();
    node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (node instanceof HTMLElement && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
      return node;
    }
  }
  return (document.scrollingElement as HTMLElement) ?? document.documentElement;
}

function viewport(element: HTMLElement) {
  const height = window.visualViewport?.height ?? document.documentElement.clientHeight;
  const scroller = scrollParent(element);
  if (scroller === document.scrollingElement) return { scroller, top: 0, bottom: height };
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  return { scroller, top: Math.max(0, top), bottom: Math.min(top + scroller.clientHeight, height) };
}

watchEffect(
  (cleanup) => {
    const body = content.value;
    if (!body || !props.expanded || !props.collapseLabel) return;
    const measure = () => {
      if (!body.getClientRects().length) return;
      const { top, bottom } = viewport(body);
      long.value = body.getBoundingClientRect().height > bottom - top;
    };

    const observer = new ResizeObserver(measure);
    observer.observe(body);
    observer.observe(scrollParent(body));
    window.visualViewport?.addEventListener("resize", measure);
    measure();
    cleanup(() => {
      observer.disconnect();
      window.visualViewport?.removeEventListener("resize", measure);
    });
  },
  { flush: "post" },
);

function remember(event: CustomEvent<{ expanded: boolean }>) {
  if (event.detail.expanded) anchor = panel.value?.getBoundingClientRect().top;
}

function close() {
  const current = panel.value;
  // HA exposes its keyboard and pointer control through this shadow part.
  const header = current?.shadowRoot?.querySelector<HTMLElement>('[part="summary"]');
  if (!current || !header) return;
  const { scroller, top, bottom } = viewport(current);
  const position = anchor !== undefined && anchor >= top && anchor < bottom ? anchor : top;
  header.click();
  header.focus({ preventScroll: true });
  scroller.scrollTop += current.getBoundingClientRect().top - position;
}
</script>

<template>
  <ha-expansion-panel
    ref="panel"
    :header="header"
    :expanded.prop="expanded ?? false"
    @expanded-will-change.self="remember"
    @expanded-changed.self="emit('update:expanded', $event.detail.expanded)"
  >
    <div ref="content"><slot /></div>
    <ha-button
      v-if="expanded && collapseLabel && long"
      appearance="plain"
      type="button"
      @click="close"
      >{{ collapseLabel }}</ha-button
    >
  </ha-expansion-panel>
</template>
