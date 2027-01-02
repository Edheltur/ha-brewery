// @vitest-environment happy-dom
// Load ApexCharts before the tests so its first import cannot delay the next card’s locale.
import "../../shared/charts/apex";
import { waitForUi } from "../wait-for-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import Card from "../../app/brewery-card.vue";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import type { BrewReport } from "../../features/report/use-brew-report";
import { installBreweryCardFixture, type ExpansionPanel } from "../fixtures/brewery-card";
import { expectDestination, mountCatalog, stout } from "../fixtures/brewery-card-helpers";
import { manageDialog, dialogButton } from "../fixtures/brewery-card-dialogs";
import {
  brewStart,
  brewObserved,
  brewSnapshot,
  brewReport,
  completedBrewWithNote,
} from "../fixtures/brew-snapshots";
import { brewFixture } from "../fixtures/active-brew";

installBreweryCardFixture();

it("updates the mounted fermentation outlet when the last transfer appears and is removed", async () => {
  const snapshot = brewSnapshot();
  const fixture = brewFixture(snapshot, ({ type, action }) => {
    if (type === "brewery/brews/fermentation" && action === "status")
      return { status: "unconfirmed" };
    if (type === "fermentation/batches") return { batches: [] };
    throw new Error(String(type));
  });
  const transfer = {
    id: "transfer-tank",
    type: "transfer",
    stage: "transfer",
    occurred_at: brewObserved,
    name: "Tank",
    volume: { volume: { value: 12, unit: "l" }, temperature: { value: 26, unit: "C" } },
  } as const;
  let journal: (typeof transfer)[] = [];
  let revision = snapshot.revision;
  const { callWS } = fixture.client;
  fixture.card.hass = {
    ...fixture.client,
    async callWS<T>(request: Parameters<HomeAssistant["callWS"]>[0]): Promise<T> {
      const result = await callWS<T>(request);
      if (request.type === "brewery/batches/get") {
        const batch = result as { batch: { brew: object }; revision: number };
        Object.assign(batch.batch.brew, { journal });
        batch.revision = revision;
      }
      return result;
    },
  };
  await fixture.openBatch();
  const tab = () => fixture.root.getElementById("batch-tab-fermentation");
  await waitForUi(() => expect(tab()).toBeTruthy());
  tab()!.click();
  const panel = fixture.root.getElementById("batch-panel-fermentation")!;
  const outlet = panel.firstElementChild!;
  const empty = () => outlet.querySelector(".empty-state");
  const row = () => outlet.querySelector(".fermentation-row");
  await waitForUi(() => expect(empty()?.textContent).toContain("No fermenters"));
  expect(row()).toBeNull();

  function refresh(entries: (typeof transfer)[]) {
    journal = entries;
    revision++;
    fixture.disconnect();
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
  }
  refresh([transfer]);
  await waitForUi(() => expect(row()?.textContent).toContain("Tank · 12"));
  expect(empty()).toBeNull();

  refresh([]);
  await waitForUi(() => expect(empty()?.textContent).toContain("No fermenters"));
  expect(row()).toBeNull();
  expect(fixture.root.getElementById("batch-panel-fermentation")?.firstElementChild).toBe(outlet);
  expect(tab()?.getAttribute("aria-selected")).toBe("true");
});

it("shows non-grain output in the summary and leaves transfer as a separate fact", async () => {
  const report = brewReport(1);
  Object.assign(report.volumes, {
    final_output_l: 19,
    planned_output_l: 20,
    transferred_l: 12,
    initial_ratio_l_per_kg: 0,
    final_ratio_l_per_kg: 0,
    thermal_stage: null,
  });
  const fixture = brewFixture(brewSnapshot(), ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  await fixture.open();
  await fixture.click("Open report");
  const content = () => fixture.root.querySelector(".report");
  await waitForUi(() => {
    const summary = content()?.querySelector(".summary-grid > div")?.textContent;
    expect(summary).toContain("Final volume");
    expect(summary).toContain("19");
    expect(summary).toContain("20");
    expect(summary).not.toContain("12");
  });
  expect(content()?.textContent).toContain("Initial water-to-ingredient ratio");
  expect(content()?.textContent).toContain("Final water-to-ingredient ratio");
  const headings = [...content()!.querySelectorAll("h3")].map((node) => node.textContent);
  expect(headings).not.toContain("Boil");
  expect(headings).not.toContain("Cooling");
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
    await waitForUi(() =>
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
      await waitForUi(() =>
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
    await waitForUi(() => expect(values()).toEqual([abv, "0", `< +${step}`]));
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
    await waitForUi(() => expect(values()).toEqual([abv, "—", `> -${step}`]));
    for (const scenario of cases) {
      fixture.card.hass = scenario.client;
      await waitForUi(() =>
        expect(
          fixture.root
            .querySelector(".report .fermentation-status")
            ?.parentElement?.textContent?.trim(),
        ).toBe(scenario.label),
      );
    }
  },
);

it("recovers a direct preparation from the finished report using its journal ID", async () => {
  const entry = {
    id: "preparation-a",
    stage: "prepare_in_fermenter",
    type: "fermenter_preparation",
    name: "Tank A",
    yeast_index: 0,
    yeast_occurred_at: brewObserved,
    occurred_at: brewStart,
    fermentation_batch_id: "request-a",
  } as const;
  const second = {
    ...entry,
    id: "preparation-b",
    name: "Tank B",
    fermentation_batch_id: "request-b",
  };
  const state = (linked: boolean) =>
    brewSnapshot({
      revision: linked ? 3 : 2,
      stage: "completed",
      journal: [
        {
          stage: entry.stage,
          entered_at: brewStart,
          duration_seconds: null,
          entries: [
            {
              entry: linked ? { ...entry, fermentation_entry_id: "device-a" } : entry,
              can_delete: false,
              form: { schema: [], data: {} },
            },
            { entry: second, can_delete: false, form: { schema: [], data: {} } },
          ],
        },
      ],
    });
  let linked = false;
  const fixture = brewFixture(state(false), ({ type, action, entry_id }) => {
    if (type === "brewery/brews/report") {
      return brewReport(linked ? 3 : 2, { stage: "completed" });
    }
    if (type === "config_entries/flow/progress") return [];
    if (type === "fermentation/batches") return { batches: [] };
    if (type === "brewery/brews/fermentation") {
      if (action === "status") {
        return entry_id === second.id ? { status: "unconfirmed" } : { status: "entry_exists" };
      }
      linked = true;
      return { status: "linked", entry_id: "device-a" };
    }
    throw new Error(String(type));
  });
  fixture.card.hass = {
    ...fixture.client,
    callWS: async <T>(request: { type: string }) => {
      const result = await fixture.client.callWS<T>(request);
      if (request.type !== "brewery/batches/list" || !Array.isArray(result)) return result;
      return result.map((row) => ({
        ...row,
        fermenter_preparations: [
          {
            id: entry.id,
            name: entry.name,
            fermentation_batch_id: entry.fermentation_batch_id,
            fermentation_entry_id: "device-a",
          },
        ],
      })) as T;
    },
  };
  await waitForUi(() =>
    expect(fixture.root.querySelector(".fermentation-line")?.textContent).toContain("No data"),
  );
  expect(fixture.callWS).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "brewery/batches/get" }),
  );
  await fixture.openBatch();
  await fixture.click("Brew report");
  await waitForUi(() => expect(fixture.subscribers.length).toBeGreaterThan(0));
  await fixture.click("Recover link");
  expect(fixture.callWS).toHaveBeenCalledWith({
    type: "brewery/brews/fermentation",
    batch_id: "batch-1",
    entry_id: entry.id,
    action: "recover",
  });
  fixture.push(state(true));
  await waitForUi(() =>
    expect(
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report"),
    ).toHaveLength(2),
  );
  await waitForUi(() => {
    const [a, b] = fixture.root.querySelectorAll(".report .fermentation-row");
    expect(a?.querySelector(".fermentation-summary")?.textContent).toContain("Tank A");
    expect(a?.querySelector(".fermentation-status")?.textContent).toBe("No data");
    expect(a?.textContent).not.toContain("Recover link");
    expect(b?.textContent).toContain("Tank B");
    expect(b?.querySelector(".fermentation-summary")).toBeNull();
    expect(b?.textContent).toContain("Recover link");
  });
  expect(fixture.callWS).not.toHaveBeenCalledWith(
    expect.objectContaining({
      type: "brewery/brews/fermentation",
      entry_id: second.id,
      action: "recover",
    }),
  );
});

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
  await waitForUi(() => expect(fixture.root.textContent).toContain("(from plan)"));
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
    await waitForUi(() => expect(section("Volume balance")).toBeDefined());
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
  await waitForUi(() => expect(batch()).toBeTruthy());
  batch()!.click();
  await waitForUi(() => expect(root.querySelector(".batch-actions > ha-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".batch-actions > ha-button")!.click();
  await waitForUi(() => {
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
  await waitForUi(() => expect(fixture.root.getElementById("batch-tab-technology")).toBeTruthy());
  fixture.root.getElementById("batch-tab-technology")!.click();
  await fixture.click("Open brew");
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  expect(fixture.root.querySelector("ha-spinner")).toBeNull();
  await waitForUi(() => expect(fixture.button("Open brew")).toHaveProperty("loading", true));
  expect(fixture.root.querySelector("ha-spinner")).toBeNull();
  incomplete.reject(new Error("Temporary brew read failure"));
  await waitForUi(() => expect(fixture.button("Retry")).toBeTruthy());
  expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy();
  await fixture.click("Retry");
  await waitForUi(() => expect(fixture.button("Open log")).toBeTruthy());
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
    await waitForUi(() => expect(readReport).toHaveBeenCalledOnce());
    const spinner = () => fixture.root.querySelector("ha-icon-button ha-spinner");
    await waitForUi(() => expect(spinner()).toBeTruthy());

    const reconnect = scenario === "same socket reconnect";
    const failedAlready = scenario === "failed already";
    if (reconnect) {
      fixture.disconnect();
      await fixture.readyWithoutSnapshot();
      fixture.push(snapshot);
      await waitForUi(() => expect(readReport).toHaveBeenCalledTimes(2));
      await waitForUi(() => expect(spinner()).toBeTruthy());
    } else if (failedAlready) {
      results[0]!.reject(new Error("Report temporarily unavailable"));
      await waitForUi(() => expect(fixture.button("Retry")).toBeTruthy());
    }

    journal.resolve(snapshot);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fixture.root.querySelector(".stage")).toBeTruthy();
    if (failedAlready) expect(fixture.button("Retry")).toBeTruthy();
    else expect(spinner()).toBeTruthy();

    if (scenario === "failure") {
      results[0]!.reject(new Error("Report temporarily unavailable"));
      await waitForUi(() => expect(fixture.button("Retry")).toBeTruthy());
    }
    if (scenario === "failure" || failedAlready) {
      await fixture.click("Retry");
      await waitForUi(() => expect(readReport).toHaveBeenCalledTimes(2));
    }
    if (reconnect) results[0]!.resolve(brewReport(snapshot.revision));
    results[scenario === "success" ? 0 : 1]!.resolve(
      brewReport(snapshot.revision, { stage: snapshot.stage }),
    );
    await waitForUi(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
    expect(fixture.button("Retry")).toBeUndefined();
    expect(readReport).toHaveBeenCalledTimes(scenario === "success" ? 1 : 2);
  },
);

it("opens a completed catalog batch in Overview and restores Brewing on Back from the report", async () => {
  const snapshot = completedBrewWithNote("batch-1", "Boil sample");
  const fixture = brewFixture(snapshot, ({ type }) => {
    if (type === "brewery/brews/report") return brewReport(1);
    throw new Error(String(type));
  });
  await fixture.openBatch();
  await waitForUi(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  expect(fixture.root.querySelector(".screen-content > .batch-calendar")).toBeNull();
  expect(
    fixture.root.querySelector("#batch-panel-technology .brew-heading")?.textContent,
  ).toContain("Brew completed");
  expect(fixture.callWS.mock.calls.some(([r]) => r.type === "brewery/brews/report")).toBe(false);
  fixture.root.getElementById("batch-tab-technology")!.click();
  await waitForUi(() =>
    expect(fixture.root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  await fixture.click("Brew report");
  await waitForUi(() => expect(fixture.root.querySelector("h2")?.textContent).toBe("Brew report"));
  await waitForUi(() => expect(fixture.root.querySelectorAll(".report h3")).toHaveLength(11));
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
  await waitForUi(() => expect(stage.expanded).toBe(true));
  expect(stage.textContent).toContain("Boil sample");
  expect(stage.querySelector("ha-icon-button")).toBeNull();
  expect(fixture.root.querySelector("form")).toBeNull();
  await fixture.click("Batch details");
  await waitForUi(() =>
    expect(fixture.root.getElementById("batch-tab-overview")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  fixture.root.getElementById("batch-tab-technology")!.click();
  await waitForUi(() =>
    expect(fixture.root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  await fixture.click("Brew report");
  await fixture.click("Batch");
  await waitForUi(() => expect(fixture.root.getElementById("batch-tab-overview")).toBeTruthy());
  await waitForUi(() =>
    expect(fixture.root.getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe(
      "true",
    ),
  );
  await fixture.click("Catalog");
  await waitForUi(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
  await fixture.openBatch();
  await waitForUi(() =>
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

  const gravity = await waitForUi(() => {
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
  await waitForUi(() => expect(reports).toHaveLength(1));
  expect(fixture.root.querySelector(".report")).toBeNull();
  reports[0]!.resolve(brewReport(1, { stage: "lautering" }));
  await waitForUi(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
  fixture.push(brewSnapshot({ revision: 2 }));
  await waitForUi(() => expect(reports).toHaveLength(2));
  const article = fixture.root.querySelector(".report")!;
  const busy = () => article.closest("ha-card")?.getAttribute("aria-busy");
  const stale = () => article.querySelector(".report-status span:not([aria-hidden])");
  expect(busy()).toBe("true");
  expect(stale()).toBeNull();
  expect(article.textContent).not.toContain("Отчёт обновляется");
  reports[1]!.reject(new Error("report unavailable"));
  await waitForUi(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(stale()?.textContent).toContain("Отчёт устарел");
  expect(busy()).toBe("false");
  await fixture.click("Повторить");
  await waitForUi(() => expect(reports).toHaveLength(3));
  expect(busy()).toBe("true");
  reports[2]!.resolve(brewReport(2, { stage: "lautering" }));
  await waitForUi(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Промежуточный отчёт"),
  );
  await waitForUi(() => expect(busy()).toBe("false"));
  expect(stale()).toBeNull();
  expect(fixture.root.querySelector(".report")).toBe(article);
  await fixture.click("Журнал варки");
  fixture.push(brewSnapshot({ revision: 3 }));
  await fixture.click("Отчёт");
  await waitForUi(() => expect(reports).toHaveLength(4));
  reports[3]!.resolve(brewReport(3, { stage: "lautering", elapsed_seconds: 600 }));
  await waitForUi(() => expect(fixture.root.querySelector(".report")).toBeTruthy());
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
    await waitForUi(() => expect(reports).toHaveLength(1));
    reports[0]!.resolve(brewReport(1));
    const panel = await waitForUi(() => {
      const current = fixture.root.querySelector(".report-limitations ha-expansion-panel");
      expect(current).toBeTruthy();
      return current!;
    });
    const nested = panel.shadowRoot!.querySelector("button")!;
    nested.focus();
    expect(panel.shadowRoot!.activeElement).toBe(nested);
    fixture.push(brewSnapshot({ revision: 2 }));
    await waitForUi(() => expect(reports).toHaveLength(2));
    expect(fixture.root.querySelector(".report-limitations ha-expansion-panel")).toBe(panel);
    expect(panel.shadowRoot!.activeElement).toBe(nested);
    const heading = fixture.root.querySelector(".report header h3");
    const back = fixture.button("Brew")!;
    if (left) back.focus();
    reports[1]!.resolve(brewReport(2, { conclusion_issues: [] }));
    await waitForUi(() => expect(fixture.root.querySelector(".report-limitations")).toBeNull());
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
  await waitForUi(() =>
    expect(fixture.root.querySelector(".report")?.textContent).toContain("Interim report"),
  );

  expect(calendarTime()?.dateTime).toBe(brewSnapshot().started_at);
  report = brewReport(2);
  fixture.push(brewSnapshot({ stage: "completed", revision: 2, stage_started_at: endedAt }));
  await waitForUi(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(fixture.root.querySelector(".report header")?.textContent).not.toContain("Interim report");
  expect(calendarTime()?.dateTime).toBe(endedAt);

  history.back();
  await waitForUi(() =>
    expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
  );
  expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
  expect(history.state).toEqual(brewPosition);
  expect(fixture.root.querySelector(".report")).toBeNull();

  history.forward();
  await waitForUi(() =>
    expect(fixture.root.querySelector(".report header")?.textContent).toContain("Completed"),
  );
  expect(history.state).toEqual(reportPosition);
  expect(push).toHaveBeenCalledTimes(3);

  history.go(-3);
  await waitForUi(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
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
    await waitForUi(() =>
      expect(fixture.root.querySelector(".report header")?.textContent).toContain("Interim report"),
    );

    history.back();
    await waitForUi(() =>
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
        await waitForUi(() => expect(dialog()).not.toBeNull());
        dialogButton(dialog(), "Finish stage")!.click();
      }
    };
    if (warn) {
      await fixture.click("Finish brew day");
      await waitForUi(() => expect(dialog()).not.toBeNull());
      dialogButton(dialog(), "Cancel")!.click();
      await waitForUi(() => expect(dialog()).toBeNull());
      expect(writes()).toHaveLength(1);
      expect(writes()[0]).not.toHaveProperty("confirm_skips");
    }
    for (const attempt of [1, 2]) {
      await finish();
      if (attempt === 2 && warn) {
        await waitForUi(() => expect(dialog()).not.toBeNull());
        expect(fixture.root.querySelector(".report")).toBeNull();
        dialogButton(dialog(), "Cancel")!.click();
        await waitForUi(() => expect(dialog()).toBeNull());
      }
      await waitForUi(() => expect(fixture.root.querySelector('[role="alert"]')).toBeTruthy());
      expect(attempts).toBe(attempt);
      expect(fixture.root.querySelector(".report")).toBeNull();
      expect(history.state).toEqual(brewPosition);
    }
    await finish();
    await waitForUi(expectFinalReport);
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
    await waitForUi(() =>
      expect(fixture.root.querySelector(".stage h3")?.textContent).toBe("Completed"),
    );
    expect(fixture.button("Export refined BeerJSON")).toBeUndefined();
    expect(fixture.root.querySelector(".report")).toBeNull();
    expect(history.state).toEqual(brewPosition);

    history.forward();
    await waitForUi(expectFinalReport);
    expect(history.state).toEqual(reportPosition);
    history.go(-3);
    await waitForUi(() => expect(fixture.root.querySelector(".batches")).toBeTruthy());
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
  await waitForUi(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/brews/report", batch_id: "batch-1" }),
  );
  navigation.push({ name: "report", batchId: "batch-2", recipeName: "Batch B" });
  await waitForUi(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/brews/report", batch_id: "batch-2" }),
  );
  reportB.resolve(b.report);
  await waitForUi(() =>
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
  await waitForUi(expectBatchB);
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

  await waitForUi(() => expect(pending.map(({ id }) => id)).toEqual(["a"]));
  navigation.push({ name: "report", batchId: "b" });
  await waitForUi(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b"]));
  pending[1].reject(new Error("Refused recipe"));
  const alert = () => root.querySelector(".report header ha-alert");
  await waitForUi(() => expect(alert()?.textContent).toContain("Could not load the recipe"));
  expect(root.querySelector(".summary-grid")?.textContent).toContain("19 L");
  alert()!.querySelector<HTMLElement>("ha-button")!.click();
  await waitForUi(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b", "b"]));
  pending[2].resolve(reply("b", "Pinned B", "Porter"));
  const header = () => root.querySelector(".report header")?.textContent;
  await waitForUi(() => expect(header()).toContain("Porter"));
  expect(header()).toContain("Pinned B");
  expect(alert()).toBeNull();
  pending[0].resolve(reply("a", "Pinned A", "Pilsner"));
  await nextTick();
  expect(header()).not.toContain("Pilsner");
  expect(callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report")).toHaveLength(2);

  hass.value = undefined;
  await waitForUi(() =>
    expect(root.querySelector(".report-status")?.textContent).toContain("out of date"),
  );
  expect(header()).toContain("Pinned B");
  hass.value = client;
  await waitForUi(() => expect(pending.map(({ id }) => id)).toEqual(["a", "b", "b", "b"]));
  pending[3].resolve(reply("b", "Pinned B", "Porter"));
  await waitForUi(() => expect(header()).toContain("Pinned B"));
  expect(header()).toContain("Porter");
});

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
  await waitForUi(() => expect(row()).toBeTruthy());
  row()!.click();
  await waitForUi(() => expect(diagnostics()).toBeTruthy());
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
  await waitForUi(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(diagnostics()).toBe(panel);
  expect(panel.expanded).toBe(true);
  expect(notes.expanded).toBe(true);
  reconnect();
  await waitForUi(() => expect(reads).toHaveBeenCalledTimes(3));
  fresh.resolve(clean);
  await waitForUi(() => expect(diagnostics()).toBeNull());
  expect(restoreFocus).toHaveBeenCalledWith({ preventScroll: true });
  expect(notes.isConnected && notes.expanded).toBe(true);
  late.resolve(initial);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(diagnostics()).toBeNull();
});

it.each(["first", "retry", "retry-fails", "lost", "concurrent", "rights"] as const)(
  "reconciles an explicit factual IBU write through fresh reads (%s)",
  async (scenario) => {
    const state = completedBrewWithNote("batch-1", "Journal retained");
    const result = Promise.withResolvers<unknown>();
    const reread = Promise.withResolvers<BrewReport>();
    const base = {
      basis_version: 1,
      input_basis: "a".repeat(64),
      model_version: "smph-1",
      age_days: 42,
    } as const;
    const retry = scenario === "retry" || scenario === "retry-fails";
    const initial = brewReport(state.revision, {
      factual_ibu: retry
        ? {
            accepted: null,
            actual: { ...base, status: "retryable", reason: "budget" },
            calculation: { action: "retry" },
          }
        : { accepted: null, actual: null, calculation: { action: "first" } },
    });
    const final = brewReport(state.revision + 1, {
      factual_ibu:
        scenario === "retry-fails"
          ? {
              accepted: null,
              actual: { ...base, status: "unavailable", reason: "outside_model" },
              calculation: { action: null, reason: "outside_model" },
            }
          : {
              accepted: {
                baseline_ibu: 21.3,
                model_version: "smph-0",
                input_basis: "b".repeat(64),
              },
              actual: { ...base, status: "partial", ibu_42: 0, malt_ibu: 0, issues: ["hop_fact"] },
              calculation: { action: null, reason: "already_calculated" },
            },
    });
    let sent = false;
    const fixture = brewFixture(state, ({ type }) => {
      if (type === "brewery/brews/report") return sent ? reread.promise : initial;
      if (type === "brewery/brews/calculate_factual_ibu") {
        sent = true;
        return result.promise;
      }
      throw new Error(String(type));
    });
    const brewer = { ...fixture.client, user: { is_admin: false } };
    fixture.card.hass = brewer;
    await fixture.openBatch();
    await fixture.click("Brew report");
    const label = retry ? "Retry IBU calculation" : "Calculate IBU";
    await waitForUi(() => expect(fixture.button(label)).toBeTruthy());
    const section = fixture.root.querySelector(".report-hops")!;
    expect(section.previousElementSibling?.querySelector("h3")?.textContent).toBe("Cooling");
    const panel = section.querySelector<ExpansionPanel>("ha-expansion-panel")!;
    panel.expanded = true;
    const action = fixture.button(label)!;
    action.click();
    action.click();
    const writes = () =>
      fixture.callWS.mock.calls.flatMap(([request]) =>
        request.type === "brewery/brews/calculate_factual_ibu" ? [request] : [],
      );
    expect(writes()).toEqual([
      {
        type: "brewery/brews/calculate_factual_ibu",
        batch_id: "batch-1",
        expected_revision: state.revision,
      },
    ]);
    if (scenario === "rights") {
      fixture.card.hass = { ...brewer, user: undefined };
    } else if (scenario === "lost") {
      fixture.disconnect();
      await fixture.readyWithoutSnapshot();
    }
    const savedState = { ...state, revision: final.revision };
    fixture.push(savedState, scenario !== "first" && !retry);
    if (retry || scenario === "first") result.resolve({ outcome: "applied", state: savedState });
    if (scenario === "concurrent")
      result.resolve({ outcome: "revision_conflict", state: savedState });
    await waitForUi(() =>
      expect(
        fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report").length,
      ).toBeGreaterThan(1),
    );
    expect(section.textContent).toContain("No accepted forecast");
    expect(fixture.button(label)).toHaveProperty("disabled", true);
    expect(fixture.root.querySelector(".report-chronology")?.textContent).toContain(
      "Journal retained",
    );
    reread.resolve(final);
    if (scenario === "retry-fails") {
      await waitForUi(() => expect(section.textContent).toContain("outside the model’s range"));
    } else {
      await waitForUi(() => expect(section.textContent).toContain("Partial estimate"));
      expect(section.textContent).toContain("0");
      expect(section.textContent).toContain("21.3");
      expect(section.textContent).toContain("different model versions");
    }
    expect(panel.expanded).toBe(true);
    expect(fixture.root.querySelector(".report-hops")).toBe(section);
    if (scenario === "lost" || scenario === "rights") {
      result.resolve({ outcome: "applied", state });
      await nextTick();
      expect(section.textContent).toContain("Partial estimate");
    }
    expect(fixture.button("Retry IBU calculation")).toBeUndefined();
    expect(writes()).toHaveLength(1);
  },
);

it.each(["unavailable", "retryable", "complete"] as const)(
  "leaves factual IBU read-only whenever admission is denied (%s)",
  async (status) => {
    const state = completedBrewWithNote("batch-1", "Journal retained");
    const projection: BrewReport["factual_ibu"] = {
      actual: {
        basis_version: 1,
        input_basis: "a".repeat(64),
        age_days: 42,
        model_version: "smph-1",
        status,
        ...(status === "complete"
          ? { ibu_42: 0 }
          : { reason: status === "retryable" ? "budget" : "outside_model" }),
      },
      accepted: null,
      calculation: {
        action: null,
        reason: {
          unavailable: "outside_model",
          retryable: "missing_pinned_hop_inputs",
          complete: "already_calculated",
        }[status],
      },
    };
    const fixture = brewFixture(state, ({ type }) => {
      if (type === "brewery/brews/report")
        return brewReport(state.revision, { factual_ibu: projection });
      throw new Error(String(type));
    });
    await fixture.openBatch();
    await fixture.click("Brew report");
    await waitForUi(() => expect(fixture.root.querySelector(".report-hops")).toBeTruthy());
    expect(fixture.root.querySelector(".report-hops ha-button")).toBeNull();
    expect(fixture.callWS).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "brewery/brews/calculate_factual_ibu" }),
    );
  },
);

it("reports pinned label AA and the original target independently of hop contributions", async () => {
  const state = completedBrewWithNote("batch-1", "Journal retained");
  const addition = {
    id: "hop-fact",
    type: "ingredient_added",
    stage: "boil",
    occurred_at: brewObserved,
    ingredient_kind: "hop",
    recipe_addition_index: 0,
    amount: { value: 0.032849, unit: "kg" },
  } as const;
  const projection = {
    accepted: { baseline_ibu: 25.3, model_version: "smph-1", input_basis: "a".repeat(64) },
    at_start: {
      baseline_ibu: 26.1,
      model_version: "smph-1",
      input_basis: "c".repeat(64),
      range: { coverage: "0/9", reason: "budget" },
    },
    actual: {
      basis_version: 1,
      input_basis: "b".repeat(64),
      model_version: "smph-1",
      age_days: 42,
      status: "unavailable",
      reason: "missing_pinned_hop_inputs",
    },
    calculation: { action: null, reason: "missing_pinned_hop_inputs" },
  } as const;
  const pin = {
    passport: { facts: { declared_aa_pct: 9.1 } },
    evaluated_on: "2026-10-25",
    aging_version: "test",
    aging: { factor: 0.9773345336599928 },
  };
  const planned = (grams: number) => [
    { index: 0, name: "Northern Brewer", amount: { value: grams / 1000, unit: "kg" as const } },
    { index: 1, name: "Saaz", amount: { value: 0.000003, unit: "kg" as const } },
    { index: 2, name: "Zero", amount: { value: 0, unit: "g" as const } },
  ];
  const tiny = {
    ...addition,
    id: "tiny-hop",
    recipe_addition_index: 1,
    amount: { value: 0.000003, unit: "kg" as const },
  };
  const zero = {
    ...addition,
    id: "zero-hop",
    recipe_addition_index: 2,
    amount: { value: 0, unit: "g" as const },
  };
  let report = brewReport(state.revision, {
    planned_hops: planned(31.549),
    additions: [addition, tiny, zero],
    conclusion_issues: [],
    factual_ibu: projection,
  });
  const fixture = brewFixture(state, ({ type }) => {
    if (type === "brewery/brews/report") return report;
    throw new Error(String(type));
  });
  const client: HomeAssistant = {
    ...fixture.client,
    callWS: async <T>(request: { type: string }) => {
      if (request.type !== "brewery/batches/get") return fixture.client.callWS<T>(request);
      return {
        revision: state.revision,
        completed_brew: true,
        batch: {
          id: "batch-1",
          brew: {
            started_at: brewStart,
            recipe: {
              ...stout.recipe,
              beerjson: {
                ...stout.recipe.beerjson,
                ingredients: {
                  ...stout.recipe.beerjson.ingredients,
                  hop_additions: [
                    { name: "Northern Brewer", amount: { value: 0.02004321, unit: "kg" } },
                    { name: "Saaz", amount: { value: 0.000003, unit: "kg" } },
                    { name: "Zero", amount: { value: 0, unit: "g" } },
                    { name: "Unknown", amount: { value: 0.001, unit: "kg" } },
                  ],
                },
              },
            },
          },
          hop_plan_at_start: "plan",
          hop_plan: {
            additions: [
              {
                recipe_addition_index: 0,
                variety: "Northern Brewer",
                package_id: "p",
                grams: 31.5,
              },
              { recipe_addition_index: 1, variety: "Saaz", package_id: "q" },
              { recipe_addition_index: 2, variety: "Zero", package_id: "r" },
            ],
            packages: {
              p: pin,
              q: { ...pin, aging: { factor: 0.9803940892907503 } },
              r: { ...pin, aging: undefined },
            },
            author_ibu: { value: { value: 24, unit: "IBUs" } },
            target_ibu: 25.4,
          },
        },
      } as T;
    },
  };
  fixture.card.hass = client;
  await fixture.openBatch();
  await fixture.click("Brew report");
  const section = fixture.root.querySelector(".report-hops")!;
  const fact = () => section.querySelector("tbody tr td:last-child")!;
  await waitForUi(() => expect(fact().textContent).toContain("9.1"));
  expect(fact().textContent).toContain("32.8");
  const values = () =>
    [...section.querySelectorAll("ha-expansion-panel dt")].map((element) => [
      element.textContent?.trim(),
      element.nextElementSibling?.textContent?.trim(),
    ]);
  const factors = () =>
    values()
      .filter(([key]) => key === "F")
      .map(([, value]) => value);
  expect(factors()).toEqual(["0.9773", "0.9804", "—"]);
  const actuals = () =>
    [...section.querySelectorAll("tbody td:last-child")].map((cell) =>
      cell.firstChild?.textContent?.trim(),
    );
  expect(actuals()).toEqual(["32.8 g", "0.003 g", "0 g", "—"]);
  fixture.card.hass = { ...client, locale: { number_format: "decimal_comma" } };
  await waitForUi(() => expect(factors()).toEqual(["0,9773", "0,9804", "—"]));
  expect(actuals()).toEqual(["32,8 g", "0,003 g", "0 g", "—"]);
  fixture.card.hass = client;
  await waitForUi(() => expect(factors()).toEqual(["0.9773", "0.9804", "—"]));
  expect(values()).toContainEqual(["Original SMPH target", expect.stringContaining("25.4")]);
  expect(values()).toContainEqual(["Start plan · day 42", "26.1 IBU"]);
  expect(values().some(([, value]) => value?.startsWith("24 "))).toBe(true);
  expect(section.querySelector("dd")?.textContent).toContain("25.3");
  expect(section.querySelector(".portion")?.textContent).not.toContain("Remaining AA");
  const limitations = fixture.root.querySelector(".report-limitations")!;
  expect(limitations.textContent).toContain("Factual IBU estimate unavailable");
  expect(limitations.textContent).not.toContain("pinned F");

  const planCells = () =>
    [...section.querySelectorAll("tbody tr td:first-of-type")].map((cell) =>
      cell.textContent?.trim(),
    );
  expect(planCells()).toEqual([
    expect.stringMatching(/^31.5 g/),
    expect.stringMatching(/^0.003 g/),
    expect.stringMatching(/^0 g/),
    "—",
  ]);
  report = brewReport(state.revision + 1, {
    planned_hops: planned(35),
    additions: [{ ...addition, actual_hop: { variety: "Saaz" } }, tiny, zero],
    conclusion_issues: [],
    factual_ibu: {
      ...projection,
      accepted: { ...projection.accepted, baseline_ibu: 26.2 },
      actual: { ...projection.actual, status: "partial", ibu_42: 0 },
    },
  });
  fixture.push({ ...state, revision: report.revision });
  await waitForUi(() =>
    expect(section.querySelector("tbody tr:first-child th")?.textContent).toContain("Saaz"),
  );
  expect(fact().textContent).toContain("32.8");
  expect(fact().querySelector("small")).toBeNull();
  expect(fixture.root.querySelector(".report-limitations")).toBe(limitations);
  expect(limitations.textContent).toContain("Factual IBU estimate is partial");
  expect(planCells()).toEqual([
    expect.stringMatching(/^35 g/),
    expect.stringMatching(/^0.003 g/),
    expect.stringMatching(/^0 g/),
    "—",
  ]);
  expect(values()).toContainEqual(["Recipe dose", "20 g"]);
  expect(values()).toContainEqual(["Start plan · day 42", "26.1 IBU"]);
  expect(section.querySelector("dd")?.textContent).toContain("26.2");

  report = brewReport(state.revision + 2, {
    planned_hops: planned(31.5),
    additions: [addition, tiny, zero],
    factual_ibu: { ...projection, accepted: projection.at_start, at_start: undefined },
  });
  fixture.push({ ...state, revision: report.revision });
  await waitForUi(() =>
    expect(planCells()).toEqual([
      expect.stringMatching(/^31.5 g/),
      expect.stringMatching(/^0.003 g/),
      expect.stringMatching(/^0 g/),
      "—",
    ]),
  );
  expect(section.querySelector("dd")?.textContent).toContain("26.1");
  expect(values()).toContainEqual(["Recipe dose", "20 g"]);
  expect(values()).toContainEqual([
    "Plan range",
    expect.stringMatching(/Unavailable.*0\/9.*budget/is),
  ]);
  expect(section.textContent).not.toContain("Start plan · day 42");

  report = brewReport(state.revision + 3, {
    planned_hops: planned(31.5),
    additions: [addition, tiny, zero],
    factual_ibu: {
      ...projection,
      actual: {
        ...projection.actual,
        status: "complete",
        contributions: [3.8225270499999997, 0, 0.999].map((minute, index) => ({
          index,
          minute,
          ibu: 1,
          grams: 1,
          fact_id: [addition, tiny, zero][index]!.id,
          evaluated_on: "2026-12-30",
          aa_pct: 9.1,
          remaining_aa_pct: 8,
        })),
      },
    },
  });
  const list = (key: string) =>
    values()
      .filter(([label]) => label === key)
      .map(([, text]) => text?.replace(/\s+/g, " "));
  fixture.push({ ...state, revision: report.revision, time_zone: "Pacific/Honolulu" });
  await waitForUi(() =>
    expect(list("Time since boil started")).toEqual(["3 min 49 sec", "0 sec", "1 min"]),
  );
  expect(list("Package assessment date (calculation)")).toEqual(Array(3).fill("12/30/2026"));
  fixture.card.hass = { ...client, language: "ru" };
  await waitForUi(() =>
    expect(list("Время от начала кипячения")).toEqual(["3 мин 49 с", "0 с", "1 мин"]),
  );
  expect(list("Дата оценки упаковки в расчёте")).toEqual(Array(3).fill("30.12.2026"));
  fixture.card.hass = {
    ...client,
    language: "en",
    locale: { number_format: "language", date_format: "DMY" },
  };
  await waitForUi(() =>
    expect(list("Package assessment date (calculation)")).toEqual(Array(3).fill("30/12/2026")),
  );
  expect(list("Package assessment date (plan)")).toEqual(Array(3).fill("25/10/2026"));
  expect(section.textContent).not.toContain("smph-1");
});

it("reconciles an IBU timeout on the same socket across a mismatched report and a failed read", async () => {
  const state = completedBrewWithNote("batch-1", "Journal retained");
  const saved = { ...state, revision: state.revision + 1 };
  const ack = Promise.withResolvers<unknown>();
  const initial = brewReport(state.revision, {
    factual_ibu: { accepted: null, actual: null, calculation: { action: "first" } },
  });
  const refreshed = brewReport(saved.revision, {
    factual_ibu: {
      accepted: null,
      actual: {
        basis_version: 1,
        input_basis: "a".repeat(64),
        model_version: "smph-1",
        age_days: 42,
        status: "complete",
        ibu_42: 0,
      },
      calculation: { action: null, reason: "already_calculated" },
    },
  });
  const failedRead = Promise.withResolvers<BrewReport>();
  const read = vi
    .fn()
    .mockReturnValueOnce(initial)
    .mockReturnValueOnce(failedRead.promise)
    .mockReturnValueOnce(refreshed);
  let sent = false;
  const fixture = brewFixture(state, ({ type }) => {
    if (type === "brewery/brews/report") return sent ? read() : initial;
    if (type === "brewery/brews/calculate_factual_ibu") {
      sent = true;
      return ack.promise;
    }
    throw new Error(String(type));
  });
  await fixture.openBatch();
  await fixture.click("Brew report");
  await waitForUi(() => expect(fixture.button("Calculate IBU")).toBeTruthy());
  const section = fixture.root.querySelector(".report-hops")!;
  const panel = section.querySelector<ExpansionPanel>("ha-expansion-panel")!;
  panel.expanded = true;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    fixture.button("Calculate IBU")!.click();
    fixture.push(saved, false);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fixture.button("Calculate IBU")).toMatchObject({ loading: true, disabled: true });
    expect(read).not.toHaveBeenCalled();
    expect(fixture.button("Retry")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
  await waitForUi(() => expect(fixture.button("Retry")).toBeTruthy());
  expect(fixture.socket.connected).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(section.textContent).toContain("The calculation response was lost");
  expect(section.getAttribute("aria-busy")).toBe("false");
  expect(fixture.button("Calculate IBU")).toBeUndefined();

  const retryButton = fixture.button("Retry")!;
  const alert = fixture.root.querySelector('ha-alert[role="alert"]');
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    retryButton.click();
    await nextTick();
    expect(section.getAttribute("aria-busy")).toBe("true");
    expect(fixture.button("Retry")).toBe(retryButton);
    expect(fixture.root.querySelector('ha-alert[role="alert"]')).toBe(alert);
    expect(retryButton).toMatchObject({ disabled: true, loading: false });
    retryButton.click();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(retryButton).toHaveProperty("loading", true);
    failedRead.reject({ code: "read_failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.button("Retry")).toBe(retryButton);
    expect(retryButton).toMatchObject({ disabled: false, loading: false });
    expect(section.getAttribute("aria-busy")).toBe("false");
  } finally {
    vi.useRealTimers();
  }
  expect(section.textContent).toContain("The calculation response was lost");
  expect(fixture.button("Calculate IBU")).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);

  await fixture.click("Retry");
  await waitForUi(() =>
    expect(section.querySelector("dl dd:last-child")?.textContent).toContain("0"),
  );
  expect(section.textContent).not.toContain("The calculation response was lost");
  ack.resolve({ outcome: "unavailable", reason: "outside_model" });
  await nextTick();
  expect(section.textContent).not.toContain("outside the model’s range");
  expect(read).toHaveBeenCalledTimes(3);
  expect(fixture.button("Calculate IBU")).toBeUndefined();
  expect(fixture.button("Retry")).toBeUndefined();
  expect(fixture.root.querySelector(".report-hops")).toBe(section);
  expect(panel.expanded).toBe(true);
  expect(fixture.root.querySelector(".report-chronology")?.textContent).toContain(
    "Journal retained",
  );
  expect(
    fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/calculate_factual_ibu"),
  ).toEqual([
    [
      {
        type: "brewery/brews/calculate_factual_ibu",
        batch_id: "batch-1",
        expected_revision: state.revision,
      },
    ],
  ]);
}, 22_000);

it.each(["complete", "partial"] as const)(
  "clears an unknown IBU outcome when a later subscription revision brings %s",
  async (status) => {
    const state = completedBrewWithNote("batch-1", "Journal retained");
    const saved = { ...state, revision: state.revision + 1 };
    const ack = Promise.withResolvers<unknown>();
    const initial = brewReport(state.revision, {
      factual_ibu: { accepted: null, actual: null, calculation: { action: "first" } },
    });
    let report = initial;
    const fixture = brewFixture(state, ({ type }) => {
      if (type === "brewery/brews/report") return report;
      if (type === "brewery/brews/calculate_factual_ibu") return ack.promise;
      throw new Error(String(type));
    });
    await fixture.openBatch();
    await fixture.click("Brew report");
    await waitForUi(() => expect(fixture.button("Calculate IBU")).toBeTruthy());
    const section = fixture.root.querySelector(".report-hops")!;
    const reads = () =>
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/report").length;
    const before = reads();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fixture.button("Calculate IBU")!.click();
      await vi.advanceTimersByTimeAsync(15_000);
    } finally {
      vi.useRealTimers();
    }
    await waitForUi(() => expect(fixture.button("Calculate IBU")).toBeTruthy());
    expect(reads()).toBe(before + 1);
    expect(fixture.socket.connected).toBe(true);
    expect(section.textContent).toContain("The calculation response was lost");
    expect(section.getAttribute("aria-busy")).toBe("false");

    report = brewReport(saved.revision, {
      factual_ibu: {
        accepted: null,
        actual: {
          basis_version: 1,
          input_basis: "a".repeat(64),
          model_version: "smph-1",
          age_days: 42,
          status,
          ibu_42: 12.5,
        },
        calculation: { action: null, reason: "already_calculated" },
      },
    });
    fixture.push(saved);
    await waitForUi(() =>
      expect(section.querySelector("dl dd:last-child")?.textContent).toContain("12.5"),
    );
    expect(section.textContent).not.toContain("The calculation response was lost");
    expect(fixture.button("Calculate IBU")).toBeUndefined();

    ack.resolve({ outcome: "unavailable", reason: "outside_model" });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(section.querySelector("dl dd:last-child")?.textContent).toContain("12.5");
    expect(section.textContent).not.toContain("outside the model’s range");
    expect(reads()).toBe(before + 2);
    expect(
      fixture.callWS.mock.calls.filter(([r]) => r.type === "brewery/brews/calculate_factual_ibu"),
    ).toEqual([
      [
        {
          type: "brewery/brews/calculate_factual_ibu",
          batch_id: "batch-1",
          expected_revision: state.revision,
        },
      ],
    ]);
  },
);

it.each(["resolve", "reject"] as const)(
  "shares the fermentation owner and ignores late %s after leaving the batch",
  checkFermentationOwner,
);

it.each(["stale", "fresh", "retry", "retry then leave", "user switch", "batch switch"] as const)(
  "reconciles fermentation confirmation during a batch read (%s)",
  checkFermentationOwner,
);

async function checkFermentationOwner(
  lateOutcome:
    | "resolve"
    | "reject"
    | "stale"
    | "fresh"
    | "retry"
    | "retry then leave"
    | "user switch"
    | "batch switch",
) {
  const transfer = {
    id: "transfer-a",
    type: "transfer",
    stage: "transfer",
    occurred_at: brewObserved,
    name: "Tank",
    volume: { volume: { value: 12, unit: "l" }, temperature: { value: 26, unit: "C" } },
    fermentation_batch_id: "batch-a",
    fermentation_entry_id: "entry-a",
  } as const;
  const preparation = {
    id: "preparation-b",
    type: "fermenter_preparation",
    stage: "prepare_in_fermenter",
    occurred_at: brewObserved,
    name: "Tank",
    yeast_index: 0,
    yeast_occurred_at: brewObserved,
    measured_volume: { value: 7, unit: "l" },
    fermentation_batch_id: "batch-b",
  } as const;
  const snapshot = brewSnapshot({
    stage: "completed",
    journal: [transfer, preparation].map((entry) => ({
      stage: entry.stage,
      entered_at: brewStart,
      duration_seconds: null,
      entries: [{ entry, can_delete: false, form: { schema: [], data: {} } }],
    })),
  });
  const form = { status: "form", flow_id: "unfinished-b", request_code: "reserved-b" };
  const linked = { status: "linked", entry_id: "entry-b" };
  const makeStatusGate = () => Promise.withResolvers<typeof form | typeof linked>();
  let permanentlyLinked = false;
  let batchReadGate: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  let cancelled = false;
  let statusGate: ReturnType<typeof makeStatusGate> | undefined;
  const fixture = brewFixture(snapshot, ({ type, action, entry_id }) => {
    if (type === "brewery/brews/report") return brewReport(1, { stage: "completed" });
    if (type === "brewery/brews/fermentation") {
      expect(entry_id).toBe(preparation.id);
      if (action === "open" && cancelled) {
        cancelled = false;
        return form;
      }
      expect(action).toBe("status");
      const gate = statusGate;
      statusGate = undefined;
      return gate?.promise ?? (cancelled ? { status: "unconfirmed" } : form);
    }
    if (type === "fermentation/batches") {
      return {
        batches: [
          {
            id: transfer.fermentation_batch_id,
            device: "device-a",
            start: 1,
            end: null,
            roles: { temperature: "sensor.tank_a_temperature", abv: "sensor.tank_a_abv" },
          },
          {
            id: preparation.fermentation_batch_id,
            device: "device-b",
            start: 1,
            end: null,
            roles: { temperature: "sensor.tank_b_temperature" },
          },
        ],
      };
    }
    throw new Error(String(type));
  });
  const batchGet = async <T>(request: { type: string }): Promise<T> => {
    const result = await fixture.client.callWS<T>(request);
    if (request.type === "brewery/batches/list") {
      const rows = result as { batch_id: string; recipe_name: string }[];
      return [...rows, { ...rows[0], batch_id: "batch-2", recipe_name: "Another batch" }] as T;
    }
    if (request.type !== "brewery/batches/get") return result;
    const { batch } = result as { batch: { id: string; brew: object } };
    const other = "batch_id" in request && request.batch_id === "batch-2";
    if (other) batch.id = "batch-2";
    const gate = batchReadGate;
    batchReadGate = undefined;
    const includePermanentLink = gate ? await gate.promise : permanentlyLinked;
    Object.assign(batch.brew, {
      journal: other
        ? [{ ...transfer, name: "Other tank" }]
        : [
            transfer,
            includePermanentLink
              ? { ...preparation, fermentation_entry_id: "entry-b" }
              : preparation,
            // A repeated journal ID is still one portion.
            ...(includePermanentLink ? [] : [preparation]),
            { type: "cooling_ready", id: "cooling" },
          ],
    });
    return result;
  };
  type Subscription = {
    type: string;
    resubscribe?: boolean;
    deliver: (updates: unknown) => void;
    stop: () => Promise<void>;
  };
  const attempts: Subscription[] = [];
  const active = new Set<Subscription>();
  let heldSubscribe: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const nativeSubscribe = fixture.socket.subscribeMessage;
  fixture.socket.subscribeMessage = (
    ...[deliver, request, options]: [
      ...Parameters<typeof nativeSubscribe>,
      { resubscribe: boolean }?,
    ]
  ) => {
    if (!request.type.startsWith("config_entries/")) return nativeSubscribe(deliver, request);
    const subscription: Subscription = {
      type: request.type,
      resubscribe: options?.resubscribe,
      deliver: deliver as Subscription["deliver"],
      stop: async () => {
        active.delete(subscription);
      },
    };
    attempts.push(subscription);
    active.add(subscription);
    const gate = request.type === "config_entries/flow/subscribe" ? heldSubscribe : undefined;
    return gate
      ? gate.promise.then(
          () => subscription.stop,
          (error: unknown) => {
            active.delete(subscription);
            throw error;
          },
        )
      : Promise.resolve(subscription.stop);
  };
  const callApi = vi.fn(async (method: string, _path: string) => {
    if (method === "DELETE") cancelled = true;
    return {};
  });
  if (lateOutcome === "user switch") fixture.card.setConfig({});
  const client = {
    ...fixture.client,
    ...(lateOutcome === "user switch" && { user: { id: "brewer", is_admin: true } }),
    callApi,
    callWS: batchGet,
    states: {
      "sensor.tank_a_temperature": { state: "18", attributes: { unit_of_measurement: "°C" } },
      "sensor.tank_a_abv": { state: "4.1", attributes: { unit_of_measurement: "%" } },
      "sensor.tank_b_temperature": { state: "31", attributes: { unit_of_measurement: "°C" } },
    },
  };
  fixture.card.hass = client as HomeAssistant;
  await fixture.openBatch();
  const select = async (tab: string) => {
    const control = () => fixture.root.getElementById(`batch-tab-${tab}`);
    await waitForUi(() => expect(control()).toBeTruthy());
    control()!.click();
    await waitForUi(() => expect(control()?.getAttribute("aria-selected")).toBe("true"));
  };
  const calls = (type: string, action?: string) =>
    fixture.callWS.mock.calls.filter(([r]) => r.type === type && (!action || r.action === action));
  expect(calls("brewery/brews/fermentation")).toHaveLength(0);
  await select("fermentation");
  const rows = () => [...fixture.root.querySelectorAll(".fermentation-row")];
  await waitForUi(() => {
    expect(rows()).toHaveLength(2);
    expect(rows()[0]?.textContent).toContain("12");
    expect(rows()[0]?.textContent).toContain("18");
    expect(rows()[0]?.textContent).toContain("4.1");
    expect(rows()[0]?.textContent).not.toContain("26");
    expect(rows()[1]?.textContent).toContain("Tank");
    expect(rows()[1]?.querySelector("strong")?.textContent?.trim()).toMatch(/ · 7 L$/);
    expect(rows()[1]?.textContent).not.toContain("31");
    expect(rows()[1]?.textContent).toContain("Continue setup");
  });
  fixture.card.hass = {
    ...client,
    states: {
      ...client.states,
      "sensor.tank_a_temperature": {
        state: "unknown",
        attributes: { unit_of_measurement: "°C" },
      },
    },
  } as HomeAssistant;
  await waitForUi(() => expect(rows()[0]?.querySelector(".portion-readings")).toBeNull());
  fixture.card.hass = client as HomeAssistant;
  const pendingAction = rows()[1]?.querySelector(".fermentation-action");
  await waitForUi(() => expect(active.size).toBe(2));
  const [entries, flows] = attempts;
  const heldStatus = makeStatusGate();
  statusGate = heldStatus;
  entries!.deliver([{ entry: { domain: "fermentation" } }]);
  await waitForUi(() => expect(pendingAction?.getAttribute("aria-busy")).toBe("true"));
  const back = async () => {
    fixture.root.querySelector<HTMLElement>(".navigation ha-button")!.click();
    await nextTick();
  };
  if (lateOutcome !== "resolve" && lateOutcome !== "reject") {
    await select("technology");
    const beforeReads = calls("brewery/batches/get").length;
    const beforeStatus = calls("brewery/brews/fermentation").length;
    const heldBatch = Promise.withResolvers<boolean>();
    batchReadGate = heldBatch;
    // The planning session begins its regular refresh while this tab is hidden.
    fixture.socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => expect(batchReadGate).toBeUndefined());
    permanentlyLinked = true;
    heldStatus.resolve(linked);
    await waitForUi(() => expect(rows()[1]?.textContent).toContain("Fermentation created"));
    await select("fermentation");
    expect(calls("brewery/batches/get")).toHaveLength(beforeReads + 1);
    expect(calls("brewery/brews/fermentation")).toHaveLength(beforeStatus);

    if (lateOutcome === "batch switch") {
      await back();
      await waitForUi(() =>
        expect(fixture.root.querySelectorAll(".batches ha-list-item-button")).toHaveLength(2),
      );
      fixture.root.querySelectorAll<HTMLElement>(".batches ha-list-item-button")[1]!.click();
      await select("fermentation");
      await waitForUi(() => expect(rows()[0]?.textContent).toContain("Other tank"));
    } else if (lateOutcome === "user switch") {
      fixture.card.hass = {
        ...client,
        user: { id: "other-brewer", is_admin: true },
      } as HomeAssistant;
      await waitForUi(() =>
        expect(fixture.root.querySelector(".batches ha-list-item-button")).toBeTruthy(),
      );
      expect(rows()).toHaveLength(0);
    }

    const beforeRelease = calls("brewery/batches/get").length;
    const failedRefresh =
      lateOutcome === "retry" || lateOutcome === "retry then leave"
        ? Promise.withResolvers<boolean>()
        : undefined;
    if (failedRefresh) batchReadGate = failedRefresh;
    heldBatch.resolve(lateOutcome === "fresh");
    await heldBatch.promise;
    await nextTick();
    if (failedRefresh) {
      await waitForUi(() => expect(batchReadGate).toBeUndefined());
      expect(calls("brewery/batches/get")).toHaveLength(beforeRelease + 1);
      failedRefresh.reject({ code: "connection_lost" });
      await waitForUi(() => {
        expect(fixture.root.querySelector('[role="alert"].status')?.textContent).toContain(
          "Could not complete the request",
        );
        expect(fixture.button("Retry")).toBeTruthy();
        expect(rows()[1]?.querySelector("strong")?.textContent?.trim()).toMatch(/ · 7 L$/);
      });
      if (lateOutcome === "retry then leave") {
        await back();
        await waitForUi(() =>
          expect(fixture.root.querySelectorAll(".batches ha-list-item-button")).toHaveLength(2),
        );
        fixture.root.querySelectorAll<HTMLElement>(".batches ha-list-item-button")[1]!.click();
        await select("fermentation");
        await waitForUi(() => expect(rows()[0]?.textContent).toContain("Other tank"));
        expect(fixture.button("Retry")).toBeUndefined();
        expect(fixture.root.querySelector('[role="alert"].status')).toBeNull();
        expect(calls("brewery/batches/get")).toHaveLength(beforeRelease + 2);
        expect(calls("brewery/brews/fermentation")).toHaveLength(beforeStatus);
        return;
      }
      // Reopening the tab keeps recovery explicit.
      await select("technology");
      await select("fermentation");
      expect(calls("brewery/batches/get")).toHaveLength(beforeRelease + 1);
      await fixture.click("Retry");
    }
    if (lateOutcome === "fresh" || lateOutcome === "stale" || failedRefresh) {
      await waitForUi(() => {
        expect(rows()[0]?.textContent).toMatch(/ · 12 L.*18/);
        expect(rows()[1]?.textContent).toMatch(/ · 7 L.*31/);
        expect(rows()[1]?.querySelector(".ha-destination")).toBeTruthy();
      });
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (lateOutcome === "batch switch") expect(rows()[0]?.textContent).toContain("Other tank");
      else expect(rows()).toHaveLength(0);
    }
    expect(calls("brewery/batches/get")).toHaveLength(
      beforeRelease + (failedRefresh ? 2 : lateOutcome === "stale" ? 1 : 0),
    );
    expect(calls("brewery/brews/fermentation")).toHaveLength(beforeStatus);
    if (failedRefresh) {
      expect(fixture.button("Retry")).toBeUndefined();
      expect(fixture.root.querySelector('[role="alert"].status')).toBeNull();
    }
    return;
  }
  await select("technology");
  await fixture.click("Brew report");
  await waitForUi(() => {
    expect(fixture.root.querySelectorAll(".report .fermentation-row")).toHaveLength(2);
    expect(rows()[1]?.querySelector(".fermentation-action")).toBe(pendingAction);
    expect(pendingAction?.getAttribute("aria-busy")).toBe("true");
    expect(fixture.root.querySelector(".report .portion-readings")).toBeNull();
  });
  expect(attempts).toHaveLength(2);
  expect(active.size).toBe(2);
  heldStatus.resolve(form);
  await waitForUi(() => expect(pendingAction?.getAttribute("aria-busy")).toBe("false"));
  await back();
  await select("fermentation");
  expect(rows()[1]?.querySelector(".fermentation-action")).toBe(pendingAction);
  const push = vi.spyOn(history, "pushState").mockImplementation(() => {});
  onTestFinished(() => push.mockRestore());
  await fixture.click("Continue setup");
  expect(callApi).toHaveBeenCalledExactlyOnceWith("GET", "config/config_entries/flow/unfinished-b");
  expect(attempts).toHaveLength(2);
  expect(calls("brewery/brews/fermentation", "open")).toHaveLength(0);
  await fixture.click("Cancel open form");
  expect(callApi).toHaveBeenNthCalledWith(2, "DELETE", "config/config_entries/flow/unfinished-b");
  await fixture.click("Open the same request");
  expect(callApi).toHaveBeenNthCalledWith(3, "GET", "config/config_entries/flow/unfinished-b");
  expect(calls("brewery/brews/fermentation", "open")).toHaveLength(1);

  await select("technology");
  const reads = () =>
    calls("fermentation/batches").length + calls("brewery/brews/fermentation").length;
  const beforeReconnect = reads();
  fixture.disconnect();
  await waitForUi(() => expect(active.size).toBe(0));
  fixture.socket.connected = true;
  fixture.socket.dispatchEvent(new Event("ready"));
  await nextTick();
  expect(reads()).toBe(beforeReconnect);
  expect(attempts).toHaveLength(2);
  const lateSubscribe = Promise.withResolvers<void>();
  heldSubscribe = lateSubscribe;
  const lateStatus = makeStatusGate();
  statusGate = lateStatus;
  await select("fermentation");
  await waitForUi(() => {
    expect(reads()).toBe(beforeReconnect + 2);
    expect(attempts).toHaveLength(4);
    expect(pendingAction?.getAttribute("aria-busy")).toBe("true");
  });
  const [, , currentEntries, currentFlows] = attempts;
  expect(attempts.map(({ type, resubscribe }) => [type, resubscribe])).toEqual([
    ["config_entries/subscribe", false],
    ["config_entries/flow/subscribe", false],
    ["config_entries/subscribe", false],
    ["config_entries/flow/subscribe", false],
  ]);
  await select("technology");
  await fixture.click("Brew report");
  await waitForUi(() =>
    expect(fixture.root.querySelector(".report")?.contains(pendingAction!)).toBe(true),
  );
  expect(active.size).toBe(2);
  expect(attempts).toHaveLength(4);
  await back();
  await select("fermentation");
  expect(rows()[1]?.querySelector(".fermentation-action")).toBe(pendingAction);
  await back();
  await waitForUi(() =>
    expect(fixture.root.querySelectorAll(".batches ha-list-item-button")).toHaveLength(2),
  );
  fixture.root.querySelectorAll<HTMLElement>(".batches ha-list-item-button")[1]!.click();
  await select("fermentation");
  await waitForUi(() => {
    expect(rows()[0]?.textContent).toContain("Other tank");
    expect(active.has(currentEntries!)).toBe(false);
  });
  expect(active.has(currentFlows!)).toBe(true);
  const afterLeave = reads();
  const afterLeaveBatchReads = calls("brewery/batches/get").length;
  entries!.deliver([{ entry: { domain: "fermentation" } }]);
  flows!.deliver([{ type: "removed" }]);
  currentEntries!.deliver([{ entry: { domain: "fermentation" } }]);
  currentFlows!.deliver([{ type: "removed" }]);
  if (lateOutcome === "reject") {
    lateSubscribe.reject(new Error("obsolete subscribe"));
    lateStatus.reject(new Error("obsolete status"));
  } else {
    lateSubscribe.resolve();
    lateStatus.resolve(linked);
  }
  await waitForUi(() => expect(active.size).toBe(0));
  expect(reads()).toBe(afterLeave);
  expect(calls("brewery/batches/get")).toHaveLength(afterLeaveBatchReads);
  expect(rows()[0]?.textContent).toContain("Other tank");

  const beforeViewerStatus = calls("brewery/brews/fermentation").length;
  const beforeViewerLookup = calls("fermentation/batches").length;
  fixture.card.hass = { ...client, user: { is_admin: false } } as HomeAssistant;
  await back();
  await fixture.openBatch();
  await select("fermentation");
  await waitForUi(() => {
    expect(rows()[0]?.textContent).toContain("4.1");
    expect(rows()[0]?.querySelector(".ha-destination")).toBeNull();
    expect(rows()[1]?.querySelector("ha-button, ha-dropdown")).toBeNull();
  });
  expect(attempts).toHaveLength(4);
  expect(calls("brewery/brews/fermentation")).toHaveLength(beforeViewerStatus);
  expect(calls("fermentation/batches").length).toBeGreaterThan(beforeViewerLookup);
  expect(calls("brewery/brews/fermentation", "open")).toHaveLength(1);

  if (lateOutcome === "reject") {
    await back();
    fixture.card.hass = client as HomeAssistant;
    await fixture.openBatch();
    const refusedSubscribe = Promise.withResolvers<void>();
    const refusedStatus = makeStatusGate();
    heldSubscribe = refusedSubscribe;
    statusGate = refusedStatus;
    await select("fermentation");
    await waitForUi(() => expect(attempts).toHaveLength(6));
    refusedSubscribe.reject(new Error("subscribe refused"));
    refusedStatus.reject(new Error("status refused"));
    await waitForUi(() => {
      expect(active.size).toBe(1);
      expect(rows()[1]?.textContent).toContain("Could not check fermentation status");
    });
    await fixture.click("Retry");
    await waitForUi(() => expect(rows()[1]?.textContent).toContain("Continue setup"));

    heldSubscribe = undefined;
    fixture.disconnect();
    fixture.socket.connected = true;
    fixture.socket.dispatchEvent(new Event("ready"));
    await waitForUi(() => {
      expect(active.size).toBe(2);
      expect(rows()[1]?.querySelector(".fermentation-action")?.getAttribute("aria-busy")).toBe(
        "false",
      );
    });

    const confirmedWhileHidden = makeStatusGate();
    statusGate = confirmedWhileHidden;
    const entries = attempts.at(-2)!;
    entries.deliver([{ entry: { domain: "fermentation" } }]);
    await waitForUi(() =>
      expect(rows()[1]?.querySelector(".fermentation-action")?.getAttribute("aria-busy")).toBe(
        "true",
      ),
    );
    await select("technology");
    const before = calls("brewery/batches/get").length;
    const beforeStatus = calls("brewery/brews/fermentation").length;
    permanentlyLinked = true;
    confirmedWhileHidden.resolve(linked);
    await waitForUi(() => expect(rows()[1]?.textContent).toContain("Fermentation created"));
    entries.deliver([{ entry: { domain: "fermentation" } }]);
    expect(calls("brewery/batches/get")).toHaveLength(before);
    await select("fermentation");
    await waitForUi(() => {
      expect(rows()[0]?.textContent).toMatch(/ · 12 L.*18/);
      expect(rows()[1]?.textContent).toMatch(/ · 7 L.*31/);
      expect(rows()[1]?.querySelector(".ha-destination")).toBeTruthy();
    });
    expect(calls("brewery/batches/get")).toHaveLength(before + 1);
    expect(calls("brewery/brews/fermentation")).toHaveLength(beforeStatus);
    expect(calls("brewery/brews/fermentation", "open")).toHaveLength(1);
    await waitForUi(() => expect(active.size).toBe(0));
    expect(calls("brewery/brews/fermentation", "recover")).toHaveLength(0);
  }
}
