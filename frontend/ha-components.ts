import { computed, shallowReactive } from "vue";
import type { FormField } from "./forms/models.jsonschema";

type FormSelector = FormField["selector"];
export type HaSelectorConfig =
  | Extract<FormSelector, { text: unknown } | { boolean: unknown }>
  | {
      select: {
        options: { value: string; label: string }[];
        multiple?: boolean;
        mode?: "dropdown";
      };
    };

const registered = shallowReactive(new Map<string, boolean>());

export function useHaComponents<const Tag extends string>(...tags: Tag[]) {
  for (const tag of tags) {
    if (registered.has(tag)) continue;
    const defined = Boolean(customElements.get(tag));
    registered.set(tag, defined);
    if (!defined) {
      void customElements.whenDefined(tag).then(() => registered.set(tag, true));
    }
  }
  const has = (tag: Tag) => registered.get(tag) === true;
  return { has, ready: computed(() => tags.every(has)) };
}

export function useHaSelectors() {
  const { ready: defined } = useHaComponents("ha-selector");
  const { has } = useHaComponents("ha-selector-text", "ha-selector-boolean", "ha-selector-select");
  return {
    defined,
    ready(config: HaSelectorConfig) {
      const tag =
        "text" in config
          ? "ha-selector-text"
          : "boolean" in config
            ? "ha-selector-boolean"
            : "ha-selector-select";
      return defined.value && has(tag);
    },
  };
}
