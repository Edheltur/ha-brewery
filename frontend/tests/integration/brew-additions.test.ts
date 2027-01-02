// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it } from "vitest";
import { nextTick } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import {
  installBreweryCardFixture,
  type HaCheckbox,
  type ExpansionPanel,
} from "../fixtures/brewery-card";
import { brewStart, brewObserved, brewSnapshot } from "../fixtures/brew-snapshots";
import { brewFixture } from "../fixtures/active-brew";
import { preparationSnapshot } from "../fixtures/brew-preparation";
import { localField } from "../fixtures/brew-journal";

installBreweryCardFixture();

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
    await waitForUi(() => {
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
    await waitForUi(() => expect(content()).not.toContain("Steep cocoa"));
    expect(content()).toContain("Mash cocoa");
    fixture.push({
      ...snapshot,
      revision: snapshot.revision + 2,
      stage: "cooling",
      stage_program: undefined,
      commands: [],
    });
    await waitForUi(() => expect(content()).toContain(steepTime));
    expect(content()).toContain(duration);
    expect(content()).toContain(cooling);
    expect(content()).not.toContain("Mash cocoa");
    expect(content()).not.toContain("Boil cocoa");
    expect(
      fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
    ).toBe(false);
  },
);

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
    await waitForUi(() => expect(buttons()).toHaveLength(2));
    const button = buttons()[index]!;
    expect(fixture.root.textContent?.replace(/\s/g, " ")).toContain("17.3 g");
    expect(button.getAttribute("aria-label")).toMatch(new RegExp(`^${index + 1}\\.`));
    button.click();
    button.click();
    await waitForUi(() => expect(button).toHaveProperty("checked", true));
    expect(fixture.callWS).toHaveBeenLastCalledWith({
      type: "brewery/brews/execute",
      batch_id: "batch-1",
      expected_revision: revision,
      action: planned.command,
      values: { recipe_addition_index: String(index) },
    });
  }
  buttons()[0]!.click();
  await waitForUi(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(buttons().map((button) => button.checked)).toEqual([true, true]);
  buttons()[0]!.click();
  await waitForUi(() => expect(buttons().map((button) => button.checked)).toEqual([false, true]));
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

type JournalRow = BrewState["journal"][number]["entries"][number];
type BoilDose =
  | { ingredient_kind: "fermentable"; amount: { unit: "g"; value: number } }
  | {
      ingredient_kind: "hop" | "malt" | "miscellaneous";
      amount: {
        unit: "g" | "unit" | "ml";
        value: number;
      };
    };

function editableBoilDose(
  dose: BoilDose,
  ingredient: NonNullable<JournalRow["ingredient"]>,
): BrewState {
  const { unit, value } = dose.amount;
  return brewSnapshot({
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
              ...structuredClone(dose),
              recipe_addition_index: 0,
              id: "ingredient-dose",
              stage: "boil",
              occurred_at: brewObserved,
            },
            can_delete: true,
            ingredient: structuredClone(ingredient),
            form: {
              schema: [
                structuredClone(localField),
                {
                  name: "amount",
                  label_key: "brew.journal.fields.amount",
                  required: true,
                  selector: { number: { mode: "box", step: "any", unit_of_measurement: unit } },
                },
              ],
              data: { amount: value, occurred_at: "2026-10-25T04:00:00" },
            },
          },
        ],
      },
    ],
  });
}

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
    const snapshot = editableBoilDose(
      { ingredient_kind: kind, amount: { unit: "g", value: initial } },
      {
        name: "Lactose",
        amount: { unit: "g", value: planned },
      },
    );

    const fixture = brewFixture(
      snapshot,
      () => ({ outcome: "applied", state: { ...snapshot, revision: 2 } }),
      "en",
      "decimal_comma",
    );
    await fixture.open();
    await fixture.click("Open log");
    const pencil = () => fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button");
    await waitForUi(() => expect(pencil()).toBeTruthy());
    pencil()!.click();
    await waitForUi(() => expect(fixture.input("amount")?.value).toBe(shown));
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
    const snapshot = editableBoilDose(
      { ingredient_kind: kind, amount: { unit, value: 2 } },
      {
        name: kind === "hop" ? "Cascade" : "Kettle finings",
      },
    );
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
    await waitForUi(() => expect(pencil()).toBeTruthy());
    pencil()!.click();
    await waitForUi(() => expect(fixture.input("amount")?.value).toBe("2"));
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
    await waitForUi(() =>
      expect(fixture.root.querySelector("ha-alert")?.textContent).toContain("The brew changed"),
    );
    expect(fixture.input("amount").value).toBe(String(amount).replace(".", ","));
    submit();
    expect(writes()).toEqual([command]);
    await fixture.click("Cancel");
    pencil()!.click();
    await waitForUi(() => expect(fixture.input("amount")?.value).toBe("2"));
    fixture.enter("amount", String(amount).replace(".", ","));
    await fixture.click("Save entry");
    expect(writes()).toEqual([command, { ...command, expected_revision: 2 }]);
    await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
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
  const table = group.querySelector('table[aria-label="Boil program"]')!;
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
  await waitForUi(() => {
    const row = fixture.root.querySelector(".additions ha-checkbox.operation");
    expect(normalize(row?.getAttribute("aria-label"))).toContain(
      "12,5 g · Scheduled 15 min 1 sec after the start of the boil",
    );
    expect(normalize(row?.querySelector("small")?.textContent)).toBe("15 min 1 sec");
  });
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
    expect(fixture.root.querySelectorAll(".transfer-operation")).toHaveLength(1);
    expect(fixture.root.querySelector(".transfer-summary dd")?.textContent).toBe("—");
    expect(fixture.root.querySelector(".transfer-summary .hint")?.textContent).toContain("20");
    await fixture.click("Add transfer");
    await waitForUi(() => expect(fixture.input("temperature")?.value).toBe("18"));
    expect(fixture.input("volume")?.value).toBe("");
    fixture.input("temperature")!.value = "";
    fixture.input("temperature")!.dispatchEvent(new Event("input", { bubbles: true }));
    fixture.root.querySelector("form")!.requestSubmit();
    const writes = () =>
      fixture.callWS.mock.calls.map(([request]) => request).filter(({ action }) => action);
    await waitForUi(() => expect(yeastButton("Not pitched")).toBeTruthy());
    expect(fixture.button("Finish brew day")).toHaveProperty("disabled", true);
    expect(fixture.root.querySelectorAll(".transfer-operation")).toHaveLength(2);
    expect(fixture.root.querySelectorAll('[data-code="record_transfer_yeast"]')).toHaveLength(1);
    expect(
      fixture.root.querySelector(
        '.transfer-operation:nth-child(2) [data-code="record_transfer_yeast"]',
      )?.textContent,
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
      await waitForUi(() => expect(fixture.root.querySelector("ha-selector")).toBeTruthy());
      expect(fixture.root.querySelector('h4[tabindex="-1"]')?.textContent).toContain("Transfer 2");
      const selector = fixture.root.querySelector<HTMLElement & { value?: string }>("ha-selector")!;
      expect(selector.value ?? "").toBe("");
      expect(writes()).toHaveLength(1);
      selector.dispatchEvent(
        new CustomEvent("value-changed", { detail: { value: String(yeastIndex) } }),
      );
      fixture.root.querySelector("form")!.requestSubmit();
    }
    await waitForUi(() =>
      expect(yeastButton("Not pitched")?.getAttribute("aria-busy")).toBe("true"),
    );
    expect(yeastButton("US-05", 1)?.getAttribute("aria-busy")).toBe("false");
    expect(yeastButton("US-05", 1)).toHaveProperty("checked", true);
    yeastButton("US-05", 1)!.click();
    expect(writes()).toHaveLength(2);
    delayed.resolve({ outcome: "applied", state: results[1]! });
    await waitForUi(() => expect(yeastButton(strain)).toHaveProperty("checked", true));
    expect(writes()[1]).toMatchObject({
      action: "record_transfer_yeast",
      expected_revision: 2,
      values: { entry_id: "transfer-2", yeast_index: String(yeastIndex) },
    });
    yeastButton(strain)!.click();
    await waitForUi(() => expect(haptics).toEqual(["failure"]));
    await waitForUi(() => expect(yeastButton(strain)?.getAttribute("aria-busy")).toBe("false"));
    expect(yeastButton(strain)).toHaveProperty("checked", true);
    expect(haptics).not.toContain("selection");
    yeastButton(strain)!.click();
    await waitForUi(() => expect(yeastButton("Not pitched")).toHaveProperty("checked", false));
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

it.each([
  [
    "en",
    "Mashing",
    "From start",
    "Step 99",
    "The specified mash step is unavailable",
    "Wort preparation",
    "interpreted as a wort preparation addition",
    "No separate operation",
  ],
  [
    "ru",
    "Затирание",
    "От начала",
    "Шаг 99",
    "указанный шаг затирания недоступен",
    "Приготовление сусла",
    "перенесено в приготовление сусла",
    "Отдельная операция недоступна",
  ],
])(
  "explains an unavailable mash step and an interpreted manual addition (%s)",
  async (language, mash, anchor, step, unavailable, mixing, interpreted, manual) => {
    const snapshot = brewSnapshot({
      stage: "mixing",
      commands: [],
      manual_additions: [
        {
          position: {
            array: "fermentable_additions",
            index: 3,
            name: "Blocked honey",
            amount: { value: 500, unit: "ml" },
          },
          phase: "mash",
          phase_reason: "incompatible_phase",
          timing: { use: "add_to_mash", step: 99, time: { value: 4, unit: "min" } },
          preparation: false,
          missing_operation: true,
        },
        {
          position: {
            array: "miscellaneous_additions",
            index: 0,
            name: "Manual spice",
            amount: { value: 10, unit: "g" },
          },
          phase: "mixing",
          timing: { use: "add_to_mash", time: { value: 4, unit: "min" } },
          preparation: false,
          missing_operation: true,
        },
      ],
    });
    const fixture = brewFixture(snapshot, () => undefined, language);
    await fixture.open();
    await waitForUi(() => {
      const messages = Array.from(fixture.root.querySelectorAll(".message"), (row) =>
        (row.textContent ?? "").replaceAll("\u00a0", " "),
      );
      const blocked = messages.filter((row) => row.includes("Blocked honey"));
      const missing = messages.filter((row) => row.includes("Manual spice"));
      expect(blocked).toHaveLength(1);
      expect(missing).toHaveLength(1);
      for (const text of [mash, `${anchor} 4`, step, unavailable]) {
        expect(blocked[0]).toContain(text);
      }
      for (const text of [mixing, `${anchor} 4`, interpreted, manual]) {
        expect(missing[0]).toContain(text);
      }
    });
    expect(
      fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
    ).toBe(false);
  },
);

it("records direct fermenter preparation without a physical transfer", async () => {
  const stage = "prepare_in_fermenter";
  const name = "Record fermenter preparation";
  const initial = brewSnapshot({
    stage,
    commands: [
      {
        kind: "action",
        name: "record_fermenter_preparation",
        action_type: "fermenter_preparation",
        form: {
          schema: [
            {
              name: "name",
              label_key: "brew.journal.fields.fermenter_name",
              required: true,
              selector: { text: {} },
            },
          ],
          data: {},
        },
        parameters: {},
        timing: [],
        hints: [],
      },
    ],
  });
  const result = brewSnapshot({
    ...initial,
    revision: 2,
    journal: [
      {
        stage,
        entered_at: brewStart,
        duration_seconds: null,
        entries: [
          {
            entry: {
              type: "fermenter_preparation",
              id: "prepared",
              stage,
              name: "Direct",
              occurred_at: brewObserved,
              measured_volume: { value: 12, unit: "l" },
              yeast_index: 0,
            },
            yeast_name: "US-05",
            can_delete: true,
            form: { schema: [], data: {} },
          },
        ],
      },
    ],
  });
  const fixture = brewFixture(initial, () => ({ outcome: "applied", state: result }));
  await fixture.open();
  await fixture.click(name);
  await waitForUi(() => expect(fixture.root.querySelector("form ha-selector")).toBeTruthy());
  fixture.root
    .querySelector("form ha-selector")!
    .dispatchEvent(new CustomEvent("value-changed", { detail: { value: "Direct" } }));
  await nextTick();
  fixture.root.querySelector("form")!.requestSubmit();
  await waitForUi(() => {
    expect(fixture.root.querySelector(".transfer-operation header")?.textContent).toContain(
      "Direct",
    );
  });
  expect(fixture.root.querySelector(".transfer-summary")).toBeNull();
  expect(fixture.button("Add transfer")).toBeUndefined();
  expect(
    fixture.callWS.mock.calls.find(([request]) => request.type === "brewery/brews/execute")?.[0],
  ).toMatchObject({
    action: "record_fermenter_preparation",
    expected_revision: 1,
    values: { name: "Direct" },
  });
});

it.each([
  ["24", "2026-12-07T18:25:00Z", "2026-12-07T19:15:00Z", "20:25", "21:15"],
  ["12", "2026-12-07T21:25:00Z", "2026-12-07T22:15:00Z", "11:25 PM", "12:15 AM"],
] as const)(
  "shows authoritative boil clocks in %s-hour format",
  async (clock, start, due, first, late) => {
    const snapshot = preparationSnapshot();
    const base = snapshot.stage_program!.boil!.additions[0]!;
    const additions = [
      {
        ...base,
        index: 0,
        number: 1,
        name: "Magnum",
        amount: { value: 20.6, unit: "g" as const },
        from_start_seconds: 0,
        to_end_seconds: 3600,
        planned_due_at: start,
      },
      {
        ...base,
        index: 1,
        number: 2,
        name: "Lactose",
        kind: "fermentable" as const,
        command: "add_fermentable",
        amount: { value: 625, unit: "g" as const },
        from_start_seconds: 3000,
        to_end_seconds: 600,
        planned_due_at: due,
      },
      {
        ...base,
        index: 2,
        number: 3,
        name: "East Kent Golding",
        amount: { value: 15, unit: "g" as const },
        from_start_seconds: 3000,
        to_end_seconds: 600,
        planned_due_at: due,
      },
      {
        ...base,
        index: 3,
        number: 4,
        name: "Magnum",
        from_start_seconds: null,
        to_end_seconds: null,
        author_condition: {
          use: "add_to_boil" as const,
          time: { value: 70, unit: "min" as const },
        },
      },
    ];
    const chiller = {
      kind: "action",
      name: "insert_chiller",
      action_type: "confirm_operation",
      parameters: {},
      form: { schema: [], data: {} },
      hints: [],
      timing: [],
    } satisfies BrewState["commands"][number];
    const state = brewSnapshot({
      stage: "boil",
      stage_started_at: start,
      time_zone: "Europe/Riga",
      additions,
      chiller_schedule: { elapsed_seconds: 3000, due_at: due },
      commands: [chiller],
    });
    const fixture = brewFixture(
      state,
      () => {
        throw new Error("Unexpected write");
      },
      "en",
      "language",
      clock,
    );
    await fixture.open();
    const details = () =>
      [...fixture.root.querySelectorAll(".addition-detail")].map((row) =>
        row.textContent?.trim().replace(/\s+/g, " "),
      );
    const check = () => {
      expect(details()).toEqual([
        `0 min · ${first}`,
        `50 min · ${late}`,
        `50 min · ${late}`,
        "70 min before the end of the boil · Control the timing manually",
      ]);
      const chiller = fixture.button("Install immersion chiller");
      expect(chiller?.getAttribute("aria-label")?.replace(/\s+/g, " ")).toContain(
        `Scheduled 50 min after the start of the boil · Scheduled time ${late}`,
      );
    };
    await waitForUi(check);
    const completed = brewSnapshot({
      ...state,
      revision: state.revision + 1,
      commands: [],
      journal: [
        {
          stage: "boil",
          entered_at: start,
          duration_seconds: 5,
          entries: [
            {
              entry: {
                type: "operation_completed",
                action: "insert_chiller",
                stage: "boil",
                id: "early-chiller",
                occurred_at: start,
              },
              form: { schema: [], data: {} },
              can_delete: true,
            },
          ],
        },
      ],
    });
    fixture.disconnect();
    fixture.push(completed, false);
    await fixture.readyWithoutSnapshot();
    fixture.push(completed);
    await waitForUi(() =>
      expect(fixture.button("Install immersion chiller")).toHaveProperty("checked", true),
    );
    check();
    fixture.push({
      ...completed,
      revision: completed.revision + 1,
      chiller_schedule: {
        elapsed_seconds: null,
        due_at: null,
        timing: { relative_to: "stage_end", offset: { value: -10, unit: "min" } },
      },
    });
    await waitForUi(() => {
      const row = fixture.button("Install immersion chiller");
      expect(row?.getAttribute("aria-label")?.replace(/\s+/g, " ")).toContain(
        "10 min before stage end",
      );
    });
  },
);
