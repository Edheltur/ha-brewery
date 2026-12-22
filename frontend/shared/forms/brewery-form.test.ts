// @vitest-environment happy-dom
import { useStore } from "@nanostores/vue";
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import { createBreweryLocalization } from "../localization/localization";
import type { FormDefinition, FormValues } from "./models.jsonschema";
import BreweryForm from "./brewery-form.vue";
import { gravitySample, preparation, waterVolumes } from "./examples";

it("lets the caller dismiss an invalid form definition", async ({ onTestFinished }) => {
  const root = document.createElement("div");
  const cancel = vi.fn();
  const confirm = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const app = createApp(BreweryForm, {
    definition: { ...preparation, data: {} },
    i18n: state.get(),
    hass: { language: "en", callWS: vi.fn() },
    onCancel: cancel,
    onConfirm: confirm,
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  await vi.waitFor(() =>
    expect(root.querySelector("[role=alert]")?.textContent).toContain("definition is invalid"),
  );
  expect(root.querySelector("button[type=submit]")).toBeNull();
  const button = root.querySelector<HTMLButtonElement>("button[type=button]");
  expect(button?.textContent).toContain("Cancel");
  button?.click();
  expect(cancel).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});

it("submits grouped fields in schema order and omits a hidden member", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const confirm = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const app = createApp(BreweryForm, {
    definition: {
      schema: [
        waterVolumes.schema[0],
        { ...waterVolumes.schema[1], visible: { field: "reserve", value: "hidden" } },
        waterVolumes.schema[2],
      ],
      data: { mash: 24, sparge: 8, reserve: 2 },
      rows: [["mash", "sparge"]],
    },
    i18n: state.get(),
    hass: { language: "en", callWS: vi.fn() },
    onConfirm: confirm,
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const grouped = root.querySelector(".field-row")!;
  const fields = [...root.querySelectorAll("input")];
  expect([...grouped.querySelectorAll("input")]).toEqual([fields[0]]);
  expect(fields.map(({ value }) => value)).toEqual(["24", "2"]);
  fields[0].focus();
  fields[0].value = "26.5";
  fields[0].dispatchEvent(new Event("input"));
  await nextTick();
  expect(document.activeElement).toBe(fields[0]);
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(confirm).toHaveBeenCalledWith({ mash: 26.5, reserve: 2 });
});

it("uses decimal input for signed temperatures and keeps range errors and help", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const confirm = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const app = createApp(BreweryForm, {
    definition: {
      schema: [
        {
          name: "temperature",
          label_key: "brew.journal.fields.temperature",
          helper_key: "ui.form.celsius",
          required: true,
          selector: { number: { mode: "box", step: "any", max: 30, unit_of_measurement: "C" } },
        },
        {
          name: "value",
          label_key: "brew.journal.fields.value",
          selector: { number: { mode: "box", step: "any" } },
        },
      ],
      data: { temperature: 20 },
    },
    i18n: state.get(),
    hass: { language: "en", callWS: vi.fn() },
    onConfirm: confirm,
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  const [temperature, reading] = root.querySelectorAll("input");
  expect(temperature.inputMode).toBe("decimal");
  expect(reading.hasAttribute("inputmode")).toBe(false);
  const submit = async (value: string) => {
    temperature.value = value;
    temperature.dispatchEvent(new Event("input"));
    await nextTick();
    root.querySelector("form")!.requestSubmit();
    await nextTick();
  };

  await submit("-");
  expect(temperature.value).toBe("-");
  await submit("30,01");
  expect(temperature.getAttribute("aria-invalid")).toBe("true");
  expect(temperature.closest(".field")?.querySelector(".helper")?.textContent).toBe("°C");
  expect(temperature.closest(".field")?.querySelector("[role=alert]")?.textContent).toBe(
    "At most 30 °C",
  );
  expect(confirm).not.toHaveBeenCalled();

  await submit("-2,12547");
  await submit("-1.8125");
  expect(confirm.mock.calls).toEqual([[{ temperature: -2.12547 }], [{ temperature: -1.8125 }]]);
});

it("updates form labels without replacing the input or losing the draft", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const { state, setLocale } = createBreweryLocalization();
  const i18n = useStore(state);
  const confirm = vi.fn();
  const hass = { language: "en", callWS: vi.fn() };
  await setLocale("en");
  const app = createApp(() =>
    h(BreweryForm, { definition: waterVolumes, i18n: i18n.value, hass, onConfirm: confirm }),
  );
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  expect(root.querySelector("form")?.textContent).toContain("Mash water volume");
  const input = root.querySelector<HTMLInputElement>("form input")!;
  input.value = "26.512345";
  input.dispatchEvent(new Event("input"));
  await setLocale("ru");
  await nextTick();

  await vi.waitFor(() =>
    expect(root.querySelector("form")?.textContent).toContain("Объём воды для затора"),
  );
  expect(root.querySelector("form input")).toBe(input);
  expect(input.value).toBe("26.512345");
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mash: 26.512345 }));
});

it("waits for lazy selectors, then blocks edits and submission while pending", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const pending = shallowRef(false);
  const confirm = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const app = createApp({
    render: () =>
      h(BreweryForm, {
        definition: preparation,
        i18n: state.get(),
        hass: { language: "en", callWS: vi.fn() },
        pending: pending.value,
        onConfirm: confirm,
      }),
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const submit = root.querySelector<HTMLButtonElement>("button[type=submit]")!;
  expect(submit.disabled).toBe(true);
  expect(root.querySelector("[role=status]")).not.toBeNull();

  customElements.define(
    "ha-selector",
    class extends HTMLElement {
      disabled = false;
      name?: string;
    },
  );
  await vi.waitFor(() => expect(root.querySelector("ha-selector")).not.toBeNull());
  expect(submit.disabled).toBe(true);
  customElements.define("ha-selector-select", class extends HTMLElement {});
  customElements.define("ha-selector-boolean", class extends HTMLElement {});
  await vi.waitFor(() => expect(submit.disabled).toBe(false));

  const selectorByName = (name: string) =>
    [
      ...root.querySelectorAll<HTMLElement & { name: string; disabled: boolean }>("ha-selector"),
    ].find((element) => element.name === name);
  const selector = selectorByName("chiller")!;
  const selectPlate = () =>
    selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "plate" } }));
  pending.value = true;
  await nextTick();
  expect(selector.disabled).toBe(true);
  selectPlate();
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(confirm).not.toHaveBeenCalled();

  pending.value = false;
  await nextTick();
  expect(selector.disabled).toBe(false);
  expect(selectorByName("prechiller")).not.toBeNull();
  selectPlate();
  await nextTick();
  expect(selectorByName("prechiller")).toBeUndefined();
});

it("keeps the active definition and resets only declared drafts on selection changes", async ({
  onTestFinished,
}) => {
  for (const tag of ["ha-selector", "ha-selector-select", "ha-selector-text"]) {
    if (!customElements.get(tag)) customElements.define(tag, class extends HTMLElement {});
  }
  const root = document.createElement("div");
  const hass = shallowRef({ language: "en", callWS: vi.fn() });
  const { state, setLocale } = createBreweryLocalization();
  const i18n = useStore(state);
  const open = shallowRef(true);
  const pending = shallowRef(false);
  const errors = shallowRef<Record<string, string>>();
  const confirm = vi.fn<(values: FormValues) => void>();
  await setLocale("en");
  const app = createApp(() =>
    open.value
      ? h(BreweryForm, {
          definition: gravitySample,
          hass: hass.value,
          i18n: i18n.value,
          pending: pending.value,
          errors: errors.value,
          onConfirm: confirm,
          onCancel: () => (open.value = false),
        })
      : null,
  );
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  const button = (text: string) =>
    [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === text)!;
  const control = (name: string) =>
    [...root.querySelectorAll<HTMLElement & { name: string; value: unknown }>("ha-selector")].find(
      (element) => element.name === name,
    )!;
  const number = (name: string) => root.querySelector<HTMLInputElement>(`input[id$="-${name}"]`)!;
  const input = (element: HTMLInputElement, value: string) => {
    element.value = value;
    element.dispatchEvent(new Event("input"));
  };
  const select = (name: string, value: string | null) =>
    control(name).dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
  const submit = () => root.querySelector("form")!.requestSubmit();

  await vi.waitFor(() => expect(button("Confirm").disabled).toBe(false));
  expect(number("gravity").value).toBe("1.05");
  expect(number("temperature").value).toBe("20");
  select("instrument", "sample");
  const scale = control("scale");
  const original = number("gravity");
  input(original, "1,025");
  original.focus();
  select("scale", "sg");
  hass.value = { ...hass.value, language: "ru" };
  await setLocale("ru");
  await vi.waitFor(() => expect(root.querySelector("form")?.textContent).toContain("Значение"));
  expect(document.activeElement).toBe(original);
  expect(control("scale")).toBe(scale);
  expect(original.value).toBe("1,025");

  select("scale", "brix");
  // A queued event can arrive before Vue removes the old control.
  input(original, "1.06");
  await nextTick();
  expect(number("gravity").value).toBe("");
  expect(number("temperature").value).toBe("");
  expect(number("gravity").required).toBe(false);
  expect(root.querySelector("form")?.textContent).toContain("Брикс (°Bx)");
  expect(control("instrument").value).toBe("sample");
  input(number("gravity"), "0");
  submit();
  await nextTick();
  expect(confirm).toHaveBeenLastCalledWith({
    scale: "brix",
    gravity: 0,
    instrument: "sample",
  });

  confirm.mockImplementationOnce(() => (pending.value = true));
  input(number("gravity"), "2.12547");
  input(number("temperature"), "23");
  submit();
  await nextTick();
  expect(number("gravity").disabled).toBe(true);
  select("scale", "sg");
  errors.value = { base: "ui.form.invalid" };
  pending.value = false;
  await nextTick();
  expect(control("scale").value).toBe("brix");
  expect(number("gravity").value).toBe("2.12547");
  expect(number("temperature").value).toBe("23");

  input(number("gravity"), "2,");
  select("scale", "sg");
  await nextTick();
  expect(number("gravity").required).toBe(true);
  expect(number("gravity").value).toBe("");
  expect(number("temperature").value).toBe("");
  input(number("gravity"), "1,04");
  select("scale", null);
  await nextTick();
  expect(number("gravity")).toBeNull();
  submit();
  await nextTick();
  expect(confirm).toHaveBeenLastCalledWith({ instrument: "sample" });
  select("scale", "sg");
  await nextTick();
  expect(number("gravity").value).toBe("");

  root.querySelector<HTMLButtonElement>('form button[type="button"]')!.click();
  await nextTick();
  expect(root.querySelector("form")).toBeNull();
  open.value = true;
  await nextTick();
  expect(number("gravity").value).toBe("1,05");
});

it("formats programmatic decimals by region while preserving an edited string", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const confirm = vi.fn();
  const view = shallowRef<InstanceType<typeof BreweryForm>>();
  const { state, setLocale } = createBreweryLocalization();
  const regional = shallowRef("decimal_comma" as "decimal_comma" | "comma_decimal");
  await setLocale("en");
  const app = createApp({
    render: () =>
      h(BreweryForm, {
        ref: view,
        definition: { ...waterVolumes, data: { mash: 1234.12547, sparge: 1.00245, reserve: 0 } },
        i18n: state.get(),
        hass: { language: "en", locale: { number_format: regional.value }, callWS: vi.fn() },
        onConfirm: confirm,
      }),
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const [mash, sparge, reserve] = Array.from(root.querySelectorAll("input"));
  expect(mash.value).toBe("1234,12547");
  expect(reserve.value).toBe("0");
  mash.focus();
  mash.value = "1234.1254700";
  mash.dispatchEvent(new Event("input"));
  view.value!.setNumbers({ sparge: 2.0012345 });
  await nextTick();
  expect(sparge.value).toBe("2,0012345");

  regional.value = "comma_decimal";
  await nextTick();
  expect(sparge.value).toBe("2.0012345");
  expect(mash.value).toBe("1234.1254700");
  expect(document.activeElement).toBe(mash);
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(confirm).toHaveBeenCalledExactlyOnceWith({
    mash: 1234.12547,
    sparge: 2.0012345,
    reserve: 0,
  });
});

it("upgrades the form actions after late HA registration without replacing the draft", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const pending = shallowRef(false);
  const confirm = vi.fn(() => {
    pending.value = true;
  });
  const cancel = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const app = createApp(() =>
    h(BreweryForm, {
      definition: waterVolumes,
      i18n: state.get(),
      hass: { language: "en", callWS: vi.fn() },
      pending: pending.value,
      onConfirm: confirm,
      onCancel: cancel,
    }),
  );
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const input = root.querySelector("input")!;
  input.focus();
  input.value = "26.512345";
  input.dispatchEvent(new Event("input"));
  expect(root.querySelector("button.confirm")).toBeTruthy();

  customElements.define("ha-button", class extends HTMLElement {});
  await vi.waitFor(() => expect(root.querySelector("ha-button.confirm")).toBeTruthy());
  expect(root.querySelector("input")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("26.512345");
  const save = root.querySelector<HTMLElement>("ha-button.confirm")!;
  expect(save.getAttribute("type")).toBe("button");
  save.click();
  await nextTick();
  expect(save).toHaveProperty("disabled", true);
  save.click();
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mash: 26.512345 }));

  pending.value = false;
  await nextTick();
  root.querySelector<HTMLElement>("ha-button[appearance=plain]")!.click();
  expect(cancel).toHaveBeenCalledOnce();
});

it("describes both hydrometer inputs with one method even when temperature is invalid", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const confirm = vi.fn();
  const cancel = vi.fn();
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const number = { number: { mode: "box", step: "any", max: 30 } } as const;
  const app = createApp(BreweryForm, {
    definition: {
      schema: [
        {
          name: "hydrometer",
          label_key: "brew.sample.hydrometer",
          helper_key: "ui.form.specific_gravity",
          selector: number,
        },
        {
          name: "hydrometer_temperature",
          label_key: "brew.sample.hydrometer_temperature",
          selector: number,
        },
        {
          name: "refractometer",
          label_key: "brew.sample.refractometer",
          helper_key: "ui.form.brix",
          selector: number,
        },
        {
          name: "ph",
          label_key: "brew.sample.ph",
          selector: number,
        },
      ],
      data: { hydrometer: 0, hydrometer_temperature: 31 },
      rows: [["hydrometer", "hydrometer_temperature"]],
    },
    i18n: state.get(),
    hass: { language: "en", callWS: vi.fn() },
    onConfirm: confirm,
    onCancel: cancel,
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  const [reading, temperature, optics, ph] = root.querySelectorAll("input");
  expect(temperature.labels?.[0]?.textContent?.trim()).toBe("Temperature");
  expect(temperature.getAttribute("aria-label")).toBe("Hydrometer sample temperature");
  const helper = root.querySelector(".row-help")!;
  expect(helper.previousElementSibling).toBe(temperature.closest(".field"));
  root.querySelector("form")!.requestSubmit();
  await nextTick();
  expect(reading.getAttribute("aria-describedby")).toBe(helper.id);
  const descriptions = temperature.getAttribute("aria-describedby")!.split(" ");
  expect(descriptions).toHaveLength(2);
  expect(descriptions).toContain(helper.id);
  const error = descriptions.find((id) => id !== helper.id)!;
  expect(document.getElementById(error)?.closest(".field")).toBe(temperature.closest(".field"));
  expect(optics.getAttribute("aria-describedby")).not.toContain(helper.id);
  expect(ph.hasAttribute("aria-describedby")).toBe(false);
  expect(temperature.getAttribute("aria-invalid")).toBe("true");
  expect(confirm).not.toHaveBeenCalled();

  root.querySelector<HTMLElement>("button[type=button], ha-button[type=button]")!.click();
  expect(cancel).toHaveBeenCalledOnce();
  temperature.value = "20,125";
  temperature.dispatchEvent(new Event("input"));
  await nextTick();
  root.querySelector("form")!.requestSubmit();
  expect(confirm).toHaveBeenCalledExactlyOnceWith({
    hydrometer: 0,
    hydrometer_temperature: 20.125,
  });
});

it("focuses local errors only on confirmation and keeps the raw draft across region changes", async ({
  onTestFinished,
}) => {
  const root = document.createElement("div");
  const { state, setLocale } = createBreweryLocalization();
  const hass = shallowRef({
    language: "ru",
    locale: { number_format: "decimal_comma" as "decimal_comma" | "comma_decimal" },
    callWS: vi.fn(),
  });
  const errors = shallowRef<Record<string, string>>({});
  const confirm = vi.fn();
  const definition: FormDefinition = {
    schema: [
      {
        name: "hidden",
        label_key: "ui.fields.amount",
        visible: { field: "temperature", value: "hidden" },
        selector: { number: { mode: "box", min: 0, step: "any" } },
      },
      {
        name: "temperature",
        label_key: "ui.fields.amount",
        required: true,
        selector: {
          number: { mode: "box", min: 0, max: 102.5, step: "any", unit_of_measurement: "C" },
        },
      },
      {
        name: "count",
        label_key: "ui.fields.amount",
        selector: { number: { mode: "box", step: 3, min: 2 } },
      },
      {
        name: "volume",
        label_key: "ui.fields.amount",
        selector: { number: { mode: "box", min: 0, step: "any", unit_of_measurement: "l" } },
      },
    ],
    data: { hidden: -1, count: 3, volume: -1 },
    rows: [["temperature", "count"]],
  };
  await setLocale("ru");
  const app = createApp({
    setup: () => () =>
      h(BreweryForm, {
        definition,
        hass: hass.value,
        i18n: state.get(),
        errors: errors.value,
        onConfirm: confirm,
      }),
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const form = root.querySelector("form")!;
  const [temperature, count, volume] = form.querySelectorAll("input");
  function enter(input: HTMLInputElement, value: string) {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  }
  expect(form.querySelector("[role=alert]")).toBeNull();
  count.focus();
  form.requestSubmit();
  await vi.waitFor(() => expect(document.activeElement).toBe(temperature));
  expect(temperature.closest(".field")?.textContent).toContain("Обязательное поле");
  expect(count.closest(".field")?.textContent).toContain("Шаг 3 от 2");
  expect(volume.closest(".field")?.textContent).toContain("Не менее 0 л");
  enter(volume, "");
  enter(temperature, ",");
  await nextTick();
  expect(form.textContent).toContain("Введите число");
  enter(temperature, "102,75");
  temperature.setSelectionRange(3, 3);
  await nextTick();
  expect(form.textContent).toContain("От 0 до 102,5 °C");
  await setLocale("en");
  hass.value = { ...hass.value, language: "en", locale: { number_format: "comma_decimal" } };
  await nextTick();
  expect(form.textContent).toContain("From 0 to 102.5 °C");
  expect(document.activeElement).toBe(temperature);
  expect(temperature.value).toBe("102,75");
  expect(temperature.selectionStart).toBe(3);
  enter(temperature, "12,5");
  await nextTick();
  expect(document.activeElement).toBe(temperature);
  expect(temperature.getAttribute("aria-invalid")).toBe("false");
  expect(confirm).not.toHaveBeenCalled();
  form.requestSubmit();
  await vi.waitFor(() => expect(document.activeElement).toBe(count));
  enter(count, "5");
  await nextTick();
  form.requestSubmit();
  expect(confirm).toHaveBeenCalledExactlyOnceWith({ temperature: 12.5, count: 5 });
  count.focus();
  errors.value = { base: "ui.states.component_unavailable" };
  await nextTick();
  expect(form.querySelector("[role=alert]")).toBeTruthy();
  expect(document.activeElement).toBe(count);
  expect(confirm).toHaveBeenCalledOnce();
});

it("defers acid errors until blur, resets the dose and sends journal units", async ({
  onTestFinished,
}) => {
  for (const tag of ["ha-selector", "ha-selector-select"])
    if (!customElements.get(tag)) customElements.define(tag, class extends HTMLElement {});
  const root = document.createElement("div");
  const { state, setLocale } = createBreweryLocalization();
  await setLocale("en");
  const confirm = vi.fn();
  const acids = ["citric_acid", "lactic_acid_80_percent"];
  const alternative = (i: number) => ({
    value: acids[i]!,
    field: {
      name: "amount",
      label_key: "brew.journal.fields.amount",
      selector: {
        number: {
          mode: "box" as const,
          step: "any" as const,
          unit_of_measurement: i ? "ml" : "mg",
          unit_label_key: i ? "units.volume.ml" : "units.mass.mg",
        },
      },
      required: true,
    },
  });
  const definition: FormDefinition = {
    schema: [
      {
        name: "ingredient",
        label_key: "brew.journal.fields.ingredient",
        selector: {
          select: {
            options: acids.map((value) => ({ value, label_key: "brew.acids." + value + ".title" })),
          },
        },
        required: true,
      },
      { name: "amount", depends_on: "ingredient", alternatives: [alternative(0), alternative(1)] },
    ],
    resets: [{ field: "ingredient", targets: ["amount"] }],
    data: {},
  };
  const app = createApp(BreweryForm, {
    definition,
    acid: true,
    disableInvalid: true,
    i18n: state.get(),
    hass: { language: "en", callWS: vi.fn() },
    onConfirm: confirm,
  });
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const field = () => root.querySelector("input")!;
  const button = () => root.querySelector<HTMLButtonElement>(".confirm")!;
  const choose = async (i: number) => {
    root
      .querySelector("ha-selector")!
      .dispatchEvent(new CustomEvent("value-changed", { detail: { value: acids[i] } }));
    await nextTick();
  };
  const type = async (value: string) => {
    field().focus();
    field().value = value;
    field().dispatchEvent(new Event("input"));
    await nextTick();
  };
  await vi.waitFor(() => expect(field()?.disabled).toBe(true));
  await choose(0);
  expect(field().disabled).toBe(false);
  expect(root.querySelector(".decimal")?.textContent?.trim().endsWith("g")).toBe(true);
  await type("5.");
  expect(button().disabled).toBe(true);
  expect(root.querySelector("[role=alert]")).toBeNull();
  field().blur();
  await nextTick();
  expect(root.textContent).toContain("Enter a number");
  await type("0,1055");
  expect(root.querySelector("[role=alert]")).toBeNull();
  button().click();
  expect(confirm).toHaveBeenCalledWith({ ingredient: acids[0], amount: 105.5 });
  await choose(1);
  expect(field().value).toBe("");
  expect(root.querySelector("[role=alert]")).toBeNull();
  await type("0");
  expect(button().disabled).toBe(true);
  await type("1.2");
  button().click();
  expect(confirm).toHaveBeenLastCalledWith({ ingredient: acids[1], amount: 1.2 });
});
