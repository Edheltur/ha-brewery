// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import { sessionKey } from "../../app/navigation/navigation-session";
import { stylesheetUrl } from "../../app/stylesheet-url";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type {
  ActiveBrewEntry,
  ActiveBrewEvent,
  BrewState,
} from "../../websocket/models.jsonschema";
import BrewJournal from "../../features/brew/brew-journal.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { BrewReport } from "../../features/report/use-brew-report";
import {
  createBreweryCard,
  installBreweryCardFixture,
  HaButton,
  type HaCheckbox,
  type ExpansionPanel,
  setNativeTransitionButton,
  type CardElement,
} from "../fixtures/brewery-card";
import {
  expectDestination,
  mockHistory,
  mountCatalog,
  recipeEntry,
  selectMenuItem,
  stout,
} from "../fixtures/brewery-card-helpers";
import { manageDialog, manageDeleteDialog, dialogButton } from "../fixtures/brewery-card-dialogs";
import {
  brewStart,
  brewObserved,
  brewSnapshot,
  brewReport,
  completedBrewWithNote,
} from "../fixtures/brew-snapshots";
import { planningSchema } from "../fixtures/batch-planning";

const { fetchStylesheet } = installBreweryCardFixture();

it("waits for the first catalog before showing interactive controls", async ({
  onTestFinished,
}) => {
  const catalog = Promise.withResolvers<void>();
  const started = vi.fn();
  vi.doMock("../../../custom_components/brewery/data/locales/en.json", async (importOriginal) => {
    started();
    await catalog.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    catalog.resolve();
    vi.doUnmock("../../../custom_components/brewery/data/locales/en.json");
  });

  const card = mountCatalog(vi.fn(async () => []) as HomeAssistant["callWS"], true);
  await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
  expect(card.shadowRoot!.querySelector("ha-button")).toBeNull();

  catalog.resolve();
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("Import recipe"));
});

it("lists Brewery in the Lovelace card picker", () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({
      type: "brewery-card",
      name: "Brewery",
    }),
  );
});

it("resolves versioned CSS beside the entry module", () => {
  const entry = "https://ha.example/brewery/frontend/brewery-card.js?other=1&v=0.2.0-rc.1%2Bbuild";
  expect(stylesheetUrl(entry).href).toBe(
    "https://ha.example/brewery/frontend/brewery-card.css?v=0.2.0-rc.1%2Bbuild",
  );
});

it("loads CSS once and shares the sheet across separate shadow roots", async () => {
  const first = createBreweryCard();
  const second = createBreweryCard();
  document.body.append(first, second);

  const firstRoot = first.shadowRoot!;
  const secondRoot = second.shadowRoot!;
  await vi.waitFor(() => expect(secondRoot.adoptedStyleSheets).toHaveLength(1));
  const sheet = secondRoot.adoptedStyleSheets[0];

  expect(firstRoot.adoptedStyleSheets).toEqual([sheet]);
  expect(firstRoot.adoptedStyleSheets[0]).toBe(sheet);
  expect(sheet.cssRules[0].cssText).toContain("padding: 16px");
  expect(fetchStylesheet).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pathname: expect.stringMatching(/\/brewery-card\.css$/) }),
  );
  expect(document.adoptedStyleSheets).toHaveLength(0);

  first.remove();
  document.body.append(first);
  await nextTick();
  expect(firstRoot.adoptedStyleSheets).toHaveLength(1);
});

function brewFixture(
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
      request.type === "brewery/catalog/subscribe"
        ? Promise.resolve(async () => {})
        : subscribeMessage(callback),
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
    await vi.waitFor(() => expect(button(label), label).toBeDefined());
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else action.click();
    // Allow immediate scripted reads and the subsequent Vue update to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  async function openBatch() {
    await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
    await nextTick();
  }
  async function open() {
    await openBatch();
    await click(language === "ru" ? "Открыть варку" : "Open brew");
    await vi.waitFor(() => expect(root.querySelector(".stage")).toBeTruthy());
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
    await vi.waitFor(() => expect(subscribers).toHaveLength(count + 1));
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

it("keeps the active brew menu usable without a cancellation command", async () => {
  const snapshot = brewSnapshot({
    commands: [
      {
        kind: "action",
        name: "add_note",
        action_type: "note",
        parameters: {},
        timing: [],
        hints: [],
        form: {
          schema: [
            {
              name: "text",
              label_key: "brew.journal.fields.text",
              selector: { text: { multiline: true } },
            },
          ],
          data: {},
        },
      },
    ],
  });
  const reply = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const fixture = brewFixture(snapshot, (request) => {
    if (request.type === "brewery/brews/execute") return reply.promise;
    if (request.type === "brewery/brews/report") return brewReport(1);
    throw new Error(String(request.type));
  });
  await fixture.open();
  const values = () =>
    [...fixture.root.querySelectorAll("ha-dropdown-item")].map((item) =>
      item.getAttribute("value"),
    );
  expect(values()).toEqual(["note", "report", "journal"]);
  await fixture.click("Add note");
  const input = fixture.root.querySelector("form ha-selector")!;
  input.dispatchEvent(new CustomEvent("value-changed", { detail: { value: "Sample stirred" } }));
  const form = fixture.root.querySelector("form")!;
  for (let tap = 0; tap < 2; tap++) form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/execute")).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: snapshot.batch_id,
        expected_revision: 1,
        action: "add_note",
        values: { text: "Sample stirred" },
      },
    ],
  ]);
  reply.resolve({ outcome: "applied", state: { ...snapshot, revision: 2 } });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
  await fixture.click("Brew");
  await vi.waitFor(() => expect(values()).toEqual(["note", "report", "journal"]));
  fixture.push({ ...snapshot, stage: "pre_boil", revision: 3, sparge: null });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Pre-boil"),
  );
  expect(values()).toEqual(["note", "report", "journal"]);
  fixture.card.hass = {
    ...fixture.card.hass,
    callWS: fixture.callWS as HomeAssistant["callWS"],
    connection: fixture.socket as HomeAssistant["connection"],
    language: "en",
    user: { is_admin: false },
  };
  await vi.waitFor(() => expect(values()).toEqual(["note", "report", "journal"]));
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await vi.waitFor(() => expect(values()).toEqual(["note", "journal"]));
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
});

it.each([
  [
    "en",
    "At the end of the boil",
    "10 min before the end of the boil",
    "Duration 20 min",
    "Cooling",
    "Some recipe additions have no supported phase",
  ],
  [
    "ru",
    "В конце кипячения",
    "За 10 мин до конца кипячения",
    "Длительность 20 мин",
    "Охлаждение",
    "Для части рецептурных внесений этап не определён",
  ],
])(
  "shows the authored boil reference and keeps an unexplained preparation warning (%s)",
  async (language, steepTime, boilTime, duration, cooling, incomplete) => {
    const snapshot = preparationSnapshot();
    snapshot.stage_program!.incomplete_additions = true;
    snapshot.manual_additions = (
      [
        ["Mash cocoa", "mash", { use: "add_to_mash", time: { value: 0, unit: "min" } }],
        ["Boil cocoa", "boil", { use: "add_to_boil", time: { value: 10, unit: "min" } }],
        [
          "Steep cocoa",
          "cooling",
          {
            use: "add_to_boil",
            time: { value: 0, unit: "min" },
            duration: { value: 20, unit: "min" },
          },
        ],
      ] as const
    ).map(([name, phase, timing], index) => ({
      position: { array: "miscellaneous_additions", index, name, amount: { value: 30, unit: "g" } },
      phase,
      timing,
      preparation: false,
      missing_operation: true,
    }));
    const fixture = brewFixture(snapshot, () => undefined, language);
    await fixture.open();
    const content = () => fixture.root.textContent ?? "";
    await vi.waitFor(() => {
      for (const text of [
        "Mash cocoa",
        "Boil cocoa",
        "Steep cocoa",
        steepTime,
        boilTime,
        duration,
        cooling,
        incomplete,
      ])
        expect(content()).toContain(text);
    });

    fixture.push({
      ...snapshot,
      revision: snapshot.revision + 1,
      stage: "mashing",
      stage_program: undefined,
      commands: [],
    });
    await vi.waitFor(() => expect(content()).not.toContain("Steep cocoa"));
    expect(content()).toContain("Mash cocoa");
    fixture.push({
      ...snapshot,
      revision: snapshot.revision + 2,
      stage: "cooling",
      stage_program: undefined,
      commands: [],
    });
    await vi.waitFor(() => expect(content()).toContain(steepTime));
    expect(content()).toContain(duration);
    expect(content()).toContain(cooling);
    expect(content()).not.toContain("Mash cocoa");
    expect(content()).not.toContain("Boil cocoa");
    expect(
      fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
    ).toBe(false);
  },
);

it("shows the same saved brew to English and Russian readers", async () => {
  const snapshot = brewSnapshot({
    stage: "preparation",
    commands: [
      {
        kind: "action",
        name: "weigh_grain",
        action_type: "confirm_operation",
        parameters: {},
        form: { schema: [], data: {} },
        hints: [
          { key: "total_mass", args: { mass: { value: 1.5, unit: "kg" } } },
          {
            key: "ingredient_amount",
            args: { name: "Pale {A}", amount: { value: 1.5, unit: "kg" } },
          },
          { key: "legacy_hint_id", args: {} },
        ],
        timing: [],
      },
    ],
  });
  const english = brewFixture(snapshot, () => undefined);
  const russian = brewFixture(snapshot, () => undefined, "ru");
  await english.open();
  await russian.open();

  await vi.waitFor(() => {
    expect(english.root.textContent).toContain("Total grain mass: 1.5 kg");
    expect(russian.root.textContent).toContain("Общая масса зерна: 1,5 кг");
  });
  expect(english.root.textContent).toContain("Pale {A} · 1.5 kg");
  expect(russian.root.textContent).toContain("Pale {A} · 1,5 кг");
  for (const { root, callWS } of [english, russian]) {
    expect(root.textContent).toContain("legacy_hint_id");
    expect(callWS).toHaveBeenCalledWith(
      expect.objectContaining({ type: "brewery/batches/get", batch_id: snapshot.batch_id }),
    );
  }
});

it("keeps historical stage, operation and timing labels visible after locale fallback", async () => {
  const enPath = "../../../custom_components/brewery/data/locales/en.json";
  const ruPath = "../../../custom_components/brewery/data/locales/ru.json";
  async function omitTimings(
    importOriginal: () => Promise<{ default: { process: { timing: Record<string, string> } } }>,
    keys: string[],
  ) {
    const catalog = structuredClone(await importOriginal());
    for (const key of keys) delete catalog.default.process.timing[key];
    return catalog;
  }
  vi.doMock(enPath, (original) => omitTimings(original, ["after_stage_end"]));
  vi.doMock(ruPath, (original) => omitTimings(original, ["before_stage_end", "after_stage_end"]));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => {
    vi.doUnmock(enPath);
    vi.doUnmock(ruPath);
    warn.mockRestore();
  });
  const historical = brewFixture(
    brewSnapshot({
      stage: "historical_stage",
      commands: [
        {
          kind: "action",
          name: "historical_operation",
          action_type: "confirm_operation",
          parameters: {},
          form: { schema: [], data: {} },
          hints: [],
          timing: [-10, 5].map((value) => ({
            recipe_addition_index: null,
            due_at: null,
            timing: { relative_to: "stage_end", offset: { value, unit: "min" } },
          })),
        },
      ],
    }),
    () => undefined,
    "ru",
  );
  await historical.open();

  await vi.waitFor(() => {
    expect(historical.root.textContent).toContain("historical_stage");
    expect(historical.root.textContent).toContain("historical_operation");
    expect(historical.root.textContent).toContain("10 мин before stage end");
    expect(historical.root.textContent).toContain("after_stage_end · 5 мин");
  });
  const missing = warn.mock.calls.filter(([message]) => message === "Missing translation");
  expect(missing).toEqual([
    ["Missing translation", "process.stages.historical_stage.title"],
    ["Missing translation", "process.common_commands.historical_operation.title"],
    ["Missing translation", "process.timing.after_stage_end"],
  ]);
});

it("saves the mash reading without showing a draft pH status", async () => {
  const snapshot = brewSnapshot({
    stage: "mashing",
    sparge: null,
    mash_ph_target: { lower: 5.2, upper: 5.6 },
    commands: [
      {
        kind: "action",
        name: "measure_sample",
        action_type: "measurement",
        parameters: { metric: "sample" },
        timing: [],
        hints: [],
        form: {
          schema: [
            {
              name: "ph",
              label_key: "brew.measurements.ph.title",
              selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
            },
          ],
          data: {},
        },
      },
    ],
  });
  let attempts = 0;
  const fixture = brewFixture(snapshot, (request) => {
    if (request.type !== "brewery/brews/execute") return;
    if (++attempts === 1) throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    return { outcome: "applied", state: { ...snapshot, revision: 2 } };
  });
  const writes = () =>
    fixture.callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) => type === "brewery/brews/execute");
  await fixture.open();
  await fixture.click("Measure sample");
  await vi.waitFor(() => expect(fixture.input("ph")).toBeTruthy());
  const submit = () => fixture.root.querySelector<HTMLButtonElement>("form .confirm")!;
  expect(submit().disabled).toBe(true);
  fixture.enter("ph", "5.39");
  await nextTick();
  expect(submit().disabled).toBe(false);
  fixture.enter("ph", "");
  await nextTick();
  expect(submit().disabled).toBe(true);
  fixture.enter("ph", "5.4");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Within range"),
  );
  fixture.enter("ph", "5.9");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Out of range"),
  );
  expect(writes()).toEqual([]);
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  const write = {
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    action: "measure_sample",
    expected_revision: 1,
    values: { ph: 5.9 },
  };
  await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
  expect(writes()).toEqual([write]);
  expect(fixture.input("ph").value).toBe("5.9");
  expect(fixture.root.querySelector(".mash-ph .warning, .mash-ph .success")).toBeNull();
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeNull();
  expect(writes()).toEqual([write, write]);
});

type MeasurementAction = Extract<BrewState["commands"][number], { kind: "action" }>;

function measurementNumber(name: string, required: boolean) {
  return {
    name,
    required,
    label_key:
      name === "temperature" ? "brew.measurements.temperature.title" : "brew.journal.fields.volume",
    selector: { number: { mode: "box" as const, step: "any" as const } },
  };
}

function measurementAction(
  name: string,
  metric: string,
  schema: MeasurementAction["form"]["schema"],
  checkpoint?: string,
): MeasurementAction {
  return {
    kind: "action",
    name,
    action_type: "measurement",
    parameters: { metric, ...(checkpoint ? { checkpoint } : {}) },
    form: { schema, data: {} },
    hints: [],
    timing: [],
  };
}

it.each([false, true])(
  "handles a resolved measurement revision conflict with focus moved by the user (%s)",
  async (moveFocus) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      commands: [
        measurementAction("observe_wort", "wort_observation", [measurementNumber("value", false)]),
        measurementAction(
          "measure_end_volume",
          "volume",
          [measurementNumber("value", true)],
          "end",
        ),
      ],
    });
    const reply = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const fixture = brewFixture(snapshot, () => reply.promise);
    const writes = () =>
      fixture.callWS.mock.calls.flatMap(([request]) =>
        request.type === "brewery/brews/execute" ? [request] : [],
      );
    await fixture.open();
    await fixture.click("Measure wort");
    const selector = fixture.root.querySelector("ha-radio-group")!;
    selector.value = "measure_end_volume";
    selector.dispatchEvent(new Event("change"));
    await nextTick();
    fixture.enter("value", "22,5");
    fixture.input("value").focus();
    const form = fixture.root.querySelector("form")!;
    const confirm = form.querySelector<HTMLElement>(".confirm")!;
    const heading = fixture.root.querySelector('h4[tabindex="-1"]')!;
    const other = fixture.root.querySelector("h3")!;
    expect(fixture.root.activeElement).toBe(fixture.input("value"));
    form.requestSubmit();
    if (moveFocus) {
      other.focus();
      expect(fixture.root.activeElement).toBe(other);
    }
    reply.resolve({ outcome: "revision_conflict", state: { ...snapshot, revision: 2 } });
    await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
    await vi.waitFor(() => expect(fixture.root.activeElement).toBe(moveFocus ? other : heading));
    expect(selector.textContent).toContain("Record post-boil volume");
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22,5");
    expect(selector).toHaveProperty("disabled", true);
    expect(confirm).toHaveProperty("disabled", true);
    form.requestSubmit();
    await nextTick();
    expect(writes()).toEqual([
      {
        type: "brewery/brews/execute",
        batch_id: snapshot.batch_id,
        expected_revision: 1,
        action: "measure_end_volume",
        values: { value: 22.5 },
      },
    ]);
  },
);

it.each([1, 2])(
  "keeps measurement drafts through a refused offline write and revision %s",
  async (revision) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      commands: [
        measurementAction(
          "measure_end_volume",
          "volume",
          [measurementNumber("value", true), measurementNumber("temperature", true)],
          "end",
        ),
        {
          ...measurementAction("measure_end_sample", "sample", [], "end"),
          parameters: {
            metric: "sample",
            checkpoint: "end",
            unavailable_reason: "no_sample_instruments",
          },
        },
        measurementAction("observe_wort", "wort_observation", [
          measurementNumber("temperature", true),
          measurementNumber("value", false),
        ]),
        {
          ...measurementAction("measure_sample", "sample", []),
          parameters: { metric: "sample", unavailable_reason: "no_sample_instruments" },
        },
      ],
    });
    const reply = Promise.withResolvers<never>();
    let attempts = 0;
    const fixture = brewFixture(snapshot, () =>
      ++attempts === 1
        ? reply.promise
        : { outcome: "applied", state: { ...snapshot, revision: 2 } },
    );
    const writes = () =>
      fixture.callWS.mock.calls.flatMap(([request]) =>
        request.type === "brewery/brews/execute" ? [request] : [],
      );
    await fixture.open();
    expect(fixture.root.querySelectorAll(".commands ha-button")).toHaveLength(2);
    await fixture.click("Measure wort");
    const form = () => fixture.root.querySelector<HTMLFormElement>("form")!;
    const selector = fixture.root.querySelector("ha-radio-group")!;
    expect(selector.value).toBe("observe_wort");
    const select = async (value: string) => {
      selector.value = value;
      selector.dispatchEvent(new Event("change"));
      await nextTick();
    };
    fixture.enter("temperature", "99,");
    await select("measure_end_volume");
    expect(fixture.input("temperature").value).toBe("");
    form().requestSubmit();
    expect(writes()).toHaveLength(0);
    await select("observe_wort");
    expect(fixture.input("temperature").value).toBe("99,");
    await select("measure_end_volume");
    fixture.enter("value", "22");
    fixture.enter("temperature", "100");
    form().requestSubmit();
    form().requestSubmit();
    await nextTick();
    expect(selector).toHaveProperty("disabled", true);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      action: "measure_end_volume",
      expected_revision: 1,
      values: { value: 22, temperature: 100 },
    });
    fixture.disconnect();
    reply.reject({ code: "brew_action_unavailable", translation_domain: "brewery" });
    await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22");
    const confirm = form().querySelector<HTMLElement>(".confirm")!;
    confirm.tabIndex = 0;
    form().requestSubmit();
    await fixture.readyWithoutSnapshot();
    form().requestSubmit();
    expect(writes()).toHaveLength(1);
    fixture.push({ ...snapshot, revision });
    await vi.waitFor(() =>
      expect(fixture.root.activeElement).toBe(
        revision === 1 ? confirm : fixture.root.querySelector('h4[tabindex="-1"]'),
      ),
    );
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22");
    expect(writes()).toHaveLength(1);
    form().requestSubmit();
    if (revision === 1) {
      await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
      expect(writes()).toEqual([writes()[0], writes()[0]]);
    } else {
      await nextTick();
      expect(writes()).toHaveLength(1);
    }
  },
);

it.each([
  {
    group: "Measure sample",
    metric: "sample",
    intermediate: "measure_sample",
    end: "measure_end_sample",
    label: "Measure end-of-boil sample",
    next: "boil",
  },
  {
    group: "Measure wort",
    metric: "volume",
    intermediate: "observe_wort",
    end: "measure_end_volume",
    label: "Record post-boil volume",
    next: "cooling",
  },
])(
  "pins $end through delayed snapshots and reopens fresh commands at $next",
  async ({ group, metric, intermediate, end, label, next }) => {
    const reading = [measurementNumber("value", true)];
    const current = measurementAction(
      intermediate,
      metric === "volume" ? "wort_observation" : metric,
      reading,
    );
    const checkpoint = measurementAction(end, metric, reading, "end");
    const snapshot = brewSnapshot({ stage: "boil", commands: [current, checkpoint] });
    const fixture = brewFixture(snapshot, () => undefined);
    const writes = () =>
      fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
    await fixture.open();
    await fixture.click(group);
    const selector = fixture.root.querySelector("ha-radio-group")!;
    selector.value = end;
    selector.dispatchEvent(new Event("change"));
    await nextTick();
    fixture.enter("value", "22,5");
    fixture.disconnect();
    Object.assign(fixture.card, { hass: undefined });
    await nextTick();
    expect(fixture.input("value").value).toBe("22,5");
    fixture.card.hass = fixture.client;
    await nextTick();
    await fixture.readyWithoutSnapshot();
    expect(selector).toHaveProperty("disabled", true);
    expect(fixture.input("value").value).toBe("22,5");
    fixture.push(snapshot);
    await vi.waitFor(() => expect(selector).toHaveProperty("disabled", false));
    expect(selector.value).toBe(end);
    expect(fixture.input("value").value).toBe("22,5");
    expect(writes()).toHaveLength(0);

    fixture.disconnect();
    await fixture.readyWithoutSnapshot();
    const cooling = next === "cooling";
    const fresh = {
      ...current,
      form: { ...current.form, data: { value: 18 } },
    };
    fixture.push({
      ...snapshot,
      stage: next,
      revision: 2,
      commands: cooling ? [fresh] : [fresh, checkpoint],
    });
    await vi.waitFor(() => expect(selector).toHaveProperty("disabled", true));
    expect(selector.textContent).toContain(label);
    expect(selector.value).toBe(end);
    expect(fixture.input("value").value).toBe("22,5");
    fixture.root.querySelector("form")!.requestSubmit();
    expect(writes()).toHaveLength(0);

    const focus = vi.spyOn(HaButton.prototype, "focus");
    onTestFinished(() => focus.mockRestore());
    await fixture.click("Cancel");
    if (cooling) {
      await vi.waitFor(() =>
        expect(fixture.root.activeElement).toBe(fixture.root.querySelector("h3")),
      );
      expect(focus).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(focus.mock.instances).toContain(fixture.button(group)));
    }
    await fixture.click(group);
    expect(fixture.input("value").value).toBe("18");
    expect(fixture.root.querySelector("ha-radio-group")?.value).toBe(
      cooling ? undefined : intermediate,
    );
    expect(writes()).toHaveLength(0);
  },
);

it.each([false, true])(
  "restores focus after offline cancellation only if the user did not move it (%s)",
  async (moveFocus) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      commands: [
        measurementAction("observe_wort", "wort_observation", [measurementNumber("value", true)]),
      ],
    });
    const fixture = brewFixture(snapshot, () => undefined);
    await fixture.open();
    await fixture.click("Measure wort");
    fixture.disconnect();
    await nextTick();
    await fixture.click("Cancel");
    const row = fixture.button("Measure wort")!;
    row.tabIndex = 0;
    if (moveFocus) {
      const other = fixture.root.querySelector<HTMLElement>("h3")!;
      other.focus();
      expect(fixture.root.activeElement).toBe(other);
      other.blur();
    }
    await fixture.readyWithoutSnapshot();
    expect(fixture.root.activeElement).not.toBe(row);
    fixture.push(snapshot);
    await vi.waitFor(() => expect(row).toHaveProperty("disabled", false));
    if (moveFocus) expect(fixture.root.activeElement).not.toBe(row);
    else await vi.waitFor(() => expect(fixture.root.activeElement).toBe(row));
  },
);

it.each([
  ["en", false],
  ["en", true],
  ["ru", false],
  ["ru", true],
] as const)(
  "shows the current mash pH status in %s (dark: %s) without blocking the transition",
  async (language, darkMode) => {
    const [target, latest, empty, outside, within, age, separator] =
      language === "ru"
        ? [
            "Целевой pH",
            "Последний pH",
            "Нет данных",
            "Вне диапазона",
            "В диапазоне",
            "5 мин назад",
            ",",
          ]
        : ["Target pH", "Latest pH", "No data", "Out of range", "Within range", "5 min ago", "."];
    const snapshot = brewSnapshot({
      stage: "mashing",
      sparge: null,
      mash_ph_target: { lower: 5.2, upper: 5.6 },
      commands: [
        {
          kind: "transition",
          name: "finish_mashing",
          to: "lautering",
          skipped_actions: [],
          blocking_actions: [],
        },
      ],
      journal: [
        {
          stage: "mashing",
          entered_at: brewStart,
          duration_seconds: 7200,
          entries: [
            {
              entry: {
                type: "sample",
                id: "mash-ph",
                stage: "mashing",
                occurred_at: "2026-10-25T01:55:00Z",
                ph: { instrument: "ph818", value: { value: 5.7, unit: "pH" } },
              },
              form: { schema: [], data: {} },
              can_delete: true,
            },
          ],
        },
      ],
    });
    const fixture = brewFixture({ ...snapshot, journal: [] }, () => undefined, language);
    fixture.card.hass = { ...fixture.client, themes: { darkMode } };
    await fixture.open();
    const ph = fixture.root.querySelector(".mash-ph")!;
    expect(ph.textContent).toContain(target);
    expect(ph.textContent).toContain(latest);
    expect(ph.querySelector(".info")?.textContent).toContain(empty);

    fixture.push({ ...snapshot, revision: 2 });
    await vi.waitFor(() => {
      expect(ph.querySelector(".warning")?.textContent).toBe(outside);
      expect(ph.querySelector(".warning ha-icon")?.getAttribute("icon")).toBe("mdi:alert-outline");
      expect(ph.textContent).toContain(`5${separator}70`);
      expect(ph.textContent).toContain(age);
    });
    const journal = structuredClone(snapshot.journal);
    const reading = journal[0]!.entries[0]!.entry;
    if (reading.type !== "sample" || !reading.ph) throw new Error("Missing mash pH reading");
    journal[0]!.entries.push({
      ...journal[0]!.entries[0]!,
      entry: {
        ...reading,
        id: "mash-ph-recheck",
        ph: { ...reading.ph, value: { value: 5.4, unit: "pH" } },
      },
    });
    fixture.push({ ...snapshot, revision: 3, journal });
    await vi.waitFor(() => {
      expect(ph.querySelector(".warning")).toBeNull();
      expect(ph.querySelector(".success")?.textContent).toBe(within);
      expect(ph.querySelector(".success ha-icon")?.getAttribute("icon")).toBe(
        "mdi:check-circle-outline",
      );
      expect(ph.textContent).toContain(`5${separator}40`);
    });
    expect(fixture.root.querySelector(".transitions ha-button")).toMatchObject({ disabled: false });
    const { mash_ph_target: _, ...historic } = snapshot;
    fixture.push({ ...historic, revision: 4, journal });
    await vi.waitFor(() => expect(ph.querySelector(".message")).toBeNull());
    expect(ph.textContent).toContain(`5${separator}40`);
  },
);

it("keeps a sample correction draft after a field error and submits the corrected reading", async () => {
  const temperature = densityReadingField("hydrometer_temperature", "C", "units.temperature.C");
  const snapshot = brewSnapshot({
    stage: "boil",
    journal: [
      {
        stage: "boil",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [
          {
            entry: {
              id: "sample",
              type: "sample",
              stage: "boil",
              occurred_at: brewObserved,
              hydrometer: {
                instrument: "as3_0_25",
                value: { value: 12.123, unit: "brix" },
                temperature: { value: 20, unit: "C" },
              },
              ph: { instrument: "ph818", value: { value: 5.432, unit: "pH" } },
              refractometer: {
                instrument: "kegland_kl25072",
                value: { value: 13.987, unit: "brix" },
              },
            },
            can_delete: true,
            form: {
              schema: [
                {
                  name: "hydrometer_instrument",
                  label_key: "brew.sample.hydrometer",
                  selector: {
                    select: {
                      options: [
                        { value: "as3_0_25", label_key: "instruments.as3_0_25.title" },
                        {
                          value: "hydrometer_sg_20c",
                          label_key: "instruments.hydrometer_sg_20c.title",
                        },
                      ],
                    },
                  },
                },
                {
                  name: "hydrometer",
                  depends_on: "hydrometer_instrument",
                  alternatives: [
                    {
                      value: "as3_0_25",
                      field: densityReadingField("hydrometer", "brix", "units.sugar_mass_fraction"),
                    },
                    {
                      value: "hydrometer_sg_20c",
                      field: densityReadingField("hydrometer", "sg", "units.recipe_target.sg"),
                    },
                  ],
                },
                {
                  name: "hydrometer_temperature",
                  depends_on: "hydrometer_instrument",
                  alternatives: [
                    { value: "as3_0_25", field: temperature },
                    { value: "hydrometer_sg_20c", field: temperature },
                  ],
                },
                densityReadingField("refractometer", "brix", "units.recipe_target.brix"),
                densityReadingField("ph", "pH", "units.acidity.pH"),
              ],
              rows: [["hydrometer", "hydrometer_temperature"]],
              resets: [
                {
                  field: "hydrometer_instrument",
                  targets: ["hydrometer", "hydrometer_temperature"],
                },
              ],
              data: {
                hydrometer_instrument: "as3_0_25",
                hydrometer: 12.123,
                hydrometer_temperature: 20,
                refractometer: 13.987,
                ph: 5.432,
              },
            },
          },
        ],
      },
    ],
  });
  const fixture = brewFixture(snapshot, (request) => {
    if (request.type !== "brewery/brews/correct_entry") return undefined;
    if (!Object.hasOwn(request.values as object, "hydrometer_temperature"))
      throw {
        code: "invalid_brew_input",
        translation_domain: "brewery",
        translation_key: "invalid_brew_input",
        translation_placeholders: {
          path: "hydrometer_temperature",
          field_message_key: "brew.sample.temperature_required",
        },
      };
    return { outcome: "applied", state: { ...snapshot, revision: 2 } };
  });
  await fixture.open();
  await fixture.click("Open log");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".entry-content ha-icon-button")).toBeTruthy(),
  );
  const openEdit = async () => {
    fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
    await nextTick();
  };
  await openEdit();
  expect(fixture.input("hydrometer").value).toBe("12.123");
  await fixture.click("Cancel");
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  await openEdit();
  const selectHydrometer = async (value: string) => {
    const picker = Array.from(fixture.root.querySelectorAll("form ha-selector")).find(
      (element) => (element as HTMLElement & { name: string }).name === "hydrometer_instrument",
    );
    picker!.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    await nextTick();
  };
  const unit = (name: string) =>
    fixture.input(name).closest(".decimal")?.querySelector(".unit")?.textContent;
  expect(unit("hydrometer")).toBe("%");
  await selectHydrometer("hydrometer_sg_20c");
  expect(unit("hydrometer")).toBe("SG");
  expect(fixture.input("hydrometer").value).toBe("");
  expect(fixture.input("hydrometer_temperature").value).toBe("");
  await selectHydrometer("as3_0_25");
  expect(unit("hydrometer")).toBe("%");
  expect(unit("refractometer")).toBe("°Bx");
  expect(unit("ph")).toBe("pH");
  expect(fixture.input("refractometer").value).toBe("13.987");
  expect(fixture.input("ph").value).toBe("5.432");
  fixture.enter("hydrometer", "12.345");
  await fixture.click("Save entry");
  const hint = "Enter the hydrometer sample temperature";
  await vi.waitFor(() => expect(fixture.root.textContent).toContain(hint));
  expect(fixture.root.textContent).not.toContain("Could not complete the request");
  expect(fixture.input("hydrometer").value).toBe("12.345");

  fixture.enter("hydrometer_temperature", "20");
  await nextTick();
  expect(fixture.root.textContent).not.toContain(hint);
  await fixture.click("Save entry");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    entry_id: "sample",
    expected_revision: 1,
    values: {
      hydrometer_instrument: "as3_0_25",
      hydrometer: 12.345,
      hydrometer_temperature: 20,
      refractometer: 13.987,
      ph: 5.432,
    },
  });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
});

it("explains an unavailable gravity reading without opening a form", async () => {
  const fixture = brewFixture(
    brewSnapshot({
      stage: "boil",
      commands: [
        {
          kind: "action",
          name: "measure_end_density",
          action_type: "measurement",
          parameters: { unavailable_reason: "no_density_instruments" },
          form: { schema: [], data: {} },
          hints: [],
          timing: [],
        },
      ],
    }),
    ({ type }) => {
      throw new Error(String(type));
    },
  );
  await fixture.open();
  const button = () => fixture.button("Record end-of-boil gravity");
  await vi.waitFor(() => expect(button()).toHaveProperty("disabled", true));
  expect(fixture.root.textContent).toContain("No density instruments were selected at brew start");
  button()!.click();
  await nextTick();
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
});

const spargeCommands: BrewState["commands"] = [
  {
    kind: "action",
    name: "add_sparge_water",
    action_type: "portioned_addition",
    parameters: {
      volume: { volume: { value: 2, unit: "l" }, temperature: { value: 80, unit: "C" } },
    },
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  },
  {
    kind: "transition",
    name: "finish_lautering",
    to: "pre_boil",
    skipped_actions: ["add_sparge_water"],
  },
];

it.each([
  [0.01234, "Add 0.01234 L"],
  [0.003, "Add 0.003 L"],
])("shows the exact offered sparge portion %s on its button", async (portion, label) => {
  const commands = spargeCommands.map((command) =>
    command.kind === "action"
      ? {
          ...command,
          parameters: {
            volume: {
              volume: { value: portion, unit: "l" },
              temperature: { value: 80, unit: "C" },
            },
          },
        }
      : command,
  );
  const initial = brewSnapshot({ commands });
  const fixture = brewFixture(initial, () => ({ outcome: "applied", state: initial }));
  await fixture.open();
  await fixture.click(label);
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 1,
    action: "add_sparge_water",
  });
});

it("records a planned sparge portion with one tap and confirms skipped operations against the same revision", async ({
  onTestFinished,
}) => {
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog");
  const commands = spargeCommands;
  const initial = brewSnapshot({ commands });
  const afterPortion = brewSnapshot({
    revision: 2,
    commands,
    sparge: { added_l: 1.947, planned_l: 6, remaining_l: 4.053 },
  });
  const later = brewSnapshot({ revision: 3, stage: "pre_boil", sparge: null });
  const fixture = brewFixture(initial, (request) => {
    if (request.action === "add_sparge_water") return { outcome: "applied", state: afterPortion };
    if (!request.confirm_skips)
      return {
        outcome: "confirmation_required",
        state: afterPortion,
        skipped_actions: ["add_sparge_water"],
      };
    return { outcome: "applied", state: later };
  });
  const haptics: string[] = [];
  fixture.card.addEventListener("haptic", (event) =>
    haptics.push((event as CustomEvent<string>).detail),
  );
  await fixture.open();
  expect(fixture.root.textContent).toContain("80 °C");
  await fixture.click("Add 2 L");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "1.947",
    ),
  );
  const progress = fixture.root.querySelector(".sparge-progress")!;
  expect(progress.querySelector(".sparge-total")?.textContent).toBe("1.95/ 6 L");
  expect(progress.querySelector("dd")?.textContent).toBe("4.05 L");
  expect(progress.textContent?.match(/20 °C/g)).toHaveLength(1);
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 1,
    action: "add_sparge_water",
  });
  await fixture.click("Finish lautering and sparging");
  await vi.waitFor(() =>
    expect(dialog()?.shadowRoot?.querySelector("li")?.textContent).toBe("Add sparge water"),
  );
  expect(haptics).toEqual(["light", "warning"]);
  dialogButton(dialog(), "Finish stage")!.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 2,
    action: "finish_lautering",
    confirm_skips: true,
  });
  await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));

  expect(haptics).toEqual(["light", "warning", "success"]);

  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  fixture.subscribers[0]!(initial);
  fixture.socket.connected = true;
  fixture.push(later);
  fixture.socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(fixture.subscribers).toHaveLength(2));
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledTimes(2);
  document.body.append(fixture.card);
  await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
});

it.each([true, false])(
  "keeps an older pH independent of the latest pre-boil density (%s)",
  async (usable) => {
    const sample = (
      id: string,
      value: number,
      temperature: number,
    ): BrewState["journal"][number]["entries"][number] => ({
      entry: {
        id,
        stage: "lautering",
        occurred_at: brewStart,
        type: "sample",
        checkpoint: "start",
        hydrometer: {
          instrument: "hydrometer_sg_20c",
          value: { value, unit: "sg" },
          temperature: { value: temperature, unit: "C" },
        },
      },
      form: { schema: [], data: {} },
      can_delete: true,
    });
    const first = sample("first", 1.052, 20);
    if (first.entry.type !== "sample") throw new Error("Expected sample");
    first.entry.ph = { instrument: "ph818", value: { value: 5.32, unit: "pH" } };
    first.density = { sg: 1.052 };
    const last = sample("last", 1.055, usable ? 20 : 21);
    last.density = usable
      ? { sg: 1.055 }
      : { reason_key: "ui.density.temperature_outside_correction" };
    const initial = brewSnapshot({
      journal: [
        { stage: "lautering", entered_at: brewStart, duration_seconds: 50, entries: [first, last] },
      ],
    });
    const fixture = brewFixture(initial, () => undefined);
    await fixture.open();
    const observations = () =>
      [...fixture.root.querySelectorAll(".measurements > li")].map((row) => row.textContent);
    const check = () => {
      const [older, newest] = observations();
      expect(observations()).toHaveLength(2);
      expect(older).toContain("5.32");
      expect(older).toContain("1.052");
      expect(older).not.toContain("1.055");
      expect(newest).toContain("1.055");
      expect(newest).not.toContain("5.32");
    };
    await vi.waitFor(check);
    const warning = fixture.root.querySelector(".measurements .warning");
    if (usable) expect(warning).toBeNull();
    else expect(warning?.textContent).toContain("Temp. outside correction range");
    fixture.push({ ...initial, stage: "pre_boil", revision: 2, sparge: null });
    await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
    check();
  },
);

const localField = {
  name: "occurred_at",
  label_key: "brew.journal.fields.occurred_at",
  required: true,
  selector: { datetime: {} },
};

const volumeRow: BrewState["journal"][number]["entries"][number] = {
  entry: {
    id: "zero",
    type: "measurement",
    metric: "volume",
    stage: "cooling",
    occurred_at: "2026-10-25T00:30:00.123456Z",
    value: { volume: { value: 0, unit: "l" }, temperature: { value: 80, unit: "C" } },
  },
  form: {
    schema: [
      localField,
      {
        name: "value",
        label_key: "brew.journal.fields.value",
        required: true,
        selector: { number: { mode: "box", step: "any", min: 0, unit_of_measurement: "l" } },
      },
      {
        name: "temperature",
        label_key: "brew.journal.fields.temperature",
        required: true,
        selector: { number: { mode: "box", step: "any", unit_of_measurement: "C" } },
      },
    ],
    data: { occurred_at: "2026-10-25T03:30:00", value: 0, temperature: 80 },
  },
  can_delete: true,
  volume_at_20_c_l: 0,
};

it("keeps the original overlap instant and atomically submits volume and temperature after a rejected edit", async () => {
  const neighbor = structuredClone(volumeRow);
  neighbor.entry.id = "neighbor";
  neighbor.entry.occurred_at = "2026-10-25T01:00:00Z";
  const original = brewSnapshot({
    stage: "cooling",
    journal: [
      {
        stage: "cooling",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [volumeRow, neighbor],
      },
    ],
  });
  let reject = true;
  const moved = structuredClone(original);
  moved.revision++;
  const edited = moved.journal[0]!.entries.shift()!;
  edited.entry.occurred_at = "2026-10-25T02:00:17Z";
  moved.journal[0]!.entries.push(edited);
  const fixture = brewFixture(original, () => {
    if (reject) throw { code: "invalid_brew_input" };
    return { outcome: "applied", state: moved };
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await fixture.open();
  await fixture.click("Open log");
  const row = () =>
    [...fixture.root.querySelectorAll<HTMLElement>(".entry-content")].find(
      (element) =>
        element.querySelector("ha-icon-button") &&
        element.querySelector("time")?.dateTime !== neighbor.entry.occurred_at,
    )!;
  await vi.waitFor(() => expect(row()?.querySelector(".results")?.textContent).toBe("0 L80 °C"));
  row().querySelector<HTMLElement>("ha-icon-button")!.click();
  await vi.waitFor(() => expect(fixture.input("value")?.value).toBe("0"));
  const time = fixture.input("occurred_at");
  const label = fixture.root.querySelector<HTMLLabelElement>(`label[for="${time.id}"]`);
  expect(label?.textContent?.trim()).toBe("Time of event*");
  expect(label?.classList.contains("visually-hidden")).toBe(true);
  expect(time.type).toBe("datetime-local");
  expect(time.step).toBe("1");
  expect(time.getAttribute("value")).toBe("2026-10-25T03:30:00");
  expect(time.getAttribute("aria-required")).toBe("true");
  const editor = time.closest(".editor");
  expect(editor?.firstElementChild?.tagName).toBe("FORM");
  expect(editor?.textContent).not.toContain("Europe/Riga");
  expect(time.getAttribute("aria-describedby")).toBeNull();
  expect(fixture.input("temperature").inputMode).toBe("decimal");
  expect(fixture.root.querySelector("ha-expansion-panel")?.noCollapse).toBe(true);
  fixture.enter("temperature", "81,5");
  fixture.enter("occurred_at", "2026-10-25T03:31");
  await fixture.click("Save entry");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("form")?.textContent).toContain("unambiguous"),
  );
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/correct_entry"),
  ).toBe(false);

  expect(time.getAttribute("aria-invalid")).toBe("true");
  const help = fixture.root.getElementById(time.getAttribute("aria-describedby")!);
  expect(help?.textContent).toContain("unambiguous");

  fixture.enter("occurred_at", "2026-03-29T03:30");
  await fixture.click("Save entry");
  expect(fixture.root.querySelector("form")?.textContent).toContain("unambiguous");
  expect(fixture.input("temperature").value).toBe("81,5");
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/correct_entry"),
  ).toHaveLength(0);

  fixture.enter("occurred_at", "2026-10-25T03:30");
  await fixture.click("Save entry");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("Could not complete"),
  );
  expect(fixture.input("temperature").value).toBe("81,5");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    expected_revision: 1,
    entry_id: "zero",
    values: { value: 0, temperature: 81.5 },
  });

  reject = false;
  fixture.enter("occurred_at", "2026-10-25T04:00:17");
  await fixture.click("Save entry");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    expected_revision: 1,
    entry_id: "zero",
    occurred_at: "2026-10-25T04:00:17+02:00",
    values: { value: 0, temperature: 81.5 },
  });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  expect(
    [
      ...fixture.root.querySelectorAll<HTMLTimeElement>(".entry-content:has(ha-icon-button) time"),
    ].map((time) => time.dateTime),
  ).toEqual([neighbor.entry.occurred_at, edited.entry.occurred_at]);

  row().querySelector<HTMLElement>("ha-icon-button")!.click();
  await vi.waitFor(() => expect(fixture.input("value")).toBeTruthy());
  fixture.enter("value", "2,12547");
  const deleted = structuredClone(moved);
  deleted.revision++;
  deleted.journal[0]!.entries.pop();
  fixture.push(deleted);
  await vi.waitFor(() => expect(fixture.button("Save entry")).toHaveProperty("disabled", true));
  expect(fixture.input("value").value).toBe("2,12547");
  const sends = fixture.callWS.mock.calls.length;
  fixture.root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(fixture.callWS.mock.calls).toHaveLength(sends);
  await fixture.click("Cancel");
  expect(row()).toBeUndefined();
});

it.each(["completed", "cancelled"] as const)(
  "edits the %s log and adds a note after idle time without changing the ending",
  async (ending) => {
    const observed = "2026-10-25T02:05:00Z";
    const finish = "2026-10-25T01:45:00Z";
    const early = { ...volumeRow.entry, id: "early", occurred_at: "2026-10-24T20:45:00Z" };
    const late = { ...volumeRow.entry, id: "late", occurred_at: "2026-10-24T21:03:00Z" };
    const snapshot = brewSnapshot({
      stage: ending,
      started_at: "2026-10-24T20:40:00Z",
      stage_started_at: finish,
      observed_at: observed,
      journal: [
        {
          stage: "cooling",
          entered_at: "2026-10-24T20:40:00Z",
          duration_seconds: 18300,
          entries: [
            { ...volumeRow, entry: early },
            { ...volumeRow, entry: late },
          ],
        },
        {
          stage: ending,
          entered_at: finish,
          duration_seconds: null,
          entries: [
            {
              entry: {
                id: "finish",
                type: "transition",
                stage: "cooling",
                to: ending,
                occurred_at: finish,
              },
              can_delete: false,
              form: {
                schema: [
                  {
                    name: "text",
                    label_key: "brew.journal.fields.text",
                    selector: { text: { multiline: true } },
                  },
                ],
                data: {},
              },
            },
          ],
        },
      ],
    });
    const showDialog = manageDeleteDialog(onTestFinished);
    let state = snapshot;
    const fresh = "2026-10-25T05:30:00Z";
    let reads = 0;
    let noteAttempts = 0;
    let deleted = false;
    const fixture = brewFixture(state, (request) => {
      if (request.type === "brewery/brews/report") {
        const report = brewReport(state.revision);
        if (deleted) report.volumes.transferred_l = 18;
        return report;
      }
      if (request.type === "brewery/brews/delete_entry") {
        if (ending === "cancelled") throw { code: "invalid_brew_input" };
        deleted = true;
        state = structuredClone(state);
        state.revision++;
        state.journal[0]!.entries.shift();
        return { outcome: "applied", state };
      }
      if (request.type === "brewery/brews/correct_entry") {
        state = structuredClone(state);
        state.revision++;
        state.journal[1]!.entries[0]!.entry.text = (request.values as { text: string }).text;
        return { outcome: "applied", state };
      }
      if (request.type === "brewery/brews/add_historical") {
        if (++noteAttempts === 1) throw { code: "invalid_brew_input" };
        state = structuredClone(state);
        state.revision++;
        state.journal[1]!.entries.push({
          entry: {
            id: "note",
            type: "note",
            stage: ending,
            occurred_at: String(request.occurred_at),
            text: (request.values as { text: string }).text,
          },
          can_delete: true,
          form: { schema: [], data: {} },
        });
        return { outcome: "applied", state };
      }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    if (ending === "completed") {
      await fixture.openBatch();
      await fixture.click("Brew report");
    } else await fixture.open();
    await fixture.click(ending === "completed" ? "Brew log" : "Open log");
    fixture.readBrew.mockImplementation(async () => {
      reads++;
      if (ending === "cancelled" && reads === 1) state = { ...state, revision: state.revision + 1 };
      return { ...state, observed_at: fresh };
    });
    await vi.waitFor(() =>
      expect(fixture.root.querySelectorAll("ha-expansion-panel")).toHaveLength(2),
    );
    const [cooling, terminal] = fixture.root.querySelectorAll("ha-expansion-panel");
    expect(cooling?.expanded).toBe(false);
    expect(terminal?.expanded).toBe(true);
    expect(terminal?.secondary).toBe("03:45");
    expect(
      [...cooling!.querySelectorAll(".entry-content time")].map((time) => time.textContent),
    ).toEqual(["23:40", "23:45", "00:03"]);
    cooling!.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
    await nextTick();
    expect(cooling?.expanded).toBe(true);
    expect(terminal?.expanded).toBe(true);
    expect(cooling!.querySelector("ha-button")).toBeNull();

    const edit = (panel: HTMLElement) => panel.querySelector<HTMLElement>("ha-icon-button")!;
    const text = (value: string) => {
      fixture.root
        .querySelector("form ha-selector")!
        .dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    };
    edit(terminal!).click();
    await vi.waitFor(() => expect(fixture.root.querySelector("form ha-selector")).toBeTruthy());
    expect(terminal!.querySelector(".editor")?.firstElementChild?.tagName).toBe("FORM");
    expect(fixture.input("occurred_at")).toBeFalsy();
    expect(fixture.button("Delete entry")).toBeUndefined();
    expect(edit(cooling!)).toHaveProperty("disabled", true);
    expect(fixture.button("Add note")).toHaveProperty("disabled", true);
    expect(terminal?.noCollapse).toBe(true);
    terminal!.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: false } }));
    text("End confirmed");
    await fixture.click("Save entry");
    expect(fixture.callWS).toHaveBeenLastCalledWith({
      type: "brewery/brews/correct_entry",
      batch_id: "batch-1",
      expected_revision: 1,
      entry_id: "finish",
      values: { text: "End confirmed" },
    });
    await vi.waitFor(() => expect(terminal!.textContent).toContain("End confirmed"));
    await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
    expect(terminal?.expanded).toBe(true);

    edit(cooling!).click();
    await vi.waitFor(() => expect(fixture.input("value")).toBeTruthy());
    fixture.enter("value", "2,12547");
    expect(fixture.button("Delete entry")?.getAttribute("variant")).toBe("danger");
    await fixture.click("Delete entry");
    await vi.waitFor(() => expect(showDialog()).toBeTruthy());
    expect(showDialog()!.shadowRoot!.textContent).toContain("23:45");
    expect(showDialog()!.shadowRoot!.textContent).toContain("0 L · 80 °C");
    expect(showDialog()!.shadowRoot!.textContent).toContain("recalculated");
    showDialog()!.closeDialog();
    await vi.waitFor(() =>
      expect(fixture.button("Delete entry")).toHaveProperty("disabled", false),
    );
    const deletes = () =>
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/delete_entry");
    expect(deletes()).toHaveLength(0);
    expect(fixture.input("value").value).toBe("2,12547");
    await fixture.click("Delete entry");
    showDialog()!.shadowRoot!.querySelector<HTMLElement>("[slot=primaryAction]")!.click();
    if (ending === "cancelled") {
      await vi.waitFor(() => expect(fixture.root.querySelector("ha-alert")).toBeTruthy());
      expect(fixture.input("value").value).toBe("2,12547");
      await fixture.click("Cancel");
    } else {
      await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
      expect(cooling!.textContent).not.toContain("23:45");
    }
    expect(deletes().map(([r]) => r)).toEqual([
      {
        type: "brewery/brews/delete_entry",
        batch_id: "batch-1",
        entry_id: "early",
        expected_revision: 2,
      },
    ]);

    await fixture.click("Add note");
    if (ending === "cancelled") {
      await vi.waitFor(() =>
        expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("The brew changed"),
      );
      expect(fixture.root.querySelector("form")).toBeNull();
      await fixture.click("Add note");
    }
    expect(reads).toBe(ending === "completed" ? 1 : 2);
    await vi.waitFor(() => expect(fixture.root.querySelector("form ha-selector")).toBeTruthy());
    expect(fixture.input("occurred_at")).toBeFalsy();
    expect(fixture.root.querySelector("form ha-selector")).toHaveProperty("label", "Text");
    text("Packaged next day");
    await fixture.click("Save entry");
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("Could not complete"),
    );
    fixture.push({ ...state, observed_at: "2026-10-25T08:00:00Z" });
    await fixture.click("Save entry");
    const notes = fixture.callWS.mock.calls.filter(
      ([r]) => r.type === "brewery/brews/add_historical",
    );
    const note = {
      type: "brewery/brews/add_historical",
      batch_id: "batch-1",
      expected_revision: 3,
      stage: ending,
      occurred_at: fresh,
      action: "add_note",
      values: { text: "Packaged next day" },
    };
    expect(notes.map(([r]) => r)).toEqual([note, note]);
    await vi.waitFor(() => expect(terminal!.textContent).toContain("Packaged next day"));
    expect(terminal!.querySelector('time[datetime="' + fresh + '"]')?.textContent).toBe("07:30");
    if (ending === "completed") {
      fixture.push(state, false);
      await fixture.click("Report");
      await vi.waitFor(() =>
        expect(fixture.root.querySelector(".report .summary-grid dd")?.textContent).toBe("18 L"),
      );
      expect(
        fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report"),
      ).toHaveLength(2);
      expect(deletes()).toHaveLength(1);
    }
    expect(terminal?.secondary).toBe("03:45");
    expect(
      fixture.callWS.mock.calls.some(([r]) => r.type === "brewery/brews/historical_actions"),
    ).toBe(false);
  },
);

it("changes transfer volume and preserves temperature, yeast and both timestamps", async () => {
  const snapshot = brewSnapshot({
    stage: "transfer",
    journal: [
      {
        stage: "transfer",
        entered_at: brewStart,
        duration_seconds: 7200,
        entries: [
          {
            entry: {
              type: "transfer",
              id: "transfer-1",
              stage: "transfer",
              occurred_at: volumeRow.entry.occurred_at,
              measured_volume: { value: 18, unit: "l" },
              temperature: { value: 53.6, unit: "F" },
              yeast_index: 0,
              yeast_occurred_at: "2026-10-25T01:56:00Z",
            },
            can_delete: true,
            yeast_name: "Lager yeast",
            form: {
              schema: [
                localField,
                ...(["volume", "temperature"] as const).map((name) => ({
                  name,
                  label_key: `brew.journal.fields.${name}`,
                  required: false,
                  selector: { number: { mode: "box" as const, step: "any" as const } },
                })),
                {
                  name: "volume_unit",
                  label_key: "brew.journal.fields.volume_unit",
                  selector: { select: { options: [{ value: "l", label_key: "units.volume.l" }] } },
                },
                {
                  name: "temperature_unit",
                  label_key: "brew.journal.fields.temperature_unit",
                  selector: {
                    select: {
                      options: [
                        { value: "C", label_key: "units.temperature.C" },
                        { value: "F", label_key: "units.temperature.F" },
                      ],
                    },
                  },
                },
                {
                  ...localField,
                  name: "yeast_occurred_at",
                  label_key: "brew.journal.fields.yeast_occurred_at",
                },
                {
                  name: "yeast_index",
                  label_key: "brew.journal.fields.yeast_index",
                  selector: {
                    select: {
                      options: [
                        { value: "none", label_key: "brew.journal.fields.yeast_unpitched" },
                        {
                          value: "0",
                          label: "Lager yeast",
                          label_key: "brew.journal.fields.yeast_index",
                        },
                      ],
                    },
                  },
                },
              ],
              data: {
                volume: 18,
                volume_unit: "l",
                temperature: 53.6,
                temperature_unit: "F",
                occurred_at: "2026-10-25T03:30:00",
                yeast_occurred_at: "2026-10-25T03:56:00",
                yeast_index: "0",
              },
            },
          },
        ],
      },
    ],
  });
  const corrected = structuredClone(snapshot);
  corrected.revision++;
  const entry = corrected.journal[0]!.entries[0]!.entry;
  if (entry.type === "transfer" && entry.measured_volume) entry.measured_volume.value = 19.25;
  const fixture = brewFixture(snapshot, () => ({ outcome: "applied", state: corrected }));
  await fixture.open();
  await fixture.click("Open log");
  const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
  await vi.waitFor(() => expect(pencil()).toBeTruthy());
  expect(pencil()!.parentElement!.textContent).toContain("18 L · 53.6 °F · Lager yeast · 03:56");
  pencil()!.click();
  await vi.waitFor(() => expect(fixture.input("yeast_occurred_at")).toBeTruthy());
  const yeastTime = fixture.input("yeast_occurred_at");
  const yeastLabel = fixture.root.querySelector<HTMLLabelElement>(`label[for="${yeastTime.id}"]`);
  expect(yeastLabel?.textContent).toContain("Yeast pitched at");
  expect(yeastLabel?.classList.contains("visually-hidden")).toBe(false);
  expect(fixture.input("temperature").value).toBe("53.6");
  expect(fixture.input("temperature").inputMode).toBe("decimal");
  fixture.enter("volume", "19,25");
  await fixture.click("Save entry");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/correct_entry",
    batch_id: "batch-1",
    expected_revision: 1,
    entry_id: "transfer-1",
    values: {
      volume: 19.25,
      volume_unit: "l",
      temperature: 53.6,
      temperature_unit: "F",
      yeast_index: "0",
    },
  });
  await vi.waitFor(() =>
    expect(pencil()!.parentElement!.textContent).toContain(
      "19.25 L · 53.6 °F · Lager yeast · 03:56",
    ),
  );
  expect(pencil()!.parentElement!.querySelector("time")?.dateTime).toBe(
    volumeRow.entry.occurred_at,
  );
});

it("renders the same journal clock and initially closed stages in read-only mode", async () => {
  const snapshot = brewSnapshot({
    stage: "completed",
    journal: [
      { stage: "cooling", entered_at: brewStart, duration_seconds: 7200, entries: [volumeRow] },
      { stage: "completed", entered_at: brewObserved, duration_seconds: null, entries: [] },
    ],
  });
  const mutate = vi.fn();
  const app = createApp({
    setup() {
      const hass: HomeAssistant = {
        language: "en",
        locale: { time_format: "12", number_format: "language" },
        user: { is_admin: true },
        callWS: vi.fn(),
      };
      provideRecipeScreenUi(() => hass);
      return () => h(BrewJournal, { state: snapshot, live: true, mutate, readOnly: true });
    },
  });
  const root = document.createElement("div");
  app.mount(root);
  onTestFinished(() => app.unmount());
  const stages = [...root.querySelectorAll("ha-expansion-panel")];
  expect(stages.map(({ expanded }) => expanded)).toEqual([false, false]);
  stages[0]!.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
  await nextTick();
  expect(stages.map(({ expanded }) => expanded)).toEqual([true, false]);
  expect(stages[0]!.textContent).toContain("03:30");
  await vi.waitFor(() =>
    expect(stages[0]!.querySelector(".results")?.textContent).toBe("0 L80 °C"),
  );
  expect(root.querySelector("ha-icon-button, ha-button, form")).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
});

it("isolates a late subscription to batch A after opening batch B", async () => {
  const closeA = vi.fn(async () => {});
  const closeB = vi.fn(async () => {});
  const ackA = Promise.withResolvers<typeof closeA>();
  const ackB = Promise.withResolvers<typeof closeB>();
  const events = new Map<string, (state: BrewState) => void>();
  const subscribeMessage = vi.fn(
    (callback: (state: BrewState) => void, request: { batch_id: string }) => {
      events.set(request.batch_id, callback);
      return request.batch_id === "batch-1" ? ackA.promise : ackB.promise;
    },
  );
  const callWS = vi.fn(async () => []);
  const navigation = createCardNavigation();
  navigation.push({ name: "brew", batchId: "batch-1" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: {
      language: "en",
      callWS,
      user: { is_admin: true },
      connection: Object.assign(new EventTarget(), { connected: true, subscribeMessage }),
    },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  await vi.waitFor(() => expect(events.has("batch-1")).toBe(true));
  navigation.push({ name: "brew", batchId: "batch-2" });
  await vi.waitFor(() => expect(events.has("batch-2")).toBe(true));
  ackB.resolve(closeB);
  events.get("batch-2")!(brewSnapshot({ batch_id: "batch-2", stage: "pre_boil" }));
  await vi.waitFor(() => expect(root.querySelector("h3")?.textContent).toBe("Pre-boil"));
  events.get("batch-1")!(brewSnapshot({ revision: 99 }));
  ackA.resolve(closeA);
  await vi.waitFor(() => expect(closeA).toHaveBeenCalledOnce());
  expect(root.querySelector("h3")?.textContent).toBe("Pre-boil");
  expect(subscribeMessage.mock.calls.map(([, request]) => request)).toEqual([
    { type: "brewery/brews/subscribe", batch_id: "batch-1" },
    { type: "brewery/brews/subscribe", batch_id: "batch-2" },
  ]);
  expect(closeB).not.toHaveBeenCalled();
  expect(
    callWS.mock.calls.every(
      (args: unknown[]) => !(args[0] as { type: string }).type.startsWith("brewery/brews/"),
    ),
  ).toBe(true);
  navigation.replace({ name: "catalog" });
  await vi.waitFor(() => expect(closeB).toHaveBeenCalledOnce());
});

it("sends a double tap once and retains N+2 when the N+1 ACK arrives late", async () => {
  const ack = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const commands: BrewState["commands"] = [
    ...spargeCommands,
    {
      kind: "action",
      name: "add_manual_sparge_water",
      action_type: "portioned_addition",
      parameters: {},
      form: { schema: [], data: {} },
      hints: [],
      timing: [],
    },
  ];
  const fixture = brewFixture(brewSnapshot({ commands }), () => ack.promise);
  await fixture.open();
  await vi.waitFor(() => expect(fixture.button("Add 2 L")).toBeDefined());
  const button = fixture.button("Add 2 L")!;
  button.click();
  button.click();
  const writes = () =>
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
  expect(writes()).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        action: "add_sparge_water",
        expected_revision: 1,
      },
    ],
  ]);
  await nextTick();
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.querySelector("ha-spinner")).toBeTruthy();
  const neighbor = fixture.button("Different portion");
  expect(neighbor).toBeTruthy();
  expect(neighbor?.querySelector("ha-spinner")).toBeNull();
  fixture.push(brewSnapshot({ revision: 3, stage: "pre_boil", sparge: null }));
  await vi.waitFor(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
  ack.resolve({
    outcome: "applied",
    state: brewSnapshot({ revision: 2, commands: spargeCommands }),
  });
  await vi.waitFor(() => expect(fixture.button("Open log")).toHaveProperty("disabled", false));
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  expect(writes()).toHaveLength(1);
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledOnce();
});

it("keeps skip confirmation tied to its revision when a concurrent event arrives", async ({
  onTestFinished,
}) => {
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog");
  const ack = Promise.withResolvers<{
    outcome: "confirmation_required";
    state: BrewState;
    skipped_actions: string[];
  }>();
  const initial = brewSnapshot({ commands: spargeCommands });
  const fixture = brewFixture(initial, () => ack.promise);
  await fixture.open();
  await fixture.click("Finish lautering and sparging");
  ack.resolve({
    outcome: "confirmation_required",
    state: initial,
    skipped_actions: ["add_sparge_water"],
  });
  await vi.waitFor(() =>
    expect(dialogButton(dialog(), "Finish stage")).toHaveProperty("disabled", false),
  );
  fixture.push(brewSnapshot({ revision: 2, stage: "pre_boil", sparge: null }));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy();
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute"),
  ).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: "batch-1",
        action: "finish_lautering",
        expected_revision: 1,
      },
    ],
  ]);
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledOnce();
});

it.each(["saved", "unsaved"] as const)(
  "recovers a %s confirmed finish after losing the response",
  async (outcome) => {
    const original = history.state;
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
    onTestFinished(() => history.replaceState(original, ""));
    const initial = brewSnapshot({
      stage: "transfer",
      commands: [
        {
          kind: "transition",
          name: "finish_brew",
          to: "completed",
          skipped_actions: ["record_transfer"],
        },
      ],
    });
    const completed = brewSnapshot({ stage: "completed", revision: 2 });
    let results = 0;
    const fixture = brewFixture(initial, (request) => {
      if (request.type === "brewery/brews/report") return brewReport(2);
      if (!request.confirm_skips)
        return {
          outcome: "confirmation_required",
          state: initial,
          skipped_actions: ["record_transfer"],
        };
      results++;
      if (results === 1) {
        if (outcome === "saved") fixture.push(completed, false);
        throw new Error("transport closed");
      }
      fixture.push(completed, false);
      return { outcome: "applied", state: completed };
    });
    fixture.card.setConfig({ navigation_history: true });
    const haptics: string[] = [];
    fixture.card.addEventListener("haptic", (event) =>
      haptics.push((event as CustomEvent<string>).detail),
    );
    await fixture.openBatch();
    const planPosition = history.state;
    await fixture.click("Open brew");
    const brewPosition = history.state;
    await fixture.click("Finish brew day");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    dialogButton(dialog(), "Finish stage")!.click();
    await vi.waitFor(() => expect(fixture.subscribers.length).toBeGreaterThanOrEqual(2));
    expect(results).toBe(1);
    expect(haptics).toEqual(["warning"]);
    if (outcome === "unsaved") {
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(dialog()?.shadowRoot?.querySelector('[role="status"]')?.textContent).toContain(
        "did not confirm",
      );
      dialogButton(dialog(), "Finish stage")!.click();
    }
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
    );
    expect(results).toBe(outcome === "saved" ? 1 : 2);
    expect(haptics).toEqual(outcome === "saved" ? ["warning"] : ["warning", "success"]);
    expect(history.state).toEqual(brewPosition);
    history.back();
    await vi.waitFor(() => expect(history.state).toEqual(planPosition));
    await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeNull());
    expect(fixture.root.querySelector(".stage")).toBeNull();
  },
);

it("gives HA dialog Back, Escape and Cancel priority over brew navigation", async ({
  onTestFinished,
}) => {
  const original = history.state;
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
  onTestFinished(() => history.replaceState(original, ""));
  const initial = brewSnapshot({ commands: spargeCommands });
  const fixture = brewFixture(initial, () => ({
    outcome: "confirmation_required",
    state: initial,
    skipped_actions: ["add_sparge_water"],
  }));
  fixture.card.setConfig({ navigation_history: true });
  await fixture.open();
  const brewPosition = history.state;
  for (const dismiss of [
    () => history.back(),
    () =>
      dialog()!
        .shadowRoot!.querySelector("ha-dialog")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        ),
    () => dialogButton(dialog(), "Cancel")!.click(),
  ]) {
    await fixture.click("Finish lautering and sparging");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(history.state).toEqual({ dialog: "brewery-transition-dialog" });
    dismiss();
    await vi.waitFor(() => expect(history.state).toEqual(brewPosition));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  }
  expect(
    fixture.callWS.mock.calls
      .filter(([request]) => request.type === "brewery/brews/execute")
      .map(([request]) => request.confirm_skips),
  ).toEqual([undefined, undefined, undefined]);
  history.back();
  await vi.waitFor(() => expect(fixture.button("Open brew")).toBeDefined());
});

it("confirms the top HA dialog once when closing it replaces the history state", async ({
  onTestFinished,
}) => {
  const original = history.state;
  const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
  onTestFinished(() => history.replaceState(original, ""));
  const initial = brewSnapshot({
    stage: "transfer",
    commands: [
      {
        kind: "transition",
        name: "finish_brew",
        to: "completed",
        skipped_actions: ["record_transfer"],
      },
    ],
  });
  const completed = brewSnapshot({ stage: "completed", revision: 2 });
  const warning = Promise.withResolvers<unknown>();
  const fixture = brewFixture(initial, (request) => {
    if (request.type === "brewery/brews/report") return brewReport(2);
    if (!request.confirm_skips) return warning.promise;
    fixture.push(completed);
    return { outcome: "applied", state: completed };
  });
  fixture.card.setConfig({ navigation_history: true });
  await fixture.open();
  const brewPosition = history.state;
  await fixture.click("Finish brew day");
  history.pushState({ dialog: "ha-other-dialog" }, "");
  warning.resolve({
    outcome: "confirmation_required",
    state: initial,
    skipped_actions: ["record_transfer"],
  });
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
  dialogButton(dialog(), "Finish stage")!.click();
  const confirms = () => fixture.callWS.mock.calls.filter(([request]) => request.confirm_skips);
  await vi.waitFor(() => expect(confirms()).toHaveLength(1));
  expect(history.state).toEqual({ dialog: "ha-other-dialog" });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  history.back();
  await vi.waitFor(() => expect(history.state).toEqual(brewPosition));
  expect(confirms()).toHaveLength(1);
});

function onceOnlyBrew() {
  const operation = {
    kind: "action",
    name: "ready_vessel",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } as const;
  const transition = {
    kind: "transition",
    name: "begin",
    to: "holding",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  const initial = brewSnapshot({
    stage: "setup",
    sparge: null,
    commands: [{ ...operation, hints: [], timing: [], form: { schema: [], data: {} } }, transition],
  });
  const marked = brewSnapshot({
    ...initial,
    revision: 2,
    commands: [{ ...transition, blocking_actions: [] }],
    journal: [
      {
        stage: "setup",
        entered_at: brewStart,
        duration_seconds: 18,
        entries: [
          {
            entry: {
              type: "operation_completed",
              action: operation.name,
              stage: "setup",
              id: "mark-1",
              occurred_at: brewObserved,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
  return { operation, initial, marked };
}

it("keeps a once-only operation in place through a late acknowledgement, rejection and removal", async () => {
  const { operation, initial, marked } = onceOnlyBrew();
  const acknowledgement = Promise.withResolvers<unknown>();
  let requestCount = 0;
  const fixture = brewFixture(initial, (request) => {
    requestCount++;
    if (requestCount === 1) return acknowledgement.promise;
    if (requestCount === 2)
      throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    if (request.type === "brewery/brews/delete_entry")
      return { outcome: "applied", state: { ...initial, revision: 4 } };
    return {
      outcome: "applied",
      state: { ...initial, stage: "holding", revision: 6, commands: [] },
    };
  });
  const haptics: string[] = [];
  fixture.card.addEventListener("haptic", (event) => {
    expect(event.composed && event.bubbles).toBe(true);
    haptics.push((event as CustomEvent<string>).detail);
  });
  const observer = brewFixture(initial, () => {
    throw new Error("Unexpected observer write");
  });
  const observerHaptic = vi.fn();
  observer.card.addEventListener("haptic", observerHaptic);
  await observer.open();
  await fixture.open();
  const operationButton = () => fixture.button(operation.name)!;
  await vi.waitFor(() => expect(operationButton()).toHaveProperty("checked", false));
  const button = operationButton();
  expect(fixture.button("begin")).toHaveProperty("disabled", true);
  expect(
    fixture.root.querySelector('.transition [data-code="ready_vessel"]')?.textContent,
  ).toContain("ready_vessel");
  button.click();
  button.click();
  const concurrent = { ...marked, revision: 3 };
  fixture.push(concurrent);
  observer.push(concurrent);
  await vi.waitFor(() => expect(button).toHaveProperty("checked", true));
  expect(operationButton()).toBe(button);
  expect(observer.button(operation.name)).toHaveProperty("checked", true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  fixture.button("begin")!.click();
  expect(requestCount).toBe(1);
  expect(haptics).toEqual([]);

  acknowledgement.resolve({ outcome: "applied", state: marked });
  await vi.waitFor(() => expect(haptics).toEqual(["light"]));
  fixture.push(concurrent);
  observer.push(concurrent);
  await fixture.click(operation.name);
  await vi.waitFor(() => expect(haptics).toEqual(["light", "failure"]));
  expect(button).toHaveProperty("checked", true);
  expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy();
  await fixture.click(operation.name);
  await vi.waitFor(() => expect(button).toHaveProperty("checked", false));
  expect(operationButton()).toBe(button);
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/delete_entry",
    batch_id: "batch-1",
    expected_revision: 3,
    entry_id: "mark-1",
  });
  expect(haptics).toEqual(["light", "failure", "selection"]);

  fixture.push({ ...marked, revision: 5 });
  await fixture.click("begin");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("holding"),
  );
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 5,
    action: "begin",
  });
  expect(haptics).toEqual(["light", "failure", "selection", "success"]);
  expect(observerHaptic).not.toHaveBeenCalled();
});

it.each(["mark", "remove"] as const)(
  "recovers a committed %s after the response is lost",
  async (change) => {
    const { operation, initial, marked } = onceOnlyBrew();
    const before = change === "mark" ? initial : marked;
    const after = { ...(change === "mark" ? marked : initial), revision: before.revision + 1 };
    const fixture = brewFixture(before, () => {
      fixture.push(after, false);
      throw new Error("transport closed");
    });
    const haptic = vi.fn();
    fixture.card.addEventListener("haptic", haptic);
    await fixture.open();
    const row = () => fixture.button(operation.name);
    await vi.waitFor(() => expect(row()).toHaveProperty("checked", change === "remove"));
    const original = row();
    await fixture.click(operation.name);
    await vi.waitFor(() => expect(fixture.subscribers).toHaveLength(2));
    await vi.waitFor(() => expect(row()).toHaveProperty("checked", change === "mark"));
    expect(row()).toBe(original);
    expect(fixture.root.querySelector('[role="alert"]')?.textContent).toContain("did not confirm");
    expect(
      fixture.callWS.mock.calls.filter(
        ([request]) =>
          request.type === "brewery/brews/execute" || request.type === "brewery/brews/delete_entry",
      ),
    ).toEqual([
      [
        change === "mark"
          ? {
              type: "brewery/brews/execute",
              batch_id: before.batch_id,
              expected_revision: before.revision,
              action: operation.name,
            }
          : {
              type: "brewery/brews/delete_entry",
              batch_id: before.batch_id,
              expected_revision: before.revision,
              entry_id: "mark-1",
            },
      ],
    ]);
    expect(haptic).not.toHaveBeenCalled();
  },
);

it("shows and records the server top-up proposal, with manual entry below one step", async () => {
  const reading = { value: 2.3, unit: "l" };
  const temperature = { value: 20, unit: "C" };
  const snapshot = brewSnapshot({
    stage: "boil",
    sparge: null,
    commands: [
      {
        kind: "action",
        name: "add_top_up_water",
        action_type: "top_up_water",
        parameters: {
          recommended_top_up_volume: { volume: reading, temperature },
          kettle: {
            volume_l: 20,
            volume_estimated: false,
            density_sg: 1.06,
            density_stale: false,
            target_sg: 1.05,
          },
        },
        form: {
          schema: [
            {
              name: "volume",
              label_key: "brew.journal.fields.volume",
              required: true,
              selector: { number: { mode: "box", step: "any", unit_of_measurement: "l" } },
            },
            {
              name: "temperature",
              label_key: "brew.journal.fields.temperature",
              required: true,
              selector: { number: { mode: "box", step: "any", unit_of_measurement: "C" } },
            },
          ],
          data: { volume: reading.value, temperature: temperature.value },
        },
        hints: [],
        timing: [],
      },
    ],
  });
  const fixture = brewFixture(snapshot, () => ({
    outcome: "applied",
    state: { ...snapshot, revision: 2 },
  }));
  await fixture.open();
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("2.3 L at 20 °C"));
  expect(fixture.root.querySelector(".kettle")?.textContent).toContain("20 L");
  expect(fixture.root.querySelector(".kettle")?.textContent?.match(/20 °C/g)).toHaveLength(1);
  const changed = structuredClone(snapshot);
  changed.revision++;
  const action = changed.commands[0]!;
  if (action.kind !== "action") throw new Error("Expected top-up action");
  action.parameters.recommended_top_up_volume = {
    volume: reading,
    temperature: { value: 68, unit: "F" },
  };
  fixture.push(changed);
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("2.3 L at 68 °F"));
  delete action.parameters.recommended_top_up_volume;
  action.parameters.kettle = {
    volume_l: 22,
    volume_estimated: true,
    density_sg: 1.06,
    density_stale: true,
    target_sg: 1.05,
  };
  fixture.push({ ...changed, revision: 3 });
  await vi.waitFor(() => {
    expect(fixture.root.querySelector("s")?.textContent).toContain("1.060 SG");
    expect(fixture.root.textContent).toContain("≈ 22");
    expect(fixture.root.textContent).not.toContain("Recommended top-up:");
  });
  action.parameters.kettle = {
    volume_l: 22,
    volume_estimated: false,
    density_sg: 1.05,
    density_stale: false,
    target_sg: 1.05,
  };
  fixture.push({ ...changed, revision: 4 });
  await vi.waitFor(() =>
    expect(fixture.root.textContent).toContain("No dilution needed to adjust gravity"),
  );
  action.parameters.top_up_below_step = { volume: { value: 0.04, unit: "l" }, temperature };
  action.form!.data = { temperature: 20 };
  fixture.push({ ...changed, revision: 5 });
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("< 0.1 L"));
  await fixture.click("Top up with water");
  expect(fixture.input("volume").value).toBe("");
  await fixture.click("Confirm");
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
  await fixture.click("Cancel");
  fixture.push({ ...snapshot, revision: 6 });
  await fixture.click("Top up with water");
  expect(fixture.input("volume").value).toBe("2.3");
  await fixture.click("Confirm");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 6,
    action: "add_top_up_water",
    values: { volume: 2.3, temperature: 20 },
  });
});

it("advances only the current working stage and keeps the terminal time fixed", async ({
  onTestFinished,
}) => {
  const stage = { stage: "cooling", entered_at: brewStart, duration_seconds: 10, entries: [] };
  const fixture = brewFixture(brewSnapshot({ stage: "cooling" }), () => undefined);
  await fixture.open();
  await fixture.click("Open log");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  fixture.push(brewSnapshot({ stage: "cooling", revision: 2, journal: [stage] }));
  await nextTick();
  const panels = () =>
    [...fixture.root.querySelectorAll("ha-expansion-panel")].map((panel) => panel.secondary);
  expect(panels()).toEqual(["10 sec"]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(panels()).toEqual(["12 sec"]);
  fixture.push(
    brewSnapshot({
      stage: "completed",
      revision: 3,
      journal: [
        { ...stage, duration_seconds: 13 },
        { stage: "completed", entered_at: brewObserved, duration_seconds: null, entries: [] },
      ],
    }),
  );
  await nextTick();
  const finished = panels();
  expect(finished[0]).toBe("13 sec");
  expect(finished[1]).toContain("04:00");
  await vi.advanceTimersByTimeAsync(3000);
  expect(panels()).toEqual(finished);
});

it("downloads server BeerJSON unchanged and suppresses downloads on errors", async ({
  onTestFinished,
}) => {
  const document =
    '{"beerjson":{"version":3.0,"recipes":[{"name":"Dry stout","number":9007199254740993}]}}';
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:beerjson");
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  onTestFinished(() => {
    createUrl.mockRestore();
    download.mockRestore();
  });
  const result = Promise.withResolvers<{ name: string; document: string }>();
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/recipes/list") return [recipeEntry(stout)];
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/get") return stout;
    if (type === "brewery/recipes/export") return result.promise;
    throw new Error(type);
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const button = () =>
    [...root.querySelectorAll<HTMLElement>("ha-dropdown-item")].find(
      (element) => element.textContent?.trim() === "Export BeerJSON",
    )!;
  await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  await vi.waitFor(() => expect(button()).toBeTruthy());
  expect(root.querySelector(".planning-actions ha-button")).toBeTruthy();
  expect(root.querySelector(".planning-actions ha-dropdown-item[value=delete]")).toBeNull();
  const trigger = root.querySelector<HTMLElement>(".planning-actions ha-icon-button")!;
  const focus = vi.spyOn(trigger, "focus");
  selectMenuItem(button());
  selectMenuItem(button());
  expect(
    callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/export"),
  ).toHaveLength(1);
  await nextTick();
  expect(trigger.getAttribute("aria-busy")).toBe("true");
  expect(root.querySelector("ha-spinner")).toBeNull();
  await vi.waitFor(() =>
    expect([...root.querySelectorAll("ha-spinner")]).toEqual([trigger.querySelector("ha-spinner")]),
  );
  result.resolve({ name: "Dry/stout", document });
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
  expect(trigger.getAttribute("aria-busy")).toBe("false");
  expect(download.mock.contexts[0]).toMatchObject({ download: "Dry_stout.json" });
  const [blob] = createUrl.mock.calls[0]!;
  expect(blob).toBeInstanceOf(Blob);
  expect((blob as Blob).type).toBe("application/json");
  expect(await (blob as Blob).text()).toBe(document);

  callWS.mockRejectedValueOnce({ code: "export_failed" });
  selectMenuItem(button());
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy());
  expect(download).toHaveBeenCalledOnce();
});

it.each(["disconnect", "replacement"] as const)(
  "isolates recipe exports across a connection %s",
  async (change) => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:current");
    onTestFinished(() => {
      download.mockRestore();
      createUrl.mockRestore();
    });
    const first = Promise.withResolvers<{ name: string; document: string }>();
    const second = Promise.withResolvers<{ name: string; document: string }>();
    const socket = () =>
      Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      });
    const a = socket();
    const b = socket();
    const exports = [first, second];
    let reads = 0;
    const callWS = vi.fn(async ({ type }: { type: string }) => {
      if (type === "brewery/recipes/list") return [recipeEntry(stout)];
      if (type === "brewery/batches/list") return [];
      if (type === "brewery/recipes/get") return { ...stout, revision: ++reads };
      if (type === "brewery/recipes/export") return exports.shift()!.promise;
      throw new Error(type);
    });
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const setConnection = (connection: typeof a) => {
      card.hass = {
        language: "en",
        user: { is_admin: true },
        callWS: callWS as HomeAssistant["callWS"],
        connection: connection as HomeAssistant["connection"],
      };
    };
    setConnection(a);
    const root = card.shadowRoot!;
    const item = () => root.querySelector<HTMLElement>('ha-dropdown-item[value="export"]')!;
    const trigger = () => root.querySelector<HTMLElement>(".planning-actions ha-icon-button")!;
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
    await vi.waitFor(() => expect(item()).toBeTruthy());
    const oldTrigger = trigger();
    const oldFocus = vi.spyOn(oldTrigger, "focus");
    selectMenuItem(item());
    await vi.waitFor(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    if (change === "disconnect") {
      a.connected = false;
      a.dispatchEvent(new Event("disconnected"));
      a.connected = true;
      a.dispatchEvent(new Event("ready"));
    } else setConnection(b);
    await vi.waitFor(() => {
      expect(reads).toBe(2);
      expect(trigger()).toBeTruthy();
      expect(trigger()).not.toBe(oldTrigger);
      expect(trigger()).toHaveProperty("disabled", false);
      expect(root.querySelector(".planning-actions ha-button")).toHaveProperty("disabled", false);
    });
    const newFocus = vi.spyOn(trigger(), "focus");
    selectMenuItem(item());
    selectMenuItem(item());
    if (change === "disconnect") first.resolve({ name: "Old", document: "old" });
    else first.reject({ code: "export_failed" });
    await nextTick();
    await nextTick();
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(download).not.toHaveBeenCalled();
    expect(oldFocus).not.toHaveBeenCalled();
    expect(newFocus).not.toHaveBeenCalled();
    expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/recipes/export")).toEqual([
      [{ type: "brewery/recipes/export", recipe_id: stout.recipe.id }],
      [{ type: "brewery/recipes/export", recipe_id: stout.recipe.id }],
    ]);
    second.resolve({ name: "New", document: "new" });
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(download.mock.contexts[0]).toMatchObject({ download: "New.json" });
    await vi.waitFor(() => expect(newFocus).toHaveBeenCalledOnce());
  },
);

it("creates a named recipe from a live completed brew and opens it in Russian", async () => {
  const created = Promise.withResolvers<typeof stout>();
  const label = "Создать рецепт из партии";
  const fixture = brewFixture(
    brewSnapshot(),
    ({ type, recipe_id }) => {
      if (type === "brewery/brews/report") return brewReport(2);
      if (type === "brewery/batches/create_recipe") return created.promise;
      if (type === "brewery/recipes/get" && recipe_id === "refined") {
        return {
          ...stout,
          recipe: {
            ...stout.recipe,
            id: "refined",
            beerjson: { ...stout.recipe.beerjson, name: "Уточнённый стаут" },
          },
        };
      }
      throw new Error(String(type));
    },
    "ru",
  );
  await fixture.open();
  await vi.waitFor(() => expect(fixture.root.querySelector(".stage h3")).toBeTruthy());
  expect(fixture.button("Экспорт плана партии в BeerJSON")).toBeUndefined();
  expect(fixture.button(label)).toBeUndefined();
  fixture.push(brewSnapshot({ stage: "completed", revision: 2 }));
  await fixture.click("Детали партии");
  await fixture.click(label);
  const selector = () => fixture.root.querySelector("ha-selector")!;
  await vi.waitFor(() =>
    expect(selector()).toMatchObject({ label: "Имя нового рецепта", disabled: false }),
  );
  selector().dispatchEvent(
    new CustomEvent("value-changed", { detail: { value: "  Уточнённый стаут  " } }),
  );
  const form = fixture.root.querySelector("form")!;
  form.requestSubmit();
  form.requestSubmit();
  expect(
    fixture.callWS.mock.calls.filter(
      ([request]) => request.type === "brewery/batches/create_recipe",
    ),
  ).toEqual([
    [{ type: "brewery/batches/create_recipe", batch_id: "batch-1", name: "Уточнённый стаут" }],
  ]);
  created.resolve({ ...stout, recipe: { ...stout.recipe, id: "refined" } });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("h2")?.textContent).toBe("Уточнённый стаут"),
  );
});

it.each(["rejection", "uncertain", "other screen"] as const)(
  "preserves a %s recipe creation across reconnection of the same card",
  async (outcome) => {
    const reply = Promise.withResolvers<typeof stout>();
    const refined = {
      ...stout,
      recipe: {
        ...stout.recipe,
        id: "refined",
        beerjson: { ...stout.recipe.beerjson, name: "Refined stout" },
      },
    };
    const delayedRecipe = Promise.withResolvers<typeof refined>();
    const supersededReport = Promise.withResolvers<BrewReport>();
    let reads = 0;
    let creates = 0;
    const fixture = brewFixture(brewSnapshot({ stage: "completed" }), ({ type }) => {
      if (type === "brewery/brews/report") return reads ? supersededReport.promise : brewReport(1);
      if (type === "brewery/batches/create_recipe")
        return ++creates === 1 ? reply.promise : refined;
      if (type === "brewery/recipes/get") {
        if (outcome === "other screen") {
          reads++;
          if (reads === 1) return delayedRecipe.promise;
          if (reads === 2) throw new Error("Read failed");
        }
        return refined;
      }
      throw new Error(String(type));
    });
    const label = "Create recipe from batch";
    const selector = () => fixture.root.querySelector("ha-selector");
    const enter = (value: string) =>
      selector()!.dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
    const submit = () => fixture.root.querySelector("form")!.requestSubmit();
    const reconnect = () => {
      fixture.card.remove();
      document.body.append(fixture.card);
    };
    await fixture.openBatch();
    await fixture.click(label);
    await vi.waitFor(() => expect(selector()?.disabled).toBe(false));
    const original = selector();
    enter("Refined stout");
    submit();
    submit();
    expect(creates).toBe(1);

    reconnect();
    await vi.waitFor(() =>
      expect(fixture.button("Export refined BeerJSON")).toMatchObject({ disabled: true }),
    );
    expect(selector()).toBe(original);
    expect(selector()?.disabled).toBe(true);

    if (outcome === "other screen") {
      await fixture.click("Brew report");
      await vi.waitFor(() => expect(fixture.button("Batch details")).toBeTruthy());
      reply.resolve(refined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fixture.button("Batch details")).toBeTruthy();
      expect(
        fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/recipes/get"),
      ).toBe(false);
      await fixture.click("Batch details");
      await vi.waitFor(() =>
        expect(
          [...fixture.root.querySelectorAll(".batch-actions ha-dropdown-item")].map((item) =>
            item.getAttribute("value"),
          ),
        ).toEqual(["export", "recipe", "journal", "delete"]),
      );
      await fixture.click("Open recipe");
      const spinner = () => fixture.root.querySelector(".batch-actions ha-icon-button ha-spinner");
      expect(spinner()).toBeNull();
      await vi.waitFor(() => expect(spinner()).toBeTruthy());
      await fixture.click("Brew report");
      await vi.waitFor(() => expect(spinner()).toBeNull());
      delayedRecipe.resolve(refined);
      await vi.waitFor(() => expect(fixture.button("Brew report")).toHaveProperty("loading", true));
      expect(spinner()).toBeNull();
      await fixture.click("Open recipe");
      supersededReport.resolve(brewReport(1));
      await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
      expect(spinner()).toBeNull();
      expect(fixture.button("Open recipe")).toBeTruthy();
      await fixture.click("Retry");
    } else if (outcome === "rejection") {
      reply.reject({ code: "invalid_recipe_name" });
      await vi.waitFor(() =>
        expect(selector()).toMatchObject({ value: "Refined stout", disabled: false }),
      );
      enter("Corrected stout");
      submit();
      expect(fixture.callWS.mock.lastCall?.[0]).toMatchObject({
        type: "brewery/batches/create_recipe",
        batch_id: "batch-1",
        name: "Corrected stout",
      });
      expect(creates).toBe(2);
    } else if (outcome === "uncertain") {
      reply.reject({ code: "connection_lost" });
      const warning =
        "The connection was interrupted. Check the recipe catalog before trying again.";
      await vi.waitFor(() => expect(fixture.root.textContent).toContain(warning));
      reconnect();
      await vi.waitFor(() => expect(fixture.root.textContent).toContain(warning));
      expect(selector()).toBeNull();
      expect(fixture.button(label)).toBeUndefined();
      expect(creates).toBe(1);
      return;
    }
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("h2")?.textContent).toBe("Refined stout"),
    );
    expect(creates).toBe(outcome === "rejection" ? 2 : 1);
    expect(fixture.root.querySelector("ha-spinner")).toBeNull();
    if (outcome === "other screen") expect(reads).toBe(3);
  },
);

it("refreshes the scaled batch after refusing export and waits for manual preview", async ({
  onTestFinished,
}) => {
  const planned = {
    batch_id: "batch-1",
    recipe_id: stout.recipe.id,
    recipe_name: "Dry stout",
    planned_at: "2026-12-10T12:15:00Z",
    status: "planned",
    revision: 1,
  };
  const exportReply = Promise.withResolvers<never>();
  const refreshed = Promise.withResolvers<unknown>();
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  onTestFinished(() => download.mockRestore());
  const original = {
    ...stout.recipe,
    beerjson: { ...stout.recipe.beerjson, batch_size: { value: 28, unit: "l" } },
  };
  const batch = {
    batch: {
      id: planned.batch_id,
      recipe_scale: 0.5,
      brew: { recipe_id: planned.recipe_id, planned_at: planned.planned_at },
    },
    revision: 3,
    recipe_revision: 10,
    recipe_name: planned.recipe_name,
    original_water_volumes: { mash: 23, sparge: 15 },
    edit_form: {
      schema: [
        ...planningSchema,
        { name: "scale_recipe", label_key: "ui.planning.scale_recipe", selector: { boolean: {} } },
      ],
      data: {
        planned_at: "2026-12-10T12:15:00",
        scale_recipe: true,
        mash_water_volume: 11.5,
        sparge_water_volume: 7.5,
        sparge_water_reserve_volume: 2,
      },
    },
  };
  let reads = 0;
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [planned];
      case "brewery/batches/get":
        return ++reads === 1 ? batch : refreshed.promise;
      case "brewery/batches/export":
        return exportReply.promise;
      case "brewery/batches/preview_scaling":
        return { recipe_revision: 11, recipe_scale: 0.5, original, effective: original };
      default:
        throw new Error(type);
    }
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const button = (label: string) =>
    [
      ...root.querySelectorAll<HTMLElement>("button, ha-button, ha-icon-button, ha-dropdown-item"),
    ].find((element) => (element.getAttribute("label") ?? element.textContent?.trim()) === label);
  async function click(label: string) {
    await vi.waitFor(() => expect(button(label)).toMatchObject({ disabled: false }));
    const action = button(label)!;
    if (action.localName === "ha-dropdown-item") selectMenuItem(action);
    else {
      root.querySelector<HTMLElement>("#batch-tab-technology")!.click();
      await nextTick();
      action.click();
    }
  }
  await vi.waitFor(() => expect(root.querySelector(".batches ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batches ha-list-item-button")!.click();
  await click("Export batch plan as BeerJSON");
  exportReply.reject({ code: "recipe_scale_outdated" });
  await vi.waitFor(() => expect(reads).toBe(2));
  refreshed.resolve({
    ...batch,
    recipe_revision: 11,
    scaling_outdated: true,
    original_water_volumes: { mash: 24, sparge: 16 },
  });
  await vi.waitFor(() =>
    expect(root.textContent).toContain("Confirm the water volumes against the current recipe"),
  );
  expect(download).not.toHaveBeenCalled();
  expect(callWS.mock.calls.map(([request]) => request.type)).not.toContain(
    "brewery/batches/preview_scaling",
  );
  await click("Add water preparation");
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "brewery/batches/preview_scaling",
        batch_id: "batch-1",
        expected_revision: 3,
        expected_recipe_revision: 11,
      }),
    ),
  );
  expect(callWS.mock.calls.map(([request]) => request.type)).not.toContain(
    "brewery/batches/set_water_volumes",
  );
});

it("cancels the heating-stage mash water form without recording the plan", async () => {
  const title = "Refine mash water volume";
  const fixture = brewFixture(
    brewSnapshot({
      stage: "mash_water_heating",
      commands: [
        {
          kind: "action",
          name: "confirm_mash_water",
          action_type: "measurement",
          parameters: { metric: "mash_water_volume" },
          timing: [],
          hints: [],
          form: {
            schema: [
              {
                name: "volume",
                label_key: "brew.journal.fields.volume",
                selector: { number: { mode: "box", step: "any" } },
              },
              {
                name: "temperature",
                label_key: "brew.journal.fields.temperature",
                selector: { number: { mode: "box", step: "any" } },
              },
            ],
            data: { volume: 40, temperature: 20 },
          },
        },
      ],
    }),
    ({ type }) => {
      throw new Error(String(type));
    },
  );
  await fixture.open();
  await fixture.click(title);
  expect(fixture.input("volume").value).toBe("40");
  expect(fixture.input("temperature").value).toBe("20");
  await fixture.click("Cancel");
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);

  fixture.push(
    brewSnapshot({
      revision: 2,
      stage: "mashing",
      stage_program: { mash_water: { value: 40, unit: "l" }, mash_water_source: "plan" },
    }),
  );
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("(from plan)"));
  expect(fixture.button(title)).toBeUndefined();
});

it.each([
  ["en", "decimal_comma", "Open report", "5,3", "1 d 5 h", "0,1"],
  ["ru", "comma_decimal", "Открыть отчёт", "5.3", "1 д 5 ч", "0.1"],
] as const)(
  "formats fermentation in %s with HA number format %s",
  async (language, numberFormat, openReport, abv, days, step) => {
    const link = {
      id: "transfer-1",
      fermentation_batch_id: "fermentation-1",
      fermentation_device_id: "device-1",
    };
    const second = {
      id: "transfer-2",
      name: "Split",
      fermentation_batch_id: "fermentation-2",
      fermentation_device_id: "device-2",
    };
    const roles = {
      abv: "sensor.abv",
      extract: "sensor.extract",
      delta_extract: "sensor.delta",
      duration: "sensor.duration",
      start: "sensor.start",
      end: "sensor.end",
    };
    const fixture = brewFixture(
      brewSnapshot({
        journal: [
          {
            stage: "transfer",
            entered_at: brewStart,
            duration_seconds: null,
            entries: [link, second].map((transfer) => ({
              entry: {
                ...transfer,
                type: "transfer",
                stage: "transfer",
                occurred_at: brewObserved,
              },
              can_delete: false,
              form: { schema: [], data: {} },
            })),
          },
        ],
      }),
      ({ type }) => {
        if (type === "brewery/brews/report") return brewReport(1);
        if (type === "fermentation/batches")
          return {
            batches: [link, second].map((transfer) => ({
              id: transfer.fermentation_batch_id,
              device: transfer.fermentation_device_id,
              start: 1,
              end: null,
              roles,
            })),
          };
        throw new Error(String(type));
      },
      language,
      numberFormat,
    );
    const client: HomeAssistant = {
      ...fixture.client,
      callWS: async <T>(request: { type: string }) => {
        const result = await fixture.client.callWS<T>(request);
        if (request.type !== "brewery/batches/list" || !Array.isArray(result)) return result;
        return result.flatMap((row) => [
          { ...row, transfers: [link] },
          { ...row, batch_id: "batch-split", transfers: [link, second] },
        ]) as T;
      },
      states: {
        "sensor.abv": { state: "5.26" },
        "sensor.extract": { state: "0" },
        "sensor.delta": { state: "0.02" },
        "sensor.duration": { state: "1.234", attributes: { unit_of_measurement: "d" } },
      },
    };
    fixture.card.hass = client;
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".fermentation-line")?.textContent).toContain(days),
    );
    expect(fixture.root.querySelectorAll(".fermentation-line")[1]?.textContent?.trim()).toBe(
      language === "ru" ? "Наблюдение: 2" : "Observing: 2",
    );
    const withDuration = (state: string, start: string, end: string): HomeAssistant => ({
      ...client,
      states: {
        ...client.states,
        "sensor.duration": { state, attributes: { unit_of_measurement: "d" } },
        "sensor.start": { state: start },
        "sensor.end": { state: end },
      },
    });
    const past = "2020-01-01T00:00:00Z";
    const future = "9999-01-01T00:00:00Z";
    const statuses =
      language === "ru"
        ? ["Наблюдение", "Завершено", "Ожидание старта брожения"]
        : ["Observing", "Ended", "Waiting for fermentation to start"];
    const cases = [
      {
        client: withDuration("0", past, future),
        label: `${statuses[0]} · ${language === "ru" ? "0 мин" : "0 min"}`,
      },
      {
        client: withDuration("0.07", past, past),
        label: `${statuses[1]} · ${language === "ru" ? "1 ч 41 мин" : "1 h 41 min"}`,
      },
      { client: withDuration("unknown", past, past), label: statuses[1] },
      { client: withDuration("0.07", future, future), label: statuses[2] },
    ];
    for (const scenario of cases) {
      fixture.card.hass = scenario.client;
      await vi.waitFor(() =>
        expect(fixture.root.querySelector(".fermentation-line")?.textContent?.trim()).toBe(
          scenario.label,
        ),
      );
    }
    fixture.card.hass = client;
    await fixture.open();
    await fixture.click(openReport);
    const values = () =>
      [
        ...fixture.root.querySelectorAll(
          ".report .fermentation-row:first-of-type .fermentation-metrics dd",
        ),
      ].map((node) => node.textContent);
    await vi.waitFor(() => expect(values()).toEqual([abv, "0", `< +${step}`]));
    expect(fixture.root.querySelector(".report .fermentation-heading")?.textContent).toContain(
      days,
    );
    const beforeOpen = fixture.callWS.mock.calls.length;
    const [mainHeading, splitHeading] = fixture.root.querySelectorAll<HTMLElement>(
      ".report .fermentation-heading",
    );
    expectDestination(mainHeading, "/config/devices/device/device-1");
    expect(splitHeading.querySelector(".ha-destination")?.textContent?.trim()).toBe("Split");
    expectDestination(splitHeading, "/config/devices/device/device-2");
    expect(fixture.callWS).toHaveBeenCalledTimes(beforeOpen);
    fixture.card.hass = {
      ...client,
      states: {
        ...client.states,
        "sensor.extract": { state: "unavailable" },
        "sensor.delta": { state: "-0.02" },
      },
    };
    await vi.waitFor(() => expect(values()).toEqual([abv, "—", `> -${step}`]));
    for (const scenario of cases) {
      fixture.card.hass = scenario.client;
      await vi.waitFor(() =>
        expect(
          fixture.root
            .querySelector(".report .fermentation-status")
            ?.parentElement?.textContent?.trim(),
        ).toBe(scenario.label),
      );
    }
  },
);

it("marks computed water rows based on the server's plan source", async () => {
  const report = brewReport(1);
  Object.assign(report.volumes, {
    mash_water_l: 40,
    mash_water_source: "plan",
    total_water_l: 48,
    water_yield_pct: 50,
    mash_water_l_per_kg: 8,
    water_l_per_transferred_l: 2,
  });
  report.extract.estimated_pre_boil_water_loss_kg = 7;
  report.extract.estimated_pre_boil_water_loss_kg_per_kg = 1.4;
  const fixture = brewFixture(brewSnapshot(), ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  await fixture.open();
  await fixture.click("Open report");
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("(from plan)"));
  expect(fixture.root.textContent?.match(/\(plan-based estimate\)/g)).toHaveLength(6);
});

it.each([
  {
    beforeHeating: true,
    label: "Before wort heating",
    otherLabel: "Start of boil",
    readings: "readings before wort heating",
    volume: "volume before wort heating",
  },
  {
    beforeHeating: false,
    label: "Start of boil",
    otherLabel: "Before wort heating",
    readings: "start-of-boil readings",
    volume: "start-of-boil volume",
  },
])(
  "labels report checkpoints from the pinned process ($beforeHeating)",
  async ({ beforeHeating, label, otherLabel, readings, volume }) => {
    const report = brewReport(1, {
      start_before_heating: beforeHeating,
      conclusion_issues: [
        {
          conclusion: "extract_mass",
          point: "boil_start",
          reason: "unusable_pair",
          subject: "boil_start_readings",
        },
        {
          conclusion: "evaporation_balance",
          point: "boil_start",
          reason: "missing_fact",
          subject: "boil_start_volume",
        },
      ],
    });
    const fixture = brewFixture(brewSnapshot(), ({ type }) => {
      if (type === "brewery/brews/report") return report;
      throw new Error(String(type));
    });
    await fixture.open();
    await fixture.click("Open report");

    function section(heading: string) {
      return [...fixture.root.querySelectorAll(".report > section")].find(
        (element) => element.querySelector("h3")?.textContent?.trim() === heading,
      );
    }
    await vi.waitFor(() => expect(section("Volume balance")).toBeDefined());
    for (const heading of ["Volume balance", "Efficiency"]) {
      const content = section(heading)?.textContent;
      expect(content).toContain(label);
      expect(content).not.toContain(otherLabel);
    }
    const completeness = fixture.root.querySelector(".report-limitations")?.textContent;
    expect(completeness).toContain(label);
    expect(completeness).not.toContain(otherLabel);
    expect(completeness).toContain(readings);
    expect(completeness).toContain(volume);
  },
);

it.each([
  [
    "en",
    "American Light Lager",
    { edition: 2021, code: "1A", name: "American Light Lager" },
    "American Light Lager · BJCP 1A",
  ],
  [
    "ru",
    "American Light Lager",
    { edition: 2021, code: "1A", name: "American Light Lager" },
    "Американский лёгкий лагер (American Light Lager) · BJCP 1A",
  ],
  ["ru", "Author's light lager", undefined, "Author's light lager"],
] as const)("shows pinned report style in %s (%s)", async (language, name, bjcp, expected) => {
  const batchId = "batch-1";
  const snapshot = completedBrewWithNote(batchId, "Boil sample");
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: batchId,
            recipe_id: "stout",
            recipe_name: "Current recipe",
            planned_at: brewStart,
            status: "active",
            revision: 2,
          },
        ];
      case "brewery/batches/get":
        return {
          batch: {
            id: batchId,
            brew: {
              recipe: {
                beerjson: {
                  ...stout.recipe.beerjson,
                  name: "Pinned recipe",
                  style: { name, category_number: 1, style_letter: "A", style_guide: "BJCP 2021" },
                },
              },
            },
          },
          revision: 1,
          completed_brew: true,
          ...(bjcp && { bjcp_style: bjcp }),
        };
      case "brewery/brews/get":
        return snapshot;
      case "brewery/brews/report":
        return brewReport(1);
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  card.hass = { language, callWS: callWS as HomeAssistant["callWS"] };
  const root = card.shadowRoot!;
  const batch = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  await vi.waitFor(() => expect(batch()).toBeTruthy());
  batch()!.click();
  await vi.waitFor(() => expect(root.querySelector(".batch-actions > ha-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batch-actions > ha-button")!.click();
  await vi.waitFor(() => {
    expect(root.querySelector(".report header h3")?.textContent).toBe("Pinned recipe");
    expect(
      root
        .querySelector(".report header .recipe-heading + div")
        ?.textContent?.trim()
        .replace(/\s+/g, " "),
    ).toBe(expected);
  });
  expect(callWS).not.toHaveBeenCalledWith(expect.objectContaining({ type: "brewery/recipes/get" }));
});

it("keeps the batch visible through a failed brew read and opens it after Retry", async () => {
  const snapshot = brewSnapshot();
  const fixture = brewFixture(snapshot, () => undefined);
  const incomplete = Promise.withResolvers<BrewState>();
  fixture.readBrew.mockReturnValueOnce(incomplete.promise);
  await fixture.openBatch();
  await fixture.click("Open brew");
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  expect(fixture.root.querySelector("ha-spinner")).toBeNull();
  await vi.waitFor(() => expect(fixture.button("Open brew")).toHaveProperty("loading", true));
  expect(fixture.root.querySelector("ha-spinner")).toBeNull();
  incomplete.reject(new Error("Temporary brew read failure"));
  await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  await fixture.click("Retry");
  await vi.waitFor(() => expect(fixture.button("Open log")).toBeTruthy());
  expect(fixture.readBrew).toHaveBeenCalledTimes(2);
});

it.each(["success", "failure", "failed already", "same socket reconnect"] as const)(
  "keeps the newer report request when a late journal read succeeds (%s)",
  async (scenario) => {
    const snapshot = brewSnapshot();
    const results = [Promise.withResolvers<BrewReport>(), Promise.withResolvers<BrewReport>()];
    const readReport = vi
      .fn()
      .mockReturnValueOnce(results[0]!.promise)
      .mockReturnValueOnce(results[1]!.promise);
    const fixture = brewFixture(snapshot, ({ type }) =>
      type === "brewery/brews/report" ? readReport() : undefined,
    );
    await fixture.open();
    const journal = Promise.withResolvers<BrewState>();
    fixture.readBrew.mockReturnValueOnce(journal.promise);
    await fixture.click("Open log");
    await fixture.click("Open report");
    await vi.waitFor(() => expect(readReport).toHaveBeenCalledOnce());
    const spinner = () => fixture.root.querySelector("ha-icon-button ha-spinner");
    await vi.waitFor(() => expect(spinner()).toBeTruthy());

    const reconnect = scenario === "same socket reconnect";
    const failedAlready = scenario === "failed already";
    if (reconnect) {
      fixture.disconnect();
      await fixture.readyWithoutSnapshot();
      fixture.push(snapshot);
      await vi.waitFor(() => expect(readReport).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(spinner()).toBeTruthy());
    } else if (failedAlready) {
      results[0]!.reject(new Error("Report temporarily unavailable"));
      await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
    }

    journal.resolve(snapshot);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fixture.root.querySelector(".stage")).toBeTruthy();
    if (failedAlready) expect(fixture.button("Retry")).toBeTruthy();
    else expect(spinner()).toBeTruthy();

    if (scenario === "failure") {
      results[0]!.reject(new Error("Report temporarily unavailable"));
      await vi.waitFor(() => expect(fixture.button("Retry")).toBeTruthy());
    }
    if (scenario === "failure" || failedAlready) {
      await fixture.click("Retry");
      await vi.waitFor(() => expect(readReport).toHaveBeenCalledTimes(2));
    }
    if (reconnect) results[0]!.resolve(brewReport(snapshot.revision));
    results[scenario === "success" ? 0 : 1]!.resolve(
      brewReport(snapshot.revision, { stage: snapshot.stage }),
    );
    await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
    expect(fixture.button("Retry")).toBeUndefined();
    expect(readReport).toHaveBeenCalledTimes(scenario === "success" ? 1 : 2);
  },
);

it("downloads once from the batch while a report read fails, then retries the report", async ({
  onTestFinished,
}) => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const report = Promise.withResolvers<BrewReport>();
  const exported = Promise.withResolvers<{ name: string; document: string }>();
  const readReport = vi
    .fn()
    .mockReturnValueOnce(report.promise)
    .mockResolvedValueOnce(brewReport(snapshot.revision));
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report-export");
  onTestFinished(() => {
    download.mockRestore();
    createUrl.mockRestore();
  });
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return readReport();
    if (type === "brewery/batches/export") return exported.promise;
    throw new Error(String(type));
  });
  await fixture.openBatch();
  const item = () => fixture.root.querySelector<HTMLElement>('ha-dropdown-item[value="export"]')!;
  await vi.waitFor(() => expect(item()).toHaveProperty("disabled", false));
  selectMenuItem(item());
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  selectMenuItem(item());
  await fixture.click("Brew report");
  await vi.waitFor(() => expect(readReport).toHaveBeenCalledTimes(1));
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  await vi.waitFor(() => expect(fixture.button("Brew report")).toHaveProperty("loading", true));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector("ha-icon-button ha-spinner")).toBeTruthy(),
  );
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(1);
  report.reject(new Error("Temporary report failure"));
  await fixture.click("Retry");
  await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  expect(readReport).toHaveBeenCalledTimes(2);
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(1);
  const status = () => fixture.root.querySelector(".report-title [role=status]");
  expect(status()?.querySelector("ha-spinner")).toBeTruthy();
  expect(status()?.getAttribute("aria-label")).toContain("BeerJSON");
  expect(status()?.getAttribute("aria-busy")).toBe("true");
  exported.resolve({ name: "Dry/stout", document: "{}" });
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(download.mock.contexts[0]).toMatchObject({ download: "Dry_stout — 2026-10-25.json" });
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  expect(fixture.root.querySelectorAll("ha-spinner")).toHaveLength(0);
  expect(status()?.getAttribute("aria-busy")).toBe("false");
});

it.each([
  "report",
  "planning",
  "reconnect",
  "other batch",
  "other connection",
  "revoked access",
] as const)("reports an export failure only in its current batch context (%s)", async (context) => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const exported = Promise.withResolvers<never>();
  const message = "The batch could not be exported.";
  const localize = vi.fn(async () => () => message);
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createUrl = vi.spyOn(URL, "createObjectURL");
  onTestFinished(() => {
    download.mockRestore();
    createUrl.mockRestore();
  });
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return brewReport(snapshot.revision);
    if (type === "brewery/batches/export") return exported.promise;
    throw new Error(String(type));
  });
  fixture.card.hass = { ...fixture.client, loadBackendTranslation: localize };
  if (context === "other batch") {
    const read = fixture.callWS.getMockImplementation()!;
    fixture.callWS.mockImplementation(async (request) => {
      if (request.type === "brewery/batches/get" && request.batch_id === "batch-2")
        return {
          batch: { id: "batch-2", brew: { planned_at: brewStart, recipe_id: "stout" } },
          recipe_name: "Another stout",
          revision: 1,
        };
      const result = await read(request);
      if (request.type === "brewery/batches/list" && Array.isArray(result))
        return [
          ...result,
          {
            batch_id: "batch-2",
            recipe_id: "stout",
            recipe_name: "Another stout",
            status: "planned",
            planned_at: brewStart,
            revision: 1,
          },
        ];
      return result;
    });
  }
  await fixture.openBatch();
  const item = () => fixture.root.querySelector<HTMLElement>('ha-dropdown-item[value="export"]')!;
  await vi.waitFor(() => expect(item()).toHaveProperty("disabled", false));
  selectMenuItem(item());
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
  ).toHaveLength(1);
  if (context !== "planning") {
    await fixture.click("Brew report");
    await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  }
  if (context === "other batch") {
    const back = () => fixture.root.querySelector<HTMLButtonElement>(".navigation ha-button")!;
    back().click();
    await vi.waitFor(() => expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy());
    await fixture.click("Catalog");
    await vi.waitFor(() =>
      expect(fixture.root.querySelectorAll(".batches ha-list-item-button")).toHaveLength(2),
    );
    fixture.root.querySelectorAll<HTMLElement>(".batches ha-list-item-button")[1]!.click();
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("h2")?.textContent).toBe("Another stout"),
    );
  } else if (context === "reconnect") {
    const active = () => fixture.root.querySelector(".report-export[aria-busy=true]");
    expect(active()).toBeTruthy();
    fixture.disconnect();
    await fixture.readyWithoutSnapshot();
    fixture.push(snapshot);
    await nextTick();
    expect(active()).toBeNull();
    expect(
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/batches/export"),
    ).toHaveLength(1);
  } else if (context === "other connection") {
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: fixture.client.connection!.subscribeMessage,
    });
    fixture.card.hass = { ...fixture.client, connection, loadBackendTranslation: localize };
  } else if (context === "revoked access") {
    fixture.card.hass = {
      ...fixture.client,
      user: { is_admin: false },
      loadBackendTranslation: localize,
    };
  }
  exported.reject({
    code: "export_failed",
    translation_key: "export_failed",
    translation_domain: "brewery",
  });
  const error = () =>
    [...fixture.root.querySelectorAll('[role="alert"]')].find((alert) =>
      alert.textContent?.includes(message),
    );
  if (context === "report" || context === "planning") {
    await vi.waitFor(() => expect(error()).toBeTruthy());
    if (context === "report") {
      expect(error()?.textContent).toContain("Export refined BeerJSON");
      expect(
        fixture.root.querySelector(".report-export[aria-busy=true], .report-export ha-spinner"),
      ).toBeNull();
    } else expect(item()).toHaveProperty("disabled", false);
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(error()).toBeUndefined();
    expect(localize).not.toHaveBeenCalled();
  }
  expect(createUrl).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

it("opens a completed catalog batch in Overview and returns through it from the report", async () => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return brewReport(1);
    throw new Error(String(type));
  });
  await fixture.openBatch();
  await vi.waitFor(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  expect(fixture.callWS.mock.calls.some(([r]) => r.type === "brewery/brews/report")).toBe(false);
  await fixture.click("Brew report");
  await vi.waitFor(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew report"));
  await vi.waitFor(() => expect(fixture.root.querySelectorAll(".report h3")).toHaveLength(11));
  expect(
    [...fixture.root.querySelectorAll(".report section h3")].map((h) => h.textContent),
  ).toEqual([
    "Results",
    "Timing",
    "Volume balance",
    "Efficiency",
    "pH",
    "Gravity",
    "Boiling",
    "Cooling",
    "Metrology",
    "Chronology",
  ]);
  expect(fixture.root.querySelector(".report header h3")?.textContent).toBe(
    stout.recipe.beerjson.name,
  );
  const [results, completeness, , volumes, extract] = [
    ...fixture.root.querySelectorAll(".report section"),
  ];
  const cells = [...results.querySelectorAll("dd")].map((cell) => cell.textContent?.trim());
  expect(cells.slice(0, 4)).toEqual(["0 L", "Plan · 19 L", "—", "Plan · 12.9 °P"]);
  const limitations = completeness.querySelector("ha-expansion-panel")!;
  expect(limitations.header).toBe("Analysis limitations");
  expect(limitations.secondary).toContain("1 reason");
  expect(limitations.expanded).toBeFalsy();
  expect(completeness.querySelectorAll("li")).toHaveLength(1);
  expect(completeness.textContent).toContain("Missing data (mash water)");
  expect(volumes.textContent).not.toContain("-1 L");
  expect(extract.textContent).toContain("120 %");
  const stage = fixture.root.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
    ".report-chronology ha-expansion-panel",
  )!;
  expect(stage.expanded).toBe(false);
  stage.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
  await vi.waitFor(() => expect(stage.expanded).toBe(true));
  expect(stage.textContent).toContain("Boil sample");
  expect(stage.querySelector("ha-icon-button")).toBeNull();
  expect(fixture.root.querySelector("form")).toBeNull();
  await fixture.click("Batch details");
  await vi.waitFor(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  await fixture.click("Brew report");
  await fixture.click("Batch");
  await vi.waitFor(() => expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy());
  fixture.root.getElementById("batch-tab-technology")!.click();
  await nextTick();
  await fixture.click("Catalog");
  await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
  await fixture.openBatch();
  await vi.waitFor(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
});

it("keeps the original instruments, events and unavailable reasons separate from the report scale", async () => {
  const entry = {
    id: "sample",
    type: "sample",
    stage: "transfer",
    occurred_at: brewStart,
    checkpoint: "end",
    hydrometer: {
      instrument: "as3_0_25",
      value: { value: 12.345, unit: "brix" },
      temperature: { value: 20, unit: "C" },
    },
    refractometer: { instrument: "kegland_kl25072", value: { value: 13.987, unit: "brix" } },
    ph: { instrument: "ph818", value: { value: 5.432, unit: "pH" } },
  } as const;
  const snapshot = brewSnapshot({
    stage: "transfer",
    journal: [
      {
        stage: "transfer",
        entered_at: brewStart,
        duration_seconds: null,
        entries: [
          { entry, density: { sg: 1.048 }, form: { schema: [], data: {} }, can_delete: true },
          {
            entry: {
              id: "addition",
              type: "top_up_water_added",
              stage: "transfer",
              occurred_at: brewStart,
              volume: {
                volume: { value: 0.1234, unit: "l" },
                temperature: { value: 20, unit: "C" },
              },
            },
            form: { schema: [], data: {} },
            can_delete: true,
          },
          {
            entry: {
              id: "legacy",
              type: "measurement",
              metric: "density",
              stage: "transfer",
              occurred_at: brewObserved,
              value: { value: 1.0578, unit: "sg" },
              instrument: "hydrometer_sg_20c",
              temperature: { value: 29, unit: "C" },
            },
            density: { reason_key: "ui.density.temperature_outside_correction" },
            form: { schema: [], data: {} },
            can_delete: true,
          },
        ],
      },
    ],
  });
  const measured = { plato: 11.7, sg: 1.048 };
  const observedWcf = entry.refractometer.value.value / measured.plato;
  const report = brewReport(1, {
    stage: "transfer",
    density: [
      { occurred_at: brewStart, stage: "transfer", density: measured },
      { occurred_at: brewObserved, stage: "transfer", density: null },
    ],
    ph: [{ occurred_at: brewStart, stage: "transfer", ph: 5.432 }],
    wcf: [
      {
        hydrometer: entry.hydrometer.instrument,
        refractometer: entry.refractometer.instrument,
        applied_wcf: 1.04,
        average: observedWcf,
        minimum: observedWcf,
        maximum: observedWcf,
        delta: observedWcf - 1.04,
        count: 1,
        samples: [
          {
            hydrometer_entry_id: entry.id,
            refractometer_entry_id: entry.id,
            hydrometer_plato: measured.plato,
            refractometer_brix_before_wcf: entry.refractometer.value.value,
            wcf: observedWcf,
            sg_difference: 0.007,
          },
        ],
      },
    ],
  });
  report.extract.fermenters_estimate.density = measured;
  report.extract.target_density = { plato: 12.3, sg: 1.05 };
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  await fixture.open();
  const measurements = fixture.root.querySelector(".measurements");
  expect(measurements?.textContent).toContain("12.345 %");
  expect(measurements?.textContent).toContain("13.987 °Bx");
  await fixture.click("Open log");
  const sampleFacts = Array.from(fixture.root.querySelectorAll(".entry > .sample-detail")).find(
    (facts) => facts.textContent?.includes("13.987 °Bx"),
  );
  expect(sampleFacts?.textContent).toContain("12.345 %");
  await fixture.click("Brew");
  await fixture.click("Open report");

  const gravity = await vi.waitFor(() => {
    const group = fixture.root.querySelector(".scale")?.closest("section");
    expect(group?.querySelector("tbody")).toBeTruthy();
    return group!;
  });
  const details = gravity.querySelector("ha-expansion-panel")!;
  details.expanded = true;
  const [sample, event, invalid] = gravity.querySelectorAll("tbody tr");
  expect(sample.querySelector("td:nth-child(3)")?.textContent).toBe("11.7 °P");
  expect(sample.lastElementChild?.textContent).toContain("12.345 % · 20 °C");
  expect(sample.lastElementChild?.textContent).toContain("13.987 °Bx");
  expect(sample.lastElementChild?.textContent).not.toMatch(/5\.432|SG/);
  expect(event.textContent).toContain("Water top-up");
  expect(event.textContent).toContain("0.1234 L");
  expect(event.querySelector("time")?.dateTime).toBe(brewStart);
  expect(invalid.querySelector("td:nth-child(3)")?.textContent).toBe("—");
  expect(invalid.lastElementChild?.textContent).toContain("1.0578 SG · 29 °C");
  expect(invalid.lastElementChild?.textContent).toContain("outside the correction range");

  const pair = fixture.root.querySelector(".metrology .pairs > li")!;
  expect(pair.querySelector(".pair-heading span")?.textContent).toContain("Transfer");
  expect(pair.querySelector(".pair-heading")?.textContent).not.toContain("2026");
  const sources = [...pair.querySelectorAll(".pair-source")].map((source) =>
    source.textContent?.trim().replace(/\s+/g, " "),
  );
  expect(sources).toEqual(["12.345 % · 20 °C", "13.987 °Bx"]);

  const ph = fixture.root.querySelector('[aria-label="pH"] tbody')!;
  expect(ph.textContent).toContain("5.43");
  expect(ph.textContent).toContain("PH818");
  expect(ph.textContent).not.toMatch(/12\.345|13\.987/);
  for (const [unit, reading, target] of [
    ["SG", "1.048 SG", "1.050 SG"],
    ["°P", "11.7 °P", "12.3 °P"],
  ]) {
    await fixture.click(unit);
    expect(sample.querySelector("td:nth-child(3)")?.textContent).toBe(reading);
    expect(details.querySelector("p")?.textContent).toContain(target);
    expect(gravity.querySelector("ha-expansion-panel")).toBe(details);
    expect(details.expanded).toBe(true);
  }
});

function densityReadingField(name: string, unit: string, labelKey: string) {
  return {
    name,
    label_key: "brew.journal.fields.value",
    selector: {
      number: {
        mode: "box" as const,
        step: "any" as const,
        unit_of_measurement: unit,
        unit_label_key: labelKey,
      },
    },
  };
}

function historicalDensityForm(
  instrument: string,
  hydrometer: string,
  refractometer: string,
  value: number,
  temperature: number,
): BrewState["journal"][number]["entries"][number]["form"] {
  const title = (id: string) => `instruments.${id}.title`;
  return {
    schema: [
      {
        name: "instrument",
        label_key: "brew.journal.fields.instrument",
        selector: {
          select: {
            options: [hydrometer, refractometer].map((id) => ({ value: id, label_key: title(id) })),
          },
        },
      },
      {
        name: "value",
        depends_on: "instrument",
        alternatives: [
          {
            value: hydrometer,
            field: densityReadingField("value", "brix", "units.sugar_mass_fraction"),
          },
          {
            value: refractometer,
            field: densityReadingField("value", "brix", "units.recipe_target.brix"),
          },
        ],
      },
      densityReadingField("temperature", "C", "units.temperature.C"),
    ],
    data: { instrument, value, temperature },
    resets: [{ field: "instrument", targets: ["value", "temperature"] }],
  };
}

it.each([
  ["en", "as2_10_20", "Open log", "Open report", "Brew", "."],
  ["ru", "as3_0_25", "Открыть журнал", "Открыть отчёт", "Варка", ","],
] as const)(
  "shows and edits each selected legacy density scale in %s",
  async (language, hydrometer, log, report, back, decimal) => {
    const optical = "kegland_kl25072";
    const readings = [
      {
        id: "hydro",
        instrument: hydrometer,
        value: 12.345,
        checkpoint: "start",
        occurred_at: brewStart,
        unit: "%",
      },
      {
        id: "optical",
        instrument: optical,
        value: Number("13.987654321098765"),
        checkpoint: "end",
        occurred_at: brewObserved,
        unit: "°Bx",
      },
    ] as const;
    const entries = readings.map(({ id, instrument, value, checkpoint, occurred_at }) => ({
      entry: {
        id,
        instrument,
        type: "measurement" as const,
        metric: "density" as const,
        stage: "boil",
        checkpoint,
        occurred_at,
        value: { value, unit: "brix" as const },
        temperature: { value: 20, unit: "C" as const },
      },
      form: historicalDensityForm(instrument, hydrometer, optical, value, 20),
      can_delete: true,
    }));
    const snapshot = brewSnapshot({
      stage: "boil",
      journal: [{ stage: "boil", entered_at: brewStart, duration_seconds: null, entries }],
    });
    const fixture = brewFixture(
      snapshot,
      ({ type }) => {
        if (type === "brewery/brews/correct_entry") {
          const updated = structuredClone(snapshot);
          updated.revision = 2;
          const corrected = updated.journal[0]!.entries[1]!.entry;
          if (corrected.type === "measurement" && corrected.metric === "density")
            corrected.temperature = { value: 21, unit: "C" };
          return { outcome: "applied", state: updated };
        }
        if (type !== "brewery/brews/report") return undefined;
        return brewReport(2, {
          density: readings.map(({ occurred_at }) => ({
            occurred_at,
            stage: "boil",
            density: { plato: 12.4, sg: 1.05 },
          })),
        });
      },
      language,
    );
    const primary = ({ value, unit }: (typeof readings)[number]) =>
      `${String(value).replace(".", decimal)} ${unit}`;
    await fixture.open();
    for (const reading of readings) {
      expect(fixture.root.querySelector(".measurements")?.textContent).toContain(primary(reading));
    }
    await fixture.click(log);
    for (const reading of readings) {
      const row = Array.from(fixture.root.querySelectorAll(".entry")).find((element) =>
        element.textContent?.includes(primary(reading)),
      );
      expect(row).toBeDefined();
      const edit = row!.querySelector<HTMLElement>("ha-icon-button")!;
      edit.click();
      await nextTick();
      expect(fixture.input("value").value).toBe(
        language === "ru" ? String(reading.value).replace(".", ",") : String(reading.value),
      );
      expect(fixture.input("value").closest(".decimal")?.querySelector(".unit")?.textContent).toBe(
        reading.unit,
      );
      if (reading.id === "optical") {
        fixture.enter("temperature", "21");
        await fixture.click(language === "ru" ? "Сохранить запись" : "Save entry");
        expect(fixture.callWS).toHaveBeenLastCalledWith({
          type: "brewery/brews/correct_entry",
          batch_id: "batch-1",
          entry_id: "optical",
          expected_revision: 1,
          values: { instrument: optical, value: reading.value, temperature: 21 },
        });
      } else {
        await fixture.click(language === "ru" ? "Отмена" : "Cancel");
      }
      await vi.waitFor(() => {
        expect(fixture.root.querySelector("form")).toBeNull();
        expect(fixture.root.activeElement).toBe(edit);
        if (reading.id === "optical") {
          expect(row!.querySelector(".readings")?.textContent).toContain("21 °C");
        }
      });
    }
    await fixture.click(back);
    await fixture.click(report);
    await vi.waitFor(() => {
      const table = fixture.root
        .querySelector(".scale")
        ?.closest("section")
        ?.querySelector("tbody");
      for (const reading of readings) expect(table?.textContent).toContain(primary(reading));
      expect(table?.textContent).toContain(`12${decimal}4 °P`);
    });
  },
);

it("renders each paired reading and invalidates only the broken link in a new revision", async () => {
  const observations: BrewState["journal"][number]["entries"] = [];
  for (const [id, opticalInstrument, hydro, optical] of [
    ["1", "optical_a", 12.345, 13.987],
    ["2", "optical_a", 10.123, 10.6],
    ["3", "optical_b", 14.456, 15.678],
  ] as const) {
    observations.push(
      {
        entry: {
          id: `hydro-${id}`,
          type: "measurement",
          stage: "boil",
          metric: "density",
          occurred_at: brewStart,
          instrument: "hydro_a",
          value: { value: hydro, unit: "brix" },
          temperature: { value: 20, unit: "C" },
        },
        density:
          id === "1"
            ? { sg: 1.05, warning_key: "ui.density.outside_recommended_temperature" }
            : undefined,
        form: historicalDensityForm("hydro_a", "hydro_a", opticalInstrument, hydro, 20),
        can_delete: true,
      },
      {
        entry: {
          id: `optical-${id}`,
          type: "measurement",
          stage: "boil",
          metric: "density",
          occurred_at: id === "1" ? brewObserved : brewStart,
          checkpoint: id === "1" ? "end" : undefined,
          instrument: opticalInstrument,
          value: { value: optical, unit: "brix" },
          temperature: { value: 22, unit: "C" },
          paired_with: `hydro-${id}`,
        },
        form: historicalDensityForm(opticalInstrument, "hydro_a", opticalInstrument, optical, 22),
        can_delete: true,
      },
    );
  }
  const firstPair = {
    hydrometer_entry_id: "hydro-1",
    refractometer_entry_id: "optical-1",
    hydrometer_plato: 12.4,
    refractometer_brix_before_wcf: 12.37 * 1.04,
    wcf: 1.0887,
    sg_difference: -0.002,
  };
  const secondPair = {
    hydrometer_entry_id: "hydro-2",
    refractometer_entry_id: "optical-2",
    hydrometer_plato: 10.6 / 1.04,
    refractometer_brix_before_wcf: 10.6,
    wcf: 1.06,
    sg_difference: 0,
  };
  const thirdPair = {
    hydrometer_entry_id: "hydro-3",
    refractometer_entry_id: "optical-3",
    hydrometer_plato: 14.5,
    refractometer_brix_before_wcf: 14.53 * 1.03,
    wcf: 1.02,
    sg_difference: 0.001,
  };
  const remainingGroup = {
    hydrometer: "hydro_a",
    refractometer: "optical_a",
    applied_wcf: 1.04,
    average: 1.06,
    delta: 0.02,
    minimum: 1.06,
    maximum: 1.06,
    count: 1,
    samples: [secondPair],
  };
  const otherGroup = {
    hydrometer: "hydro_a",
    refractometer: "optical_b",
    applied_wcf: 1.03,
    average: 1.02,
    delta: -0.01,
    minimum: 1.02,
    maximum: 1.02,
    count: 1,
    samples: [thirdPair],
  };
  let report = brewReport(1, {
    wcf: [
      {
        ...remainingGroup,
        samples: [firstPair, secondPair],
        count: 2,
        average: 1.07435,
        delta: 0.03435,
        maximum: 1.0887,
      },
      otherGroup,
    ],
  });
  const state = (revision: number, entries: typeof observations) =>
    brewSnapshot({
      revision,
      journal: [{ stage: "boil", entered_at: brewStart, duration_seconds: 60, entries }],
    });
  const fixture = brewFixture(
    state(1, observations),
    ({ type }) => {
      if (type === "brewery/brews/report") return report;
      throw new Error(String(type));
    },
    "ru",
    "comma_decimal",
  );
  await fixture.open();
  await fixture.click("Открыть отчёт");
  const section = () => fixture.root.querySelector(".metrology");
  const groups = () => Array.from(section()?.querySelectorAll(".instrument-group") ?? []);
  const text = (element: Element) => element.textContent?.trim();
  const stats = (group: Element) => Array.from(group.querySelectorAll(":scope > dl > dd"), text);
  const rows = (group: Element) =>
    Array.from(group.querySelectorAll(".pairs > li"), (row) => ({
      heading: text(row.querySelector(".pair-heading strong")!),
      values: Array.from(row.querySelectorAll(".pair-value"), text),
      sources: Array.from(row.querySelectorAll(".pair-source"), (source) =>
        Array.from(source.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent)
          .join("")
          .replace(/\s+/g, " ")
          .trim(),
      ),
      context: Array.from(row.querySelectorAll(".pair-heading span, .pair-context"), text),
    }));
  await vi.waitFor(() => expect(groups()).toHaveLength(2));
  const [first, other] = groups();
  expect(text(first!.querySelector("h4")!)).toBe("hydro_a / optical_a");
  expect(text(other!.querySelector("h4")!)).toBe("hydro_a / optical_b");
  expect(stats(first!)).toEqual(["1.040", "1.074", "1.060–1.089", "2"]);
  expect(stats(other!)).toEqual(["1.030", "1.020", "1.020–1.020", "1"]);
  expect(rows(first!)[0]).toMatchObject({
    heading: "Пара #1",
    values: ["12.4 °P", "12.9 °Bx", "1.089", "> -0.1 °P"],
    sources: ["12.345 % · 20 °C", "13.987 °Bx · 22 °C"],
  });
  const distinctContexts = rows(first!)[0]!.context;
  expect(distinctContexts).toEqual(["Кипячение", "Кипячение · Конец"]);
  expect(rows(first!)[1]!.context).toHaveLength(1);
  expect(rows(first!)).toHaveLength(2);
  const warning = first!.querySelector('[data-code="ui.density.outside_recommended_temperature"]');
  expect(warning?.closest(".pair-instrument")?.querySelector("dt")?.textContent).toBe("Ареометр");
  expect(warning?.textContent).toContain("°t вне рекомендуемого диапазона");
  expect(first!.querySelectorAll(".pair-metric")).toHaveLength(4);
  expect(rows(other!)[0]?.values.at(-1)).toBe("< +0.1 °P");
  const details = first!.querySelector("ha-expansion-panel")!;
  const summary = details.shadowRoot!.querySelector("button")!;
  expect(details.expanded).toBe(false);
  details.expanded = true;
  summary.focus();
  expect(first!.querySelector("figure")?.getAttribute("aria-label")).toContain(
    "Согласованность приборов",
  );

  const unlink = (row: (typeof observations)[number]) => {
    if (row.entry.type !== "measurement" || !("paired_with" in row.entry)) return row;
    const { paired_with: _link, ...entry } = row.entry;
    return { ...row, entry };
  };
  report = brewReport(2, { wcf: [remainingGroup, otherGroup] });
  const revised = observations.map((row) => {
    if (row.entry.id === "optical-1") return unlink(row);
    return row;
  });
  fixture.push(state(2, revised));
  await vi.waitFor(() =>
    expect(stats(groups()[0]!)).toEqual(["1.040", "1.060", "1.060–1.060", "1"]),
  );
  expect(groups()).toHaveLength(2);
  const [updated, unaffected] = groups();
  expect(rows(updated!)).toHaveLength(1);
  expect(rows(updated!)[0]).toMatchObject({
    heading: "Пара #1",
    values: ["10.2 °P", "10.6 °Bx", "1.060", "0 °P"],
    sources: ["10.123 % · 20 °C", "22 °C"],
  });
  expect(updated!.querySelector("ha-expansion-panel")).toBe(details);
  expect(details.expanded).toBe(true);
  expect(details.shadowRoot?.activeElement).toBe(summary);
  expect(stats(unaffected!)).toEqual(["1.030", "1.020", "1.020–1.020", "1"]);
  expect(rows(unaffected!)).toHaveLength(1);
  expect(rows(unaffected!)[0]?.values.at(-1)).toBe("< +0.1 °P");

  report = brewReport(3, {
    wcf: [
      {
        ...otherGroup,
        samples: [
          {
            ...thirdPair,
            refractometer_entry_id: "missing-optical-source",
            refractometer_brix_before_wcf: 14.7 * 1.03,
          },
        ],
      },
    ],
  });
  fixture.push(state(3, observations.map(unlink)));
  await vi.waitFor(() => expect(groups()).toHaveLength(1));
  expect(rows(groups()[0]!)[0]).toMatchObject({
    values: ["14.5 °P", "15.1 °Bx", "1.020", "+0.2 °P"],
    sources: ["14.456 % · 20 °C", "—"],
  });

  report = brewReport(4);
  fixture.push(state(4, observations.map(unlink)));
  await vi.waitFor(() => expect(section()?.textContent).toContain("Нет пригодных пар измерений"));
  expect(section()?.querySelector("figure")).toBeNull();
  expect(section()?.querySelector(".pairs")).toBeNull();
});

it("loads an analytical snapshot, ignores stale revisions and retries a refused report", async () => {
  const reports: ReturnType<typeof Promise.withResolvers<BrewReport>>[] = [];
  const fixture = brewFixture(
    brewSnapshot(),
    ({ type }) => {
      if (type !== "brewery/brews/report") throw new Error(String(type));
      const reply = Promise.withResolvers<BrewReport>();
      reports.push(reply);
      return reply.promise;
    },
    "ru",
  );
  await fixture.open();
  await fixture.click("Открыть отчёт");
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(fixture.root.querySelector(".report")).toBeNull();
  reports[0]!.resolve(brewReport(1, { stage: "lautering" }));
  await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  fixture.push(brewSnapshot({ revision: 2 }));
  await vi.waitFor(() => expect(reports).toHaveLength(2));
  const article = fixture.root.querySelector(".report")!;
  const busy = () => article.closest("ha-card")?.getAttribute("aria-busy");
  const stale = () => article.querySelector(".report-status span:not([aria-hidden])");
  expect(busy()).toBe("true");
  expect(stale()).toBeNull();
  expect(article.textContent).not.toContain("Отчёт обновляется");
  reports[1]!.reject(new Error("report unavailable"));
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(stale()?.textContent).toContain("Отчёт устарел");
  expect(busy()).toBe("false");
  await fixture.click("Повторить");
  await vi.waitFor(() => expect(reports).toHaveLength(3));
  expect(busy()).toBe("true");
  reports[2]!.resolve(brewReport(2, { stage: "lautering" }));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Промежуточный отчёт"),
  );
  await vi.waitFor(() => expect(busy()).toBe("false"));
  expect(stale()).toBeNull();
  expect(fixture.root.querySelector(".report")).toBe(article);
  await fixture.click("Журнал варки");
  fixture.push(brewSnapshot({ revision: 3 }));
  await fixture.click("Отчёт");
  await vi.waitFor(() => expect(reports).toHaveLength(4));
  reports[3]!.resolve(brewReport(3, { stage: "lautering", elapsed_seconds: 600 }));
  await vi.waitFor(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
});

it.each([true, false])(
  "restores report focus when its focused limitations panel disappears (left: %s)",
  async (left) => {
    const reports: ReturnType<typeof Promise.withResolvers<BrewReport>>[] = [];
    const fixture = brewFixture(brewSnapshot(), ({ type }) => {
      if (type !== "brewery/brews/report") throw new Error(String(type));
      const reply = Promise.withResolvers<BrewReport>();
      reports.push(reply);
      return reply.promise;
    });
    await fixture.open();
    await fixture.click("Open report");
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    reports[0]!.resolve(brewReport(1));
    const panel = await vi.waitFor(() => {
      const current = fixture.root.querySelector(".report-limitations ha-expansion-panel");
      expect(current).toBeTruthy();
      return current!;
    });
    const nested = panel.shadowRoot!.querySelector("button")!;
    nested.focus();
    expect(panel.shadowRoot!.activeElement).toBe(nested);
    fixture.push(brewSnapshot({ revision: 2 }));
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    expect(fixture.root.querySelector(".report-limitations ha-expansion-panel")).toBe(panel);
    expect(panel.shadowRoot!.activeElement).toBe(nested);
    const heading = fixture.root.querySelector(".report header h3");
    const back = fixture.button("Brew")!;
    if (left) back.focus();
    reports[1]!.resolve(brewReport(2, { conclusion_issues: [] }));
    await vi.waitFor(() => expect(fixture.root.querySelector(".report-limitations")).toBeNull());
    expect(fixture.root.activeElement).toBe(left ? back : heading);
  },
);

it("system Back restores the brew screen after its interim report becomes final", async ({
  onTestFinished,
}) => {
  const original = history.state;
  const push = vi.spyOn(history, "pushState");
  onTestFinished(() => {
    push.mockRestore();
    history.replaceState(original, "");
  });

  const endedAt = "2026-12-19T20:17:42Z";
  const calendarTime = () => fixture.root.querySelector<HTMLTimeElement>(".report header time");
  let report = brewReport(1, { stage: "lautering" });
  const fixture = brewFixture(brewSnapshot(), ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  fixture.card.setConfig({ navigation_history: true });
  await fixture.open();
  const brewPosition = history.state;
  await fixture.click("Open report");
  const reportPosition = history.state;
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Interim report"),
  );

  expect(calendarTime()?.dateTime).toBe(brewSnapshot().started_at);
  report = brewReport(2);
  fixture.push(brewSnapshot({ stage: "completed", revision: 2, stage_started_at: endedAt }));
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(fixture.root.querySelector(".report header")?.textContent).not.toContain("Interim report");
  expect(calendarTime()?.dateTime).toBe(endedAt);

  history.back();
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
  );
  expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
  expect(history.state).toEqual(brewPosition);
  expect(fixture.root.querySelector(".report")).toBeNull();

  history.forward();
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(history.state).toEqual(reportPosition);
  expect(push).toHaveBeenCalledTimes(3);

  history.go(-3);
  await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
});

it.each([true, false])(
  "finishing on the brew screen after system Back reuses the forward report entry (warn: %s)",
  async (warn) => {
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
    const original = history.state;
    onTestFinished(() => history.replaceState(original, ""));

    const active = brewSnapshot({
      stage: "transfer",
      commands: [
        {
          kind: "transition",
          name: "finish_brew",
          to: "completed",
          skipped_actions: warn ? ["measure_transfer_readings"] : [],
        },
      ],
    });
    const revision = (rev: number) => ({ ...active, revision: rev });
    const completed = brewSnapshot({ stage: "completed", revision: 3 });
    let attempts = 0;
    let report = brewReport(1, { stage: "transfer" });
    const fixture = brewFixture(active, ({ type, confirm_skips, expected_revision }) => {
      if (type === "brewery/brews/report") return report;
      if (type === "brewery/brews/execute") {
        if (warn && !confirm_skips)
          return {
            outcome: "confirmation_required",
            state: revision(Number(expected_revision)),
            skipped_actions: warn ? ["measure_transfer_readings"] : [],
          };
        attempts++;
        if (attempts === 1) return { outcome: "revision_conflict", state: revision(2) };
        if (attempts === 2)
          throw { code: "brew_action_unavailable", translation_domain: "brewery" };
        report = brewReport(3);
        fixture.push(completed);
        return { outcome: "applied", state: completed };
      }
      throw new Error(String(type));
    });
    fixture.card.setConfig({ navigation_history: true });
    await fixture.open();
    const brewPosition = history.state;
    await fixture.click("Open report");
    const reportPosition = history.state;
    const length = history.length;
    const expectFinalReport = () =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed");
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Interim report"),
    );

    history.back();
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Transfer to fermenters"),
    );
    expect(history.state).toEqual(brewPosition);
    const writes = () =>
      fixture.callWS.mock.calls
        .map(([request]) => request)
        .filter(({ action }) => action === "finish_brew");
    const finish = async () => {
      await fixture.click("Finish brew day");
      if (warn) {
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        dialogButton(dialog(), "Finish stage")!.click();
      }
    };
    if (warn) {
      await fixture.click("Finish brew day");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      dialogButton(dialog(), "Cancel")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(writes()).toHaveLength(1);
      expect(writes()[0]).not.toHaveProperty("confirm_skips");
    }
    for (const attempt of [1, 2]) {
      await finish();
      if (attempt === 2 && warn) {
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        expect(fixture.root.querySelector(".report")).toBeNull();
        dialogButton(dialog(), "Cancel")!.click();
        await vi.waitFor(() => expect(dialog()).toBeNull());
      }
      await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
      expect(attempts).toBe(attempt);
      expect(fixture.root.querySelector(".report")).toBeNull();
      expect(history.state).toEqual(brewPosition);
    }
    await finish();
    await vi.waitFor(expectFinalReport);
    const request = (revision: number) => ({
      type: "brewery/brews/execute",
      batch_id: active.batch_id,
      expected_revision: revision,
      action: "finish_brew",
    });
    const revisions = [1, 2, 2];
    expect(writes()).toEqual(
      warn
        ? [
            request(1),
            ...revisions.flatMap((revision) => [
              request(revision),
              { ...request(revision), confirm_skips: true },
            ]),
          ]
        : revisions.map(request),
    );
    expect(dialog()).toBeNull();
    expect(history.state).toEqual(reportPosition);
    expect(history.length).toBe(length);

    history.back();
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
    );
    expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
    expect(fixture.root.querySelector(".report")).toBeNull();
    expect(history.state).toEqual(brewPosition);

    history.forward();
    await vi.waitFor(expectFinalReport);
    expect(history.state).toEqual(reportPosition);
    history.go(-3);
    await vi.waitFor(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
  },
);

it("isolates an outstanding report read after navigating to another batch", async ({
  onTestFinished,
}) => {
  const reportA = Promise.withResolvers<BrewReport>();
  const reportB = Promise.withResolvers<BrewReport>();
  function data(batchId: string, liters: number, efficiency: number, note: string) {
    const report = brewReport(1, { batch_id: batchId });
    report.volumes.transferred_l = liters;
    report.extract.fermenters_estimate.efficiency_pct = efficiency;
    return { report, state: completedBrewWithNote(batchId, note) };
  }
  const a = data("batch-1", 27, 62, "Batch A boil note");
  const b = data("batch-2", 31, 78, "Batch B boil note");
  const callWS = vi.fn(
    async ({ type, batch_id }: { type: string; batch_id: string }): Promise<unknown> => {
      const isA = batch_id === "batch-1";
      if (type === "brewery/brews/get") return isA ? a.state : b.state;
      if (type === "brewery/brews/report") return isA ? reportA.promise : reportB.promise;
      return [];
    },
  );
  const navigation = createCardNavigation();
  navigation.push({ name: "report", batchId: "batch-1", recipeName: "Batch A" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(Card, {
    hass: { language: "en", callWS },
    navigation,
    back: navigation.back,
  });
  app.mount(root);
  onTestFinished(() => app.unmount());
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/brews/report", batch_id: "batch-1" }),
  );
  navigation.push({ name: "report", batchId: "batch-2", recipeName: "Batch B" });
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/brews/report", batch_id: "batch-2" }),
  );
  reportB.resolve(b.report);
  await vi.waitFor(() =>
    expect(
      root.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
        ".report-chronology ha-expansion-panel",
      ),
    ).toBeTruthy(),
  );
  const stage = root.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
    ".report-chronology ha-expansion-panel",
  )!;
  stage.dispatchEvent(new CustomEvent("expanded-changed", { detail: { expanded: true } }));
  function expectBatchB() {
    const view = root.querySelector(".report");
    expect(view?.querySelector("header h3")?.textContent).toBe("Batch B");
    expect(view?.textContent).toContain("31 L");
    expect(view?.textContent).toContain("78 %");
    const timeline = view?.querySelector<HTMLElementTagNameMap["ha-expansion-panel"]>(
      ".report-chronology ha-expansion-panel",
    );
    expect(timeline?.expanded).toBe(true);
    expect(timeline?.textContent).toContain("Batch B boil note");
    expect(view?.textContent).not.toContain("27 L");
    expect(view?.textContent).not.toContain("62 %");
    expect(view?.textContent).not.toContain("Batch A boil note");
  }
  await vi.waitFor(expectBatchB);
  reportA.resolve(a.report);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expectBatchB();
});

it("retries the pinned recipe independently and discards late recipes across navigation and HA loss", async () => {
  const snapshot = (id: string) => completedBrewWithNote(id, id);
  const pending: {
    id: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }[] = [];
  const callWS = vi.fn(async ({ type, batch_id }: { type: string; batch_id: string }) => {
    if (type === "brewery/brews/get") return snapshot(batch_id);
    if (type === "brewery/brews/report") return brewReport(1, { batch_id });
    if (type !== "brewery/batches/get") throw new Error(type);
    const reply = Promise.withResolvers<unknown>();
    pending.push({ id: batch_id, resolve: reply.resolve, reject: reply.reject });
    return reply.promise;
  });
  const reply = (id: string, name: string, style: string) => ({
    batch: { id, brew: { recipe: { beerjson: { name, style: { name: style } } } } },
  });
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async (
      callback: (state: BrewState) => void,
      request: { batch_id: string },
    ) => {
      callback(snapshot(request.batch_id));
      return async () => {};
    },
  });
  const client = {
    language: "en",
    callWS: callWS as HomeAssistant["callWS"],
    connection: connection as unknown as HomeAssistant["connection"],
  };
  const hass = shallowRef<HomeAssistant | undefined>(client);
  const navigation = createCardNavigation();
  navigation.push({ name: "report", batchId: "a" });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(() => h(Card, { hass: hass.value, navigation, back: navigation.back }));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });

  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a"]));
  navigation.push({ name: "report", batchId: "b" });
  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b"]));
  pending[1].reject(new Error("Refused recipe"));
  const alert = () => root.querySelector(".report header ha-alert");
  await vi.waitFor(() => expect(alert()?.textContent).toContain("Could not load the recipe"));
  expect(root.querySelector(".summary-grid")?.textContent).toContain("19 L");
  alert()!.querySelector<HTMLElement>("ha-button")!.click();
  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b", "b"]));
  pending[2].resolve(reply("b", "Pinned B", "Porter"));
  const header = () => root.querySelector(".report header")?.textContent;
  await vi.waitFor(() => expect(header()).toContain("Porter"));
  expect(header()).toContain("Pinned B");
  expect(alert()).toBeNull();
  pending[0].resolve(reply("a", "Pinned A", "Pilsner"));
  await nextTick();
  expect(header()).not.toContain("Pilsner");
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report")).toHaveLength(2);

  hass.value = undefined;
  await vi.waitFor(() =>
    expect(root.querySelector(".report-status")?.textContent).toContain("out of date"),
  );
  expect(header()).toContain("Pinned B");
  hass.value = client;
  await vi.waitFor(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b", "b", "b"]));
  pending[3].resolve(reply("b", "Pinned B", "Porter"));
  await vi.waitFor(() => expect(header()).toContain("Pinned B"));
  expect(header()).toContain("Porter");
});

function currentBatch(batchId: string): ActiveBrewEntry {
  return {
    batch_id: batchId,
    recipe_id: "stout",
    recipe_name: batchId,
    started_at: brewStart,
  };
}

function currentFixture(initial: BrewState[], active: ActiveBrewEntry[]) {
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

function currentRows(card: CardElement) {
  return card.shadowRoot!.querySelectorAll<HTMLElement>(".current-brews ha-list-item-button");
}

function currentButton(card: CardElement, label: string) {
  return Array.from(card.shadowRoot!.querySelectorAll<HTMLElement>("button, ha-button")).find(
    (item) => item.textContent?.trim() === label,
  );
}

it("opens a newly started sole brew from the live empty state", async () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({ type: "brewery-current-brew-card" }),
  );
  const fixture = currentFixture([brewSnapshot()], []);
  const card = fixture.mount();
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("No active brews"));
  fixture.publish([currentBatch("batch-1")]);
  await vi.waitFor(() =>
    expect(card.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging"),
  );
  await vi.waitFor(() => expect(fixture.lists.size).toBe(0));
  fixture.publish([currentBatch("batch-1"), currentBatch("batch-2")]);
  await nextTick();
  expect(card.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  currentButton(card, "Brews")!.click();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
  fixture.publish([]);
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("No active brews"));
  expect(currentButton(card, "Refresh")).toBeUndefined();
  expect(fixture.lists.size).toBe(1);
  expect(fixture.callWS.mock.calls).toEqual([[{ type: "brewery/brews/get", batch_id: "batch-1" }]]);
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
  await vi.waitFor(() => expect(currentButton(card, "Finish brew day")).toBeTruthy());
  currentButton(card, "Finish brew day")!.click();
  await vi.waitFor(() =>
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
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  currentButton(card, "Brews")!.click();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
});

it("keeps current-brew focus through Retry, membership changes and disconnect", async () => {
  const first = currentBatch("batch-1");
  const second = currentBatch("batch-2");
  const fixture = currentFixture([], [first, second]);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  fixture.lists.values().next().value!({ brews: null });
  await vi.waitFor(() => expect(currentButton(card, "Retry")).toBeTruthy());
  currentButton(card, "Retry")!.focus();
  currentButton(card, "Retry")!.click();
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(fixture.lists.size).toBe(1);

  const [removed, remaining] = currentRows(card);
  removed.tabIndex = remaining.tabIndex = 0;
  remaining.focus();
  fixture.publish([second, first]);
  await nextTick();
  expect(root.activeElement).toBe(remaining);
  removed.focus();
  fixture.publish([second]);
  await vi.waitFor(() => expect(root.activeElement).toBe(remaining));
  fixture.publish([]);
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector(".empty-heading")));

  fixture.lists.values().next().value!({ brews: null });
  await vi.waitFor(() => expect(currentButton(card, "Retry")).toBeTruthy());
  currentButton(card, "Retry")!.focus();
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector("h2")));
  expect(fixture.lists.size).toBe(0);
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(root.querySelector(".empty-heading")).toBeTruthy());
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
    await vi.waitFor(() => expect(currentButton(card, "Retry")).toBeTruthy());
    currentButton(card, "Retry")!.focus();
    fixture.socket.connected = false;
    fixture.socket.dispatchEvent(new Event("disconnected"));
    await vi.waitFor(() => expect(root.activeElement?.localName).toBe("h2"));
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    fixture.socket.dispatchEvent(new Event("ready"));
    await vi.waitFor(() => {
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
    await vi.waitFor(() => expect(root.querySelector(".initial")).toBeNull());
    const target = outcome === "empty" ? ".empty-heading" : "h2";
    if (outcome === "outside") expect(root.activeElement).toBeNull();
    else await vi.waitFor(() => expect(root.activeElement?.matches(target)).toBe(true));
  },
);

it("auto-opens the next sole brew after a previously selected batch disappears", async () => {
  const fixture = currentFixture(
    [brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("missing"), currentBatch("batch-2")],
  );
  const card = fixture.mount();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(2));
  currentRows(card)[0]!.click();
  fixture.publish([]);
  await vi.waitFor(() =>
    expect(card.shadowRoot!.querySelector(".empty-heading")?.textContent).toContain(
      "No active brews",
    ),
  );
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(1));
  expect(fixture.lists.size).toBe(0);
});

it("keeps the selected report and isolates other active brews", async () => {
  const fixture = currentFixture(
    [brewSnapshot(), brewSnapshot({ batch_id: "batch-2" })],
    [currentBatch("batch-1"), currentBatch("batch-2")],
  );
  const first = fixture.mount();
  const second = fixture.mount();
  await vi.waitFor(() => {
    expect(currentRows(first)).toHaveLength(2);
    expect(currentRows(second)).toHaveLength(2);
  });
  currentRows(first)[0]!.click();
  currentRows(second)[1]!.click();
  await vi.waitFor(() => {
    expect(fixture.states.get("batch-1")?.size).toBe(1);
    expect(fixture.states.get("batch-2")?.size).toBe(1);
    expect(fixture.lists.size).toBe(0);
  });
  const completed = brewSnapshot({ stage: "completed", revision: 2 });
  fixture.push(completed);
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() =>
    expect(first.shadowRoot!.querySelector(".report header h3")?.textContent).toBe("batch-1"),
  );
  expect(second.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  const late = fixture.states.get("batch-1")!.values().next().value!;
  currentButton(first, "Brews")!.click();
  await vi.waitFor(() => expect(currentRows(first)).toHaveLength(1));
  fixture.publish([currentBatch("batch-2"), currentBatch("batch-3")]);
  await vi.waitFor(() => expect(currentRows(first)).toHaveLength(2));
  fixture.publish([currentBatch("batch-2")]);
  await vi.waitFor(() => expect(currentRows(first)).toHaveLength(1));
  currentRows(first)[0]!.click();
  await vi.waitFor(() => expect(fixture.states.get("batch-2")?.size).toBe(2));
  late(completed);
  await nextTick();
  expect(first.shadowRoot!.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  expect(first.shadowRoot!.querySelector(".report")).toBeNull();
  first.remove();
  second.remove();
  await vi.waitFor(() => {
    expect(fixture.states.get("batch-1")?.size).toBe(0);
    expect(fixture.states.get("batch-2")?.size).toBe(0);
    expect(fixture.lists.size).toBe(0);
  });
});

it("shows read errors and ignores stale subscription events after reconnect", async () => {
  const fixture = currentFixture([], []);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  const stale = fixture.lists.values().next().value!;
  stale({ brews: null });
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy());
  expect(root.textContent).not.toContain("No active brews");
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(root.textContent).toContain("No active brews"));
  stale({ brews: [currentBatch("stale")] });
  await nextTick();
  expect(root.textContent).toContain("No active brews");
  expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
  card.remove();
  fixture.socket.dispatchEvent(new Event("ready"));
  expect(fixture.subscribeMessage).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(fixture.lists.size).toBe(0));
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
  await vi.waitFor(() => expect(heading()).toBe("Lautering and sparging"));
  const position = history.state;
  history.back();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
  expect(heading()).toBe("Current brew");
  history.forward();
  await vi.waitFor(() => expect(heading()).toBe("Lautering and sparging"));
  expect(history.state).toEqual(position);
  card.remove();
  document.body.append(card);
  await vi.waitFor(() => expect(heading()).toBe("Lautering and sparging"));
  history.back();
  await vi.waitFor(() => expect(currentRows(card)).toHaveLength(1));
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
    await vi.waitFor(() => expect(currentRows(first)).toHaveLength(2));
    const key = sessionKey(user, location.pathname, "brewery-current-brew-card");
    onTestFinished(() => sessionStorage.removeItem(key));
    const saved = () => JSON.parse(sessionStorage.getItem(key)!);
    scroller.scrollTop = 320;
    window.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(saved()?.entries[0]?.context?.scroll).toBe(320));
    currentRows(first)[1]!.click();
    await vi.waitFor(() => expect(currentButton(first, "Finish brew day")).toBeTruthy());
    if (screen === "report") {
      currentButton(first, "Finish brew day")!.click();
      await vi.waitFor(() => expect(first.shadowRoot!.querySelector(".report")).toBeTruthy());
    }

    const selected = history.state;
    expect(saved().entries.map((entry: { screen: { name: string } }) => entry.screen.name)).toEqual(
      ["catalog", screen],
    );
    first.remove();
    const restored = fixture.mount(true, { user, language: "ru" });
    const root = restored.shadowRoot!;
    const section = screen === "report" ? ".report" : ".stage";
    await vi.waitFor(() => expect(root.querySelector(section)).toBeTruthy());
    expect(root.querySelector(section)).not.toBe(first.shadowRoot!.querySelector(section));
    expect(history.state).toEqual(selected);
    expect(currentRows(restored)).toHaveLength(0);
    const returnButton = currentButton(restored, "Варки")!;
    expect(returnButton).toHaveProperty("accessibleLabel", "Вернуться к списку активных варок");

    const subscriptions = fixture.subscribeMessage.mock.calls.filter(
      ([, request]) => request.type === "brewery/brews/subscribe",
    ).length;
    returnButton.click();
    await vi.waitFor(() => {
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

function preparationSnapshot() {
  const operation = {
    kind: "action",
    name: "prepare_brewery",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } satisfies BrewState["commands"][number];
  const transition = {
    kind: "transition",
    name: "start_mash_water_heating",
    to: "mash_water_heating",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  return brewSnapshot({
    stage: "preparation",
    sparge: null,
    stage_program: {
      mash_water: { value: 21, unit: "l" },
      heating_temperature: { value: 73, unit: "C" },
      mash: {
        seconds: 2700,
        rests: [{ name: "Saccharification", seconds: 2700, temperature: { value: 65, unit: "C" } }],
      },
      boil: {
        seconds: 3600,
        additions: [
          {
            kind: "miscellaneous",
            index: 1,
            name: "Whirlfloc",
            number: 1,
            command: "add_miscellaneous",
            phase: "boil",
            temperature: null,
            step: null,
            step_offset_seconds: null,
            amount: { value: 1, unit: "unit" },
            from_start_seconds: 3000,
            to_end_seconds: 600,
          },
        ],
      },
    },
    commands: [operation, transition],
  });
}

it("opens the same readiness program from the catalog and the current brew card", async () => {
  const snapshot = preparationSnapshot();
  const program = snapshot.stage_program!;
  program.mash!.seconds = 5400;
  program.mash!.rests[0]!.seconds = 5400;
  program.boil!.seconds = 4500;
  const base = program.boil!.additions[0]!;
  program.boil!.additions = [
    { name: "Magnum", mass: (20 * 19) / 22, start: 15, end: 60 },
    { name: "Cascade", mass: (25 * 19) / 22, start: 45, end: 30 },
    { name: "Centennial", mass: (15 * 19) / 22, start: 70, end: 5 },
  ].map(({ name, mass, start, end }, index) => ({
    ...base,
    kind: "hop",
    command: "add_hop",
    index,
    number: index + 1,
    name,
    amount: { value: mass, unit: "g" },
    from_start_seconds: start * 60,
    to_end_seconds: end * 60,
  }));
  program.other_additions = [{ stage: "boil", additions: program.boil!.additions }];
  const catalog = brewFixture(snapshot, () => {
    throw new Error("Unexpected write");
  });
  const current = currentFixture([snapshot], [currentBatch(snapshot.batch_id)]).mount();
  await catalog.open();

  for (const card of [catalog.card, current]) {
    const root = card.shadowRoot!;
    await vi.waitFor(() =>
      expect(root.querySelector(".stage h3")?.textContent).toBe("Preparation"),
    );
    expect(currentButton(card, "Export batch plan as BeerJSON")).toBeUndefined();
    expect(root.querySelector(".readiness-count")?.textContent).toContain("Ready: 0 of 1");
    expect(currentButton(card, "Start heating mash water")).toHaveProperty("disabled", true);
    const group = root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
    expect(group.expanded).toBe(false);
    group.shadowRoot!.querySelector("button")!.click();
    expect(group.expanded).toBe(true);
    const boil = group.querySelector('table[aria-label="Boil program"]')!;
    expect(
      [...boil.querySelectorAll("thead .quantity")].map((cell) => cell.textContent?.trim()),
    ).toEqual(["From start", "To end"]);
    expect(
      [...boil.querySelectorAll("tbody tr")].map((row) =>
        [...row.children].map((cell) => cell.textContent?.trim().replace(/\s/g, " ")),
      ),
    ).toEqual([
      ["1. Magnum", "17.3 g", "15", "60"],
      ["2. Cascade", "21.6 g", "45", "30"],
      ["3. Centennial", "13 g", "70", "5"],
    ]);
    expect(
      [...group.querySelectorAll("h4 span")].map((item) => item.textContent?.replace(/\s/g, " ")),
    ).toEqual(["90 min", "75 min"]);
    expect(group.textContent).toContain("Saccharification");
    expect(group.querySelector("ul")?.textContent?.replace(/\s/g, " ")).toContain(
      "Magnum · 17.3 g",
    );
  }
});

it("keeps precise weighing and milling instructions beside the compact grain total", async () => {
  const snapshot = preparationSnapshot();
  const operation = snapshot.commands[0];
  if (operation?.kind !== "action") throw new Error("Missing preparation action");
  snapshot.commands[0] = { ...operation, name: "prepare_grain" };
  const malt = { name: "Pale malt", mass: { value: 1.23456, unit: "kg" as const } };
  const munich = { name: "Munich", mass: { value: 3.66544, unit: "kg" as const } };
  snapshot.stage_program!.grain = {
    items: [
      { ...malt, mill: true },
      { ...munich, mill: true },
      { name: "Flakes", mass: { value: 12.34567890123456, unit: "g" }, mill: false },
    ],
    has_grain: true,
    requires_conditioning: true,
    requires_milling: true,
    milling_items: [malt, munich],
    total_mass: { value: 4.912345678901234, unit: "kg" },
    milling_mass: { value: 4.9, unit: "kg" },
    conditioning: {
      percentage: { value: 2, unit: "%" },
      water_mass: { value: 98, unit: "g" },
    },
  };
  const fixture = brewFixture(
    snapshot,
    () => {
      throw new Error("Unexpected write");
    },
    "en",
    "decimal_comma",
  );
  await fixture.open();
  const group = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
  group.shadowRoot!.querySelector("button")!.click();
  expect([...group.querySelectorAll("tbody .quantity")].map((cell) => cell.textContent)).toEqual([
    "1,235 kg",
    "3,665 kg",
    "12 g",
  ]);
  expect(group.querySelector(".grain-summary")?.textContent).toContain("4,912 kg");
  expect(group.querySelector(".water-instruction")?.textContent?.trim()).toBe("Add 98 mL of water");
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
});

it("retries readiness refusals and heats only after both groups are confirmed", async () => {
  setNativeTransitionButton(true);
  onTestFinished(() => {
    setNativeTransitionButton(false);
  });
  const snapshot = preparationSnapshot();
  const [brewery, transition] = snapshot.commands;
  if (brewery?.kind !== "action" || transition?.kind !== "transition")
    throw new Error("Invalid preparation fixture");
  const instruments = { ...brewery, name: "prepare_instruments" };
  const initiallyBlocked = {
    ...transition,
    blocking_actions: [brewery.name, instruments.name],
  };
  const afterBrewery = { ...transition, blocking_actions: [instruments.name] };
  snapshot.commands = [brewery, instruments, initiallyBlocked];

  const fact = (action: string, id: string) => ({
    entry: {
      type: "operation_completed" as const,
      action,
      stage: "preparation" as const,
      id,
      occurred_at: brewObserved,
    },
    form: { schema: [], data: {} },
    can_delete: true,
  });
  const breweryFact = fact(brewery.name, "brewery-ready");
  const preparing = brewSnapshot({
    ...snapshot,
    revision: 2,
    commands: [instruments, afterBrewery],
    journal: [
      {
        stage: "preparation",
        entered_at: brewStart,
        duration_seconds: 30,
        entries: [breweryFact],
      },
    ],
  });
  const reopened = brewSnapshot({ ...snapshot, revision: 3 });
  const prepared = brewSnapshot({
    ...preparing,
    revision: 5,
    commands: [{ ...transition, blocking_actions: [] }],
    journal: [
      {
        ...preparing.journal[0]!,
        entries: [breweryFact, fact(instruments.name, "instruments-ready")],
      },
    ],
  });
  const heating = brewSnapshot({
    ...snapshot,
    revision: 6,
    stage: "mash_water_heating",
    stage_program: {
      initial_grain: { value: 1.23456, unit: "kg" },
      initial_other_additions: [
        {
          kind: "hop",
          index: 2,
          name: "Mash Cascade",
          amount: { value: (20 * 19) / 22, unit: "g" },
        },
      ],
      mash_water: snapshot.stage_program!.mash_water,
    },
    commands: [{ kind: "transition", name: "start_mashing", to: "mashing", skipped_actions: [] }],
  });
  const mashing = brewSnapshot({
    ...snapshot,
    revision: 7,
    stage: "mashing",
    stage_program: { mash: snapshot.stage_program!.mash },
    commands: [],
  });

  const confirmRefusal = Promise.withResolvers<unknown>();
  const confirm = Promise.withResolvers<unknown>();
  const cancelRefusal = Promise.withResolvers<unknown>();
  const cancel = Promise.withResolvers<unknown>();
  const confirmInstruments = Promise.withResolvers<unknown>();
  const result = Promise.withResolvers<unknown>();
  const confirmBrewery = vi
    .fn()
    .mockReturnValueOnce(confirmRefusal.promise)
    .mockReturnValueOnce(confirm.promise)
    .mockReturnValueOnce({ outcome: "applied", state: { ...preparing, revision: 4 } });
  const cancelBrewery = vi
    .fn()
    .mockReturnValueOnce(cancelRefusal.promise)
    .mockReturnValueOnce(cancel.promise);
  const fixture = brewFixture(snapshot, (request) => {
    if (request.action === brewery.name) return confirmBrewery(request);
    if (request.type === "brewery/brews/delete_entry") return cancelBrewery(request);
    if (request.action === instruments.name) return confirmInstruments.promise;
    if (request.action === transition.name) return { outcome: "applied", state: heating };
    if (request.action === "start_mashing") return result.promise;
    throw new Error(String(request.action));
  });

  await fixture.open();
  const groups = fixture.root.querySelectorAll<ExpansionPanel>(".operations ha-expansion-panel");
  expect(groups).toHaveLength(2);
  const group = groups[0]!;
  const other = groups[1]!;
  const summary = group.shadowRoot!.querySelector("button")!;
  const otherSummary = other.shadowRoot!.querySelector("button")!;
  const button = group.querySelector<HaButton>("ha-button")!;
  const otherButton = other.querySelector<HaButton>("ha-button")!;
  const heat = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  const description = () =>
    heat.shadowRoot!.querySelector("button")!.getAttribute("aria-description");
  const error = () => fixture.root.querySelector('[role="alert"]');
  const icon = (panel: ExpansionPanel) => panel.querySelector('[slot="leading-icon"] ha-icon');
  const count = () => fixture.root.querySelector(".readiness-count")?.textContent?.trim();
  const bothReasons = "Brewery not prepared. Instruments not prepared";
  const instrumentReason = "Instruments not prepared";
  const refusal = {
    code: "brew_action_unavailable",
    translation_domain: "brewery",
    translation_key: "brew_action_unavailable",
  };
  const execute = (action: string, revision: number) => ({
    type: "brewery/brews/execute",
    batch_id: snapshot.batch_id,
    expected_revision: revision,
    action,
  });
  const deleteBrewery = {
    type: "brewery/brews/delete_entry",
    batch_id: snapshot.batch_id,
    expected_revision: 2,
    entry_id: "brewery-ready",
  };

  function expectBlocked(reasons: string) {
    expect(heat.disabled).toBe(true);
    expect(description()).toBe(reasons);
    expect(fixture.root.querySelector(".transition [data-code]")).toBeNull();
    heat.click();
    expect(
      fixture.callWS.mock.calls.filter(([request]) => request.action === transition.name),
    ).toHaveLength(0);
  }
  function expectBothOpen() {
    expect(group.expanded).toBe(true);
    expect(other.expanded).toBe(true);
  }
  async function pressTwice(control: HaButton) {
    control.focus();
    control.click();
    control.click();
    await nextTick();
    expect(control).toHaveProperty("loading", true);
    expect(control.getAttribute("aria-busy")).toBe("true");
    expect(control.getAttribute("aria-disabled")).toBe("true");
  }
  async function expectRefusal() {
    await vi.waitFor(() => {
      expect(button.getAttribute("aria-busy")).toBe("false");
      expect(button.getAttribute("aria-disabled")).toBe("false");
      expect(button).toHaveProperty("loading", false);
      expect(error()?.textContent?.trim()).toBe("Could not complete the request. Try again.");
    });
    expectBothOpen();
  }

  summary.click();
  otherSummary.click();
  await vi.waitFor(() => expectBlocked(bothReasons));
  await pressTwice(button);
  expect(confirmBrewery.mock.calls).toEqual([[execute(brewery.name, 1)]]);
  expect(icon(group)).toBeNull();
  expectBothOpen();
  confirmRefusal.reject(refusal);
  await expectRefusal();
  expect(fixture.root.activeElement).toBe(button);
  expect(count()).toBe("Ready: 0 of 2");
  expect(icon(group)).toBeNull();
  expect(button.textContent?.trim()).toBe("Confirm readiness");
  expectBlocked(bothReasons);

  await pressTwice(button);
  expect(confirmBrewery.mock.calls).toEqual([
    [execute(brewery.name, 1)],
    [execute(brewery.name, 1)],
  ]);
  confirm.resolve({ outcome: "applied", state: preparing });
  await vi.waitFor(() => {
    expect(group.expanded).toBe(false);
    expect(description()).toBe(instrumentReason);
    expect(error()).toBeNull();
  });
  expect(group.shadowRoot!.activeElement).toBe(summary);
  expect(count()).toBe("Ready: 1 of 2");
  expect(other.expanded).toBe(true);
  expect(icon(group)?.getAttribute("icon")).toBe("mdi:check");
  expectBlocked(instrumentReason);

  summary.click();
  expectBothOpen();
  expect(button.textContent?.trim()).toBe("Cancel readiness");
  await pressTwice(button);
  expect(cancelBrewery.mock.calls).toEqual([[deleteBrewery]]);
  expect(icon(group)).toBeTruthy();
  otherSummary.focus();
  cancelRefusal.reject(refusal);
  await expectRefusal();
  expect(other.shadowRoot!.activeElement).toBe(otherSummary);
  expect(count()).toBe("Ready: 1 of 2");
  expect(icon(group)?.getAttribute("icon")).toBe("mdi:check");
  expect(button.textContent?.trim()).toBe("Cancel readiness");
  expectBlocked(instrumentReason);

  await pressTwice(button);
  expect(cancelBrewery.mock.calls).toEqual([[deleteBrewery], [deleteBrewery]]);
  cancel.resolve({ outcome: "applied", state: reopened });
  await vi.waitFor(() => {
    expect(button.textContent?.trim()).toBe("Confirm readiness");
    expect(description()).toBe(bothReasons);
    expect(error()).toBeNull();
  });
  expect(fixture.root.activeElement).toBe(button);
  expectBothOpen();
  expect(count()).toBe("Ready: 0 of 2");
  expect(icon(group)).toBeNull();
  expectBlocked(bothReasons);

  button.click();
  otherSummary.focus();
  await vi.waitFor(() => {
    expect(group.expanded).toBe(false);
    expect(description()).toBe(instrumentReason);
  });
  expect(other.shadowRoot!.activeElement).toBe(otherSummary);
  expectBlocked(instrumentReason);
  await pressTwice(otherButton);
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.action === instruments.name),
  ).toEqual([[execute(instruments.name, 4)]]);
  expect(count()).toBe("Ready: 1 of 2");
  expect(icon(other)).toBeNull();
  expectBlocked(instrumentReason);
  confirmInstruments.resolve({ outcome: "applied", state: prepared });
  await vi.waitFor(() => {
    expect(count()).toBe("Ready: 2 of 2");
    expect(description()).toBeNull();
    expect(heat.disabled).toBe(false);
  });
  expect(icon(other)?.getAttribute("icon")).toBe("mdi:check");
  expect(other.shadowRoot!.activeElement).toBe(otherSummary);
  await fixture.click("Start heating mash water");
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.action === transition.name),
  ).toEqual([[execute(transition.name, 5)]]);
  await vi.waitFor(() => expect(fixture.root.textContent).toContain("Initial grain charge"));
  expect(
    [...fixture.root.querySelectorAll("dt")].find(
      (item) => item.textContent === "Initial grain charge",
    )?.nextElementSibling?.textContent,
  ).toBe("1.235 kg");

  const charge = [...fixture.root.querySelectorAll("dt")].find(
    (item) => item.textContent === "Mash Cascade",
  );
  expect(charge?.nextElementSibling?.textContent?.replace(/\s/g, " ")).toBe("17.3 g");
  const start = fixture.button("Start mash")!;
  start.click();
  start.click();
  expect(
    fixture.callWS.mock.calls
      .map(([request]) => request)
      .filter((request) => request.action === "start_mashing"),
  ).toEqual([
    {
      type: "brewery/brews/execute",
      action: "start_mashing",
      batch_id: snapshot.batch_id,
      expected_revision: 6,
    },
  ]);
  result.resolve({ outcome: "applied", state: mashing });
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Mashing"),
  );
  expect(fixture.button("Start mash")).toBeUndefined();
  expect(fixture.root.textContent).toContain("Saccharification");
});

it("confirms identical boil additions independently from the active brew and removes an earlier fact", async () => {
  const planned = preparationSnapshot().stage_program!.boil!.additions[0]!;
  const additions = [0, 1].map((index) => ({
    ...planned,
    index,
    number: index + 1,
    amount: { unit: "g" as const, value: (20 * 19) / 22 },
  }));
  const snapshot = (revision: number, confirmed: number[]) =>
    brewSnapshot({
      stage: "boil",
      revision,
      additions,
      commands: [
        {
          kind: "action",
          name: planned.command,
          action_type: "recipe_addition",
          parameters: {},
          form: { schema: [], data: {} },
          hints: [],
          timing: additions
            .filter(({ index }) => !confirmed.includes(index))
            .map(({ index }) => ({ recipe_addition_index: index, timing: null, due_at: null })),
        },
      ],
      journal: [
        {
          stage: "boil",
          entered_at: brewStart,
          duration_seconds: 30,
          entries: confirmed.map((index) => ({
            entry: {
              type: "ingredient_added",
              ingredient_kind: "miscellaneous",
              recipe_addition_index: index,
              id: `addition-${index}`,
              stage: "boil",
              occurred_at: brewObserved,
            },
            form: { schema: [], data: {} },
            can_delete: true,
          })),
        },
      ],
    });
  const results = [snapshot(2, [0]), snapshot(3, [0, 1]), snapshot(4, [1])];
  let refuseRemoval = true;
  const fixture = brewFixture(snapshot(1, []), (request) => {
    if (request.type === "brewery/brews/delete_entry" && refuseRemoval) {
      refuseRemoval = false;
      throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    }
    return { outcome: "applied", state: results.shift() };
  });
  await fixture.open();
  const buttons = () => [
    ...fixture.root.querySelectorAll<HaCheckbox>('ha-checkbox[aria-label*="Whirlfloc"]'),
  ];
  for (const [index, revision] of [
    [0, 1],
    [1, 2],
  ] as const) {
    await vi.waitFor(() => expect(buttons()).toHaveLength(2));
    const button = buttons()[index]!;
    expect(fixture.root.textContent?.replace(/\s/g, " ")).toContain("17.3 g");
    expect(button.getAttribute("aria-label")).toMatch(new RegExp(`^${index + 1}\\.`));
    button.click();
    button.click();
    await vi.waitFor(() => expect(button).toHaveProperty("checked", true));
    expect(fixture.callWS).toHaveBeenLastCalledWith({
      type: "brewery/brews/execute",
      batch_id: "batch-1",
      expected_revision: revision,
      action: planned.command,
      values: { recipe_addition_index: String(index) },
    });
  }
  buttons()[0]!.click();
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(buttons().map((button) => button.checked)).toEqual([true, true]);
  buttons()[0]!.click();
  await vi.waitFor(() => expect(buttons().map((button) => button.checked)).toEqual([false, true]));
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/delete_entry",
    batch_id: "batch-1",
    expected_revision: 3,
    entry_id: "addition-0",
  });
  expect(
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute"),
  ).toHaveLength(2);
});

const lactosePlan = 530.2226086956522;

it.each([
  ["fermentable", lactosePlan, lactosePlan, "530,2", undefined],
  ["fermentable", lactosePlan, lactosePlan, "530,2", 500],
  ["hop", 25.93456789, 25.93456789, "25,9", undefined],
  ["malt", 757.5, 757.5, "758", undefined],
  ["fermentable", lactosePlan, 500.12345, "500,12345", undefined],
] as const)(
  "saves %s plan %s and fact %s displayed as %s with edit %s",
  async (kind, planned, initial, shown, edit) => {
    const unit = "g";
    const snapshot = brewSnapshot({
      stage: "boil",
      journal: [
        {
          stage: "boil",
          entered_at: brewStart,
          duration_seconds: 30,
          entries: [
            {
              entry: {
                type: "ingredient_added",
                ingredient_kind: kind,
                recipe_addition_index: 0,
                id: "ingredient-dose",
                stage: "boil",
                occurred_at: brewObserved,
                amount: { unit, value: initial },
              },
              can_delete: true,
              ingredient: { name: "Lactose", amount: { unit, value: planned } },
              form: {
                schema: [
                  localField,
                  {
                    name: "amount",
                    label_key: "brew.journal.fields.amount",
                    required: true,
                    selector: { number: { mode: "box", step: "any", unit_of_measurement: unit } },
                  },
                ],
                data: { amount: initial, occurred_at: "2026-10-25T04:00:00" },
              },
            },
          ],
        },
      ],
    });

    const fixture = brewFixture(
      snapshot,
      () => ({ outcome: "applied", state: { ...snapshot, revision: 2 } }),
      "en",
      "decimal_comma",
    );
    await fixture.open();
    await fixture.click("Open log");
    const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
    await vi.waitFor(() => expect(pencil()).toBeTruthy());
    pencil()!.click();
    await vi.waitFor(() => expect(fixture.input("amount")?.value).toBe(shown));
    if (edit !== undefined) fixture.enter("amount", String(edit));
    else fixture.enter("occurred_at", "2026-10-25T04:00:01");
    await fixture.click("Save entry");
    expect(
      fixture.callWS.mock.calls.find(([r]) => r.type === "brewery/brews/correct_entry")?.[0],
    ).toMatchObject({ values: { amount: edit ?? initial } });
  },
);

it.each([
  ["hop", "g", "g"],
  ["miscellaneous", "unit", "pcs"],
  ["miscellaneous", "ml", "mL"],
] as const)(
  "corrects the saved %s dose in %s after a delayed revision conflict",
  async (kind, unit, label) => {
    const snapshot = brewSnapshot({
      stage: "boil",
      journal: [
        {
          stage: "boil",
          entered_at: brewStart,
          duration_seconds: 30,
          entries: [
            {
              entry: {
                type: "ingredient_added",
                ingredient_kind: kind,
                recipe_addition_index: 0,
                id: "ingredient-dose",
                stage: "boil",
                occurred_at: brewObserved,
                amount: { unit, value: 2 },
              },
              can_delete: true,
              ingredient: { name: kind === "hop" ? "Cascade" : "Kettle finings" },
              form: {
                schema: [
                  localField,
                  {
                    name: "amount",
                    label_key: "brew.journal.fields.amount",
                    required: true,
                    selector: { number: { mode: "box", step: "any", unit_of_measurement: unit } },
                  },
                ],
                data: { amount: 2, occurred_at: "2026-10-25T04:00:00" },
              },
            },
          ],
        },
      ],
    });
    const amount = unit === "unit" ? 4 : 4.5;
    const updated = structuredClone(snapshot);
    updated.revision = 2;
    const applied = structuredClone(updated);
    applied.revision++;
    const dose = applied.journal[0]!.entries[0]!;
    if (dose.entry.type === "ingredient_added") dose.entry.amount = { unit, value: amount };
    dose.form.data.amount = amount;
    const conflict = Promise.withResolvers<unknown>();
    const fixture = brewFixture(snapshot, (request) =>
      request.expected_revision === 1 ? conflict.promise : { outcome: "applied", state: applied },
    );
    await fixture.open();
    await fixture.click("Open log");
    const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
    await vi.waitFor(() => expect(pencil()).toBeTruthy());
    pencil()!.click();
    await vi.waitFor(() => expect(fixture.input("amount")?.value).toBe("2"));
    expect(fixture.input("amount")?.parentElement?.querySelector("span")?.textContent).toBe(label);
    const submit = () => fixture.root.querySelector("form")!.requestSubmit();
    const writes = () =>
      fixture.callWS.mock.calls
        .filter(([r]) => r.type === "brewery/brews/correct_entry")
        .map(([r]) => r);
    const command = {
      type: "brewery/brews/correct_entry",
      batch_id: "batch-1",
      expected_revision: 1,
      entry_id: "ingredient-dose",
      values: { amount },
    };
    fixture.enter("amount", String(amount).replace(".", ","));
    submit();
    submit();
    expect(writes()).toEqual([command]);
    conflict.resolve({ outcome: "revision_conflict", state: updated });
    await vi.waitFor(() =>
      expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("The brew changed"),
    );
    expect(fixture.input("amount").value).toBe(String(amount).replace(".", ","));
    submit();
    expect(writes()).toEqual([command]);
    await fixture.click("Cancel");
    pencil()!.click();
    await vi.waitFor(() => expect(fixture.input("amount")?.value).toBe("2"));
    fixture.enter("amount", String(amount).replace(".", ","));
    await fixture.click("Save entry");
    expect(writes()).toEqual([command, { ...command, expected_revision: 2 }]);
    await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
    expect(pencil()!.parentElement!.textContent).toContain(`${amount} ${label}`);
  },
);

it("keeps seconds in the reference table and active boil rows with regional formatting", async () => {
  const snapshot = preparationSnapshot();
  const program = snapshot.stage_program!;
  const boil = program.boil!;
  boil.seconds = 4500;
  program.mash!.seconds = 60001;
  program.mash!.rests[0]!.seconds = 60001;
  const [base] = boil.additions;
  const addition = {
    ...base!,
    amount: { value: 12.5, unit: "g" as const },
    from_start_seconds: 901,
    to_end_seconds: 3599,
  };
  boil.additions = [addition];
  const fixture = brewFixture(
    snapshot,
    () => {
      throw new Error("Unexpected write");
    },
    "en",
    "decimal_comma",
  );
  const normalize = (text: string | null | undefined) => text?.trim().replace(/\s+/g, " ");
  await fixture.open();
  const group = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
  group.shadowRoot!.querySelector("button")!.click();
  const table = group.querySelector(".boil-program")!;
  const cells = [...table.querySelectorAll("tbody td")];
  expect(cells.map((cell) => normalize(cell.textContent))).toEqual(["12,5 g", "15:01", "59:59"]);
  expect(cells.slice(1).map((cell) => normalize(cell.getAttribute("aria-label")))).toEqual([
    "15 min 1 sec",
    "59 min 59 sec",
  ]);
  expect([...group.querySelectorAll("h4 span")].map((el) => normalize(el.textContent))).toContain(
    "1.000 min 1 sec",
  );

  fixture.push(
    brewSnapshot({ stage: "boil", revision: snapshot.revision + 1, additions: [addition] }),
  );
  await vi.waitFor(() => {
    const row = fixture.root.querySelector(".additions ha-checkbox.operation");
    expect(normalize(row?.getAttribute("aria-label"))).toContain(
      "12,5 g · From start: 15 min 1 sec · To end: 59 min 59 sec",
    );
    expect(normalize(row?.querySelector("small")?.textContent)).toBe(
      "From start: 15 min 1 sec · To end: 59 min 59 sec",
    );
  });
});

it("shows the same recipe conditions in preparation and on the active brew", async () => {
  const preparation = preparationSnapshot();
  const program = preparation.stage_program!;
  const base = program.boil!.additions[0]!;
  const stageOffset = { from_start_seconds: null, to_end_seconds: null };
  const boil = [
    { ...base, ...stageOffset, name: "Boil offset", step: 2, step_offset_seconds: 600 },
    { ...base, ...stageOffset, index: 2, number: 2, name: "Boil seconds", to_end_seconds: 30 },
    { ...base, ...stageOffset, index: 3, number: 3, name: "Boil gravity" },
  ];
  const mash = [
    {
      ...base,
      ...stageOffset,
      phase: "mash" as const,
      name: "Mash offset",
      kind: "malt" as const,
      amount: { value: 0.3474, unit: "kg" as const },
      step: 2,
      step_offset_seconds: 600,
    },
    {
      ...base,
      ...stageOffset,
      phase: "mash" as const,
      index: 2,
      number: 2,
      name: "Mash pH",
      kind: "malt" as const,
      amount: { value: 1.2345, unit: "kg" as const },
    },
  ];
  program.boil!.additions = boil;
  program.other_additions = [{ stage: "mashing", additions: mash }];
  const fixture = brewFixture(preparation, () => {
    throw new Error("Unexpected write");
  });
  await fixture.open();
  const summary = () =>
    fixture.root
      .querySelector(".operations ha-expansion-panel")
      ?.shadowRoot?.querySelector("button");
  await vi.waitFor(() => expect(summary()).toBeTruthy());
  summary()!.click();
  const expected = [
    ["boil", boil, ["10 min before boil step 2 ends", "To end 30 sec", "Timing incomplete"]],
    ["mashing", mash, ["10 min after mash step 2 starts", "Timing incomplete"]],
  ] as const;
  const normalized = (value: string | null | undefined) => value?.replace(/\s+/g, " ");
  for (const [, , labels] of expected)
    for (const label of labels)
      expect(
        normalized(fixture.root.querySelector(".operations ha-expansion-panel")?.textContent),
      ).toContain(label);
  for (const [index, [stage, additions, labels]] of expected.entries()) {
    fixture.push(
      brewSnapshot({
        stage,
        revision: preparation.revision + index + 1,
        additions: [...additions],
      }),
    );
    const rows = () =>
      [...fixture.root.querySelectorAll<HaCheckbox>("ha-checkbox.operation")].filter((button) =>
        additions.some(({ name }) => button.getAttribute("aria-label")?.includes(name)),
      );
    await vi.waitFor(() =>
      expect(
        rows().map((button) => normalized(button.querySelector("small")?.textContent)),
      ).toEqual(labels),
    );
    if (stage === "mashing") {
      expect(normalized(rows()[0].textContent)).toContain("347 g");
      expect(normalized(rows()[1].textContent)).toContain("1.235 kg");
      fixture.push(
        brewSnapshot({
          stage,
          revision: preparation.revision + index + 2,
          additions: [...additions],
          journal: [
            {
              stage,
              entered_at: brewStart,
              duration_seconds: 30,
              entries: additions.map(({ index }) => ({
                entry: {
                  type: "ingredient_added",
                  ingredient_kind: "malt",
                  recipe_addition_index: index,
                  id: `malt-${index}`,
                  stage,
                  occurred_at: brewObserved,
                },
                form: { schema: [], data: {} },
                can_delete: true,
              })),
            },
          ],
        }),
      );
      await vi.waitFor(() => expect(rows().map((row) => row.checked)).toEqual([true, true]));
      expect(normalized(rows()[0].textContent)).toContain("347 g");
      expect(normalized(rows()[1].textContent)).toContain("1.235 kg");
    }
  }
});

it.each([{ choices: ["US-05"] }, { choices: ["US-05", "S-04"] }])(
  "records and toggles yeast on a physical transfer with choices $choices",
  async ({ choices }) => {
    const strain = choices.at(-1)!;
    const yeastIndex = choices.length - 1;
    const row = {
      entry: {
        type: "transfer" as const,
        id: "transfer-1",
        stage: "transfer",
        occurred_at: brewObserved,
        yeast_index: null,
      },
      form: { schema: [], data: {} },
      can_delete: true,
    };
    const first = { ...row, yeast_name: "US-05", entry: { ...row.entry, yeast_index: 0 } };
    const snapshot = (revision: number, entry?: BrewState["journal"][number]["entries"][number]) =>
      brewSnapshot({
        stage: "transfer",
        revision,
        transferred_l: null,
        planned_transfer_l: 20,
        residual_l: null,
        commands: [
          {
            kind: "transition",
            name: "finish_brew",
            to: "completed",
            skipped_actions: ["measure_transfer_readings"],
            blocking_actions:
              entry?.entry.type === "transfer" && entry.entry.yeast_index === null
                ? ["record_transfer_yeast"]
                : [],
          },
          {
            kind: "action",
            name: "record_transfer",
            action_type: "wort_transfer",
            parameters: {},
            form: {
              schema: [
                {
                  name: "volume",
                  label_key: "brew.journal.fields.volume",
                  required: false,
                  selector: { number: { mode: "box", step: "any" } },
                },
                {
                  name: "temperature",
                  label_key: "brew.journal.fields.temperature",
                  required: false,
                  selector: { number: { mode: "box", step: "any" } },
                },
                {
                  name: "yeast_index",
                  label_key: "brew.journal.fields.yeast_index",
                  required: false,
                  selector: {
                    select: {
                      options: [
                        { value: "none", label_key: "brew.journal.fields.yeast_unpitched" },
                      ],
                    },
                  },
                },
              ],
              data: { temperature: 18, yeast_index: "none" },
              rows: [["volume", "temperature"]],
            },
            hints: [],
            timing: [],
          },
          ...(entry
            ? [
                {
                  kind: "action" as const,
                  name: "record_transfer_yeast",
                  action_type: "transfer_yeast",
                  parameters: {
                    yeast_choices: choices,
                    transfer_ids: ["transfer-1", "transfer-2"],
                  },
                  form: {
                    schema: [
                      {
                        name: "yeast_index",
                        label_key: "brew.journal.fields.yeast_index",
                        required: true,
                        selector: {
                          select: {
                            options: choices.map((name, index) => ({
                              value: String(index),
                              label: name,
                              label_key: "brew.journal.fields.yeast_index",
                            })),
                          },
                        },
                      },
                    ],
                    data: {},
                  },
                  hints: [],
                  timing: [],
                } satisfies BrewState["commands"][number],
              ]
            : []),
        ],
        journal: [
          {
            stage: "transfer",
            entered_at: brewStart,
            duration_seconds: 30,
            entries: entry
              ? [first, { ...entry, entry: { ...entry.entry, id: "transfer-2" } }]
              : [first],
          },
        ],
      });
    const results = [
      snapshot(2, row),
      snapshot(3, {
        ...row,
        yeast_name: strain,
        entry: {
          ...row.entry,
          yeast_index: yeastIndex,
          yeast_occurred_at: "2026-01-01T10:01:00+00:00",
        },
      }),
      snapshot(4, row),
    ];
    const delayed = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
    let refused = false;
    const fixture = brewFixture(snapshot(1), ({ action, values }) => {
      if (action === "record_transfer") return { outcome: "applied", state: results[0] };
      if ((values as { yeast_index: string }).yeast_index !== "none") return delayed.promise;
      if (!refused) {
        refused = true;
        throw { code: "brew_action_unavailable", translation_domain: "brewery" };
      }
      return { outcome: "applied", state: results[2] };
    });
    const haptics: string[] = [];
    fixture.card.addEventListener("haptic", (event) =>
      haptics.push((event as CustomEvent<string>).detail),
    );
    const yeastButton = (label: string, index = 2) =>
      fixture.root.querySelector<HaCheckbox>(
        `ha-checkbox[aria-label="Transfer ${index} · ${label}"]`,
      );
    await fixture.open();
    expect(yeastButton("Not pitched")).toBeNull();
    await fixture.click("Add transfer");
    await vi.waitFor(() => expect(fixture.input("temperature")?.value).toBe("18"));
    expect(fixture.input("volume")?.value).toBe("");
    fixture.input("temperature")!.value = "";
    fixture.input("temperature")!.dispatchEvent(new Event("input", { bubbles: true }));
    fixture.root.querySelector("form")!.requestSubmit();
    const writes = () =>
      fixture.callWS.mock.calls.map(([request]) => request).filter(({ action }) => action);
    await vi.waitFor(() => expect(yeastButton("Not pitched")).toBeTruthy());
    expect(fixture.button("Finish brew day")).toHaveProperty("disabled", true);
    expect(
      fixture.root.querySelector('.transition [data-code="record_transfer_yeast"]')?.textContent,
    ).toContain("Yeast addition not confirmed");
    fixture.button("Finish brew day")!.click();
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({
      action: "record_transfer",
      expected_revision: 1,
      values: { yeast_index: "none" },
    });
    expect((writes()[0]!.values as Record<string, unknown>).temperature ?? "").toBe("");

    yeastButton("Not pitched")!.click();
    if (choices.length > 1) {
      await vi.waitFor(() => expect(fixture.root.querySelector("ha-selector")).toBeTruthy());
      expect(fixture.root.querySelector('h4[tabindex="-1"]')?.textContent).toContain("Transfer 2");
      const selector = fixture.root.querySelector<HTMLElement & { value?: string }>("ha-selector")!;
      expect(selector.value ?? "").toBe("");
      expect(writes()).toHaveLength(1);
      selector.dispatchEvent(
        new CustomEvent("value-changed", { detail: { value: String(yeastIndex) } }),
      );
      fixture.root.querySelector("form")!.requestSubmit();
    }
    await vi.waitFor(() =>
      expect(yeastButton("Not pitched")?.getAttribute("aria-busy")).toBe("true"),
    );
    expect(yeastButton("US-05", 1)?.getAttribute("aria-busy")).toBe("false");
    expect(yeastButton("US-05", 1)).toHaveProperty("checked", true);
    yeastButton("US-05", 1)!.click();
    expect(writes()).toHaveLength(2);
    delayed.resolve({ outcome: "applied", state: results[1]! });
    await vi.waitFor(() => expect(yeastButton(strain)).toHaveProperty("checked", true));
    expect(writes()[1]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 2,
      values: { entry_id: "transfer-2", yeast_index: String(yeastIndex) },
    });
    yeastButton(strain)!.click();
    await vi.waitFor(() => expect(haptics).toEqual(["failure"]));
    await vi.waitFor(() => expect(yeastButton(strain)?.getAttribute("aria-busy")).toBe("false"));
    expect(yeastButton(strain)).toHaveProperty("checked", true);
    expect(haptics).not.toContain("selection");
    yeastButton(strain)!.click();
    await vi.waitFor(() => expect(yeastButton("Not pitched")).toHaveProperty("checked", false));
    expect(writes()[3]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 3,
      values: { entry_id: "transfer-2", yeast_index: "none" },
    });
    fixture.push(results[2]!);
    await nextTick();
    expect(haptics.filter((event) => event === "selection")).toEqual(["selection"]);
    expect(yeastButton("US-05", 1)).toHaveProperty("checked", true);
  },
);

it("retains batch diagnostics and recipe notes through reconnect until a fresh overview arrives", async () => {
  const plannedAt = "2026-12-09T14:00:00Z";
  const initial = {
    batch: {
      id: "batch-1",
      brew: { recipe_id: stout.recipe.id, planned_at: plannedAt, journal: [] },
    },
    revision: 1,
    effective_recipe: {
      ...stout.recipe,
      beerjson: { ...stout.recipe.beerjson, notes: "Keep the brew day notes open." },
    },
    diagnostics: [{ code: "boil_time", severity: "info" }],
  };
  const clean = { ...initial, revision: 2, diagnostics: [] };
  const late = Promise.withResolvers<typeof initial>();
  const fresh = Promise.withResolvers<typeof clean>();
  const reads = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(late.promise)
    .mockReturnValueOnce(fresh.promise);
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return [];
      case "brewery/batches/list":
        return [
          {
            batch_id: initial.batch.id,
            recipe_id: stout.recipe.id,
            recipe_name: stout.recipe.beerjson.name,
            planned_at: plannedAt,
            status: "planned",
            revision: 1,
          },
        ];
      case "brewery/batches/get":
        return reads();
      default:
        throw new Error(type);
    }
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    false,
    undefined,
    connection,
  ).shadowRoot!;
  const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
  const diagnostics = () =>
    root.querySelector<ExpansionPanel>(".recipe-diagnostics ha-expansion-panel");
  await vi.waitFor(() => expect(row()).toBeTruthy());
  row()!.click();
  await vi.waitFor(() => expect(diagnostics()).toBeTruthy());
  const panel = diagnostics()!;
  const notes = [...root.querySelectorAll<ExpansionPanel>("ha-expansion-panel")].find(
    (section) => section.header === "Recipe notes",
  )!;
  const count = callWS.mock.calls.length;
  notes.shadowRoot!.querySelector("button")!.click();
  const button = panel.shadowRoot!.querySelector("button")!;
  button.click();
  button.focus();
  expect(callWS.mock.calls).toHaveLength(count);
  const heading = root.querySelector<HTMLElement>(".recipe-heading h2")!;
  const restoreFocus = vi.spyOn(heading, "focus");

  function reconnect() {
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
  }
  reconnect();
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(diagnostics()).toBe(panel);
  expect(panel.expanded).toBe(true);
  expect(notes.expanded).toBe(true);
  reconnect();
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
  fresh.resolve(clean);
  await vi.waitFor(() => expect(diagnostics()).toBeNull());
  expect(restoreFocus).toHaveBeenCalledWith({ preventScroll: true });
  expect(notes.isConnected && notes.expanded).toBe(true);
  late.resolve(initial);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(diagnostics()).toBeNull();
});

it.each(["catalog", "current"] as const)(
  "keeps cancellation addressable through dismissal, rejection and a late reply (%s)",
  async (entry) => {
    const original = history.state;
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog", true);
    onTestFinished(() => history.replaceState(original, ""));
    const cancel = {
      kind: "transition",
      name: "cancel_brew",
      to: "cancelled",
      skipped_actions: [],
    } satisfies BrewState["commands"][number];
    const initial = preparationSnapshot();
    initial.commands.push(cancel, {
      kind: "transition",
      name: "alternative",
      to: "mashing",
      skipped_actions: [],
    });
    const first = Promise.withResolvers<never>();
    const late = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const fixture = await (async () => {
      if (entry === "catalog") {
        let requests = 0;
        const catalog = brewFixture(initial, () =>
          ++requests === 1 ? first.promise : late.promise,
        );
        catalog.card.setConfig({ navigation_history: true });
        await catalog.open();
        return catalog;
      }
      const current = currentFixture([initial], [currentBatch(initial.batch_id)]);
      const read = current.callWS.getMockImplementation()!;
      let writes = 0;
      current.callWS.mockImplementation((request) =>
        request.type === "brewery/brews/execute"
          ? ++writes === 1
            ? first.promise
            : late.promise
          : read(request),
      );
      return { ...current, root: current.mount(true).shadowRoot! };
    })();
    const { root, push } = fixture;
    const writes = () =>
      fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
    const menu = () => root.querySelector("ha-dropdown")!;
    const trigger = () => menu().querySelector<HTMLElement>("ha-icon-button")!;
    const select = () =>
      menu().dispatchEvent(
        new CustomEvent("wa-select", {
          detail: {
            item: {
              value: menu()
                .querySelector('ha-dropdown-item[value="cancel"]')
                ?.getAttribute("value"),
            },
          },
        }),
      );
    await vi.waitFor(() => expect(menu()).toBeTruthy());
    const position = history.state;
    expect(root.querySelectorAll("ha-dropdown")).toHaveLength(1);
    expect(root.querySelector(".transitions ha-button")).toHaveProperty("disabled", true);
    expect(trigger()).toHaveProperty("disabled", false);
    const stableTrigger = trigger();
    const focus = vi.spyOn(stableTrigger, "focus");
    const open = async () => {
      trigger().click();
      select();
      await vi.waitFor(() => expect(dialogButton(dialog(), "Cancel brew")).toBeTruthy());
    };

    for (const dismiss of [
      () => history.back(),
      () =>
        dialog()!
          .shadowRoot!.querySelector("ha-dialog")!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
          ),
      () => dialogButton(dialog(), "Cancel")!.click(),
    ]) {
      focus.mockClear();
      await open();
      dismiss();
      await vi.waitFor(() => expect(dialog()).toBeNull());
      await vi.waitFor(() => expect(history.state).toEqual(position));
      await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
      expect(writes()).toHaveLength(0);
    }

    await open();
    const revised = { ...initial, revision: 2, commands: [cancel] };
    push(revised);
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await vi.waitFor(() => expect(history.state).toEqual(position));
    expect(writes()).toHaveLength(0);
    expect(root.querySelectorAll(".transitions ha-button")).toHaveLength(0);
    // Keep an ordinary transition alongside the retry to verify addressability.
    push({ ...initial, revision: 3 });
    await vi.waitFor(() => expect(root.querySelector(".transitions ha-button")).toBeTruthy());

    focus.mockClear();
    await open();
    expect(writes()).toHaveLength(0);
    dialogButton(dialog(), "Cancel brew")!.click();
    await vi.waitFor(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    expect(trigger()).toBe(stableTrigger);
    expect(trigger()).toHaveProperty("disabled", true);
    expect([...root.querySelectorAll("ha-spinner")]).toEqual([
      trigger().querySelector("ha-spinner"),
    ]);
    expect(root.querySelector('.transitions [aria-busy="true"]')).toBeNull();
    select();
    expect(writes()).toEqual([
      [
        {
          type: "brewery/brews/execute",
          batch_id: initial.batch_id,
          action: "cancel_brew",
          expected_revision: 3,
        },
      ],
    ]);
    first.reject({ code: "brew_action_unavailable", translation_domain: "brewery" });
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
    expect(trigger()).toHaveProperty("disabled", false);
    expect(trigger().getAttribute("aria-busy")).toBe("false");
    expect(trigger().querySelector("ha-spinner")).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeTruthy();

    await open();
    expect(writes()).toHaveLength(1);
    dialogButton(dialog(), "Cancel brew")!.click();
    await vi.waitFor(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    expect(writes()).toHaveLength(2);
    push({ ...initial, revision: 4 });
    late.resolve({ outcome: "revision_conflict", state: { ...revised, commands: [] } });
    await vi.waitFor(() => expect(trigger()).toHaveProperty("disabled", false));
    expect(root.querySelector(".transitions ha-button")).toBeTruthy();
    await open();
    dialogButton(dialog(), "Cancel")!.click();
    await vi.waitFor(() => expect(history.state).toEqual(position));
    expect(writes()).toHaveLength(2);
  },
);

it.each(["reject", "reply", "leave"] as const)(
  "restores cancellation focus only on the current brew after reconnect (%s)",
  async (outcome) => {
    const dialog = manageDialog(onTestFinished, "brewery-transition-dialog");
    const initial = brewSnapshot({
      commands: [{ kind: "transition", name: "cancel_brew", to: "cancelled", skipped_actions: [] }],
    });
    const first = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const retry = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
    const fixture = brewFixture(initial, (request) => {
      if (request.type === "brewery/brews/execute") {
        return request.expected_revision === 1 ? first.promise : retry.promise;
      }
      throw new Error(String(request.type));
    });
    await fixture.open();
    const trigger = fixture.root.querySelector<HTMLElement>("ha-dropdown ha-icon-button")!;
    const focus = vi.spyOn(trigger, "focus");
    const writes = () =>
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/execute");
    const confirm = async () => {
      selectMenuItem(fixture.root.querySelector<HTMLElement>('ha-dropdown-item[value="cancel"]')!);
      await vi.waitFor(() => expect(dialogButton(dialog(), "Cancel brew")).toBeTruthy());
      dialogButton(dialog(), "Cancel brew")!.click();
      await vi.waitFor(() => expect(trigger.getAttribute("aria-busy")).toBe("true"));
    };
    await confirm();
    fixture.socket.connected = false;
    fixture.socket.dispatchEvent(new Event("disconnected"));
    await vi.waitFor(() => expect(fixture.button("Open report")).toBeUndefined());
    if (outcome === "reply") first.resolve({ outcome: "revision_conflict", state: initial });
    else first.reject(new Error("Connection lost"));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-busy")).toBe("false"));
    expect(focus).not.toHaveBeenCalled();
    if (outcome === "leave") {
      await fixture.click("Open log");
      await vi.waitFor(() => expect(trigger.isConnected).toBe(false));
    }
    fixture.push({ ...initial, revision: 3 }, false);
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    expect(writes()).toHaveLength(1);
    if (outcome === "leave") {
      await vi.waitFor(() =>
        expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"),
      );
      expect(focus).not.toHaveBeenCalled();
      return;
    }
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
    await confirm();
    expect(writes().map(([r]) => r.expected_revision)).toEqual([1, 3]);
    retry.resolve({
      outcome: "applied",
      state: { ...initial, revision: 4, stage: "cancelled", commands: [] },
    });
    await vi.waitFor(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Cancelled"),
    );
    expect(writes()).toHaveLength(2);
  },
);

it.each([
  ["ru", "Измерить плотность", "Измерить объём", "За 10 мин до конца этапа", "00:02"],
  ["en", "Measure gravity", "Measure volume", "10 min before stage end", "12:02 AM"],
] as const)(
  "renders compact active brew labels and precise machine-readable deadlines (%s)",
  async (language, gravity, volume, relative, clock) => {
    const action = (name: string): Extract<BrewState["commands"][number], { kind: "action" }> => ({
      kind: "action",
      name,
      action_type: "measurement",
      parameters: {},
      form: { schema: [], data: {} },
      hints: [],
      timing: [],
    });
    const sample = action("measure_pre_boil_sample");
    sample.parameters = { unavailable_reason: "no_sample_instruments" };
    const fixture = brewFixture(
      brewSnapshot({
        commands: [sample, action("measure_start_volume")],
      }),
      () => undefined,
      language,
      "language",
      language === "en" ? "12" : "24",
    );
    await fixture.open();
    await vi.waitFor(() => expect(fixture.button(gravity)).toHaveProperty("disabled", true));
    expect(fixture.button(volume)).toHaveProperty("disabled", false);
    const due = "2026-10-24T21:02:43Z";
    const offsets = [
      { value: -10, unit: "min" },
      { value: 1.01, unit: "min" },
      { value: -59.999, unit: "sec" },
      { value: 60, unit: "sec" },
      { value: 3599.999, unit: "sec" },
      { value: 60, unit: "min" },
      { value: 0.000001, unit: "day" },
      { value: -0.5, unit: "week" },
      { value: 0, unit: "hr" },
    ] as const;
    const timing = offsets.map((offset, index) => ({
      recipe_addition_index: null,
      due_at: index === 0 ? due : null,
      timing: { relative_to: "stage_end" as const, offset },
    })) satisfies typeof sample.timing;
    fixture.push(
      brewSnapshot({
        stage: "boil",
        revision: 2,
        commands: [
          {
            ...action("insert_chiller"),
            action_type: "confirm_operation",
            timing,
          },
          { ...action("alternative"), timing },
        ],
      }),
    );
    const deadlines = () =>
      [...fixture.root.querySelectorAll("time")].filter(
        (time) => time.getAttribute("datetime") === due,
      );
    await vi.waitFor(() => expect(deadlines()).toHaveLength(2));
    for (const time of deadlines()) {
      expect(time.textContent?.trim().replace(/\s+/g, " ")).toBe(clock);
      expect(time.parentElement?.textContent?.replace(/\s+/g, " ")).toContain(relative + " · ");
    }
    const expected =
      language === "ru"
        ? [
            "Через 1 мин 0,6 с после конца этапа",
            "За 59,999 с до конца этапа",
            "Через 1 мин после конца этапа",
            "Через 59 мин 59,999 с после конца этапа",
            "Через 1 ч после конца этапа",
            "Через 0,0864 с после конца этапа",
            "За 84 ч до конца этапа",
            "В конце этапа",
          ]
        : [
            "1 min 0.6 sec after stage end",
            "59.999 sec before stage end",
            "1 min after stage end",
            "59 min 59.999 sec after stage end",
            "1 hr after stage end",
            "0.0864 sec after stage end",
            "84 hr before stage end",
            "At stage end",
          ];
    const root = fixture.root;
    for (const rows of [
      root.querySelectorAll(".operations .operation-detail"),
      root.querySelectorAll(".command .command-detail"),
    ]) {
      const [dated, ...undated] = [...rows];
      expect(dated.querySelector("time")?.getAttribute("datetime")).toBe(due);
      expect(undated.map((row) => row.textContent?.trim().replace(/\s+/g, " "))).toEqual(expected);
      expect(undated.every((row) => !row.querySelector("time"))).toBe(true);
    }
  },
);

it("shows only the current server transition blockers and never sends a blocked command", async () => {
  const snapshot = preparationSnapshot();
  const transition = {
    kind: "transition",
    name: "finish_brew",
    to: "completed",
    blocking_actions: ["record_transfer", "record_transfer_yeast", "record_transfer"],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  const initial = brewSnapshot({
    ...snapshot,
    stage: "transfer",
    commands: [transition],
  });
  const fixture = brewFixture(initial, (request) => {
    throw new Error(`Unexpected request: ${request.type}`);
  });
  await fixture.open();
  const reasons = () =>
    Array.from(fixture.root.querySelectorAll(".transition [data-code]"), (node) =>
      node.getAttribute("data-code"),
    );
  expect(reasons()).toEqual(["record_transfer", "record_transfer_yeast"]);
  const action = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  expect(action.disabled).toBe(true);
  const baseline = fixture.callWS.mock.calls.length;
  action.click();

  fixture.push({
    ...initial,
    revision: initial.revision + 1,
    commands: [{ ...transition, blocking_actions: ["record_transfer_yeast"] }],
  });
  await nextTick();
  expect(reasons()).toEqual(["record_transfer_yeast"]);
  expect(action.disabled).toBe(true);
  action.click();

  fixture.push({
    ...initial,
    revision: initial.revision + 2,
    commands: [{ ...transition, blocking_actions: [] }],
  });
  await nextTick();
  expect(reasons()).toEqual([]);
  expect(action.disabled).toBe(false);
  expect(fixture.callWS.mock.calls).toHaveLength(baseline);
});

it("retains all preparation blocker descriptions while collapsed groups show readiness", async () => {
  setNativeTransitionButton(true);
  onTestFinished(() => {
    setNativeTransitionButton(false);
  });
  const snapshot = preparationSnapshot();
  const [brewery, transition] = snapshot.commands;
  if (brewery?.kind !== "action" || transition?.kind !== "transition")
    throw new Error("Invalid preparation fixture");
  const instruments = { ...brewery, name: "prepare_instruments" };
  const initial = {
    ...snapshot,
    commands: [
      brewery,
      instruments,
      { ...transition, blocking_actions: [brewery.name, instruments.name, "manual_check"] },
    ],
  };
  const fixture = brewFixture(initial, () => {
    throw new Error("Unexpected write");
  });
  await fixture.open();
  const groups = [
    ...fixture.root.querySelectorAll<ExpansionPanel>(".operations ha-expansion-panel"),
  ];
  expect(groups.map(({ expanded }) => expanded)).toEqual([false, false]);
  expect(fixture.root.querySelector(".readiness-count")?.textContent).toContain("Ready: 0 of 2");
  const button = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  expect(button.disabled).toBe(true);
  await vi.waitFor(() =>
    expect(button.shadowRoot!.querySelector("button")?.getAttribute("aria-description")).toBe(
      "Brewery not prepared. Instruments not prepared. manual_check",
    ),
  );
  expect(
    [...fixture.root.querySelectorAll(".transition [data-code]")].map((node) =>
      node.getAttribute("data-code"),
    ),
  ).toEqual(["manual_check"]);
});

it("retains the fermenter blocker on refusal and clears it only when the server acknowledges readiness", async () => {
  setNativeTransitionButton(true);
  onTestFinished(() => {
    setNativeTransitionButton(false);
  });
  const operation = {
    kind: "action",
    name: "prepare_fermenter",
    action_type: "confirm_operation",
    parameters: {},
    form: { schema: [], data: {} },
    hints: [],
    timing: [],
  } satisfies BrewState["commands"][number];
  const transition = {
    kind: "transition",
    name: "finish_cooling",
    to: "transfer",
    blocking_actions: [operation.name],
    skipped_actions: [],
  } satisfies BrewState["commands"][number];
  const snapshot = brewSnapshot({
    stage: "cooling",
    sparge: null,
    commands: [operation, transition],
  });
  const reply = Promise.withResolvers<unknown>();
  const writes = vi.fn(() => {
    if (writes.mock.calls.length === 1)
      throw { code: "brew_action_unavailable", translation_domain: "brewery" };
    return reply.promise;
  });
  const fixture = brewFixture(snapshot, (request) => {
    expect(request).toMatchObject({
      type: "brewery/brews/execute",
      expected_revision: snapshot.revision,
      action: operation.name,
    });
    return writes();
  });
  await fixture.open();
  const button = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  const description = () =>
    button.shadowRoot!.querySelector("button")!.getAttribute("aria-description");
  const blocked = () => {
    expect(button.disabled).toBe(true);
    expect(description()).toBe("Fermenter not prepared");
    expect(fixture.root.querySelector(".transition [data-code]")).toBeNull();
  };
  await vi.waitFor(blocked);
  await fixture.click("Fermenter ready");
  await vi.waitFor(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  blocked();
  await fixture.click("Fermenter ready");
  blocked();
  expect(writes).toHaveBeenCalledTimes(2);
  reply.resolve({
    outcome: "applied",
    state: {
      ...snapshot,
      revision: 2,
      commands: [{ ...transition, blocking_actions: [] }],
      journal: [
        {
          stage: "cooling",
          entered_at: brewStart,
          entries: [
            {
              entry: {
                type: "operation_completed",
                action: operation.name,
                stage: "cooling",
                id: "fermenter-ready",
                occurred_at: brewObserved,
              },
              form: { schema: [], data: {} },
              can_delete: true,
            },
          ],
        },
      ],
    },
  });
  await vi.waitFor(() => {
    expect(button.disabled).toBe(false);
    expect(description()).toBeNull();
  });
});

it("keeps an open scaled brew note through measurement ACK, event, reconnect, and journal return", async () => {
  const snapshot = brewSnapshot({
    stage: "mashing",
    recipe_notes: {
      scale: "scaled",
      groups: [{ key: "general", notes: [{ kind: "notes", text: "Lactose 500 g.\n".repeat(90) }] }],
    },
    commands: [
      {
        kind: "action",
        name: "measure_sample",
        action_type: "measurement",
        parameters: { metric: "sample" },
        timing: [],
        hints: [],
        form: {
          schema: [
            {
              name: "ph",
              label_key: "brew.measurements.ph.title",
              selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
            },
          ],
          data: {},
        },
      },
    ],
  });
  const reply = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const fixture = brewFixture(snapshot, () => reply.promise);
  await fixture.open();
  const trigger = fixture.root.querySelector<HTMLElement>("ha-icon-button[aria-controls]")!;
  const calls = fixture.callWS.mock.calls.length;
  trigger.click();
  await nextTick();
  const body = fixture.root.querySelector(".note p");
  expect(body?.textContent).toContain("Lactose 500 g.");
  expect(fixture.root.querySelector(".notes-context")).not.toBeNull();
  expect(fixture.callWS.mock.calls).toHaveLength(calls);
  await fixture.click("Measure sample");
  fixture.enter("ph", "5.4");
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  const measured = { ...snapshot, revision: snapshot.revision + 1 };
  reply.resolve({ outcome: "applied", state: structuredClone(measured) });
  await vi.waitFor(() => expect(fixture.root.querySelector("form")).toBeNull());
  expect(fixture.root.querySelector(".note p")).toBe(body);
  fixture.push({ ...structuredClone(measured), observed_at: "2026-12-10T12:15:00Z" });
  await nextTick();
  expect(fixture.root.querySelector(".note p")).toBe(body);
  expect(fixture.callWS.mock.calls.slice(calls)).toEqual([
    [
      {
        type: "brewery/brews/execute",
        batch_id: snapshot.batch_id,
        expected_revision: snapshot.revision,
        action: "measure_sample",
        values: { ph: 5.4 },
      },
    ],
  ]);
  await fixture.click("Open log");
  await fixture.click("Brew");
  await vi.waitFor(() =>
    expect(fixture.root.querySelector(".note p")?.textContent).toContain("Lactose 500 g."),
  );
  const returnedBody = fixture.root.querySelector(".note p");
  const beforeReconnect = fixture.callWS.mock.calls.length;
  fixture.disconnect();
  await fixture.readyWithoutSnapshot();
  expect(fixture.root.querySelector(".note p")).toBe(returnedBody);
  fixture.push({ ...structuredClone(measured), observed_at: "2026-12-10T12:16:00Z" });
  await nextTick();
  expect(fixture.root.querySelector(".note p")).toBe(returnedBody);
  expect(fixture.callWS.mock.calls).toHaveLength(beforeReconnect);
  fixture.push({ ...measured, revision: measured.revision + 1, stage: "lautering" });
  await nextTick();
  expect(fixture.root.querySelector(".note p")).toBeNull();
});

it("opens the pinned chilling description from standalone Current brew without additional reads", async () => {
  const state = brewSnapshot({
    stage: "cooling",
    recipe_notes: {
      scale: "original",
      groups: [
        {
          key: "boil",
          notes: [
            { kind: "step", title: "Cooling", source_index: 1, text: "Use the immersion chiller." },
          ],
        },
      ],
    },
  });
  const fixture = currentFixture([state], [currentBatch(state.batch_id)]);
  const card = fixture.mount();
  const reference = () =>
    card.shadowRoot!.querySelector<HTMLElement>("ha-icon-button[aria-controls]");
  await vi.waitFor(() => expect(reference()).not.toBeNull());
  const calls = fixture.callWS.mock.calls.length;
  reference()!.click();
  await nextTick();
  expect(card.shadowRoot!.textContent).toContain("Use the immersion chiller.");
  expect(card.shadowRoot!.querySelector(".notes-context")).toBeNull();
  reference()!.click();
  await nextTick();
  expect(card.shadowRoot!.textContent).not.toContain("Use the immersion chiller.");
  expect(fixture.callWS.mock.calls).toHaveLength(calls);
});

it("counts only expanded short texts for the shared Finish reading button", async () => {
  const snapshot = brewSnapshot({
    recipe_notes: {
      scale: "original",
      groups: [
        { key: "general", notes: [{ kind: "notes", text: "First short" }] },
        { key: "mash", notes: [{ kind: "notes", text: "Earlier long" }] },
        { key: "boil", notes: [{ kind: "notes", text: "Second short" }] },
        { key: "packaging", notes: [{ kind: "notes", text: "Last long" }] },
      ],
    },
  });
  const fixture = currentFixture([snapshot], [currentBatch(snapshot.batch_id)]);
  const card = fixture.mount();
  const root = card.shadowRoot!;
  const trigger = await vi.waitFor(() => {
    const button = root.querySelector<HTMLElement>("ha-icon-button[aria-controls]");
    expect(button).not.toBeNull();
    return button!;
  });
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  const oldRect = HTMLElement.prototype.getBoundingClientRect;
  const oldRects = HTMLElement.prototype.getClientRects;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const text = this.querySelector(":scope > .note")?.textContent?.trim();
      if (text) return new DOMRect(0, 0, 320, text.endsWith("long") ? 500 : 250);
      return oldRect.call(this);
    });
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.querySelector(":scope > .note")) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    }
    return oldRects.call(this);
  });
  onTestFinished(() => {
    height.mockRestore();
    rect.mockRestore();
    rects.mockRestore();
  });
  trigger.click();
  await nextTick();
  const reference = root.getElementById(trigger.getAttribute("aria-controls")!)!;
  const panels = [...reference.querySelectorAll("ha-expansion-panel")];
  const count = () =>
    [...reference.querySelectorAll("ha-button")].filter(
      (button) => button.textContent?.trim() === "Finish reading",
    ).length;
  async function expand(index: number) {
    panels[index].dispatchEvent(
      new CustomEvent("expanded-will-change", { detail: { expanded: true } }),
    );
    await nextTick();
  }
  await expand(0);
  expect(count()).toBe(0);
  await expand(2);
  expect(count()).toBe(1);
  await expand(1);
  expect(count()).toBe(2);
  await expand(3);
  expect(count()).toBe(2);
});
