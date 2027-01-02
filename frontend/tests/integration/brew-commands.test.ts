// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, nextTick } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { selectMenuItem } from "../fixtures/brewery-card-helpers";
import { manageDialog, dialogButton } from "../fixtures/brewery-card-dialogs";
import { brewStart, brewObserved, brewSnapshot, brewReport } from "../fixtures/brew-snapshots";
import { brewFixture } from "../fixtures/active-brew";
import { currentBatch, currentFixture } from "../fixtures/current-brew";
import { preparationSnapshot } from "../fixtures/brew-preparation";

installBreweryCardFixture();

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
  await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
  await fixture.click("Open log");
  await waitForUi(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
  await fixture.click("Brew");
  await waitForUi(() => expect(values()).toEqual(["note", "report", "journal"]));
  fixture.push({ ...snapshot, stage: "pre_boil", revision: 3, sparge: null });
  await waitForUi(() =>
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
  await waitForUi(() => expect(values()).toEqual(["note", "report", "journal"]));
  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  await waitForUi(() => expect(values()).toEqual(["note", "journal"]));
  await fixture.click("Open log");
  await waitForUi(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
});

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

  await waitForUi(() => {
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

  await waitForUi(() => {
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

it("names equal main and dilution portions separately in the mixing controls", async () => {
  const planned = spargeCommands[0];
  if (planned.kind !== "action") throw new Error("Expected planned water fixture");
  const commands = ["add_main_water", "add_dilution_water"].map((name) => ({
    ...planned,
    name,
    parameters: {
      volume: { volume: { value: 2, unit: "l" }, temperature: { value: 20, unit: "C" } },
    },
  }));
  const actions = ["clarify_steeping", "record_steeping", "confirm_og_basis"];
  const initial = brewSnapshot({
    commands: [
      ...commands,
      ...actions.map((name) => ({
        ...planned,
        name,
        action_type: name,
        parameters: {},
      })),
    ],
    stage: "mixing",
    sparge: null,
    journal: [
      {
        stage: "mixing",
        entered_at: brewStart,
        duration_seconds: 18,
        entries: actions.map((action) => ({
          entry: {
            type: "operation_completed",
            action,
            stage: "mixing",
            id: action,
            occurred_at: brewObserved,
          },
          form: { schema: [], data: {} },
          can_delete: true,
        })),
      },
    ],
  });
  const fixture = brewFixture(initial, () => ({ outcome: "applied", state: initial }));
  await fixture.open();
  expect(fixture.root.querySelector("ha-checkbox.operation")).toBeNull();
  const labels = [...fixture.root.querySelectorAll(".sparge-command ha-button")].map((button) =>
    button.getAttribute("accessible-label"),
  );
  expect(labels).toEqual([
    expect.stringContaining("Add main water · 2 L"),
    expect.stringContaining("Add dilution water · 2 L"),
  ]);
  await fixture.click("Add main water · 2 L");
  expect(fixture.callWS).toHaveBeenCalledWith(
    expect.objectContaining({ action: "add_main_water" }),
  );
});

it("shows distinct equal-name portion choices and scoped offers on the compact brew card", async () => {
  const commands: BrewState["commands"] = [
    {
      kind: "action",
      name: "add_top_up_water",
      action_type: "top_up_water",
      parameters: {
        portion_offers: {
          first: {
            label: "A · #1",
            recommended_top_up_volume: {
              volume: { value: 4, unit: "l" },
              temperature: { value: 20, unit: "C" },
            },
          },
          tiny: {
            label: "A · #3",
            top_up_below_step: {
              volume: { value: 0.04829, unit: "l" },
              temperature: { value: 20, unit: "C" },
            },
            close_to_target: true,
            correction_final_volume_l: 20.048276,
          },
          second: { label: "A · #2", reason: "yeast_pitched" },
        },
      },
      form: {
        schema: [
          {
            name: "portion_id",
            label_key: "brew.journal.fields.portion",
            selector: {
              select: {
                options: [
                  { value: "first", label: "A · #1", label_key: "brew.journal.fields.portion" },
                  { value: "second", label: "A · #2", label_key: "brew.journal.fields.portion" },
                ],
              },
            },
          },
        ],
        data: {},
      },
      hints: [],
      timing: [],
    },
  ];
  const state = brewSnapshot({ commands, stage: "mixing", sparge: null });
  const fixture = brewFixture(state, () => ({ outcome: "applied", state }));
  await fixture.open();
  (fixture.root.host as HTMLElement).style.inlineSize = "320px";
  const details = [...fixture.root.querySelectorAll(".command-detail")].map(
    (row) => row.textContent,
  );
  expect(details).toEqual([
    expect.stringMatching(/A · #1.*4 L/),
    expect.stringMatching(/A · #3.*<\s*0\.1 L.*Estimated final volume.*Close to target/),
    expect.stringMatching(/A · #2.*Yeast has been pitched/),
  ]);
  await fixture.click("Top up with water");
  await waitForUi(() => expect(fixture.root.querySelector("form ha-selector")).toBeTruthy());
  const native = fixture.root.querySelector("form ha-selector") as HTMLElement & { name: string };
  expect(native.name).toBe("portion_id");
});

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
  await waitForUi(() =>
    expect(fixture.root.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "1.947",
    ),
  );
  const progress = fixture.root.querySelector(".sparge-progress")!;
  expect([...progress.querySelectorAll("dt")].map((item) => item.textContent)).toEqual([
    "Added",
    "Remaining",
  ]);
  expect(progress.querySelector(".sparge-total")?.textContent).toBe("1.95/ 6 L");
  expect(progress.querySelector(".sparge-remaining dd")?.textContent).toBe("4.05 L");
  expect(progress.textContent?.match(/20 °C/g)).toHaveLength(1);
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 1,
    action: "add_sparge_water",
  });
  await fixture.click("Finish lautering and sparging");
  await waitForUi(() =>
    expect(dialog()?.shadowRoot?.querySelector("li")?.textContent).toBe("Add sparge water"),
  );
  expect(haptics).toEqual(["light", "warning"]);
  dialogButton(dialog(), "Finish stage")!.click();
  await waitForUi(() => expect(dialog()).toBeNull());
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/execute",
    batch_id: "batch-1",
    expected_revision: 2,
    action: "finish_lautering",
    confirm_skips: true,
  });
  await waitForUi(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));

  expect(haptics).toEqual(["light", "warning", "success"]);

  fixture.socket.connected = false;
  fixture.socket.dispatchEvent(new Event("disconnected"));
  fixture.subscribers[0]!(initial);
  fixture.socket.connected = true;
  fixture.push(later);
  fixture.socket.dispatchEvent(new Event("ready"));
  await waitForUi(() => expect(fixture.subscribers).toHaveLength(2));
  expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil");
  fixture.card.remove();
  expect(fixture.unsubscribe).toHaveBeenCalledTimes(2);
  document.body.append(fixture.card);
  await waitForUi(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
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
  await waitForUi(() => expect(events.has("batch-1")).toBe(true));
  navigation.push({ name: "brew", batchId: "batch-2" });
  await waitForUi(() => expect(events.has("batch-2")).toBe(true));
  ackB.resolve(closeB);
  events.get("batch-2")!(brewSnapshot({ batch_id: "batch-2", stage: "pre_boil" }));
  await waitForUi(() => expect(root.querySelector("h3")?.textContent).toBe("Pre-boil"));
  events.get("batch-1")!(brewSnapshot({ revision: 99 }));
  ackA.resolve(closeA);
  await waitForUi(() => expect(closeA).toHaveBeenCalledOnce());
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
  await waitForUi(() => expect(closeB).toHaveBeenCalledOnce());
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
  await waitForUi(() => expect(fixture.button("Add 2 L")).toBeDefined());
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
  expect(button.querySelector("ha-spinner")).toBeNull();
  const neighbor = fixture.button("Different portion");
  expect(neighbor).toBeTruthy();
  expect(neighbor?.querySelector("ha-spinner")).toBeNull();
  fixture.push(brewSnapshot({ revision: 3, stage: "pre_boil", sparge: null }));
  await waitForUi(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
  ack.resolve({
    outcome: "applied",
    state: brewSnapshot({ revision: 2, commands: spargeCommands }),
  });
  await waitForUi(() => expect(fixture.button("Open log")).toHaveProperty("disabled", false));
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
  await waitForUi(() =>
    expect(dialogButton(dialog(), "Finish stage")).toHaveProperty("disabled", false),
  );
  fixture.push(brewSnapshot({ revision: 2, stage: "pre_boil", sparge: null }));
  await waitForUi(() => expect(dialog()).toBeNull());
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
    await waitForUi(() => expect(dialog()).not.toBeNull());
    dialogButton(dialog(), "Finish stage")!.click();
    await waitForUi(() => expect(fixture.subscribers.length).toBeGreaterThanOrEqual(2));
    expect(results).toBe(1);
    expect(haptics).toEqual(["warning"]);
    if (outcome === "unsaved") {
      await waitForUi(() => expect(dialog()).not.toBeNull());
      expect(dialog()?.shadowRoot?.querySelector('[role="status"]')?.textContent).toContain(
        "did not confirm",
      );
      dialogButton(dialog(), "Finish stage")!.click();
    }
    await waitForUi(() =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
    );
    expect(results).toBe(outcome === "saved" ? 1 : 2);
    expect(haptics).toEqual(outcome === "saved" ? ["warning"] : ["warning", "success"]);
    expect(history.state).toEqual(brewPosition);
    history.back();
    await waitForUi(() => expect(history.state).toEqual(planPosition));
    await waitForUi(() => expect(fixture.root.querySelector(".report")).toBeNull());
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
    await waitForUi(() => expect(dialog()).not.toBeNull());
    expect(history.state).toEqual({ dialog: "brewery-transition-dialog" });
    dismiss();
    await waitForUi(() => expect(history.state).toEqual(brewPosition));
    await waitForUi(() => expect(dialog()).toBeNull());
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Lautering and sparging");
  }
  expect(
    fixture.callWS.mock.calls
      .filter(([request]) => request.type === "brewery/brews/execute")
      .map(([request]) => request.confirm_skips),
  ).toEqual([undefined, undefined, undefined]);
  history.back();
  await waitForUi(() => expect(fixture.button("Open brew")).toBeDefined());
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
  await waitForUi(() => expect(dialog()).not.toBeNull());
  dialogButton(dialog(), "Finish stage")!.click();
  const confirms = () => fixture.callWS.mock.calls.filter(([request]) => request.confirm_skips);
  await waitForUi(() => expect(confirms()).toHaveLength(1));
  expect(history.state).toEqual({ dialog: "ha-other-dialog" });
  await waitForUi(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  history.back();
  await waitForUi(() => expect(history.state).toEqual(brewPosition));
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
  await waitForUi(() => expect(operationButton()).toHaveProperty("checked", false));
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
  await waitForUi(() => expect(button).toHaveProperty("checked", true));
  expect(operationButton()).toBe(button);
  expect(observer.button(operation.name)).toHaveProperty("checked", true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  fixture.button("begin")!.click();
  expect(requestCount).toBe(1);
  expect(haptics).toEqual([]);

  acknowledgement.resolve({ outcome: "applied", state: marked });
  await waitForUi(() => expect(haptics).toEqual(["light"]));
  fixture.push(concurrent);
  observer.push(concurrent);
  await fixture.click(operation.name);
  await waitForUi(() => expect(haptics).toEqual(["light", "failure"]));
  expect(button).toHaveProperty("checked", true);
  expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy();
  await fixture.click(operation.name);
  await waitForUi(() => expect(button).toHaveProperty("checked", false));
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
  await waitForUi(() =>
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
    await waitForUi(() => expect(row()).toHaveProperty("checked", change === "remove"));
    const original = row();
    await fixture.click(operation.name);
    await waitForUi(() => expect(fixture.subscribers).toHaveLength(2));
    await waitForUi(() => expect(row()).toHaveProperty("checked", change === "mark"));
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
  await waitForUi(() => expect(fixture.root.textContent).toContain("2.3 L at 20 °C"));
  expect(fixture.root.querySelector(".kettle")?.textContent).toContain("20 L");
  expect(
    [...fixture.root.querySelectorAll(".kettle dt")]
      .map((label) => label.textContent)
      .filter((label) => label?.includes("20 °C")),
  ).toEqual(["Kettle volume at 20 °C", "Planned end-of-boil volume at 20 °C"]);
  const changed = structuredClone(snapshot);
  changed.revision++;
  const action = changed.commands[0]!;
  if (action.kind !== "action") throw new Error("Expected top-up action");
  action.parameters.recommended_top_up_volume = {
    volume: reading,
    temperature: { value: 68, unit: "F" },
  };
  fixture.push(changed);
  await waitForUi(() => expect(fixture.root.textContent).toContain("2.3 L at 68 °F"));
  delete action.parameters.recommended_top_up_volume;
  action.parameters.kettle = {
    volume_l: 22,
    volume_estimated: true,
    density_sg: 1.06,
    density_stale: true,
    target_sg: 1.05,
  };
  action.parameters.reason = "missing_dilution_inputs";
  fixture.push({ ...changed, revision: 3 });
  await waitForUi(() => {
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
  action.parameters.reason = "dilution_not_needed";
  fixture.push({ ...changed, revision: 4 });
  await waitForUi(() =>
    expect(fixture.root.textContent).toContain("No dilution needed to adjust gravity"),
  );
  delete action.parameters.reason;
  fixture.push({ ...changed, revision: 5 });
  await waitForUi(() => {
    expect(fixture.root.querySelector(".kettle")?.textContent).toContain("1.050");
    expect(fixture.root.textContent).not.toContain("No dilution needed to adjust gravity");
  });
  action.parameters.top_up_below_step = { volume: { value: 0.04, unit: "l" }, temperature };
  action.form!.data = { temperature: 20 };
  fixture.push({ ...changed, revision: 6 });
  await waitForUi(() => expect(fixture.root.textContent).toContain("< 0.1 L"));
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
  await waitForUi(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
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
    await waitForUi(() => expect(menu()).toBeTruthy());
    const position = history.state;
    expect(root.querySelectorAll("ha-dropdown")).toHaveLength(1);
    expect(root.querySelector(".transitions ha-button")).toHaveProperty("disabled", true);
    expect(trigger()).toHaveProperty("disabled", false);
    const stableTrigger = trigger();
    const focus = vi.spyOn(stableTrigger, "focus");
    const open = async () => {
      trigger().click();
      select();
      await waitForUi(() => expect(dialogButton(dialog(), "Cancel brew")).toBeTruthy());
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
      await waitForUi(() => expect(dialog()).toBeNull());
      await waitForUi(() => expect(history.state).toEqual(position));
      await waitForUi(() => expect(focus).toHaveBeenCalledOnce());
      expect(writes()).toHaveLength(0);
    }

    await open();
    const revised = { ...initial, revision: 2, commands: [cancel] };
    push(revised);
    await waitForUi(() => expect(dialog()).toBeNull());
    await waitForUi(() => expect(history.state).toEqual(position));
    expect(writes()).toHaveLength(0);
    expect(root.querySelectorAll(".transitions ha-button")).toHaveLength(0);
    // Keep an ordinary transition alongside the retry to verify addressability.
    push({ ...initial, revision: 3 });
    await waitForUi(() => expect(root.querySelector(".transitions ha-button")).toBeTruthy());

    focus.mockClear();
    await open();
    expect(writes()).toHaveLength(0);
    dialogButton(dialog(), "Cancel brew")!.click();
    await waitForUi(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    expect(trigger()).toBe(stableTrigger);
    expect(trigger()).toHaveProperty("disabled", true);
    expect(root.querySelector("ha-spinner")).toBeNull();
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
    await waitForUi(() => expect(focus).toHaveBeenCalledOnce());
    expect(trigger()).toHaveProperty("disabled", false);
    expect(trigger().getAttribute("aria-busy")).toBe("false");
    expect(trigger().querySelector("ha-spinner")).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeTruthy();

    await open();
    expect(writes()).toHaveLength(1);
    dialogButton(dialog(), "Cancel brew")!.click();
    await waitForUi(() => expect(trigger().getAttribute("aria-busy")).toBe("true"));
    expect(writes()).toHaveLength(2);
    push({ ...initial, revision: 4 });
    late.resolve({ outcome: "revision_conflict", state: { ...revised, commands: [] } });
    await waitForUi(() => expect(trigger()).toHaveProperty("disabled", false));
    expect(root.querySelector(".transitions ha-button")).toBeTruthy();
    await open();
    dialogButton(dialog(), "Cancel")!.click();
    await waitForUi(() => expect(history.state).toEqual(position));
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
      await waitForUi(() => expect(dialogButton(dialog(), "Cancel brew")).toBeTruthy());
      dialogButton(dialog(), "Cancel brew")!.click();
      await waitForUi(() => expect(trigger.getAttribute("aria-busy")).toBe("true"));
    };
    await confirm();
    fixture.socket.connected = false;
    fixture.socket.dispatchEvent(new Event("disconnected"));
    await waitForUi(() => expect(fixture.button("Open report")).toBeUndefined());
    if (outcome === "reply") first.resolve({ outcome: "revision_conflict", state: initial });
    else first.reject(new Error("Connection lost"));
    await waitForUi(() => expect(trigger.getAttribute("aria-busy")).toBe("false"));
    expect(focus).not.toHaveBeenCalled();
    if (outcome === "leave") {
      await fixture.click("Open log");
      await waitForUi(() => expect(trigger.isConnected).toBe(false));
    }
    fixture.push({ ...initial, revision: 3 }, false);
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    expect(writes()).toHaveLength(1);
    if (outcome === "leave") {
      await waitForUi(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew log"));
      expect(focus).not.toHaveBeenCalled();
      return;
    }
    await waitForUi(() => expect(focus).toHaveBeenCalledOnce());
    await confirm();
    expect(writes().map(([r]) => r.expected_revision)).toEqual([1, 3]);
    retry.resolve({
      outcome: "applied",
      state: { ...initial, revision: 4, stage: "cancelled", commands: [] },
    });
    await waitForUi(() =>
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
    await waitForUi(() => expect(fixture.button(gravity)).toHaveProperty("disabled", true));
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
    await waitForUi(() => expect(deadlines()).toHaveLength(2));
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
  await waitForUi(() => expect(reference()).not.toBeNull());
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

it.each(["mashing", "lautering", "boil"])(
  "puts %s profile notes only in the header reference",
  async (stage) => {
    const group = stage === "boil" ? "boil" : "mash";
    const state = brewSnapshot({
      stage,
      recipe_notes: {
        scale: "original",
        groups: [
          {
            key: group,
            notes: [
              { kind: "notes", text: "Pinned profile note" },
              ...(stage === "boil"
                ? []
                : [
                    {
                      kind: "step" as const,
                      title: "Pinned step",
                      text: "Step-specific instruction",
                      source_index: 0,
                      ...(stage === "lautering" && { sparge: true }),
                    },
                  ]),
            ],
          },
        ],
      },
    });
    const fixture = currentFixture([state], [currentBatch(state.batch_id)]);
    const root = fixture.mount().shadowRoot!;
    const trigger = await waitForUi(() => {
      const button = root.querySelector<HTMLElement>("ha-icon-button[aria-controls]");
      expect(button).not.toBeNull();
      return button!;
    });
    const panel = root.getElementById(trigger.getAttribute("aria-controls")!)!;
    expect(panel.hidden).toBe(true);
    expect(root.textContent).not.toContain("Pinned profile note");
    expect(root.querySelector(".brew-controls > ha-expansion-panel")).toBeNull();
    trigger.click();
    await nextTick();
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain("Pinned profile note");
    trigger.click();
    await nextTick();
    expect(panel.hidden).toBe(true);
    if (stage !== "boil") {
      const step = root.querySelector<HTMLElement>('ha-icon-button[aria-controls*="-step-note-"]')!;
      expect(step).not.toBeNull();
      step.click();
      await nextTick();
      const stepPanel = root.getElementById(step.getAttribute("aria-controls")!)!;
      expect(stepPanel.textContent).toContain("Step-specific instruction");
      expect(panel.hidden).toBe(true);
    }
  },
);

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
  const trigger = await waitForUi(() => {
    const button = root.querySelector<HTMLElement>("ha-icon-button[aria-controls]");
    expect(button).not.toBeNull();
    return button!;
  });
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  let triggerTop = 40;
  const oldRect = HTMLElement.prototype.getBoundingClientRect;
  const oldRects = HTMLElement.prototype.getClientRects;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this === trigger) return new DOMRect(0, triggerTop, 28, 28);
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
  const scroll = trigger.parentElement!;
  trigger.tabIndex = 0;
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
  scroll.style.overflowY = "auto";
  triggerTop = 60;
  const finish = [...reference.querySelectorAll("ha-button")].find(
    (button) => button.textContent?.trim() === "Finish reading",
  )!;
  finish.click();
  await waitForUi(() => expect(root.activeElement).toBe(trigger));
  expect(reference.hidden).toBe(true);
  expect(scroll.scrollTop).toBe(20);
});

it("previews gravity raise without writing and clears input across portion and reading changes", async () => {
  const snapshot = brewSnapshot({
    stage: "mixing",
    commands: [
      {
        kind: "action",
        name: "add_top_up_water",
        action_type: "top_up_water",
        parameters: {
          portion_offers: {
            a: { label: "A", can_raise_gravity: true },
            b: { label: "B", can_raise_gravity: true },
            c: { label: "C", reason: "missing_dilution_inputs" },
          },
        },
        form: { schema: [], data: {} },
        hints: [],
        timing: [],
      },
    ],
  });
  const reply = {
    outcome: "calculated",
    dose_g: 2619.637274241,
    final_volume_l: 21.807394869491,
    close_to_target: false,
  };
  const late = Promise.withResolvers<typeof reply>();
  const previousOwner = Promise.withResolvers<typeof reply>();
  const currentOwner = Promise.withResolvers<typeof reply>();
  let currentAttempts = 0;
  const fixture = brewFixture(snapshot, (request) => {
    expect(request.type).toBe("brewery/brews/preview_gravity_raise");
    if (request.extract_percent === 81) return previousOwner.promise;
    if (request.extract_percent === 85) {
      currentAttempts++;
      return currentAttempts === 1 ? currentOwner.promise : { ...reply, dose_g: 0.49 };
    }
    return request.portion_id === "a" ? reply : late.promise;
  });
  await fixture.open();
  await fixture.click("Raise gravity");
  const input = () => fixture.root.querySelector<HTMLInputElement>(".gravity-raise input")!;
  function select(id: string) {
    const field = fixture.root.querySelector<HTMLElementTagNameMap["ha-radio-group"]>(
      ".gravity-raise ha-radio-group",
    )!;
    field.value = id;
    field.dispatchEvent(new Event("change"));
  }
  function enter(value: string) {
    input().value = value;
    input().dispatchEvent(new Event("input"));
  }
  expect(input().disabled).toBe(true);
  select("c");
  await nextTick();
  expect(input().disabled).toBe(true);
  select("a");
  await nextTick();
  enter("82,0");
  await fixture.click("Calculate addition");
  expect(fixture.callWS).toHaveBeenLastCalledWith({
    type: "brewery/brews/preview_gravity_raise",
    batch_id: snapshot.batch_id,
    expected_revision: snapshot.revision,
    portion_id: "a",
    extract_percent: 82,
  });
  expect(fixture.root.querySelector(".gravity-raise [role=status]")?.textContent).toMatch(
    /2,620\s*g/,
  );

  select("b");
  await nextTick();
  expect(input().value).toBe("");
  expect(fixture.root.querySelector(".gravity-raise [role=status]")?.textContent).not.toContain(
    "620",
  );
  enter("84");
  await nextTick();
  const panel = fixture.root.querySelector(".gravity-raise form")!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    panel.dispatchEvent(new Event("submit", { cancelable: true }));
    panel.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTick();
    expect(panel.querySelector("ha-button")?.disabled).toBe(true);
    expect(
      fixture.callWS.mock.calls.filter(([request]) => request.portion_id === "b"),
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(panel.querySelector("ha-spinner")).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(panel.querySelector("ha-spinner")).not.toBeNull();
  } finally {
    select("c");
    vi.useRealTimers();
  }
  await nextTick();
  expect(input().value).toBe("");
  late.resolve(reply);
  await nextTick();
  expect(fixture.root.querySelector(".gravity-raise [role=status]")?.textContent).not.toContain(
    "620",
  );

  select("a");
  await nextTick();
  enter("80");
  await fixture.click("Raise gravity");
  await fixture.click("Raise gravity");
  expect(input().value).toBe("");
  fixture.disconnect();
  await fixture.readyWithoutSnapshot();
  fixture.push({ ...snapshot, revision: snapshot.revision + 1 });
  await waitForUi(() => expect(fixture.button("Raise gravity")?.isConnected).toBe(true));
  expect(fixture.root.querySelector(".gravity-raise form")).toBeNull();
  const previewsAndWrites = () =>
    fixture.callWS.mock.calls
      .map(([request]) => request)
      .filter(({ type }) =>
        ["brewery/brews/preview_gravity_raise", "brewery/brews/execute"].includes(String(type)),
      );
  expect(previewsAndWrites().map(({ portion_id }) => portion_id)).toEqual(["a", "b"]);
  await fixture.click("Raise gravity");
  select("a");
  await nextTick();
  enter("82");
  await fixture.click("Calculate addition");
  expect(previewsAndWrites()).toHaveLength(3);
  expect(previewsAndWrites().at(-1)).toMatchObject({
    type: "brewery/brews/preview_gravity_raise",
    expected_revision: snapshot.revision + 1,
    portion_id: "a",
  });

  enter("81");
  await fixture.click("Calculate addition");
  expect(fixture.button("Calculate addition")).toHaveProperty("disabled", true);
  const oldRequest = previewsAndWrites().at(-1);
  expect(oldRequest).toMatchObject({ extract_percent: 81, portion_id: "a" });

  const nextConnection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: fixture.socket.subscribeMessage,
  });
  const subscriptionCount = fixture.subscribers.length;
  fixture.card.hass = {
    ...fixture.client,
    connection: nextConnection as HomeAssistant["connection"],
  };
  await waitForUi(() => expect(fixture.subscribers).toHaveLength(subscriptionCount + 1));
  fixture.push({ ...snapshot, revision: snapshot.revision + 1 });
  await waitForUi(() => {
    expect(fixture.button("Raise gravity")).toHaveProperty("disabled", false);
    expect(fixture.root.querySelector(".gravity-raise form")).toBeNull();
  });
  await fixture.click("Raise gravity");
  expect(previewsAndWrites()).toHaveLength(4);
  select("b");
  await nextTick();
  enter("85");
  await fixture.click("Calculate addition");
  const currentRequest = {
    type: "brewery/brews/preview_gravity_raise",
    batch_id: snapshot.batch_id,
    expected_revision: snapshot.revision + 1,
    portion_id: "b",
    extract_percent: 85,
  };
  expect(previewsAndWrites().slice(4)).toEqual([currentRequest]);
  const callsWhileHeld = fixture.callWS.mock.calls.length;

  const status = () => fixture.root.querySelector(".gravity-raise form [role=status]")!.textContent;
  previousOwner.resolve(reply);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(fixture.button("Calculate addition")).toHaveProperty("disabled", true);
  expect(status()?.trim()).toBe("");
  expect(previewsAndWrites().slice(4)).toEqual([currentRequest]);

  currentOwner.reject(new Error("Transport failure"));
  await waitForUi(() =>
    expect(status()?.trim()).toBe("Could not complete the request. Try again."),
  );
  expect(fixture.button("Calculate addition")).toHaveProperty("disabled", false);
  expect(fixture.callWS).toHaveBeenCalledTimes(callsWhileHeld);
  expect(previewsAndWrites().slice(4)).toEqual([currentRequest]);
  await fixture.click("Calculate addition");
  await waitForUi(() => expect(status()).toMatch(/<\s*1\s*g\b/));
  expect(previewsAndWrites().slice(4)).toEqual([currentRequest, currentRequest]);
});

it.each([
  ["mixing", "Add ingredient for gravity correction"],
  ["boil", "Add extract"],
] as const)("records the manual ingredient on %s and reads it back", async (stage, label) => {
  const snapshot = brewSnapshot({
    stage,
    commands: [
      {
        kind: "action",
        name: "add_gravity_ingredient",
        action_type: "gravity_ingredient",
        parameters: {},
        form: {
          schema: [
            {
              name: "name",
              label_key: "brew.journal.fields.ingredient",
              ...(stage === "boil" && { helper_key: "brew.messages.add_extract_help" }),
              selector: { text: {} },
              required: true,
            },
            {
              name: "amount",
              label_key: "brew.journal.fields.amount",
              selector: { number: { unit_of_measurement: "g", mode: "box", step: "any" } },
              required: true,
            },
          ],
          data: {},
        },
        timing: [],
        hints: [],
      },
    ],
  });
  const fact = {
    type: "gravity_ingredient_added",
    stage,
    id: "extract-1",
    occurred_at: brewObserved,
    name: "Dextrose",
    amount: { value: 42, unit: "g" },
  } as const;
  const accepted = brewSnapshot({
    ...snapshot,
    revision: snapshot.revision + 1,
    journal: [
      {
        stage,
        entered_at: brewStart,
        duration_seconds: 10,
        entries: [{ entry: fact, form: { schema: [], data: {} }, can_delete: true }],
      },
    ],
  });
  const fixture = brewFixture(snapshot, () => ({ outcome: "applied", state: accepted }));
  const writes = () =>
    fixture.callWS.mock.calls.flatMap(([request]) =>
      request.type === "brewery/brews/execute" ? [request] : [],
    );
  const nameControl = () =>
    [
      ...fixture.root.querySelectorAll<HTMLElement & { name: string; value?: string }>(
        "form ha-selector",
      ),
    ].find((control) => control.name === "name")!;
  const enterName = (value: string) =>
    nameControl().dispatchEvent(new CustomEvent("value-changed", { detail: { value } }));
  await fixture.open();
  await fixture.click(label);
  expect(fixture.input("amount").value).toBe("");
  if (stage === "boil")
    expect(nameControl()).toHaveProperty(
      "helper",
      "For example, malt extract, sugar, or dextrose.",
    );
  enterName("Discarded");
  fixture.enter("amount", "20");
  await fixture.click("Cancel");
  expect(writes()).toEqual([]);
  await fixture.click(label);
  expect(nameControl().value ?? "").toBe("");
  enterName("Dextrose");
  fixture.enter("amount", "42");
  await fixture.click("Confirm");
  expect(writes()).toEqual([
    {
      type: "brewery/brews/execute",
      batch_id: snapshot.batch_id,
      expected_revision: snapshot.revision,
      action: "add_gravity_ingredient",
      values: { name: "Dextrose", amount: 42 },
    },
  ]);
  await fixture.click("Open log");
  await waitForUi(() =>
    expect(fixture.root.querySelector(".timeline")?.textContent).toMatch(/Dextrose.*42\s*g/s),
  );
  expect(writes()).toHaveLength(1);
});

it("places offered hop refinement in the order of the pinned parent commands", async () => {
  const snapshot = brewSnapshot({
    stage: "pre_boil",
    hop_refinement: { reason: "no_accepted_forecast" },
    commands: [
      {
        kind: "action",
        name: "observe_wort",
        action_type: "measurement",
        parameters: { metric: "wort_observation" },
        form: { schema: [], data: {} },
        hints: [],
        timing: [],
      },
      {
        kind: "action",
        name: "refine_hop_weights",
        action_type: "hop_refinement",
        parameters: {},
        form: { schema: [], data: {} },
        hints: [],
        timing: [],
      },
      {
        kind: "action",
        name: "measure_sample",
        action_type: "measurement",
        parameters: { metric: "sample" },
        form: { schema: [], data: {} },
        hints: [],
        timing: [],
      },
    ],
  });
  const fixture = brewFixture(snapshot, () => undefined);
  await fixture.open();
  const ordered = () =>
    [...fixture.root.querySelectorAll(".commands > *")].map((row) =>
      row.matches(".refinement-command")
        ? "refinement"
        : row.querySelector(".command-label")?.textContent?.trim(),
    );
  await waitForUi(() =>
    expect(ordered()).toEqual(["Measure wort", "refinement", "Measure sample"]),
  );

  fixture.push({
    ...snapshot,
    revision: 2,
    commands: snapshot.commands.filter(({ name }) => name !== "refine_hop_weights"),
  });
  await waitForUi(() => expect(ordered()).toEqual(["Measure wort", "Measure sample"]));
});
