import { computed, shallowReactive, watch } from "vue";
import type { HomeAssistant } from "./brewery-card";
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

const groups = {
  lists: ["ha-list-base", "ha-list-item-base", "ha-list-item-button"],
  selector: ["ha-selector"],
  text: ["ha-selector-text"],
  boolean: ["ha-selector-boolean"],
  select: ["ha-selector-select"],
  upload: ["ha-file-upload"],
  radios: ["ha-radio-group", "ha-radio-option"],
} as const;

export type HaComponentGroup = keyof typeof groups;
type Registration =
  | { state: "loading"; completion: Promise<boolean> }
  | { state: "ready" | "error" };

const registrations = shallowReactive(new Map<HaComponentGroup, Registration>());
const registrationTimeout = 5_000;

type ButtonCard = CustomElementConstructor & { getConfigElement: () => Promise<HTMLElement> };
export type LoaderSelector = { file: Record<string, never> } | { select: { options: string[] } };

declare global {
  interface Window {
    loadCardHelpers?: () => Promise<unknown>;
  }
}

async function loadSelector(signal: AbortSignal) {
  if (!customElements.get("hui-button-card")) await window.loadCardHelpers?.();
  await customElements.whenDefined("hui-button-card");
  if (signal.aborted || customElements.get("ha-selector")) return;
  const buttonCard = customElements.get("hui-button-card") as ButtonCard;
  await buttonCard.getConfigElement();
}

async function mountLoader(
  hass: HomeAssistant,
  selector: LoaderSelector,
  signal: AbortSignal,
  host: ParentNode,
) {
  if (!(await ensure("selector", hass))) throw new Error("HA selector registration failed");
  if (signal.aborted) return;
  const element = document.createElement("ha-selector");
  element.hass = hass;
  element.selector = selector;
  element.disabled = true;
  element.inert = true;
  element.style.display = "none";
  signal.addEventListener("abort", () => element.remove(), { once: true });
  host.append(element);
}

async function load(group: HaComponentGroup, hass: HomeAssistant, host?: ParentNode) {
  const lifetime = new AbortController();
  const timeout = setTimeout(() => lifetime.abort(), registrationTimeout);
  try {
    const started =
      group === "selector"
        ? loadSelector(lifetime.signal)
        : host && (group === "upload" || group === "radios")
          ? mountLoader(
              hass,
              group === "upload" ? { file: {} } : { select: { options: [] } },
              lifetime.signal,
              host,
            )
          : undefined;
    const failure = new Promise<never>((_, reject) => {
      lifetime.signal.addEventListener(
        "abort",
        () => reject(new Error("HA component registration timed out")),
        { once: true },
      );
      void started?.catch(reject);
    });
    await Promise.race([
      Promise.all(groups[group].map((tag) => customElements.whenDefined(tag))),
      failure,
    ]);
  } finally {
    clearTimeout(timeout);
    lifetime.abort();
  }
}

async function ensure(group: HaComponentGroup, hass: HomeAssistant, host?: ParentNode) {
  const registration = registrations.get(group);
  if (registration?.state === "loading") return registration.completion;
  if (groups[group].every((tag) => customElements.get(tag))) {
    registrations.set(group, { state: "ready" });
    return true;
  }

  const completion = load(group, hass, host).then(
    () => {
      registrations.set(group, { state: "ready" });
      return true;
    },
    () => {
      registrations.set(group, { state: "error" });
      return false;
    },
  );
  registrations.set(group, { state: "loading", completion });
  return completion;
}

export function useHaComponents(
  required: () => readonly HaComponentGroup[],
  getHass: () => HomeAssistant | undefined,
  getHost?: () => HTMLElement | null,
) {
  watch(
    [required, () => Boolean(getHass()), () => getHost?.()],
    ([groups, , host]) => {
      const hass = getHass();
      if (!hass || (getHost && !host)) return;
      // The temporary selector needs the same HA context as a rendered control.
      const root = host?.getRootNode();
      const container = root instanceof ShadowRoot ? root : (host ?? undefined);
      for (const group of groups) void ensure(group, hass, container);
    },
    { immediate: true },
  );

  const stateOf = (group: HaComponentGroup) => registrations.get(group)?.state ?? "loading";
  return {
    stateOf,
    state: computed(() => {
      const states = required().map(stateOf);
      if (states.includes("error")) return "error";
      return states.includes("loading") ? "loading" : "ready";
    }),
  };
}

export function selectorGroup(config: HaSelectorConfig): "text" | "boolean" | "select" {
  if ("text" in config) return "text";
  if ("boolean" in config) return "boolean";
  return "select";
}
