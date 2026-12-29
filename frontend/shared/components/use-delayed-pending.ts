import { ref, watch } from "vue";

export const pendingIndicatorDelayMs = 500;

export function useDelayedPending(pending: () => boolean | string | object | undefined) {
  const visible = ref(false);
  watch(
    pending,
    (active, _, onCleanup) => {
      visible.value = false;
      if (!active) return;
      const timer = setTimeout(() => (visible.value = true), pendingIndicatorDelayMs);
      onCleanup(() => clearTimeout(timer));
    },
    { immediate: true, flush: "sync" },
  );
  return visible;
}
