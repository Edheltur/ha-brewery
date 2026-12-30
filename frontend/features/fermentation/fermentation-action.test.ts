// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, shallowRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import FermentationAction from "./fermentation-action.vue";
import { watchActiveFermentationBatch, reconcileFermentationReturn } from "./fermentation-return";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

import BreweryCard from "../../app/brewery-card.vue";
import { installBreweryCardFixture } from "../../tests/fixtures/brewery-card";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { fermentationReturn } from "./fermentation-return";

installBreweryCardFixture();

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
  expect(checking()).toBe(0);
  const form = { status: "form", flow_id: "original" };
  await settle(0, form);
  const original = primary();
  original.tabIndex = 0;
  original.focus();

  const entryChanged = () =>
    updates.get("config_entries/subscribe")!([{ entry: { domain: "fermentation" } }]);
  entryChanged();
  await nextTick();
  expect(checking()).toBe(0);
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
  expect(checking()).toBe(0);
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

it.each([
  "success",
  "cancel",
  "linked",
  "other identity",
  "other actor",
  "other batch",
  "other dashboard",
  "passive sibling",
  "explicit sibling",
  "explicit sibling during status",
  "failed sibling",
  "ambiguous owner",
  "target switch",
  "already saved",
  "reconnect",
  "read error",
  "write error",
])("checks a returned native form once with %s", async (outcome) => {
  const explicit = outcome === "explicit sibling" || outcome === "explicit sibling during status";
  const held = outcome === "explicit sibling during status";
  const sibling = explicit || ["passive sibling", "failed sibling"].includes(outcome);
  const manual =
    held ||
    ["reconnect", "other dashboard", "explicit sibling", "ambiguous owner"].includes(outcome);
  const origin = window.location.href;
  const returned = Promise.withResolvers<object>();
  const subscribed = new Map<string, (updates: never) => void>();
  let visited = false;
  let returnedReads = 0;
  let writes = 0;
  const changes: Record<string, unknown>[] = [];
  const linked = vi.fn();
  const target = ref<string | undefined>("brew");
  const saved = ref(false);
  const connectionEvents = new Set<{ event: string; handler: () => void }>();
  const client = shallowRef<HomeAssistant>({
    language: "en",
    user: { id: "brewer", is_admin: true },
    connection: {
      connected: true,
      addEventListener(event, handler) {
        connectionEvents.add({ event, handler });
      },
      removeEventListener(event, handler) {
        for (const listener of connectionEvents) {
          if (listener.event === event && listener.handler === handler)
            connectionEvents.delete(listener);
        }
      },
      async subscribeMessage(listener, { type }) {
        subscribed.set(type, listener);
        return async () => {
          subscribed.delete(type);
        };
      },
    },
    callApi: async <T>() => ({}) as T,
    async callWS<T>(request: Record<string, unknown>) {
      changes.push(request);
      if (request.type === "brewery/recipes/list") return [] as T;
      if (request.type === "brewery/batches/list")
        return [
          {
            batch_id: "another",
            recipe_id: "stout",
            recipe_name: "Another batch",
            status: "planned",
            revision: 1,
          },
        ] as T;
      if (request.type === "brewery/batches/get" && request.batch_id === "another") {
        if (outcome === "failed sibling") throw { code: "unauthorized" };
        return {
          batch: {
            id: "another",
            brew: {
              recipe_id: "stout",
              journal: [
                { id: "first", type: "transfer", stage: "transfer", name: "Other portion" },
              ],
            },
          },
          revision: 1,
        } as T;
      }
      if (request.batch_id !== "brew" || request.entry_id === "second")
        return { status: "new" } as T;
      if (request.action === "open")
        return { status: "form", flow_id: "native", fermentation_batch_id: "uuid-first" } as T;
      if (request.action === "recover") {
        writes++;
        if (outcome === "write error" && writes === 1) throw Error("WS failed");
        return { status: "linked" } as T;
      }
      if (writes && !(outcome === "write error" && writes === 1)) return { status: "linked" } as T;
      if (visited && window.location.href === origin && returnedReads++ === 0)
        return (await returned.promise) as T;
      return { status: visited ? "entry_exists" : "new", fermentation_batch_id: "uuid-first" } as T;
    },
  });
  const root = document.createElement("div");
  document.body.append(root);
  const Card = {
    props: { session: String },
    setup({ session }: { session?: string }) {
      provideRecipeScreenUi(
        () => client.value,
        undefined,
        undefined,
        session,
        () => outcome !== "ambiguous owner",
      );
      if (outcome === "other dashboard") {
        watchActiveFermentationBatch(
          () => target.value,
          () => client.value.user?.id,
          () => true,
          session,
        );
      }
      return () => {
        if (!target.value) return null;
        reconcileFermentationReturn(
          client.value.user?.id,
          target.value,
          session,
          (id) => !saved.value || id !== "first",
        );
        return h(
          "div",
          ["first", "second"].map((id) =>
            h(FermentationAction, {
              batchId: target.value!,
              link: {
                id,
                name: id,
                ...(saved.value && id === "first" && { fermentation_entry_id: "saved" }),
              },
              data: { batches: [], states: undefined },
              onLinked: linked,
            }),
          ),
        );
      };
    },
  };
  const app = createApp({
    render: () =>
      target.value
        ? h(Card, {
            key: "card",
            session:
              target.value === "another" && ["other dashboard", "passive sibling"].includes(outcome)
                ? "B"
                : "A",
          })
        : null,
  });
  app.mount(root);
  dispose = () => {
    history.replaceState(null, "", origin);
    app.unmount();
    root.remove();
  };
  const first = () => root.querySelector<HTMLElement>(".fermentation-action ha-button");
  await vi.waitFor(() => expect(first()?.textContent?.trim()).toBe("Create fermentation"));
  first()!.click();
  await vi.waitFor(() => expect(window.location.pathname).toContain("/config/integrations/"));
  await vi.waitFor(() => expect(first()?.getAttribute("aria-disabled")).toBe("false"));
  const remount =
    held ||
    [
      "success",
      "ambiguous owner",
      "other batch",
      "other dashboard",
      "passive sibling",
      "explicit sibling",
      "failed sibling",
      "already saved",
    ].includes(outcome);
  if (remount) {
    target.value = undefined;
    await nextTick();
    expect(first()).toBeNull();
  }
  visited = true;
  history.replaceState(null, "", outcome === "other dashboard" ? "/dashboard-b/brews" : origin);
  if (sibling) {
    if (held) {
      target.value = "brew";
      await vi.waitFor(() => expect(returnedReads).toBe(1));
      expect(fermentationReturn.intent).toBeUndefined();
    }
    const navigation = createCardNavigation();
    const attached = ref(false);
    const inView = ref(false);
    if (outcome === "passive sibling") {
      navigation.openPlanning("stout", "another");
      navigation.setBatchTab("fermentation");
    }
    const siblingRoot = document.createElement("div");
    document.body.append(siblingRoot);
    const siblingApp = createApp({
      render: () =>
        h(BreweryCard, {
          client,
          navigation,
          attached,
          inView: () => inView.value,
          navigationIdentity: "B",
          back: () => navigation.back(),
        }),
    });
    siblingApp.mount(siblingRoot);
    try {
      inView.value = true;
      attached.value = true;
      if (outcome !== "passive sibling") {
        const item = () => siblingRoot.querySelector<HTMLElement>(".batches ha-list-item-button");
        await vi.waitFor(() => expect(item(), siblingRoot.textContent ?? "").not.toBeNull());
        item()!.click();
        await vi.waitFor(() =>
          expect(
            changes.some(
              ({ type, batch_id }) => type === "brewery/batches/get" && batch_id === "another",
            ),
          ).toBe(true),
        );
        if (explicit)
          await vi.waitFor(() => expect(navigation.state.get().screen.name).toBe("planning"));
        else {
          await vi.waitFor(() =>
            expect(siblingRoot.querySelector('[role="alert"]')).not.toBeNull(),
          );
          expect(navigation.state.get().screen.name).toBe("catalog");
        }
      } else {
        await vi.waitFor(() =>
          expect(siblingRoot.querySelector(".fermentation-row")).not.toBeNull(),
        );
      }
      expect(Boolean(fermentationReturn.intent)).toBe(!explicit);
    } finally {
      siblingApp.unmount();
      siblingRoot.remove();
    }
    target.value = "brew";
    await nextTick();
  }
  if (remount && !sibling) {
    target.value = ["other batch", "other dashboard", "passive sibling"].includes(outcome)
      ? "another"
      : "brew";
    saved.value = outcome === "already saved";
    await nextTick();
  }
  if (["other batch", "other dashboard", "already saved"].includes(outcome)) {
    expect(returnedReads).toBe(0);
    target.value = undefined;
    await nextTick();
    history.replaceState(null, "", origin);
    saved.value = false;
    target.value = "brew";
    await nextTick();
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.dispatchEvent(new Event("location-changed"));
  window.dispatchEvent(new Event("focus"));
  expect(returnedReads).toBe(1);

  if (outcome === "other actor") {
    client.value = { ...client.value, user: { id: "other", is_admin: true } };
    await nextTick();
  }
  if (outcome === "target switch") {
    target.value = "another";
    await nextTick();
    target.value = "brew";
    await nextTick();
  }
  if (outcome === "reconnect") {
    for (const event of ["disconnected", "ready"]) {
      for (const listener of connectionEvents) if (listener.event === event) listener.handler();
    }
  }
  if (outcome === "read error") returned.reject(Error("Read failed"));
  else
    returned.resolve({
      status:
        outcome === "cancel" ? "unconfirmed" : outcome === "linked" ? "linked" : "entry_exists",
      fermentation_batch_id: outcome === "other identity" ? "unrelated" : "uuid-first",
    });

  if (outcome === "read error") {
    await vi.waitFor(() => expect(first()?.textContent?.trim()).toBe("Retry"));
    first()!.click();
    await vi.waitFor(() => expect(first()?.textContent?.trim()).toBe("Recover link"));
  }
  if (outcome === "write error") {
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Could not open, cancel or recover fermentation"),
    );
    expect(writes).toBe(1);
    expect(first()?.textContent?.trim()).toBe("Recover link");
    first()!.click();
  }
  if (["linked", "success", "passive sibling", "failed sibling", "write error"].includes(outcome))
    await vi.waitFor(() => expect(linked).toHaveBeenCalledTimes(1));
  else await vi.waitFor(() => expect(first()?.getAttribute("aria-disabled")).toBe("false"));

  window.dispatchEvent(new Event("location-changed"));
  window.dispatchEvent(new Event("focus"));
  if (manual) {
    expect(writes).toBe(0);
    await vi.waitFor(() => expect(first()?.textContent?.trim()).toBe("Recover link"));
    first()!.click();
    await vi.waitFor(() => expect(linked).toHaveBeenCalledTimes(1));
    expect(changes.find(({ action }) => action === "recover")).not.toHaveProperty(
      "expected_identity",
    );
  }
  expect(writes).toBe(
    manual
      ? 1
      : ["success", "passive sibling", "failed sibling"].includes(outcome)
        ? 1
        : outcome === "write error"
          ? 2
          : 0,
  );
  if (writes && !manual)
    expect(changes.filter(({ action }) => action === "recover")[0]).toMatchObject({
      entry_id: "first",
      expected_identity: "uuid-first",
    });
  expect(root.querySelector(".fermentation-action:last-child")?.textContent).toContain(
    "Create fermentation",
  );
});
