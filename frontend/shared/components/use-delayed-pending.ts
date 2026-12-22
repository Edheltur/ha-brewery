import { ref, watch } from "vue";

export function useDelayedPending(pending: () => boolean | object | undefined) {
  const visible = ref(false);
  watch(
    pending,
    (active, _, onCleanup) => {
      visible.value = false;
      if (!active) return;
      const timer = setTimeout(() => (visible.value = true), 400);
      onCleanup(() => clearTimeout(timer));
    },
    { immediate: true, flush: "sync" },
  );
  return visible;
}
