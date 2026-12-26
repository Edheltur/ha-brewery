import { vi } from "vitest";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type {
  ActiveBrewEntry,
  ActiveBrewEvent,
  BrewState,
} from "../../websocket/models.jsonschema";
import { createBreweryCard, type CardElement } from "./brewery-card";
import { brewStart, brewSnapshot, brewReport } from "./brew-snapshots";

export function currentBatch(batchId: string): ActiveBrewEntry {
  return {
    batch_id: batchId,
    recipe_id: "stout",
    recipe_name: batchId,
    started_at: brewStart,
  };
}

export function currentFixture(initial: BrewState[], active: ActiveBrewEntry[]) {
  const snapshots = new Map(initial.map((snapshot) => [snapshot.batch_id, snapshot]));
  const lists = new Set<(event: ActiveBrewEvent) => void>();
  const states = new Map<string, Set<(snapshot: BrewState) => void>>();
  let membership = active;
  const subscribeMessage = vi.fn(
    async (
      callback: (event: ActiveBrewEvent | BrewState) => void,
      { type, batch_id }: { type: string; batch_id?: string },
    ) => {
      if (type === "brewery/brews/subscribe_active") {
        lists.add(callback);
        await Promise.resolve();
        callback({ brews: membership });
        return async () => {
          lists.delete(callback);
        };
      }
      const id = batch_id!;
      if (!snapshots.has(id)) throw { code: "batch_not_found" };
      const callbacks = states.get(id) ?? new Set<(snapshot: BrewState) => void>();
      states.set(id, callbacks);
      callbacks.add(callback);
      await Promise.resolve();
      callback(snapshots.get(id)!);
      return async () => {
        callbacks.delete(callback);
      };
    },
  );
  const socket = Object.assign(new EventTarget(), { connected: true, subscribeMessage });
  function publish(brews: ActiveBrewEntry[]) {
    membership = brews;
    for (const callback of lists) callback({ brews });
  }
  function push(snapshot: BrewState) {
    snapshots.set(snapshot.batch_id, snapshot);
    for (const callback of states.get(snapshot.batch_id) ?? []) callback(snapshot);
  }
  const callWS = vi.fn(
    async ({ type, batch_id }: { type: string; batch_id: string }): Promise<unknown> => {
      if (type === "brewery/brews/get") {
        const snapshot = snapshots.get(batch_id);
        if (!snapshot) throw { code: "batch_not_found" };
        return snapshot;
      }
      if (type === "brewery/brews/execute") {
        const completed = brewSnapshot({ batch_id, stage: "completed", revision: 2 });
        push(completed);
        publish(membership.filter((brew) => brew.batch_id !== batch_id));
        return { outcome: "applied", state: completed };
      }
      if (type === "brewery/brews/report") {
        return brewReport(snapshots.get(batch_id)!.revision, { batch_id });
      }
      throw new Error(type);
    },
  );
  function mount(historyEnabled = false, session?: { user: string; language: string }) {
    const card = createBreweryCard("brewery-current-brew-card");
    card.layout = session ? "panel" : undefined;
    card.preview = false;
    card.setConfig({ navigation_history: historyEnabled });
    card.hass = {
      language: session?.language ?? "en",
      callWS: callWS as HomeAssistant["callWS"],
      connection: socket as HomeAssistant["connection"],
      user: { id: session?.user, is_admin: true },
    };
    document.body.append(card);
    return card;
  }
  return { mount, lists, states, publish, push, socket, subscribeMessage, callWS };
}

export function currentButton(card: CardElement, label: string) {
  return Array.from(card.shadowRoot!.querySelectorAll<HTMLElement>("button, ha-button")).find(
    (item) => item.textContent?.trim() === label,
  );
}
