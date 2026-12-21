import { createApp, h, nextTick, shallowRef, type App } from "vue";
import BreweryForm from "../../../shared/forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../../../shared/forms/models.jsonschema";
import { createBreweryLocalization } from "../../../shared/localization/localization";

const mode = new URLSearchParams(location.search).get("mode");
const components = "/hafixture/modules.js";
await import(/* @vite-ignore */ components);

if (mode === "no-reflection") {
  Reflect.deleteProperty(Element.prototype, "ariaDescribedByElements");
}
let missingWaInput = mode === "no-wa-input";
if (mode === "no-wa-input") {
  const querySelector = ShadowRoot.prototype.querySelector;
  ShadowRoot.prototype.querySelector = function (selector: string) {
    if (missingWaInput && selector === "wa-input" && this.host.matches(".compact-row ha-input"))
      return null;
    return querySelector.call(this, selector);
  };
}

const cases: Record<string, FormDefinition> = await (await fetch("/numeric-forms.json")).json();
const shell = document.querySelector("#shell")!;
const root = shell.attachShadow({ mode: "open" });
const styles = document.querySelectorAll("style[data-vite-dev-id]");
for (const style of styles) root.append(style.cloneNode(true));
const container = document.createElement("div");
root.append(container);
const { state, setLocale } = createBreweryLocalization();
const languageState = shallowRef({ language: "en", number_format: "language" });
const currentLocale = shallowRef(state.get());
state.subscribe((i18n) => (currentLocale.value = i18n));
const errors = shallowRef<Record<string, string>>({});
const submissions: (FormValues | "cancel")[] = [];
let app: App | undefined;

const matrix = {
  cases,
  submissions,
  missingWaInput(value: boolean) {
    missingWaInput = value;
  },
  selectorHelper() {
    const selector = cases["journal volume"].schema.find(({ name }) => name === "temperature_unit");
    if (selector && "selector" in selector)
      selector.helper_key = "brew.sample.temperature_required";
  },
  async locale(language: string, number_format: string) {
    languageState.value = { language, number_format };
    await setLocale(language);
    await nextTick();
  },
  async mount(name: string, language: string, size: number) {
    app?.unmount();
    submissions.length = 0;
    errors.value = {};
    shell.setAttribute("style", `font-size: ${size}px`);
    await matrix.locale(language, "language");
    app = createApp({
      render: () =>
        h(BreweryForm, {
          definition: cases[name],
          hass: {
            ...languageState.value,
            locale: languageState.value,
            localize: () => undefined,
            callWS: async <T>() => ({}) as T,
          },
          i18n: currentLocale.value,
          errors: errors.value,
          initialDraft: {},
          onConfirm(values) {
            submissions.push(values);
            errors.value = {};
          },
          onCancel() {
            submissions.push("cancel");
          },
          onChange() {
            errors.value = {};
          },
        }),
    });
    app.mount(container);
  },
  error(field: string, key: string) {
    errors.value = { [field]: key };
    return nextTick();
  },
  select(field: string, value: string | null) {
    const selector =
      root.querySelector(`ha-selector[name="${field}"]`) ??
      [...root.querySelectorAll<HTMLElement & { name?: string }>("ha-selector")].find(
        (element) => element.name === field,
      );
    if (!selector) throw new Error(`Missing selector: ${field}`);
    selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    return nextTick();
  },
};

Object.assign(window, { matrix });
