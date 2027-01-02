// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, nextTick } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { sessionKey } from "../../app/navigation/navigation-session";
import type { ActiveBrewEvent } from "../../websocket/models.jsonschema";
import { installBreweryCardFixture, type CardElement } from "../fixtures/brewery-card";
import { mockHistory } from "../fixtures/brewery-card-helpers";
import { brewSnapshot } from "../fixtures/brew-snapshots";
import { currentBatch, currentButton, currentFixture } from "../fixtures/current-brew";

installBreweryCardFixture();

function currentRows(card: CardElement) {
  return card.shadowRoot!.querySelectorAll<HTMLElement>(".current-brews ha-list-item-button");
}

it("shows the title and notes when the brew is the only navigation entry", async () => {
  const title = "QA-R5-A · Кармелита";
  const note = "Check the kettle.";
  const state = brewSnapshot({
    recipe_notes: {
      scale: "original",
      groups: [{ key: "general", notes: [{ kind: "notes", text: note }] }],
    },
  });
  const entries = [
    {
      key: 0,
      screen: { name: "brew" as const, batchId: state.batch_id, recipeName: title },
    },
  ];
  const navigation = createCardNavigation({ entries, cursor: 0, nextKey: 1 });
  const callWS = vi.fn(async () => state);
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: { language: "en", callWS },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  const heading = await waitForUi(() => {
    const header = root.querySelector(".adaptive-header > .heading")!;
    expect(header?.querySelector("h2")?.textContent).toBe(title);
    expect(header?.querySelectorAll("ha-icon-button")).toHaveLength(1);
    return header;
  });
  expect(root.querySelector(".navigation")).toBeNull();
  const trigger = heading.querySelector<HTMLElement>("ha-icon-button")!;
  expect(heading.firstElementChild?.localName).toBe("h2");
  expect(heading.lastElementChild).toBe(trigger);
  expect(trigger.getAttribute("label")).toBe("Recipe notes");
  const reference = document.getElementById(trigger.getAttribute("aria-controls")!)!;
  expect(reference.hidden).toBe(true);
  trigger.focus();
  trigger.click();
  await nextTick();
  expect(reference.hidden).toBe(false);
  expect(reference.textContent).toContain(note);
  trigger.click();
  await nextTick();
  expect(reference.hidden).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(navigation.state.get()).toMatchObject({ entries, canBack: false });
  expect(callWS.mock.calls).toEqual([[{ type: "brewery/brews/get", batch_id: state.batch_id }]]);
});

it("opens a newly started sole brew from the live empty state", async () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({ type: "brewery-current-brew-card" }),
  );
  const a = currentBatch("batch-1");
  const b = currentBatch("batch-2");
  const fixture = currentFixture(
    [brewSnapshot(), brewSnapshot({ batch_id: b.batch_id, stage: "pre_boil" })],
    [],
  );
  const card = fixture.mount();
  const root = card.shadowRoot!;
  const heading = () => root.querySelector(".navigation h2")?.textContent;
  const stage = () => root.querySelector(".stage h3")?.textContent;
  const get = (batch_id: string) => [{ type: "brewery/brews/get", batch_id }];
  await waitForUi(() => expect(root.textContent).toContain("No active brews"));
  fixture.publish([a]);
  await waitForUi(() => expect(stage()).toBe("Lautering and sparging"));
  await waitForUi(() => expect(fixture.lists.size).toBe(0));

  fixture.publish([a, b]);
  await nextTick();
  expect(heading()).toBe(a.recipe_name);
  expect(stage()).toBe("Lautering and sparging");
  expect(fixture.callWS.mock.calls).toEqual([get(a.batch_id)]);
  currentButton(card, "Brews")!.click();
  const rows = await waitForUi(() => {
    const rows = [...currentRows(card)];
    expect(rows.map((row) => row.querySelector('[slot="headline"]')?.textContent)).toEqual([
      a.recipe_name,
      b.recipe_name,
    ]);
    return rows;
  });
  rows[1]!.click();
  await waitForUi(() => expect(stage()).toBe("Pre-boil"));
  expect(heading()).toBe(b.recipe_name);
  expect(fixture.callWS.mock.calls).toEqual([get(a.batch_id), get(b.batch_id)]);

  fixture.publish([b]);
  currentButton(card, "Brews")!.click();
  await waitForUi(() => expect(currentRows(card)).toHaveLength(1));
  await nextTick();
  expect(currentRows(card)[0]!.querySelector('[slot="headline"]')?.textContent).toBe(b.recipe_name);
  expect(stage()).toBeUndefined();
  expect(fixture.callWS.mock.calls).toEqual([get(a.batch_id), get(b.batch_id)]);
  fixture.publish([]);
  await waitForUi(() => expect(root.textContent).toContain("No active brews"));
  expect(currentButton(card, "Refresh")).toBeUndefined();
  expect(fixture.lists.size).toBe(1);
});

it("retains the completed report and returns to an empty selection", async () => {
  const snapshot = brewSnapshot({
    stage: "transfer",
    commands: [{ kind: "transition", name: "finish_brew", to: "completed", skipped_actions: [] }],
  });
  const fixture = currentFixture(
    [snapshot, brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("batch-1")],
  );
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await waitForUi(() => expect(currentButton(card, "Finish brew day")).toBeTruthy());
  currentButton(card, "Finish brew day")!.click();
  await waitForUi(() =>
    expect(root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(root.querySelector(".report header h3")?.textContent).toBe("batch-1");
  expect(fixture.lists.size).toBe(0);
  fixture.publish([currentBatch("batch-2")]);
  await nextTick();
  expect(root.querySelector(".report")).toBeTruthy();
  fixture.publish([]);
  const back = currentButton(card, "Brews")!;
  expect(back).toHaveProperty("accessibleLabel", "Return to the list of active brews");
  back.click();
  await waitForUi(() => expect(root.textContent).toContain("No active brews"));
  fixture.publish([currentBatch("batch-2")]);
  await waitForUi(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  currentButton(card, "Brews")!.click();
  await waitForUi(() => expect(currentRows(card)).toHaveLength(1));
});

it("keeps current-brew focus through Retry, membership changes and disconnect", async () => {
  const first = currentBatch("batch-1");
  const second = currentBatch("batch-2");
  const fixture = currentFixture([], [first, second]);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await waitForUi(() => expect(currentRows(card)).toHaveLength(2));
  fixture.lists.values().next().value!({ brews: null });
  await waitForUi(() => expect(currentButton(card, "Retry")).toBeTruthy());
  currentButton(card, "Retry")!.focus();
  currentButton(card, "Retry")!.click();
  await waitForUi(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(fixture.lists.size).toBe(1);

  const [removed, remaining] = currentRows(card);
  removed.tabIndex = remaining.tabIndex = 0;
  remaining.focus();
  fixture.publish([second, first]);
  await nextTick();
  expect(root.activeElement).toBe(remaining);
  removed.focus();
  fixture.publish([second]);
  await waitForUi(() => expect(root.activeElement).toBe(remaining));
  fixture.publish([]);
  await waitForUi(() => expect(root.activeElement).toBe(root.querySelector(".empty-heading")));

  fixture.lists.values().next().value!({ brews: null });
  await waitForUi(() => expect(currentButton(card, "Retry")).toBeTruthy());
  currentButton(card, "Retry")!.focus();
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await waitForUi(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(fixture.lists.size).toBe(0);
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await waitForUi(() => expect(root.querySelector(".empty-heading")).toBeTruthy());
  expect(fixture.lists.size).toBe(1);
});

it.each(["empty", "several", "refused", "outside", "leave"] as const)(
  "settles deferred focus after the first active-list read reconnects: %s",
  async (outcome) => {
    const fixture = currentFixture([], []);
    let readyEvent: ((event: ActiveBrewEvent) => void) | undefined;
    fixture.subscribeMessage
      .mockImplementationOnce(async (callback) => {
        callback({ brews: null });
        return async () => {};
      })
      .mockImplementationOnce(async (callback) => {
        readyEvent = callback;
        return async () => {};
      });
    const card = fixture.mount();
    const root = card.shadowRoot!;
    await waitForUi(() => expect(currentButton(card, "Retry")).toBeTruthy());
    currentButton(card, "Retry")!.focus();
    fixture.socket.connected = false;
    fixture.socket.dispatchEvent(new Event("disconnected"));
    await waitForUi(() => expect(root.activeElement?.localName).toBe("h2"));
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    fixture.socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => {
      expect(readyEvent).toBeDefined();
      expect(root.querySelector("h2")).toBeNull();
      expect(root.querySelector(".initial ha-spinner")).toBeTruthy();
    });
    expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
    expect(root.activeElement).toBeNull();
    const outside = document.createElement("button");
    document.body.append(outside);
    if (outcome === "outside") {
      outside.focus();
      outside.blur();
    }
    if (outcome === "leave") card.remove();
    readyEvent!({
      brews:
        outcome === "refused"
          ? null
          : outcome === "several"
            ? [currentBatch("a"), currentBatch("b")]
            : [],
    });
    if (outcome === "leave") {
      await nextTick();
      expect(root.activeElement).toBeNull();
      return;
    }
    await waitForUi(() => expect(root.querySelector(".initial")).toBeNull());
    const target = outcome === "empty" ? ".empty-heading" : "h2";
    if (outcome === "outside") expect(root.activeElement).toBeNull();
    else await waitForUi(() => expect(root.activeElement?.matches(target)).toBe(true));
  },
);

it("auto-opens the next sole brew after a previously selected batch disappears", async () => {
  const fixture = currentFixture(
    [brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("missing"), currentBatch("batch-2")],
  );
  const card = fixture.mount();
  await waitForUi(() => expect(currentRows(card)).toHaveLength(2));
  currentRows(card)[0]!.click();
  fixture.publish([]);
  await waitForUi(() =>
    expect(card.shadowRoot!.querySelector(".empty-heading")?.textContent).toContain(
      "No active brews",
    ),
  );
  fixture.publish([currentBatch("batch-2")]);
  await waitForUi(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  expect(fixture.lists.size).toBe(0);
});

it("keeps the selected report and isolates other active brews", async () => {
  const fixture = currentFixture(
    [brewSnapshot(), brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("batch-1"), currentBatch("batch-2")],
  );
  const first = fixture.mount();
  const second = fixture.mount();
  await waitForUi(() => {
    expect(currentRows(first)).toHaveLength(2);
    expect(currentRows(second)).toHaveLength(2);
  });
  currentRows(first)[0]!.click();
  currentRows(second)[1]!.click();
  await waitForUi(() => {
    expect(fixture.states.get("batch-1")?.size).toBe(1);
    expect(fixture.states.get("batch-2")?.size).toBe(1);
    expect(fixture.lists.size).toBe(0);
  });
  const completed = brewSnapshot({ stage: "completed", revision: 2 });
  fixture.push(completed);
  fixture.publish([currentBatch("batch-2")]);
  await waitForUi(() =>
    expect(first.shadowRoot!.querySelector(".report header h3")?.textContent).toBe("batch-1"),
  );
  expect(second.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  const late = fixture.states.get("batch-1")!.values().next().value!;
  currentButton(first, "Brews")!.click();
  await waitForUi(() => expect(currentRows(first)).toHaveLength(1));
  fixture.publish([currentBatch("batch-2"), currentBatch("batch-3")]);
  await waitForUi(() => expect(currentRows(first)).toHaveLength(2));
  fixture.publish([currentBatch("batch-2")]);
  await waitForUi(() => expect(currentRows(first)).toHaveLength(1));
  currentRows(first)[0]!.click();
  await waitForUi(() => expect(fixture.states.get("batch-2")?.size).toBe(2));
  late(completed);
  await nextTick();
  expect(first.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  expect(first.shadowRoot!.querySelector(".report")).toBeNull();
  first.remove();
  second.remove();
  await waitForUi(() => {
    expect(fixture.states.get("batch-1")?.size).toBe(0);
    expect(fixture.states.get("batch-2")?.size).toBe(0);
    expect(fixture.lists.size).toBe(0);
  });
});

it("shows read errors and ignores stale subscription events after reconnect", async () => {
  const fixture = currentFixture([], []);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await waitForUi(() => expect(root.textContent).toContain("No active brews"));
  const stale = fixture.lists.values().next().value!;
  stale({ brews: null });
  await waitForUi(() => expect(root.querySelector('[role="alert"]')).toBeTruthy());
  expect(root.textContent).not.toContain("No active brews");
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await waitForUi(() => expect(root.textContent).toContain("No active brews"));
  stale({ brews: [currentBatch("stale")] });
  await nextTick();
  expect(root.textContent).toContain("No active brews");
  expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
  card.remove();
  fixture.socket.dispatchEvent(new Event("ready"));
  expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
  await waitForUi(() => expect(fixture.lists.size).toBe(0));
});

it("allows system Back from automatic entry without reopening the sole active brew", async ({
  onTestFinished,
}) => {
  const original = history.state;
  onTestFinished(() => history.replaceState(original, ""));
  const fixture = currentFixture([brewSnapshot()], [currentBatch("batch-1")]);
  const card = fixture.mount(true);
  const root = card.shadowRoot!;
  const heading = () =>
    (root.querySelector(".stage h3") ?? root.querySelector(".heading h2"))?.textContent;
  await waitForUi(() => expect(heading()).toBe("Lautering and sparging"));
  const position = history.state;
  history.back();
  await waitForUi(() => expect(currentRows(card)).toHaveLength(1));
  expect(heading()).toBe("Current brew");
  history.forward();
  await waitForUi(() => expect(heading()).toBe("Lautering and sparging"));
  expect(history.state).toEqual(position);
  card.remove();
  document.body.append(card);
  await waitForUi(() => expect(heading()).toBe("Lautering and sparging"));
  history.back();
  await waitForUi(() => expect(currentRows(card)).toHaveLength(1));
});

it.each(["brew", "report"] as const)(
  "returns from a restored current %s to the saved active-brew selection",
  async (screen) => {
    const { pop, previous } = mockHistory(onTestFinished);
    const back = vi.spyOn(history, "back").mockImplementation(() => pop(previous.at(-1)));
    onTestFinished(() => back.mockRestore());
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 1200 });
    const scrollingElement = vi
      .spyOn(document, "scrollingElement", "get")
      .mockReturnValue(scroller);
    const scrollTo = vi.spyOn(scroller, "scrollTo").mockImplementation((options) => {
      scroller.scrollTop = (options as ScrollToOptions).top ?? 0;
    });
    onTestFinished(() => {
      scrollingElement.mockRestore();
      scrollTo.mockRestore();
    });

    const user = `current-selection-${screen}`;
    const fixture = currentFixture(
      [
        brewSnapshot({
          stage: "transfer",
          commands: [
            { kind: "transition", name: "finish_brew", to: "completed", skipped_actions: [] },
          ],
        }),
        brewSnapshot({ batch_id: "batch-2" }),
      ],
      [currentBatch("batch-2"), currentBatch("batch-1")],
    );
    const first = fixture.mount(true, { user, language: "en" });
    await waitForUi(() => expect(currentRows(first)).toHaveLength(2));
    const key = sessionKey(user, location.pathname, "brewery-current-brew-card");
    onTestFinished(() => sessionStorage.removeItem(key));
    const saved = () => JSON.parse(sessionStorage.getItem(key)!);
    scroller.scrollTop = 320;
    window.dispatchEvent(new Event("scroll"));
    await waitForUi(() => expect(saved()?.entries[0]?.context?.scroll).toBe(320));
    currentRows(first)[1]!.click();
    await waitForUi(() => expect(currentButton(first, "Finish brew day")).toBeTruthy());
    if (screen === "report") {
      currentButton(first, "Finish brew day")!.click();
      await waitForUi(() => expect(first.shadowRoot!.querySelector(".report")).toBeTruthy());
    }

    const selected = history.state;
    expect(saved().entries.map((entry: { screen: { name: string } }) => entry.screen.name)).toEqual(
      ["catalog", screen],
    );
    first.remove();
    const restored = fixture.mount(true, { user, language: "ru" });
    const root = restored.shadowRoot!;
    const section = screen === "report" ? ".report" : ".stage";
    await waitForUi(() => expect(root.querySelector(section)).toBeTruthy());
    expect(root.querySelector(section)).not.toBe(first.shadowRoot!.querySelector(section));
    expect(history.state).toEqual(selected);
    expect(currentRows(restored)).toHaveLength(0);
    const returnButton = await waitForUi(() => {
      const button = currentButton(restored, "Варки");
      expect(button).toHaveProperty("accessibleLabel", "Вернуться к списку активных варок");
      return button!;
    });

    const subscriptions = fixture.subscribeMessage.mock.calls.filter(
      ([, request]) => request.type === "brewery/brews/subscribe",
    ).length;
    returnButton.click();
    await waitForUi(() => {
      expect(
        [...currentRows(restored)].map(
          (row) => row.querySelector('[slot="headline"]')?.textContent,
        ),
      ).toEqual(screen === "report" ? ["batch-2"] : ["batch-2", "batch-1"]);
      expect(scroller.scrollTop).toBe(320);
    });
    expect(back).toHaveBeenCalledOnce();
    expect(history.state).toEqual(previous.at(-1));
    expect(saved().cursor).toBe(0);
    expect(saved().entries[0].context.scroll).toBe(320);
    expect(root.querySelector(section)).toBeNull();
    expect(
      fixture.subscribeMessage.mock.calls.filter(
        ([, request]) => request.type === "brewery/brews/subscribe",
      ),
    ).toHaveLength(subscriptions);
  },
);
