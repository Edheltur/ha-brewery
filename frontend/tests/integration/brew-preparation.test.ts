// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import {
  installBreweryCardFixture,
  HaButton,
  type HaCheckbox,
  type ExpansionPanel,
  useNativeTransitionButton,
} from "../fixtures/brewery-card";
import { brewStart, brewObserved, brewSnapshot } from "../fixtures/brew-snapshots";
import { brewFixture } from "../fixtures/active-brew";
import { currentBatch, currentButton, currentFixture } from "../fixtures/current-brew";
import { preparationSnapshot } from "../fixtures/brew-preparation";

installBreweryCardFixture();

it("opens the same readiness program from the catalog and the current brew card", async () => {
  const snapshot = preparationSnapshot();
  const program = snapshot.stage_program!;
  const mash = program.mash!;
  mash.seconds = 4200;
  mash.rests[0]!.seconds = 3600;
  mash.rests.push({ name: "Mash-out", seconds: 600, temperature: { value: 76, unit: "C" } });
  const base = program.boil!.additions[0]!;
  program.boil!.additions = [
    { name: "Magnum", kind: "hop" as const, command: "add_hop", mass: 20.3, start: 0, index: 0 },
    {
      name: "Lactose",
      kind: "fermentable" as const,
      command: "add_fermentable",
      mass: 625,
      start: 50,
      index: 3,
    },
    {
      name: "East Kent Golding",
      kind: "hop" as const,
      command: "add_hop",
      mass: 15,
      start: 50,
      index: 1,
    },
  ].map(({ name, kind, command, mass, start, index }, row) => ({
    ...base,
    kind,
    command,
    index,
    number: row + 1,
    name,
    amount: { value: mass, unit: "g" },
    from_start_seconds: start * 60,
    to_end_seconds: (60 - start) * 60,
  }));
  program.other_additions = [
    {
      stage: "mashing",
      additions: [
        {
          ...base,
          kind: "fermentable",
          command: "add_fermentable",
          index: 2,
          number: 1,
          name: "Dextrose",
          phase: "mash" as const,
          amount: { value: 100, unit: "g" },
          from_start_seconds: 0,
          to_end_seconds: null,
        },
        ...["Chocolate Malt", "Roasted Barley"].map((name, index) => ({
          ...base,
          kind: "malt" as const,
          command: "add_malt",
          index,
          number: index + 2,
          name,
          phase: "mash" as const,
          amount: { value: 250, unit: "g" as const },
          from_start_seconds: 2700,
          to_end_seconds: null,
        })),
      ],
    },
  ];
  const additions = [...program.other_additions[0]!.additions, ...program.boil!.additions];
  // Malt and other fermentables share the same source array, across stages.
  expect(
    additions
      .filter(({ kind }) => kind === "malt" || kind === "fermentable")
      .map(({ index }) => index)
      .sort((a, b) => a - b),
  ).toEqual([0, 1, 2, 3]);
  expect(additions.filter(({ kind }) => kind === "hop").map(({ index }) => index)).toEqual([0, 1]);
  program.incomplete_additions = true;
  const catalog = brewFixture(snapshot, () => {
    throw new Error("Unexpected write");
  });
  const currentEntry = currentFixture([snapshot], [currentBatch(snapshot.batch_id)]);
  const current = currentEntry.mount();
  await catalog.open();

  for (const card of [catalog.card, current]) {
    const root = card.shadowRoot!;
    await waitForUi(() => expect(root.querySelector(".stage h3")?.textContent).toBe("Preparation"));
    expect(currentButton(card, "Export batch plan as BeerJSON")).toBeUndefined();
    expect(root.querySelector(".readiness-count")?.textContent).toContain("Ready: 0 of 1");
    expect(currentButton(card, "Start heating mash water")).toHaveProperty("disabled", true);
    const group = root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
    expect(group.expanded).toBe(false);
    group.shadowRoot!.querySelector("button")!.click();
    expect(group.expanded).toBe(true);
    expect(group.querySelectorAll(".addition-program")).toHaveLength(2);
    group.shadowRoot!.querySelector("button")!.click();
    expect(group.expanded).toBe(false);
    group.shadowRoot!.querySelector("button")!.click();
    expect(group.expanded).toBe(true);
    const boil = group.querySelector('table[aria-label="Boil program"]')!;
    expect(
      [...boil.querySelectorAll("thead .quantity")].map((cell) => cell.textContent?.trim()),
    ).toEqual(["From start", "To end"]);
    const rows = (table: Element) =>
      [...table.querySelectorAll("tbody tr")].map((row) =>
        [...row.children].map((cell) => cell.textContent?.trim().replace(/\s/g, " ")),
      );
    expect(rows(boil)).toEqual([
      ["1. Magnum", "20.3 g", "0", "60"],
      ["2. Lactose", "625 g", "50", "10"],
      ["3. East Kent Golding", "15 g", "50", "10"],
    ]);
    const mash = group.querySelector("table.addition-program.mash")!;
    expect([...group.querySelectorAll("table")]).toEqual([
      group.querySelector("table"),
      mash,
      boil,
    ]);
    expect(mash.querySelectorAll("thead .quantity")).toHaveLength(1);
    expect(mash.querySelectorAll("tbody ha-icon")).toHaveLength(3);
    expect(rows(mash)).toEqual([
      ["1. Dextrose", "100 g", "0"],
      ["2. Chocolate Malt", "250 g", "45"],
      ["3. Roasted Barley", "250 g", "45"],
    ]);
    expect(
      [...group.querySelectorAll("h4 span")].map((item) => item.textContent?.replace(/\s/g, " ")),
    ).toEqual(["70 min", "60 min"]);
    expect(group.querySelector("ul")).toBeNull();
    expect(group.textContent).toContain("Some recipe additions");
  }
  for (const { callWS } of [catalog, currentEntry]) {
    expect(callWS.mock.calls.map(([message]) => message.type)).not.toContain(
      "brewery/brews/execute",
    );
  }
});

it.each(["mix", "boil"] as const)(
  "shows the %s graph without a separate boil program",
  async (graph) => {
    const snapshot = preparationSnapshot();
    const base = snapshot.stage_program!.boil!.additions[0]!;
    const mixing = {
      ...base,
      kind: "fermentable",
      phase: "mixing",
      command: "add_fermentable",
      name: "Dry malt extract",
      amount: { value: 1.5, unit: "kg" },
      from_start_seconds: null,
      to_end_seconds: null,
      author_condition: { use: "add_to_mash" },
    } satisfies NonNullable<BrewState["additions"]>[number];
    snapshot.stage_program = {
      other_additions: [
        { stage: "mixing", additions: [mixing] },
        ...(graph === "boil"
          ? [
              {
                stage: "boil",
                additions: [{ ...base, command: "add_spice" }],
              },
              {
                stage: "cooling",
                additions: [
                  {
                    ...base,
                    command: "add_hop",
                    kind: "hop" as const,
                    name: "Saaz",
                    phase: "cooling" as const,
                    from_start_seconds: 0,
                    to_end_seconds: null,
                    amount: { value: 15, unit: "g" as const },
                    author_condition: {
                      use: "add_to_boil" as const,
                      time: { value: 0, unit: "min" as const },
                      duration: { value: 10, unit: "min" as const },
                    },
                  },
                ],
              },
            ]
          : []),
      ],
    };
    const operation = snapshot.commands[0]!;
    snapshot.commands = [
      operation,
      {
        kind: "transition",
        name: "start_mixing",
        to: "mixing",
        blocking_actions: [operation.name],
        skipped_actions: [],
      },
    ];
    const fixture = brewFixture(snapshot, () => {
      throw new Error("Unexpected write");
    });
    await fixture.open();
    const panel = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
    panel.shadowRoot!.querySelector("button")!.click();
    const tables = [...panel.querySelectorAll("table")];
    const headings =
      graph === "mix" ? ["Wort preparation"] : ["Wort preparation", "Boiling", "Cooling"];
    expect([...panel.querySelectorAll("h4")].map((heading) => heading.textContent?.trim())).toEqual(
      headings,
    );
    expect(tables.map((table) => table.getAttribute("aria-label"))).toEqual(headings);
    expect(tables.map((table) => table.querySelector("tbody th")?.textContent?.trim())).toEqual(
      graph === "mix"
        ? ["1. Dry malt extract"]
        : ["1. Dry malt extract", "1. Whirlfloc", "1. Saaz"],
    );
    expect(tables[0]?.querySelectorAll("thead .quantity")).toHaveLength(0);
    expect(tables[0]?.textContent?.replace(/\s+/g, " ")).toContain("1.5 kg");
    expect(tables[0]?.textContent).toContain("interpreted as a wort preparation addition");
    if (graph === "boil") {
      expect(
        [...tables[1]!.querySelectorAll("tbody td")].map((cell) =>
          cell.textContent?.trim().replace(/\s/g, " "),
        ),
      ).toEqual(["1 pcs", "50", "10"]);
      expect(tables[2]?.querySelectorAll("thead .quantity")).toHaveLength(0);
      expect(tables[2]?.textContent?.replace(/\s+/g, " ")).toContain("15 g");
      expect(tables[2]?.textContent).toContain("At the end of the boil");
    }
    expect(panel.querySelectorAll("tbody tr")).toHaveLength(headings.length);
  },
);

it("keeps the boil schedule when there are no boil additions", async () => {
  const snapshot = preparationSnapshot();
  snapshot.stage_program!.boil!.additions = [];
  const fixture = brewFixture(snapshot, () => {
    throw new Error("Unexpected write");
  });
  await fixture.open();
  const panel = fixture.root.querySelector<ExpansionPanel>(".operations ha-expansion-panel")!;
  panel.shadowRoot!.querySelector("button")!.click();
  expect([...panel.querySelectorAll("h4")].at(-1)?.textContent?.replace(/\s+/g, " ").trim()).toBe(
    "Boil program 60 min",
  );
  expect(panel.querySelector(".addition-program")).toBeNull();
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
  useNativeTransitionButton();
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
    stage_program: {
      mash: snapshot.stage_program!.mash,
      mash_water: { value: 19, unit: "l" },
      mash_water_source: "recorded",
    },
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
    expect(control).toHaveProperty("loading", false);
    expect(control.getAttribute("aria-busy")).toBe("true");
    expect(control.getAttribute("aria-disabled")).toBe("true");
  }
  async function expectRefusal() {
    await waitForUi(() => {
      expect(button.getAttribute("aria-busy")).toBe("false");
      expect(button.getAttribute("aria-disabled")).toBe("false");
      expect(button).toHaveProperty("loading", false);
      expect(error()?.textContent?.trim()).toBe("Could not complete the request. Try again.");
    });
    expectBothOpen();
  }

  summary.click();
  otherSummary.click();
  await waitForUi(() => expectBlocked(bothReasons));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await pressTwice(button);
    const status = group.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Loading");
    await vi.advanceTimersByTimeAsync(499);
    expect(button).toHaveProperty("loading", false);
    await vi.advanceTimersByTimeAsync(1);
    expect(button).toHaveProperty("loading", true);
    expect(status?.textContent).toContain("Loading");
    confirmRefusal.reject(refusal);
    await vi.advanceTimersByTimeAsync(0);
    expect(button).toHaveProperty("loading", false);
  } finally {
    vi.useRealTimers();
  }
  expect(confirmBrewery.mock.calls).toEqual([[execute(brewery.name, 1)]]);
  expect(icon(group)).toBeNull();
  expectBothOpen();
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
  await waitForUi(() => {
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
  await waitForUi(() => {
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
  await waitForUi(() => {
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
  await waitForUi(() => {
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
  await waitForUi(() =>
    expect(fixture.root.querySelector(".heating-metrics")?.textContent).toContain("Grain bill"),
  );
  expect(
    [...fixture.root.querySelectorAll("dt")].find((item) => item.textContent === "Grain bill")
      ?.nextElementSibling?.textContent,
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
  await waitForUi(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Mashing"),
  );
  expect(fixture.button("Start mash")).toBeUndefined();
  expect(fixture.root.textContent).toContain("Saccharification");
  expect([...fixture.root.querySelectorAll("dt")].map((item) => item.textContent)).not.toContain(
    "Mash water",
  );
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
  await waitForUi(() => expect(summary()).toBeTruthy());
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
    await waitForUi(() =>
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
                  ingredient_kind: "malt" as const,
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
      await waitForUi(() => expect(rows().map((row) => row.checked)).toEqual([true, true]));
      expect(normalized(rows()[0].textContent)).toContain("347 g");
      expect(normalized(rows()[1].textContent)).toContain("1.235 kg");
    }
  }
});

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
    Array.from(
      fixture.root.querySelectorAll(".transition [data-code], .transfer-operation [data-code]"),
      (node) => node.getAttribute("data-code"),
    );
  expect(reasons()).toEqual(["record_transfer"]);
  const action = fixture.root.querySelector<HaButton>(".transition ha-button")!;
  expect(action.disabled).toBe(true);
  const writes = () =>
    fixture.callWS.mock.calls.filter(([request]) => request.type === "brewery/brews/execute");
  action.click();

  const first = {
    id: "first",
    stage: "transfer",
    type: "transfer",
    occurred_at: initial.started_at,
    name: "First",
    yeast_index: null,
  } as const;
  const second = { ...first, id: "second", name: "Second" };
  const pitched = (entry: typeof first | typeof second) => ({ ...entry, yeast_index: 0 });
  for (const [index, entries] of [
    [first],
    [pitched(first)],
    [pitched(first), second],
    [pitched(first), pitched(second)],
  ].entries()) {
    const missingYeast = index % 2 === 0;
    fixture.push({
      ...initial,
      revision: initial.revision + index + 1,
      journal: [
        {
          stage: "transfer",
          entered_at: brewStart,
          duration_seconds: null,
          entries: entries.map((entry) => ({
            entry,
            form: { schema: [], data: {} },
            can_delete: false,
          })),
        },
      ],
      commands: [
        { ...transition, blocking_actions: missingYeast ? ["record_transfer_yeast"] : [] },
      ],
    });
    await nextTick();
    expect(reasons()).toEqual(missingYeast ? ["record_transfer_yeast"] : []);
    expect(action.disabled).toBe(missingYeast);
    if (missingYeast) action.click();
  }
  expect(writes()).toHaveLength(0);
});

it("retains all preparation blocker descriptions while collapsed groups show readiness", async () => {
  useNativeTransitionButton();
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
  await waitForUi(() =>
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
  useNativeTransitionButton();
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
  await waitForUi(blocked);
  await fixture.click("Fermenter ready");
  await waitForUi(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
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
  await waitForUi(() => {
    expect(button.disabled).toBe(false);
    expect(description()).toBeNull();
  });
});
