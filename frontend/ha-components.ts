import { shallowReactive } from "vue";

const registered = shallowReactive(new Map<string, boolean>());

export function useHaComponents(names: readonly string[]) {
  for (const name of names) {
    if (registered.has(name)) continue;
    const defined = Boolean(customElements.get(name));
    registered.set(name, defined);
    if (!defined) {
      // Observe components loaded by HA without triggering component loading.
      void customElements.whenDefined(name).then(() => registered.set(name, true));
    }
  }
  return { has: (name: string) => registered.get(name) === true };
}
