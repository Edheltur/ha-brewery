// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "vue";
import type { CatalogEvent } from "../../websocket/models.jsonschema";
import type { HomeAssistant } from "../../websocket/home-assistant";

const listTags = ["ha-list-base", "ha-list-item-base", "ha-list-item-button"];
customElements.define("ha-button", class extends HTMLElement {});

it.each(["restore", "moved", "left", "emptied"] as const)(
  "handles shared Retry focus during delayed list registration: %s",
  async (scenario) => {
    // Each card starts with its own cold HA component loader.
    vi.resetModules();
    const { default: Card } = await import("../../app/brewery-card.vue");
    const { createCardNavigation } = await import("../../app/navigation/card-navigation");
    const ready = Promise.withResolvers<CustomElementConstructor>();
    const get = customElements.get.bind(customElements);
    const whenDefined = customElements.whenDefined.bind(customElements);
    let listsRegistered = false;
    const lookup = vi.spyOn(customElements, "get").mockImplementation((tag) => {
      if (!listTags.includes(tag)) return get(tag);
      return listsRegistered ? HTMLElement : undefined;
    });
    const register = vi
      .spyOn(customElements, "whenDefined")
      .mockImplementation((tag) => (listTags.includes(tag) ? ready.promise : whenDefined(tag)));
    const navigation = createCardNavigation();
    let publish!: (event: CatalogEvent) => void;
    const catalogSubscription = vi
      .fn()
      .mockRejectedValueOnce(new Error("subscription refused"))
      .mockImplementation(async (receive: (event: CatalogEvent) => void) => {
        publish = receive;
        return async () => {};
      });
    const subscribeMessage = (receive: (event: CatalogEvent) => void, request: { type: string }) =>
      request.type === "brewery/catalog/subscribe"
        ? catalogSubscription(receive)
        : Promise.resolve(async () => {});
    const recipe = { id: "recipe-1", name: "Dry stout" };
    let recipes = [recipe];
    const callWS = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/recipes/list" ? recipes : [],
    );
    const host = document.body.appendChild(document.createElement("div"));
    const root = host.attachShadow({ mode: "open" });
    const outside = document.body.appendChild(document.createElement("button"));
    const app = createApp(Card, {
      hass: {
        language: "en",
        user: { is_admin: true },
        callWS: callWS as HomeAssistant["callWS"],
        connection: Object.assign(new EventTarget(), { connected: true, subscribeMessage }),
      },
      navigation,
      back: navigation.back,
    });
    app.mount(root.appendChild(document.createElement("div")));
    onTestFinished(() => {
      app.unmount();
      host.remove();
      outside.remove();
      lookup.mockRestore();
      register.mockRestore();
      ready.resolve(HTMLElement);
    });

    const retry = await waitForUi(() => {
      const action = root.querySelector("ha-button")!;
      expect(action?.textContent).toContain("Retry");
      return action;
    });
    retry.tabIndex = 0;
    retry.focus();
    expect(root.activeElement).toBe(retry);
    retry.click();
    await waitForUi(() => {
      expect(register).toHaveBeenCalledWith("ha-list-item-button");
      expect(retry.isConnected).toBe(false);
      expect(root.querySelector(".catalog-heading")).toBeNull();
      expect(root.querySelector("ha-card.initial")).toBeTruthy();
    });
    expect(catalogSubscription).toHaveBeenCalledTimes(2);
    expect(root.activeElement).toBeNull();

    if (scenario === "moved") {
      outside.focus();
      expect(document.activeElement).toBe(outside);
      // The move cancels restoration even if that control subsequently loses focus.
      outside.blur();
    }
    if (scenario === "left") {
      navigation.push({ name: "recipe", id: "recipe-1" });
      await waitForUi(() => expect(root.querySelector(".catalog-region")).toBeNull());
      navigation.back();
      await waitForUi(() => expect(root.querySelector("ha-card.initial")).toBeTruthy());
    }

    if (scenario === "emptied") {
      const emptyFocus = vi.fn();
      root.addEventListener("focusin", (event) => {
        if (event.target === root.querySelector(".empty-heading")) emptyFocus();
      });
      recipes = [];
      publish({ catalogs: ["recipes"] });
      const heading = await waitForUi(() => {
        const element = root.querySelector<HTMLElement>(".empty-heading");
        expect(element?.textContent).toBe("No recipes");
        return element!;
      });
      expect(root.activeElement).toBe(heading);
      expect(emptyFocus).toHaveBeenCalledOnce();
      // Leave focus unclaimed so a stale Retry request could still steal it.
      heading.blur();
      expect(root.activeElement).toBeNull();
    }

    listsRegistered = true;
    ready.resolve(HTMLElement);
    if (scenario === "emptied") {
      await ready.promise;
      recipes = [recipe];
      publish({ catalogs: ["recipes"] });
    }
    const heading = await waitForUi(() => {
      const element = root.querySelector(".catalog-heading h2");
      expect(element?.textContent).toBe("Recipes");
      expect(root.querySelector(".catalog-row")?.textContent).toContain("Dry stout");
      return element;
    });
    expect(root.activeElement === heading).toBe(scenario === "restore");
  },
);
