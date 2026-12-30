import { computed, shallowReactive, watch } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { FormField } from "../forms/models.jsonschema";

type FormSelector = FormField["selector"];
export type HaSelectorConfig =
  | Extract<FormSelector, { text: unknown } | { boolean: unknown }>
  | { entity: { filter: { domain: string; device_class: string } } }
  | {
      select: {
        options: { value: string; label: string }[];
        multiple?: boolean;
        mode?: "dropdown" | "list";
      };
    };

const groups = {
  buttons: ["ha-button"],
  textInputs: ["ha-input", "ha-textarea"],
  checkbox: ["ha-checkbox"],
  picker: ["ha-select"],
  countryPicker: ["ha-country-picker"],
  buttonToggle: ["ha-button-toggle-group"],
  dialog: ["ha-dialog", "ha-dialog-footer"],
  expansion: ["ha-expansion-panel"],
  lists: ["ha-list-base", "ha-list-item-base", "ha-list-item-button"],
  dropdown: ["ha-dropdown", "ha-dropdown-item"],
  selector: ["ha-selector"],
  text: ["ha-selector-text"],
  boolean: ["ha-selector-boolean"],
  select: ["ha-selector-select"],
  radios: ["ha-radio-group", "ha-radio-option"],
} as const;

export type HaComponentGroup = keyof typeof groups;
type Registration =
  | { state: "loading"; completion: Promise<boolean>; hosts: Set<HTMLElement> }
  | { state: "ready" | "error" };

const registrations = shallowReactive(new Map<HaComponentGroup, Registration>());
const definitions = new Map<HaComponentGroup, Promise<unknown>>();
const registrationTimeout = 5_000;

type ButtonCard = CustomElementConstructor & { getConfigElement: () => Promise<HTMLElement> };
export type LoaderSelector =
  | { country: Record<string, never> }
  | { select: { options: string[]; mode?: "dropdown" } }
  | { text: { multiline: true } }
  | { button_toggle: { options: string[] } };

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
  hosts: Set<HTMLElement>,
) {
  if (!(await ensure("selector", hass))) throw new Error("HA selector registration failed");
  if (signal.aborted) return;
  const host = [...hosts].find((candidate) => candidate.isConnected);
  if (!host) throw new Error("No connected HA context");
  const element = document.createElement("ha-selector");
  element.hass = hass;
  element.selector = selector;
  element.disabled = true;
  element.inert = true;
  element.style.display = "none";
  signal.addEventListener("abort", () => element.remove(), { once: true });
  // The temporary selector needs the same HA context as a rendered control.
  const root = host.getRootNode();
  (root instanceof ShadowRoot ? root : host).append(element);
}

async function load(
  group: HaComponentGroup,
  hass: HomeAssistant,
  hosts: Set<HTMLElement>,
  defined: Promise<unknown>,
) {
  const lifetime = new AbortController();
  const timeout = setTimeout(() => lifetime.abort(), registrationTimeout);
  try {
    const loaders: Partial<Record<HaComponentGroup, LoaderSelector>> = {
      countryPicker: { country: {} },
      radios: { select: { options: [] } },
      buttonToggle: { button_toggle: { options: [] } },
      picker: { select: { mode: "dropdown", options: [] } },
      textInputs: { text: { multiline: true } },
    };
    const loader = loaders[group];
    const started =
      group === "selector"
        ? loadSelector(lifetime.signal)
        : loader && mountLoader(hass, loader, lifetime.signal, hosts);
    const failure = new Promise<never>((_, reject) => {
      lifetime.signal.addEventListener(
        "abort",
        () => reject(new Error("HA component registration timed out")),
        { once: true },
      );
      void started?.catch(reject);
    });
    await Promise.race([defined, failure]);
  } finally {
    clearTimeout(timeout);
    lifetime.abort();
  }
}

async function ensure(group: HaComponentGroup, hass: HomeAssistant, host?: HTMLElement) {
  const registration = registrations.get(group);
  if (registration?.state === "loading") {
    if (host) registration.hosts.add(host);
    return registration.completion;
  }
  if (groups[group].every((tag) => customElements.get(tag))) {
    registrations.set(group, { state: "ready" });
    return true;
  }

  let defined = definitions.get(group);
  if (!defined) {
    defined = Promise.all(groups[group].map((tag) => customElements.whenDefined(tag))).then(() => {
      registrations.set(group, { state: "ready" });
    });
    definitions.set(group, defined);
  }

  const hosts = new Set(host ? [host] : []);
  const completion = load(group, hass, hosts, defined).then(
    () => true,
    () => {
      if (registrations.get(group)?.state === "ready") return true;
      registrations.set(group, { state: "error" });
      return false;
    },
  );
  registrations.set(group, { state: "loading", completion, hosts });
  return completion;
}

export function useHaComponents(
  required: () => readonly HaComponentGroup[],
  getHass: () => HomeAssistant | undefined,
  getHost?: () => HTMLElement | null,
) {
  watch(
    [() => [...new Set(required())].sort().join(","), () => Boolean(getHass()), () => getHost?.()],
    ([, , host]) => {
      const hass = getHass();
      if (!hass || (getHost && !host)) return;
      for (const group of new Set(required())) void ensure(group, hass, host ?? undefined);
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
