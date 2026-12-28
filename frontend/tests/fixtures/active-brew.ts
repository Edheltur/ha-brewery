import { waitForUi } from "../wait-for-ui";
import { expect, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import { mountCatalog, selectMenuItem, stout } from "./brewery-card-helpers";
import { brewStart } from "./brew-snapshots";

export function brewFixture(
  initial: BrewState,
  respond: (request: Record<string, unknown>) => unknown,
  language = "en",
  numberFormat = "language",
  timeFormat: NonNullable<HomeAssistant["locale"]>["time_format"] = "24",
) {
  let snapshot = initial;
  const readBrew = vi.fn(async () => snapshot);
  let holdSnapshot = false;
  const connection = new EventTarget();
  const subscribers: ((value: BrewState) => void)[] = [];
  const unsubscribe = vi.fn(async () => {});
  const subscribeMessage = vi.fn(async (callback: (value: BrewState) => void) => {
    subscribers.push(callback);
    if (!holdSnapshot) callback(snapshot);
    return unsubscribe;
  });
  const socket = Object.assign(connection, {
    connected: true,
    subscribeMessage: (callback: (value: BrewState) => void, request: { type: string }) =>
      request.type === "brewery/brews/subscribe"
        ? subscribeMessage(callback)
        : Promise.resolve(async () => {}),
  });
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: "batch-1",
            recipe_id: "stout",
            recipe_name: "Dry stout",
            planned_at: brewStart,
            status: "active",
            revision: 2,
          },
        ];
      case "brewery/brews/get":
        return readBrew();
      case "brewery/batches/get":
        return {
          batch: { id: "batch-1", brew: { started_at: brewStart, recipe: stout.recipe } },
          revision: snapshot.revision,
          completed_brew: snapshot.stage === "completed",
        };
      default:
        const result = await respond(request);
        if (result && typeof result === "object" && "state" in result) {
          const updated = result.state as BrewState;
          if (updated.batch_id === snapshot.batch_id && updated.revision >= snapshot.revision)
            snapshot = updated;
        }
        return result;
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const client: HomeAssistant = {
    callWS: callWS as HomeAssistant["callWS"],
    user: { is_admin: true },
    language,
    connection: socket as HomeAssistant["connection"],
    config: { time_zone: "Europe/Riga" },
    locale: { number_format: numberFormat, time_format: timeFormat },
  };
  card.hass = client;
  const root = card.shadowRoot!;
  const button = (label: string) =>
    [
      ...root.querySelectorAll<HTMLElement>(
        "button, ha-button, ha-dropdown-item, ha-checkbox.operation",
      ),
    ].find((item) => (item.querySelector(".command-label") ?? item).textContent?.trim() === label);
  async function click(label: string) {
    await waitForUi(() => expect(button(label), label).toBeDefined());
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else action.click();
    // Allow immediate scripted reads and the subsequent Vue update to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  async function openBatch() {
    await waitForUi(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await nextTick();
  }
  async function open() {
    await openBatch();
    await click(language === "ru" ? "Открыть варку" : "Open brew");
    await waitForUi(() => expect(root.querySelector(".stage")).toBeTruthy());
  }
  function push(state: BrewState, publish = true) {
    snapshot = state;
    if (publish) subscribers.at(-1)?.(state);
  }
  function disconnect() {
    socket.connected = false;
    socket.dispatchEvent(new Event("disconnected"));
  }
  async function readyWithoutSnapshot() {
    holdSnapshot = true;
    const count = subscribers.length;
    socket.connected = true;
    socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(subscribers).toHaveLength(count + 1));
  }
  function enter(name: string, value: string) {
    const field = input(name);
    field.value = value;
    field.dispatchEvent(new Event("input"));
  }
  const input = (name: string) => root.querySelector<HTMLInputElement>(`input[id$="-${name}"]`)!;
  return {
    card,
    root,
    callWS,
    button,
    click,
    open,
    readBrew,
    openBatch,
    push,
    disconnect,
    readyWithoutSnapshot,
    socket,
    client,
    subscribers,
    unsubscribe,
    input,
    enter,
  };
}
