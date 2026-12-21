// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, shallowRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import FermentationAction from "./fermentation-action.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

it("keeps focused actions during status checks and only recovers a link explicitly", async () => {
  const events = new Map<string, () => void>();
  const updates = new Map<string, (event: unknown) => void>();
  const requests: { action: string; resolve: (value: unknown) => void }[] = [];
  const connection: NonNullable<HomeAssistant["connection"]> = {
    connected: true,
    addEventListener: (event, listener) => events.set(event, listener),
    removeEventListener: (event) => events.delete(event),
    async subscribeMessage<T>(listener: (event: T) => void, message: { type: string }) {
      updates.set(message.type, (event) => listener(event as T));
      return async () => {
        updates.delete(message.type);
      };
    },
  };
  const callApi = vi.fn();
  const client: HomeAssistant = {
    language: "en",
    user: { id: "brewer", is_admin: true },
    connection,
    callApi,
    callWS<T>(message: { type: string; [key: string]: unknown }) {
      return new Promise<T>((resolve) =>
        requests.push({ action: String(message.action), resolve: (value) => resolve(value as T) }),
      );
    },
  };
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => client);
      return () =>
        h(FermentationAction, {
          batchId: "brew",
          link: { id: "transfer", name: "Main", fermentation_batch_id: "request" },
          data: { batches: [], states: undefined },
        });
    },
  });
  app.mount(root);
  dispose = () => {
    app.unmount();
    root.remove();
  };

  const settle = async (index: number, result: unknown) => {
    requests[index]!.resolve(result);
    await Promise.resolve();
    await nextTick();
  };

  const primary = () => root.querySelector<HTMLElement>("ha-button")!;
  const checking = () => root.querySelectorAll("ha-spinner").length;

  expect(requests.map(({ action }) => action)).toEqual(["status"]);
  expect(checking()).toBe(1);
  const form = { status: "form", flow_id: "original" };
  await settle(0, form);
  const original = primary();
  original.tabIndex = 0;
  original.focus();

  const entryChanged = () =>
    updates.get("config_entries/subscribe")!([{ entry: { domain: "fermentation" } }]);
  entryChanged();
  await nextTick();
  expect(checking()).toBe(1);
  expect(primary()).toBe(original);
  expect(document.activeElement).toBe(original);
  expect(original.getAttribute("aria-disabled")).toBe("true");
  original.click();
  expect(callApi).not.toHaveBeenCalled();
  await settle(1, form);
  expect(original.getAttribute("aria-disabled")).toBe("false");
  expect(document.activeElement).toBe(original);

  entryChanged();
  connection.connected = false;
  events.get("disconnected")!();
  await nextTick();
  expect(checking()).toBe(0);
  expect(document.activeElement).toBe(original);
  expect(original.getAttribute("aria-disabled")).toBe("true");
  connection.connected = true;
  events.get("ready")!();
  await settle(3, { status: "entry_exists" });
  await settle(2, form);
  await vi.waitFor(() => expect(primary().textContent?.trim()).toBe("Recover link"));
  expect(document.activeElement).toBe(original);
  expect(root.querySelector("ha-dropdown")).toBeNull();
  expect(requests.map(({ action }) => action)).toEqual(["status", "status", "status", "status"]);

  original.click();
  await nextTick();
  expect(checking()).toBe(1);
  expect(requests[4]?.action).toBe("recover");
  await settle(4, { status: "linked" });
  await settle(5, { status: "linked" });
  expect(root.textContent).toContain("Fermentation created");
  expect(document.activeElement).toBe(root.querySelector(".fermentation-action"));

  const neighbor = document.createElement("input");
  root.append(neighbor);
  neighbor.focus();
  entryChanged();
  await settle(6, { status: "linked" });
  expect(document.activeElement).toBe(neighbor);
});

let destinationReady: Promise<void> | undefined;
customElements.define(
  "ha-button",
  class extends HTMLElement {
    updateComplete?: Promise<void>;
    connectedCallback() {
      if (!this.classList.contains("ha-destination")) return;
      this.updateComplete = destinationReady!.then(() => {
        const button = document.createElement("button");
        button.setAttribute("part", "base");
        this.attachShadow({ mode: "open" }).append(button);
      });
    }
  },
);

it.each(["late device", "no rights", "outside focus"] as const)(
  "restores linked fermentation focus with %s",
  async (scenario) => {
    const rendered = Promise.withResolvers<void>();
    destinationReady = rendered.promise;
    const callWS = vi.fn(async () => ({ status: "entry_exists" }));
    const hass = shallowRef<HomeAssistant>({
      language: "en",
      user: { id: "brewer", is_admin: true },
      callWS: callWS as HomeAssistant["callWS"],
    });
    const linked = ref(false);
    const device = ref(false);
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const mount = document.createElement("div");
    const neighbor = document.createElement("button");
    root.append(mount, neighbor);
    const app = createApp({
      setup() {
        provideRecipeScreenUi(() => hass.value);
        return () =>
          h(FermentationAction, {
            batchId: "brew",
            link: {
              id: "transfer",
              name: "Main",
              fermentation_batch_id: "request",
              ...(linked.value && { fermentation_entry_id: "entry" }),
            },
            data: {
              states: undefined,
              batches: device.value
                ? [{ id: "request", device: "device", start: null, end: null, roles: {} }]
                : [],
            },
          });
      },
    });
    app.mount(mount);
    dispose = () => {
      app.unmount();
      host.remove();
    };

    const primary = await vi.waitFor(() => {
      const button = root.querySelector<HTMLElement>("ha-button");
      expect(button?.textContent?.trim()).toBe("Recover link");
      return button!;
    });
    primary.tabIndex = 0;
    primary.focus();
    expect(root.activeElement).toBe(primary);
    const row = root.querySelector(".fermentation-action");
    linked.value = true;
    if (scenario !== "late device") device.value = true;
    if (scenario === "no rights") {
      hass.value = { ...hass.value, user: { id: "brewer", is_admin: false } };
    }
    await nextTick();
    expect(root.activeElement).toBe(row);
    if (scenario === "no rights") {
      expect(root.querySelector(".ha-destination")).toBeNull();
      return;
    }
    if (scenario === "late device") {
      expect(root.querySelector(".ha-destination")).toBeNull();
      device.value = true;
    }
    await nextTick();
    const target = root.querySelector<HTMLElement>(".ha-destination")!;
    expect(target).toBeTruthy();
    if (scenario === "outside focus") neighbor.focus();
    rendered.resolve();
    await vi.waitFor(() => {
      if (scenario === "outside focus") {
        expect(target.shadowRoot?.querySelector("button")).toBeTruthy();
        expect(root.activeElement).toBe(neighbor);
      } else {
        expect(root.activeElement).toBe(target);
        expect(target.shadowRoot?.activeElement).toBe(target.shadowRoot?.querySelector("button"));
      }
    });
    expect(callWS.mock.calls).toEqual([
      [
        {
          type: "brewery/brews/fermentation",
          batch_id: "brew",
          entry_id: "transfer",
          action: "status",
        },
      ],
    ]);
  },
);
