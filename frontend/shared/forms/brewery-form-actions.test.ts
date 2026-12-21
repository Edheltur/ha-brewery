// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createBreweryLocalization } from "../localization/localization";
import { waterVolumes } from "./examples";

it.each(["confirm", "cancel", "field", "stacked"] as const)(
  "retains focus on %s when HA buttons register after the timeout",
  async (focus) => {
    vi.resetModules();
    const { default: BreweryForm } = await import("./brewery-form.vue");
    const { state, setLocale } = createBreweryLocalization();
    await setLocale("en");
    const root = document.createElement("div");
    const confirm = vi.fn();
    const cancel = vi.fn();
    const app = createApp(() =>
      h(BreweryForm, {
        definition: waterVolumes,
        stackedActions: focus === "stacked",
        confirmLabel: focus === "stacked" ? "Save water preparation" : undefined,
        cancelLabel: focus === "stacked" ? "Discard changes" : undefined,
        i18n: state.get(),
        hass: { language: "en", callWS: vi.fn() },
        onConfirm: confirm,
        onCancel: cancel,
      }),
    );
    // Each run gets an independent registration, including the 5 s timeout.
    const registration = Promise.withResolvers<CustomElementConstructor>();
    const get = customElements.get.bind(customElements);
    const whenDefined = customElements.whenDefined.bind(customElements);
    const getSpy = vi.spyOn(customElements, "get").mockImplementation((tag) => get(tag));
    const definedSpy = vi
      .spyOn(customElements, "whenDefined")
      .mockImplementation((tag) => (tag === "ha-button" ? registration.promise : whenDefined(tag)));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    document.body.append(root);
    app.mount(root);
    onTestFinished(() => {
      vi.useRealTimers();
      app.unmount();
      root.remove();
      definedSpy.mockRestore();
      getSpy.mockRestore();
    });

    const input = root.querySelector("input")!;
    input.value = "26.512345";
    input.dispatchEvent(new Event("input"));
    const nativeConfirm = root.querySelector<HTMLButtonElement>("button.confirm")!;
    const nativeCancel = root.querySelector<HTMLButtonElement>(".actions button[type=button]")!;
    if (focus === "stacked") {
      expect([...root.querySelectorAll(".actions button")]).toEqual([nativeConfirm, nativeCancel]);
      expect(nativeConfirm.textContent?.trim()).toBe("Save water preparation");
      expect(nativeCancel.textContent?.trim()).toBe("Discard changes");
      nativeCancel.click();
      expect(cancel).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
    }
    const focused = focus === "confirm" || focus === "stacked" ? nativeConfirm : nativeCancel;
    focused.focus();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(document.activeElement).toBe(focused);
    if (focus === "field") input.focus();

    class HaButton extends HTMLElement {}
    getSpy.mockImplementation((tag) => (tag === "ha-button" ? HaButton : get(tag)));
    registration.resolve(HaButton);
    await vi.advanceTimersByTimeAsync(0);
    await nextTick();
    expect(document.activeElement).toBe(focus === "field" ? input : focused);
    expect(root.querySelector("input")).toBe(input);
    expect(input.value).toBe("26.512345");

    if (focus === "cancel") {
      expect(root.querySelector("button.confirm")).toBe(nativeConfirm);
      nativeCancel.click();
      expect(cancel).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
    }
    const save = root.querySelector<HTMLElement>(".confirm")!;
    if (focus === "field") expect(save.localName).toBe("ha-button");
    else expect(save).toBe(nativeConfirm);
    save.click();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mash: 26.512345 }));

    input.focus();
    await nextTick();
    expect(document.activeElement).toBe(input);
    expect(root.querySelector("ha-button.confirm")).toBeTruthy();
  },
);
