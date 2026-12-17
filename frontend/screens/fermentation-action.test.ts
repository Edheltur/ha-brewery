// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import type { HomeAssistant } from "../websocket/home-assistant";
import FermentationAction from "./fermentation-action.vue";
import { provideRecipeScreenUi } from "./recipe-screen-ui";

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
