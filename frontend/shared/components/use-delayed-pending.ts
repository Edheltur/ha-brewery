import { ref, watch } from "vue";

export function useDelayedPending(pending: () => boolean | object | undefined, delay = 400) {
  const visible = ref(false);
  watch(
    pending,
    (active, _, onCleanup) => {
      visible.value = false;
      if (!active) return;
      const timer = setTimeout(() => (visible.value = true), delay);
      onCleanup(() => clearTimeout(timer));
    },
    { immediate: true, flush: "sync" },
  );
  return visible;
}
