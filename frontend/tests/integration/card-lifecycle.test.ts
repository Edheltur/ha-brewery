// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import { fermentationReturn } from "../../features/fermentation/fermentation-return";
import { sessionKey } from "../../app/navigation/navigation-session";
import type { HomeAssistant } from "../../websocket/home-assistant";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type CardElement,
} from "../fixtures/brewery-card";
import {
  batchCreateForm,
  mockHistory,
  mountCatalog,
  recipeEntry,
  stout,
  waterEditor,
} from "../fixtures/brewery-card-helpers";

installBreweryCardFixture();

it.each(["success", "missing", "manual retry"] as const)(
  "reads a saved batch once on an already-connected replacement after %s on the old connection",
  async (scenario) => {
    const planned_at = "2026-12-09T14:00:00Z";
    const planned = {
      batch_id: "batch-1",
      recipe_id: "stout",
      recipe_name: "Dry stout",
      planned_at,
      status: "planned",
      revision: 1,
    };
    const batch = {
      batch: { id: planned.batch_id, brew: { planned_at } },
      recipe_name: "Fresh plan",
      revision: 2,
      edit_form: batchCreateForm({ schema: [], data: {} }).form,
    };
    const old = Promise.withResolvers<unknown>();
    const fresh = Promise.withResolvers<unknown>();
    const getA = vi.fn(() => old.promise);
    if (scenario === "manual retry") getA.mockRejectedValueOnce({ code: "planning_unavailable" });
    const getB = vi.fn(() => fresh.promise);
    const client = (read: typeof getA) => ({
      language: "en",
      user: { is_admin: true },
      connection: Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      }),
      callWS: (({ type }: { type: string }) => {
        if (type === "brewery/batches/get") return read();
        if (type === "brewery/batches/preview_grain")
          return Promise.resolve({
            options: [],
            grain: { has_grain: false, requires_milling: false },
          });
        return Promise.resolve(type === "brewery/batches/list" ? [planned] : []);
      }) as HomeAssistant["callWS"],
    });
    const card = createBreweryCard();
    card.hass = client(getA);
    document.body.append(card);
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
    await waitForUi(() => expect(row()).toBeTruthy());
    row()!.click();
    await waitForUi(() => expect(getA).toHaveBeenCalledOnce());
    if (scenario === "manual retry") {
      const retry = () =>
        [...root.querySelectorAll<HTMLButtonElement>("button, ha-button")].find(
          (button) => button.textContent?.trim() === "Retry",
        );
      await waitForUi(() => expect(retry()).toBeTruthy());
      retry()!.click();
      await waitForUi(() => expect(getA).toHaveBeenCalledTimes(2));
    }
    card.hass = client(getB);
    await nextTick();
    if (scenario === "success") old.resolve({ ...batch, recipe_name: "Stale plan" });
    else old.reject({ code: "batch_not_found" });
    await waitForUi(() => expect(getB).toHaveBeenCalledOnce());
    expect(root.textContent).not.toContain("Stale plan");
    expect(row()).toBeTruthy();
    if (scenario !== "missing") {
      fresh.resolve(batch);
      await waitForUi(() => {
        expect(root.querySelector("h2")?.textContent).toBe("Fresh plan");
        expect(root.querySelector(".batch-calendar time")?.getAttribute("datetime")).toBe(
          planned_at,
        );
      });
    } else {
      fresh.reject({ code: "batch_not_found" });
      await waitForUi(() => expect(row()).toBeTruthy());
    }
    expect(getB).toHaveBeenCalledOnce();
  },
);

it("opts into history only for true and releases it on disable", async ({ onTestFinished }) => {
  const original = history.state;
  const push = vi.spyOn(history, "pushState").mockImplementation(() => {});
  const replace = vi.spyOn(history, "replaceState");
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  onTestFinished(() => {
    vi.restoreAllMocks();
    history.replaceState(original, "");
  });

  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? []
      : type === "brewery/recipes/list"
        ? [recipeEntry(stout)]
        : stout,
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  const open = async () => {
    await waitForUi(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
    await waitForUi(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
  };

  await open();
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(add.mock.calls.some(([event]) => event === "popstate")).toBe(false);
  root.querySelector("ha-button")!.click();
  card.setConfig({ navigation_history: true });
  card.setConfig({ navigation_history: true });
  await open();
  expect(push).toHaveBeenCalledOnce();
  expect(add.mock.calls.filter(([event]) => event === "popstate")).toHaveLength(1);
  card.setConfig({ navigation_history: false });
  expect(remove.mock.calls.filter(([event]) => event === "popstate")).toHaveLength(1);
  root.querySelector("ha-button")!.click();
  await open();
  expect(push).toHaveBeenCalledOnce();
});

it("hands browser History to the new host with one Back and one active listener", async ({
  onTestFinished,
}) => {
  const { previous, pop } = mockHistory(onTestFinished);
  const added = vi.spyOn(window, "addEventListener");
  const removed = vi.spyOn(window, "removeEventListener");
  const back = vi.spyOn(history, "back").mockImplementation(() => pop(previous[0]));
  onTestFinished(() => {
    back.mockRestore();
    added.mockRestore();
    removed.mockRestore();
  });
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/list"
      ? [recipeEntry(stout)]
      : type === "brewery/recipes/get"
        ? stout
        : [],
  ) as HomeAssistant["callWS"];
  function mount() {
    const card = createBreweryCard();
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: true });
    card.hass = { language: "en", callWS, user: { id: "history-handoff", is_admin: false } };
    document.body.append(card);
    return card;
  }
  const first = mount();
  const row = () => first.shadowRoot!.querySelector<HTMLElement>(".recipe-row");
  await waitForUi(() => expect(row()).toBeTruthy());
  row()!.click();
  await waitForUi(() =>
    expect(first.shadowRoot!.querySelector("h2")?.textContent).toBe("Dry stout"),
  );
  const oldMount = first.shadowRoot!.firstElementChild;
  const entry = history.state;
  const second = mount();
  first.remove();
  const root = second.shadowRoot!;
  await waitForUi(() => expect(root.firstElementChild).toBe(oldMount));
  expect(first.shadowRoot!.childElementCount).toBe(0);
  expect(history.state).toEqual(entry);
  const popListeners = (mock: typeof added) =>
    mock.mock.calls.filter(([name]) => name === "popstate").map(([, listener]) => listener);
  expect(popListeners(added)).toHaveLength(2);
  expect(popListeners(removed)).toEqual([popListeners(added)[0]]);
  waterEditor(root).action("Catalog").click();
  await waitForUi(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
  expect(back).toHaveBeenCalledOnce();
  expect(previous).toHaveLength(1);
  second.remove();
  expect(popListeners(removed)).toEqual(popListeners(added));
});

it.each(["key", "collision", "preview", "unkeyed masonry", "type", "rights"] as const)(
  "isolates the live mount and saved navigation across %s",
  async (change) => {
    const callWS = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/recipes/list"
        ? [recipeEntry(stout)]
        : type === "brewery/recipes/get"
          ? stout
          : [],
    ) as HomeAssistant["callWS"];
    function create(second: boolean) {
      const card = createBreweryCard(
        second && change === "type" ? "brewery-current-brew-card" : "brewery-card",
      );
      card.layout = change === "unkeyed masonry" ? "masonry" : "panel";
      card.preview = second && change === "preview";
      const key =
        change === "unkeyed masonry" ? undefined : second && change === "key" ? "other" : "test";
      card.setConfig({ navigation_history: false, navigation_session_key: key });
      card.hass = {
        language: "en",
        callWS,
        user: { id: `isolated-${change}`, is_admin: !second || change !== "rights" },
      };
      document.body.append(card);
      return card;
    }
    const first = create(false);
    const root = first.shadowRoot!;
    const row = await waitForUi(() => {
      const row = root.querySelector<HTMLElement>(".recipe-row");
      expect(row).toBeTruthy();
      return row!;
    });
    row.click();
    await waitForUi(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
    const mount = root.firstElementChild;
    const saved = sessionKey(`isolated-${change}`, location.pathname, "brewery-card", "test");
    const previous = sessionStorage.getItem(saved);

    if (change === "collision") {
      fermentationReturn.claim = {
        origin: location.href,
        navigationIdentity: saved,
        actor: "isolated-collision",
        batch: "batch",
        portion: "portion",
        identity: "uuid",
      };
      onTestFinished(() => {
        fermentationReturn.claim = undefined;
      });
    } else first.remove();
    const second = create(true);
    await waitForUi(() => expect(second.shadowRoot!.querySelector(".card")).toBeTruthy());
    expect(second.shadowRoot!.firstElementChild).not.toBe(mount);
    if (change === "collision") {
      expect(first.shadowRoot!.firstElementChild).toBe(mount);
      await waitForUi(() => expect(second.shadowRoot!.querySelector(".recipe-row")).toBeTruthy());
      expect(sessionStorage.getItem(saved)).toBe(previous);
      expect(fermentationReturn.claim).toBeUndefined();
    }
    if (!first.isConnected) first.hass = { language: "en", callWS };
  },
);

it.each(["timeout", "delayed timeout", "cancelled timeout"])(
  "uses the detach deadline safely with a %s",
  async (scenario) => {
    const call = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/recipes/list" ? [recipeEntry(stout)] : [],
    );
    const card = mountCatalog(call as HomeAssistant["callWS"]);
    // Only the catalog recipe rows are needed for the lifecycle assertion.
    const root = card.shadowRoot!;
    await waitForUi(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    const original = root.querySelector(".recipe-row");
    const now = Date.now();
    const timeout = vi.spyOn(window, "setTimeout");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => {
      clock.mockRestore();
      timeout.mockRestore();
    });
    card.remove();
    const expire = timeout.mock.calls.find(([, delay]) => delay === 300_000)?.[0] as () => void;
    expect(expire).toBeTypeOf("function");
    if (scenario !== "cancelled timeout") clock.mockReturnValue(now + 300_000);
    if (scenario === "timeout") {
      expire();
      expect(root.querySelector("section")).toBeNull();
    }
    document.body.append(card);
    await waitForUi(() => expect(root.querySelector(".recipe-row")).toBeTruthy());
    if (scenario === "cancelled timeout") {
      expect(root.querySelector(".recipe-row")).toBe(original);
      clock.mockReturnValue(now + 300_000);
      expire();
      expect(root.querySelector(".recipe-row")).toBe(original);
    } else {
      expect(root.querySelector(".recipe-row")).not.toBe(original);
    }
  },
);

it.each(["user", "rights", "view", "config", "another owner"])(
  "discards the retained application after a change of %s",
  async (change) => {
    const locationBefore = location.href;
    const historyBefore = history.state;
    const client = {
      language: "en",
      user: { id: `retained-${change}`, is_admin: true },
      callWS: vi.fn(async ({ type }: { type: string }) => {
        if (type === "brewery/recipes/list") return [recipeEntry(stout)];
        if (type === "brewery/recipes/get") return stout;
        return [];
      }) as HomeAssistant["callWS"],
    };
    const create = () => {
      const element = createBreweryCard();
      element.layout = "panel";
      element.preview = false;
      element.setConfig({ navigation_history: false });
      element.hass = client;
      document.body.append(element);
      return element;
    };
    onTestFinished(() => history.replaceState(historyBefore, "", locationBefore));
    const card = create();
    const root = card.shadowRoot!;
    const row = () => root.querySelector<HTMLElement>(".recipe-row");
    await waitForUi(() => expect(row()).toBeTruthy());
    row()!.click();
    await waitForUi(() => expect(root.querySelector("h2")?.textContent).toBe("Dry stout"));
    const original = root.querySelector(".card");
    card.remove();

    let competing: CardElement | undefined;
    if (change === "user" || change === "rights") {
      card.hass = {
        ...client,
        user: { id: change === "user" ? "another-user" : client.user.id, is_admin: false },
      };
    } else if (change === "view") {
      history.replaceState(null, "", "/different-view");
    } else if (change === "config") {
      card.setConfig({ navigation_history: false, navigation_session_key: "different-card" });
    } else {
      competing = create();
      await waitForUi(() =>
        expect(competing!.shadowRoot!.querySelector("h2")?.textContent).toBe("Dry stout"),
      );
    }

    document.body.append(card);
    await waitForUi(() => expect(root.querySelector(".card")).not.toBe(original));
    if (change === "another owner") {
      expect(competing!.shadowRoot!.querySelector("h2")?.textContent).toBe("Dry stout");
      await waitForUi(() => expect(row()).toBeTruthy());
    }
  },
);
