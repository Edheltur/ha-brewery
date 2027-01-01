// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";
import { installBreweryCardFixture, HaButton } from "../fixtures/brewery-card";
import { brewStart, brewObserved, brewSnapshot, brewReport } from "../fixtures/brew-snapshots";
import { brewFixture } from "../fixtures/active-brew";

installBreweryCardFixture();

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
  await waitForUi(() => expect(fixture.input("ph")).toBeTruthy());
  const submit = () => fixture.root.querySelector<HTMLButtonElement>("form .confirm")!;
  expect(submit().disabled).toBe(true);
  fixture.enter("ph", "5.39");
  await nextTick();
  expect(submit().disabled).toBe(false);
  fixture.enter("ph", "");
  await nextTick();
  expect(submit().disabled).toBe(true);
  fixture.enter("ph", "5.4");
  await waitForUi(() =>
    expect(fixture.root.querySelector("form")?.textContent).not.toContain("Within range"),
  );
  fixture.enter("ph", "5.9");
  await waitForUi(() =>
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
  await waitForUi(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
  expect(writes()).toEqual([write]);
  expect(fixture.input("ph").value).toBe("5.9");
  expect(fixture.root.querySelector(".mash-ph .warning, .mash-ph .success")).toBeNull();
  fixture.root.querySelector<HTMLFormElement>("form")!.requestSubmit();
  await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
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
    await waitForUi(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
    await waitForUi(() => expect(fixture.root.activeElement).toBe(moveFocus ? other : heading));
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
    await waitForUi(() => expect(fixture.root.querySelector("ha-alert[role=alert]")).toBeTruthy());
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22");
    const confirm = form().querySelector<HTMLElement>(".confirm")!;
    confirm.tabIndex = 0;
    form().requestSubmit();
    await fixture.readyWithoutSnapshot();
    form().requestSubmit();
    expect(writes()).toHaveLength(1);
    fixture.push({ ...snapshot, revision });
    await waitForUi(() =>
      expect(fixture.root.activeElement).toBe(
        revision === 1 ? confirm : fixture.root.querySelector('h4[tabindex="-1"]'),
      ),
    );
    expect(selector.value).toBe("measure_end_volume");
    expect(fixture.input("value").value).toBe("22");
    expect(writes()).toHaveLength(1);
    form().requestSubmit();
    if (revision === 1) {
      await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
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
    await waitForUi(() => expect(selector).toHaveProperty("disabled", false));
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
    await waitForUi(() => expect(selector).toHaveProperty("disabled", true));
    expect(selector.textContent).toContain(label);
    expect(selector.value).toBe(end);
    expect(fixture.input("value").value).toBe("22,5");
    fixture.root.querySelector("form")!.requestSubmit();
    expect(writes()).toHaveLength(0);

    const focus = vi.spyOn(HaButton.prototype, "focus");
    onTestFinished(() => focus.mockRestore());
    await fixture.click("Cancel");
    if (cooling) {
      await waitForUi(() =>
        expect(fixture.root.activeElement).toBe(fixture.root.querySelector("h3")),
      );
      expect(focus).not.toHaveBeenCalled();
    } else {
      await waitForUi(() => expect(focus.mock.instances).toContain(fixture.button(group)));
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
    await waitForUi(() => expect(row).toHaveProperty("disabled", false));
    if (moveFocus) expect(fixture.root.activeElement).not.toBe(row);
    else await waitForUi(() => expect(fixture.root.activeElement).toBe(row));
  },
);

it.each(["en", "ru"] as const)(
  "shows the current mash pH status in %s without blocking the transition",
  async (language) => {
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
    await fixture.open();
    const ph = fixture.root.querySelector(".mash-ph")!;
    expect(ph.textContent).toContain(target);
    expect(ph.textContent).toContain(latest);
    expect(ph.querySelector(".info")?.textContent).toContain(empty);

    fixture.push({ ...snapshot, revision: 2 });
    await waitForUi(() => {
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
    await waitForUi(() => {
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
    await waitForUi(() => expect(ph.querySelector(".message")).toBeNull());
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
  await waitForUi(() =>
    expect(fixture.root.querySelector(".entry-content ha-icon-button")).toBeTruthy(),
  );
  const openEdit = async () => {
    fixture.root.querySelector<HTMLElement>(".entry-content ha-icon-button")!.click();
    await nextTick();
  };
  await openEdit();
  expect(fixture.input("hydrometer").value).toBe("12.123");
  await fixture.click("Cancel");
  await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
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
  await waitForUi(() => expect(fixture.root.textContent).toContain(hint));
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
  await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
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
  await waitForUi(() => expect(button()).toHaveProperty("disabled", true));
  const reason = button()!.querySelector('[data-code="no_density_instruments"]');
  expect(reason?.textContent?.trim()).toBe("No gravity instruments");
  expect(reason?.querySelector("ha-icon")).toBeNull();
  button()!.click();
  await nextTick();
  expect(fixture.root.querySelector("form")).toBeNull();
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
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
    await waitForUi(check);
    const warning = fixture.root.querySelector(".measurements .warning");
    if (usable) expect(warning).toBeNull();
    else expect(warning?.textContent).toContain("Temp. outside correction range");
    fixture.push({ ...initial, stage: "pre_boil", revision: 2, sparge: null });
    await waitForUi(() => expect(fixture.root.querySelector("h3")?.textContent).toBe("Pre-boil"));
    check();
  },
);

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
  await waitForUi(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Mashing"),
  );
  expect(fixture.root.textContent).not.toContain("(from plan)");
  expect([...fixture.root.querySelectorAll("dt")].map((item) => item.textContent)).not.toContain(
    "Mash water",
  );
  expect(fixture.button(title)).toBeUndefined();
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
      await waitForUi(() => {
        expect(fixture.root.querySelector("form")).toBeNull();
        expect(fixture.root.activeElement).toBe(edit);
        if (reading.id === "optical") {
          expect(row!.querySelector(".readings")?.textContent).toContain("21 °C");
        }
      });
    }
    await fixture.click(back);
    await fixture.click(report);
    await waitForUi(() => {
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
  await waitForUi(() => expect(groups()).toHaveLength(2));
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
  await waitForUi(() =>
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
  await waitForUi(() => expect(groups()).toHaveLength(1));
  expect(rows(groups()[0]!)[0]).toMatchObject({
    values: ["14.5 °P", "15.1 °Bx", "1.020", "+0.2 °P"],
    sources: ["14.456 % · 20 °C", "—"],
  });

  report = brewReport(4);
  fixture.push(state(4, observations.map(unlink)));
  await waitForUi(() => expect(section()?.textContent).toContain("Нет пригодных пар измерений"));
  expect(section()?.querySelector("figure")).toBeNull();
  expect(section()?.querySelector(".pairs")).toBeNull();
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
  await waitForUi(() => expect(fixture.root.querySelector("form")).toBeNull());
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
  await waitForUi(() =>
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

it("keeps the latest transfer readings per portion, checkpoint and measurement type", async () => {
  type Row = BrewState["journal"][number]["entries"][number];
  const a = "a0000000-0000-4000-8000-000000000001";
  const b = "b0000000-0000-4000-8000-000000000002";
  const reading = (minute: number, portion_id: string, value: number, checkpoint?: "end"): Row => ({
    entry: {
      id: `sample-${minute}`,
      stage: "transfer",
      occurred_at: `2026-10-25T00:0${minute}:00Z`,
      type: "sample",
      portion_id,
      checkpoint,
      hydrometer: {
        instrument: "hydrometer_sg_20c",
        value: { value, unit: "sg" },
        temperature: { value: 20, unit: "C" },
      },
    },
    portion_label: "Cornelius",
    density: { sg: value },
    form: { schema: [], data: {} },
    can_delete: true,
  });
  const acid = reading(1, a, 1.041, "end");
  if (acid.entry.type !== "sample") throw new Error("Expected sample");
  delete acid.entry.hydrometer;
  delete acid.density;
  acid.entry.ph = { instrument: "ph818", value: { value: 5.32, unit: "pH" } };
  const old = reading(2, a, 1.052, "end");
  const otherPortion = reading(3, b, 1.062, "end");
  const intermediate = reading(4, a, 1.045);
  const recent = reading(5, a, 1.055, "end");
  const unusable = reading(6, a, 1.068, "end");
  if (unusable.entry.type !== "sample") throw new Error("Expected sample");
  unusable.entry.hydrometer!.temperature = { value: 37, unit: "C" };
  unusable.density = { reason_key: "ui.density.temperature_outside_correction" };
  const entries = [acid, old, otherPortion, intermediate, recent];
  const stage = { stage: "transfer", entered_at: brewStart, duration_seconds: null, entries };
  const initial = brewSnapshot({ stage: "transfer", journal: [stage] });
  const fixture = brewFixture(initial, () => undefined);
  await fixture.open();
  const observations = () => [...fixture.root.querySelectorAll(".measurements > li")];
  const times = () => observations().map((row) => row.querySelector("time")?.dateTime);
  const expectTimes = (...minutes: number[]) =>
    expect(times()).toEqual(minutes.map((minute) => `2026-10-25T00:0${minute}:00Z`));

  await waitForUi(() => expectTimes(1, 3, 4, 5));
  const [ph, other, middle, og] = observations();
  expect(ph?.querySelector(".metric-card dd")?.textContent).toContain("5.32");
  expect(ph?.querySelectorAll(".readings dt")).toHaveLength(1);
  expect(other?.querySelector(".metric-card .hint")?.textContent).toContain("1.062");
  expect(middle?.querySelector(".metric-card .hint")?.textContent).toContain("1.045");
  expect(og?.querySelector(".metric-card dd")?.textContent).toContain("°P");
  expect(og?.querySelector(".metric-card .hint")?.textContent).toContain("1.055");
  expect(og?.textContent).not.toContain("5.32");

  fixture.push({
    ...initial,
    revision: 2,
    journal: [{ ...stage, entries: [...entries, unusable] }],
  });
  await waitForUi(() => expectTimes(1, 3, 4, 6));
  expect(observations().slice(0, 3)).toEqual([ph, other, middle]);
  const newest = observations()[3];
  expect(newest?.querySelector(".metric-card")).toBeNull();
  expect(newest?.querySelector(".readings dt")?.textContent).toBe("Vinoferm 013.007.0");
  expect(newest?.querySelector(".readings dd")?.textContent).toMatch(/1\.068.*37/s);
  expect(newest?.textContent).toContain("Temp. outside correction range");
  expect(newest?.textContent).toContain("Normalized gravity unavailable");
  expect(newest?.textContent).not.toContain("5.32");
  expect(
    fixture.callWS.mock.calls.some(([request]) => request.type === "brewery/brews/execute"),
  ).toBe(false);
});
