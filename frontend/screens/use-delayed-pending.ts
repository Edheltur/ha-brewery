import { ref, watch } from "vue";

export function useDelayedPending(pending: () => boolean) {
  const visible = ref(false);
  watch(
    pending,
    (active, _, onCleanup) => {
      if (!active) {
        visible.value = false;
        return;
      }
      const timer = setTimeout(() => (visible.value = true), 400);
      onCleanup(() => clearTimeout(timer));
    },
    { immediate: true, flush: "sync" },
  );
  return visible;
}
