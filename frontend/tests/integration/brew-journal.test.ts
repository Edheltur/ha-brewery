// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import BrewJournal from "../../features/brew/brew-journal.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { manageDeleteDialog } from "../fixtures/brewery-card-dialogs";
import { brewStart, brewObserved, brewSnapshot, brewReport } from "../fixtures/brew-snapshots";
import { brewFixture } from "../fixtures/active-brew";
import { localField } from "../fixtures/brew-journal";

installBreweryCardFixture();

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
