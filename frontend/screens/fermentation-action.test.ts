// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import type { HomeAssistant } from "../websocket/home-assistant";
import FermentationAction from "./fermentation-action.vue";
import { provideRecipeScreenUi } from "./recipe-screen-ui";

let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

it("reads on reconnect and ignores a late form status after HA creates the entry", async () => {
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
  dispose = () => app.unmount();

  const settle = async (index: number, result: unknown) => {
    requests[index]!.resolve(result);
    await Promise.resolve();
    await nextTick();
  };

  expect(requests.map(({ action }) => action)).toEqual(["status"]);
  connection.connected = false;
  events.get("disconnected")!();
  connection.connected = true;
  events.get("ready")!();
  updates.get("config_entries/subscribe")!([{ entry: { domain: "fermentation" } }]);

  await settle(2, { status: "entry_exists" });
  await settle(0, { status: "form", flow_id: "old-flow" });
  await settle(1, { status: "unconfirmed" });
  await vi.waitFor(() =>
    expect(root.querySelector("ha-button")?.textContent?.trim()).toBe("Recover link"),
  );
  expect(root.querySelector("ha-dropdown")).toBeNull();
  expect(requests.map(({ action }) => action)).toEqual(["status", "status", "status"]);
  expect(callApi).not.toHaveBeenCalled();

  root.querySelector<HTMLElement>("ha-button")!.click();
  expect(requests[3]?.action).toBe("recover");
  await settle(3, { status: "linked" });
  await settle(4, { status: "linked" });
  expect(root.textContent).toContain("Fermentation created");
});
