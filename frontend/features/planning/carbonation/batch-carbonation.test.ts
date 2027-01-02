// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { provideRecipeScreenUi } from "../../../shared/components/recipe-screen-ui";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { HomeAssistant } from "../../../websocket/home-assistant";
import BatchCarbonation from "./batch-carbonation.vue";
import type { CarbonationNavigation } from "./carbonation-navigation";

// The chart has independent trace and Chromium checks. Keep form timing deterministic here.
vi.mock("./carbonation-traces.vue", () => ({ default: { render: () => null } }));

const started = "2026-12-26T07:00:00Z";
const row = {
  id: "original",
  method: "forced" as const,
  started_at: started,
  destination: "A",
  target_vols: 2,
  volume_l: 15,
};
type Row = NonNullable<Commands["brewery/carbonation/save"]["request"]["session"]>;
type Request = {
  type: string;
  batch_id: string;
  expected_revision?: number;
  session_id?: string;
  session?: Row;
  command?: string;
  confirm_skips?: boolean;
  payload?: Commands["brewery/carbonation/execute"]["request"]["payload"];
  fact_id?: string;
  pressure_bar?: number;
  inputs?: ForcedSnapshot["inputs"];
  temperature_c?: number;
  target_vols?: number;
  temperature_at?: string;
  temperature_assignment_id?: string;
  priming?: Row["priming"];
  forced_co2_inputs?: NonNullable<Row["forced_co2"]>["inputs"];
  volume_l?: number;
};
type ForcedSnapshot = NonNullable<Row["forced_co2"]>;
const atmosphericInputs: ForcedSnapshot["inputs"] = {
  liquid_initial_l: 15,
  liquid_target_l: 15,
  initial_temperature_c: 20,
  target_temperature_c: 4,
  initial_pressure_bar: 0,
  target_vols: 2.4,
  headspace_initial_l: 4,
  headspace_target_l: 4,
  initial_co2_fraction: 1,
  residual_source: "equilibrium",
};
const coldInputs = { ...atmosphericInputs, initial_temperature_c: 12 };
const atmosphericResult: ForcedSnapshot["calculation"] = {
  model: "forced-co2-v1",
  limited_estimate: true,
  residual_vols: 0.8422111503,
  liquid_delta_g: 46.009293675,
  gas_delta_g: 5.855978996,
  required_g: 51.865272671,
  excess_g: 0,
};
const coldResult: ForcedSnapshot["calculation"] = {
  model: "forced-co2-v1",
  limited_estimate: true,
  residual_vols: 0.002,
  liquid_delta_g: 0.06,
  gas_delta_g: -0.01,
  required_g: 0.05,
  excess_g: 0,
};

const carbonationTags = [
  "ha-button",
  "ha-dropdown",
  "ha-dropdown-item",
  "ha-list-base",
  "ha-list-item-base",
  "ha-list-item-button",
  "ha-expansion-panel",
  "ha-dialog",
  "ha-dialog-footer",
  "ha-checkbox",
  "ha-input",
  "ha-select",
  "ha-textarea",
  "ha-selector",
  "ha-selector-select",
];
function metric(root: ParentNode, label: string) {
  return [...root.querySelectorAll(".metric-card")].find(
    (card) => card.querySelector("dt")?.textContent?.trim() === label,
  );
}

function metricValue(root: ParentNode, label: string) {
  return metric(root, label)?.querySelector("dd")?.textContent?.trim();
}

function registerControls(deferred?: string) {
  for (const tag of carbonationTags) {
    if (tag !== deferred && !customElements.get(tag)) {
      customElements.define(tag, class extends HTMLElement {});
    }
  }
}

function mount(
  records: Row[] = [row],
  journal: object[] = [],
  deferred?: string,
  remaining?: number,
  transferred: number | null = 30,
  initialStates?: HomeAssistant["states"],
  soda = false,
  finalEstimateReasons?: Record<string, "unknown_gas">,
) {
  registerControls(deferred);
  const fermentation = {
    batches: [
      {
        id: "batch-a",
        device: "a",
        start: 1,
        end: null as number | null,
        roles: { sg: "sensor.a_sg", end: "sensor.a_end", temperature: "sensor.a_beer" },
      },
      {
        id: "batch-b",
        device: "b",
        start: 1,
        end: null as number | null,
        roles: { sg: "sensor.b_sg", end: "sensor.b_end", temperature: "sensor.b_beer" },
      },
    ],
  };
  const viewId = shallowRef("A");
  const visible = shallowRef(true);
  const batchStale = shallowRef(false);
  const navigation = shallowRef<CarbonationNavigation>();
  const carbonation = shallowRef<InstanceType<typeof BatchCarbonation>>();
  const listedSessions = shallowRef<{ revision: number; sessions: Row[] }>();
  const rows = new Map<string, Row[]>([
    ["A", structuredClone(records)],
    ["B", []],
  ]);
  let revision = 1;
  const preview = vi.fn<(request: Request) => Promise<unknown>>(async () => ({}));
  let fermentationGate: Promise<void> | undefined;
  let lose: (() => Promise<never>) | undefined;
  const callWS = vi.fn(async (request: Request): Promise<unknown> => {
    request = JSON.parse(JSON.stringify(request)) as Request;
    const sessions = rows.get(request.batch_id) ?? [];
    const read = () => ({
      revision,
      transferred_volume_l: transferred ?? undefined,
      final_estimate_reasons: finalEstimateReasons,
      final_estimates_vols: Object.fromEntries(
        sessions
          .filter(
            (row) =>
              row.ended_at &&
              row.final_measurements?.pressure_bar === 0.6 &&
              row.final_measurements.temperature_c === 4,
          )
          .map((row) => [row.id, 2.2]),
      ),
      gas_inventory:
        remaining === undefined ? [] : [{ entity_id: "sensor.cylinder", mass_g: remaining }],
      devices: sessions.some((item) => item.spunding_assignments?.length)
        ? [{ id: "valve", name: "Valve", reading_entity: "sensor.valve", maximum_bar: 1 }]
        : [],
      batch: {
        id: request.batch_id,
        brew: { recipe: { beerjson: soda ? { type: "soda" } : {} }, journal },
        carbonations: structuredClone(sessions),
      },
    });
    if (request.type === "brewery/carbonation/get") return read();
    if (request.type === "fermentation/batches") {
      const response = structuredClone(fermentation);
      const gate = fermentationGate;
      fermentationGate = undefined;
      await gate;
      return response;
    }
    if (request.type === "brewery/carbonation/calculate") {
      if (request.temperature_c === 4) return { recommended_pressure_bar: 0.35 };
      return request.temperature_c === 20
        ? { recommended_pressure_bar: request.target_vols === 1.9 ? 1.27 : 1.874149 }
        : request.temperature_c === 12
          ? { recommended_pressure_bar: 1.234381 }
          : request.temperature_c === 30
            ? { recommendation_reason: "outside_model" }
            : request.temperature_c === 0 && request.target_vols === 1.5
              ? { recommendation_reason: "negative_pressure" }
              : request.temperature_c === 0 && request.target_vols === 2.4
                ? { recommended_pressure_bar: 0.488525 }
                : {};
    }
    if (
      request.type === "brewery/carbonation/priming_preview" ||
      request.type === "brewery/carbonation/forced_co2_preview"
    )
      return preview(request);
    if (
      request.type !== "brewery/carbonation/save" &&
      request.type !== "brewery/carbonation/pressure"
    )
      return {};
    if (request.expected_revision !== revision) throw { code: "revision_conflict" };
    const position = sessions.findIndex((entry) => entry.id === request.session_id);
    if (request.type === "brewery/carbonation/pressure") {
      const session = sessions[position]!;
      session.facts = [
        ...(session.facts ?? []),
        {
          id: request.fact_id!,
          kind: "pressure_reading",
          pressure_bar: request.pressure_bar!,
          at: started,
        },
      ];
    } else if (position === -1 && request.session) {
      const session = structuredClone(request.session);
      if (session.priming)
        session.priming.calculation = { model: "priming-v1", reason: "missing_inputs" };
      sessions.push(session);
    } else if (request.session) {
      const session = structuredClone(request.session);
      delete session.forced_co2;
      if (request.forced_co2_inputs) {
        expect(request.forced_co2_inputs).toEqual(coldInputs);
        session.forced_co2 = structuredClone({ inputs: coldInputs, calculation: coldResult });
      } else if (sessions[position]?.forced_co2) {
        session.forced_co2 = structuredClone(sessions[position].forced_co2);
      }
      sessions[position] = session;
    } else sessions.splice(position, 1);
    revision++;
    if (lose) {
      const drop = lose;
      lose = undefined;
      return drop();
    }
    return read();
  });
  const client = shallowRef<HomeAssistant>({
    language: "en",
    states: initialStates,
    config: { time_zone: "Asia/Yekaterinburg" },
    callWS: callWS as HomeAssistant["callWS"],
  });
  const root = document.createElement("main");
  document.body.append(root);
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => client.value);
      return () =>
        h(BatchCarbonation, {
          ref: carbonation,
          batchId: viewId.value,
          visible: visible.value,
          batchStale: batchStale.value,
          navigation: navigation.value,
          parent: listedSessions.value ?? { revision, sessions: rows.get(viewId.value) },
        });
    },
  });
  let dialog: HTMLElement | undefined;
  root.addEventListener("show-dialog", (event) => {
    const { dialogTag, dialogParams } = (event as CustomEvent).detail;
    const element = document.createElement(String(dialogTag));
    Object.assign(element, { params: dialogParams });
    dialog = element;
    root.append(element);
    (dialogParams.signal as AbortSignal).addEventListener(
      "abort",
      () => {
        queueMicrotask(() => {
          element.shadowRoot?.querySelector("ha-dialog")?.dispatchEvent(new Event("closed"));
          if (dialog === element) dialog = undefined;
        });
      },
      { once: true },
    );
  });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  function button(label: RegExp) {
    const actions = [
      ...root.querySelectorAll<HTMLElement & { disabled?: boolean }>(
        "ha-button, ha-list-item-button",
      ),
      ...(dialog?.shadowRoot?.querySelectorAll<HTMLElement & { disabled?: boolean }>("ha-button") ??
        []),
    ];
    return actions.find((item) =>
      label.test((item.querySelector('[slot="headline"]') ?? item).textContent?.trim() ?? ""),
    );
  }
  async function click(label: RegExp) {
    await vi.waitFor(() =>
      expect(button(label), `Missing ${label}: ${root.textContent}`).toBeTruthy(),
    );
    const action = button(label)!;
    expect(action.disabled).not.toBe(true);
    action.click();
    const haDialog = dialog?.shadowRoot?.querySelector("ha-dialog");
    if (haDialog?.open === false) {
      haDialog.dispatchEvent(new Event("closed"));
      dialog = undefined;
    }
    await nextTick();
  }
  async function selectSessionAction(value: "edit" | "delete") {
    const selector = `.more-actions ha-dropdown-item[value="${value}"]`;
    const item = await vi.waitFor(() => {
      const match = root.querySelector<HTMLElement & { disabled?: boolean }>(selector);
      expect(match).toBeTruthy();
      expect(match?.textContent?.trim()).toBeTruthy();
      expect(match?.disabled).not.toBe(true);
      return match!;
    });
    item.dispatchEvent(
      new CustomEvent("wa-select", { bubbles: true, detail: { item: { value } } }),
    );
    await vi.waitFor(() =>
      expect(value === "edit" ? root.querySelector("form") : dialog).toBeTruthy(),
    );
  }
  function field(label: RegExp) {
    const element = [...root.querySelectorAll<HTMLInputElement>("ha-input, input")].find((item) =>
      label.test(
        item.getAttribute("accessible-label") ??
          item.getAttribute("aria-label") ??
          (item as HTMLInputElement & { label?: string }).label ??
          item.labels?.[0]?.textContent?.trim() ??
          "",
      ),
    );
    expect(element).toBeTruthy();
    return element!;
  }
  function input(label: RegExp, value: string) {
    const element = field(label);
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const writes = () =>
    callWS.mock.calls
      .map(([request]) => request)
      .filter(
        ({ type }) =>
          type === "brewery/carbonation/save" || type === "brewery/carbonation/pressure",
      );
  return {
    root,
    click,
    selectSessionAction,
    button,
    input,
    field,
    viewId,
    visible,
    navigation,
    carbonation,
    listedSessions,
    batchStale,
    publishSessions() {
      listedSessions.value = { revision, sessions: structuredClone(rows.get("A")!) };
    },
    client,
    fermentation,
    holdFermentation: (gate: Promise<void>) => {
      fermentationGate = gate;
    },
    writes,
    preview,
    rows,
    callWS,
    addConcurrent(row: Row) {
      rows.get("A")!.push(row);
      revision++;
    },
    setConcurrent(update: Partial<Row>) {
      Object.assign(rows.get("A")![0]!, update);
      revision++;
    },
    loseNext(
      fn: () => Promise<never> = async () => {
        throw { code: "connection_lost" };
      },
    ) {
      lose = fn;
    },
  };
}

function selectFactAction(
  entry: Element,
  value: "edit" | "delete" | "details" | "priming_note" | "journal" | "equipment_history",
) {
  const dropdown = entry.querySelector("ha-dropdown");
  expect(dropdown).toBeTruthy();
  dropdown!.dispatchEvent(new CustomEvent("wa-select", { detail: { item: { value } } }));
}

async function openJournal(ui: ReturnType<typeof mount>) {
  selectFactAction(ui.root.querySelector(".more-actions")!, "journal");
  await nextTick();
}

it("waits for HA controls, reports registration failure and recovers on late definition", async () => {
  vi.useFakeTimers();
  try {
    const ui = mount([row], [], "ha-expansion-panel");
    expect(ui.root.querySelector('.section-pending[aria-busy="true"]')).toBeTruthy();
    expect(ui.root.querySelector("button, ha-button")).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ui.root.querySelector('[role="alert"]')).toBeTruthy();
    expect(ui.root.querySelector("button, ha-button")).toBeNull();
    registerControls();
    await vi.waitFor(() => {
      expect(ui.root.querySelector('[role="alert"]')).toBeNull();
      expect(ui.button(/^A$/)?.localName).toBe("ha-list-item-button");
    });
    expect(ui.writes()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not rebase a full stale draft over another client's volume and assignments", async () => {
  const ui = mount();
  await ui.click(/^A$/);
  await ui.selectSessionAction("edit");
  ui.input(/^Target/, "2.5");
  const temp = [{ id: "sensor assignment", source_id: "sensor.beer", started_at: started }];
  ui.setConcurrent({ volume_l: 20, temperature_assignments: temp });
  await ui.click(/^Save$/);
  await ui.click(/^Read saved session$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("Saved changes differ"));
  expect(ui.button(/^Save$/)?.closest("fieldset")?.disabled).toBe(true);
  expect(ui.writes()).toHaveLength(1);
  await ui.click(/^Discard draft/);
  await ui.selectSessionAction("edit");
  ui.input(/^Target/, "2.5");
  await ui.click(/^Save$/);
  expect(ui.writes().at(-1)?.session).toMatchObject({
    volume_l: 20,
    target_vols: 2.5,
    temperature_assignments: temp,
  });
});

it.each(["create", "edit", "native", "delete"] as const)(
  "reads back a lost %s acknowledgement without a repeat write",
  async (operation) => {
    const records =
      operation === "native"
        ? [
            {
              ...row,
              spunding_assignments: [{ id: "assignment", source_id: "valve", started_at: started }],
            },
          ]
        : undefined;
    const ui = mount(records);
    if (operation === "create") {
      await ui.click(/^New session$/);
    } else {
      await ui.click(/^A$/);
      if (operation === "edit") {
        await ui.selectSessionAction("edit");
        ui.input(/^Target/, "2.5");
      } else if (operation === "delete") {
        await ui.selectSessionAction("delete");
      } else {
        await ui.click(/^Pressure reading$/);
        ui.input(/^Gauge pressure/, "1.5");
      }
    }
    ui.loseNext();
    await ui.click(
      operation === "delete"
        ? /^Confirm session deletion$/
        : operation === "create"
          ? /^Start$/
          : /^Save$/,
    );
    if (operation === "edit") {
      const failedGet = Promise.withResolvers<never>();
      await vi.waitFor(() => expect(ui.button(/^Read saved session$/)).toBeTruthy());
      const retry = ui.button(/^Read saved session$/)!;
      const alert = ui.root.querySelector('[role="alert"]');
      expect(alert).toBeTruthy();
      const errorText = alert?.textContent;
      const before = ui.callWS.mock.calls.length;
      ui.callWS.mockReturnValueOnce(failedGet.promise);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        retry.click();
        retry.click();
        await vi.advanceTimersByTimeAsync(499);
        expect(ui.callWS.mock.calls.slice(before)).toEqual([
          [{ type: "brewery/carbonation/get", batch_id: "A" }],
        ]);
        expect(ui.button(/^Read saved session$/)).toBe(retry);
        expect(ui.root.querySelector('[role="alert"]')).toBe(alert);
        expect(retry).toMatchObject({ disabled: true, loading: false });
        await vi.advanceTimersByTimeAsync(1);
        expect(retry).toHaveProperty("loading", true);
        failedGet.reject({ code: "unauthorized" });
        await vi.advanceTimersByTimeAsync(0);
        expect(ui.button(/^Read saved session$/)).toBe(retry);
        expect(retry).toMatchObject({ disabled: false, loading: false });
        expect(ui.root.querySelector('[role="alert"]')?.textContent).toBe(errorText);
      } finally {
        vi.useRealTimers();
      }
    }
    await ui.click(/^Read saved session$/);
    await vi.waitFor(() => expect(ui.button(/^Read saved session$/)).toBeUndefined());
    expect(ui.writes()).toHaveLength(1);
    expect(ui.root.querySelector("form")).toBeNull();
    const recordsAfter = ui.rows.get("A")!;
    if (operation === "create") expect(recordsAfter).toHaveLength(2);
    if (operation === "edit") expect(recordsAfter[0]?.target_vols).toBe(2.5);
    if (operation === "delete") expect(recordsAfter).toHaveLength(0);
    if (operation === "native") expect(recordsAfter[0]?.facts).toHaveLength(1);
  },
);

it.each(["forced", "spunding"] as const)(
  "blocks %s controls while saving and discards a late result after navigation",
  async (method) => {
    const ui = mount([{ ...row, method }]);
    await ui.click(/^A$/);
    await ui.selectSessionAction("edit");
    const late = Promise.withResolvers<never>();
    ui.loseNext(() => late.promise);
    await ui.click(/^Save$/);
    expect(ui.button(/^All sessions$/)?.closest("fieldset")?.disabled).toBe(true);
    expect(ui.button(/^Cancel$/)?.closest("fieldset")?.disabled).toBe(true);
    ui.viewId.value = "B";
    await nextTick();
    late.reject({ code: "connection_lost" });
    await nextTick();
    expect(ui.root.querySelector('[role="alert"]')).toBeNull();
    expect(ui.writes()).toHaveLength(1);
  },
);

it.each([true, false])(
  "refreshes the current beer-temperature suggestion with valve=%s",
  async (valve) => {
    const ui = mount([
      {
        ...row,
        temperature_assignments: [{ id: "beer", source_id: "sensor.beer", started_at: started }],
        ...(valve
          ? {
              spunding_assignments: [{ id: "assignment", source_id: "valve", started_at: started }],
            }
          : {}),
      },
    ]);
    const updated = "2026-12-26T08:03:00Z";
    const setSensor = (state: string) => {
      ui.client.value = {
        ...ui.client.value,
        states: {
          "sensor.beer": {
            state,
            last_updated: updated,
            attributes: { unit_of_measurement: "°C" },
          },
        },
      };
    };
    setSensor("5");
    await ui.click(/^A$/);
    const calculations = () =>
      ui.callWS.mock.calls.filter(([{ type }]) => type === "brewery/carbonation/calculate");
    expect(calculations()).toHaveLength(1);
    ui.visible.value = false;
    await nextTick();
    setSensor("6");
    await nextTick();
    expect(calculations()).toHaveLength(1);
    setSensor("5");
    ui.visible.value = true;
    await nextTick();
    expect(calculations()).toHaveLength(1);

    await ui.click(/^Pressure reading$/);
    expect(ui.field(/^Beer temperature/).value).toBe("5");
    expect(ui.root.querySelector("form")?.textContent).toContain("sensor.beer");
    setSensor("6");
    await nextTick();
    expect(ui.field(/^Beer temperature/).value).toBe("6");
    setSensor("unavailable");
    await nextTick();
    expect(ui.field(/^Beer temperature/).value).toBe("");
    setSensor("7");
    await nextTick();
    ui.input(/^Gauge pressure/, "1.5");
    await ui.click(/^Save$/);
    const write = ui.writes().at(-1)!;
    const sample = valve ? write : write.session?.facts?.at(-1);
    expect(sample).toMatchObject({
      temperature_c: 7,
      temperature_at: updated,
      temperature_assignment_id: "beer",
    });
  },
);

it("clears the current temperature suggestion on backdated entry and keeps a manual override", async () => {
  const ui = mount([
    {
      ...row,
      temperature_assignments: [{ id: "beer", source_id: "sensor.beer", started_at: started }],
    },
  ]);
  ui.client.value = {
    ...ui.client.value,
    states: {
      "sensor.beer": {
        state: "5",
        last_updated: "2026-12-26T08:03:00Z",
        attributes: { unit_of_measurement: "°C" },
      },
    },
  };
  await ui.click(/^A$/);
  await ui.click(/^Pressure reading$/);
  const current = ui.root.querySelector<HTMLElement & { checked: boolean }>("form ha-checkbox")!;
  current.checked = false;
  current.dispatchEvent(new Event("change"));
  await nextTick();
  expect(ui.field(/^Beer temperature/).value).toBe("");
  const date = ui.root.querySelector<HTMLInputElement>("form input[type=datetime-local]")!;
  date.value = "2026-12-26T12:15:00";
  date.dispatchEvent(new Event("input", { bubbles: true }));
  ui.input(/^Gauge pressure/, "1.5");
  ui.input(/^Beer temperature/, "3");
  await ui.click(/^Save$/);
  const fact = ui.writes().at(-1)?.session?.facts?.at(-1);
  expect(fact).toMatchObject({ at: "2026-12-26T12:15:00+05:00", temperature_c: 3 });
  expect(fact?.temperature_at).toBeUndefined();
  expect(fact?.temperature_assignment_id).toBeUndefined();
});

it("blocks invalid interval drafts in HA time and preserves an unchanged overlap instant", async () => {
  const ambiguous = "2026-10-25T02:30:00+01:00";
  const ui = mount([
    {
      ...row,
      started_at: "2026-03-01T00:00:00Z",
      ended_at: "2026-12-27T00:00:00Z",
      spunding_assignments: [
        {
          id: "valve-a",
          source_id: "valve",
          started_at: "2026-03-28T01:00:00Z",
          ended_at: "2026-03-30T00:00:00Z",
        },
      ],
      temperature_assignments: [
        { id: "beer", source_id: "sensor.beer", started_at: ambiguous, ended_at: started },
      ],
    },
  ]);
  ui.client.value = { ...ui.client.value, config: { time_zone: "Europe/Berlin" } };
  await ui.click(/^A$/);
  await ui.selectSessionAction("edit");
  const fields = [...ui.root.querySelectorAll("legend")]
    .filter((legend) => ["Valve", "sensor.beer"].includes(legend.textContent?.trim() ?? ""))
    .flatMap((legend) => [
      ...legend.parentElement!.querySelectorAll<HTMLInputElement>("input[type=datetime-local]"),
    ]);
  expect(fields).toHaveLength(4);
  expect(fields[2]!.value).toMatch(/^2026-10-25T02:30/);
  const change = async (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  for (const [field, value] of [
    [fields[0]!, "2026-03-29T02:30"],
    [fields[0]!, "2026-10-25T02:30"],
    [fields[1]!, ""],
  ] as const) {
    await change(field, value);
    expect(field.value).toBe(value);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(ui.root.querySelector('[role="alert"]')?.textContent).toMatch(/unambiguous/);
    expect(ui.button(/^Save$/)?.disabled).toBe(true);
    ui.button(/^Save$/)?.click();
    expect(ui.writes()).toHaveLength(0);
  }
  await change(fields[0]!, "2026-03-29T03:00:00");
  await change(fields[1]!, "2026-03-30T00:00:00");
  expect(ui.root.querySelector('[role="alert"]')).toBeNull();
  await ui.click(/^Save$/);
  const candidate = ui.writes()[0]?.session;
  expect(candidate?.temperature_assignments?.[0]?.started_at).toBe(ambiguous);
  expect(new Date(candidate!.spunding_assignments![0]!.started_at).toISOString()).toBe(
    "2026-03-29T01:00:00.000Z",
  );
  expect(new Date(candidate!.spunding_assignments![0]!.ended_at!).toISOString()).toBe(
    "2026-03-29T22:00:00.000Z",
  );
});

async function selectPriming(ui: ReturnType<typeof mount>, name: string, value: string) {
  const control = await vi.waitFor(() => {
    const element = ui.root.querySelector(`ha-selector[name="${name}"]`);
    expect(element).toBeTruthy();
    return element!;
  });
  control.dispatchEvent(new CustomEvent("value-changed", { detail: { value }, bubbles: true }));
  await nextTick();
}

it("rejects a stale forced preview and recovers the accepted estimate after a lost ACK", async () => {
  const facts: Row["facts"] = [
    { id: "added", kind: "co2_added", at: started, pressure_after_bar: 1 },
    { id: "gauge", kind: "pressure_reading", at: started, pressure_bar: 0.9 },
  ];
  const original = { ...row, forced_actual_mass_g: 0, facts };
  const ui = mount([original]);
  const old = Promise.withResolvers<unknown>();
  const current = Promise.withResolvers<unknown>();
  ui.preview.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  await ui.click(/^A$/);
  await ui.click(/^CO₂ mass balance$/);
  for (const [label, value] of [
    [/^Initial beer temperature/, "20"],
    [/^Target beer temperature/, "4"],
    [/^Initial gauge pressure/, "0"],
    [/^Target carbonation/, "2,4"],
    [/^Initial headspace/, "4"],
    [/^Target headspace/, "4"],
    [/^Initial CO₂ mole fraction/, "1"],
  ] as const) {
    ui.input(label, value);
  }
  const source = ui.root.querySelector('ha-select[data-field="forced-source"]')!;
  source.dispatchEvent(new CustomEvent("selected", { detail: { value: "equilibrium" } }));
  await ui.click(/^Calculate estimate$/);
  ui.input(/^Initial beer temperature/, "12");
  ui.input(/^Initial beer temperature/, "20");
  old.resolve(atmosphericResult);
  await old.promise;
  await nextTick();
  expect(ui.root.textContent).not.toContain("52 g");
  expect(ui.button(/^Save estimate$/)).toBeUndefined();
  ui.input(/^Initial beer temperature/, "12");
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview.mock.calls.map(([request]) => request.inputs)).toEqual([
    atmosphericInputs,
    coldInputs,
  ]);
  current.resolve(coldResult);
  const compactBalance = () => {
    const lines = [...ui.root.querySelectorAll("fieldset.carbonation p")].map((p) =>
      p.textContent?.trim().replace(/\s+/g, " "),
    );
    for (const text of [
      "Initial dissolved CO₂, vols · < 0.1",
      "Change in dissolved CO₂ · < 1 g",
      "Change in headspace CO₂ · > -1 g",
    ])
      expect(lines).toContain(text);
  };
  await vi.waitFor(compactBalance);
  const heldSave = Promise.withResolvers<never>();
  ui.loseNext(() => heldSave.promise);
  vi.useFakeTimers();
  try {
    const save = ui.button(/^Save estimate$/) as HTMLElement & {
      loading: boolean;
      disabled: boolean;
    };
    save.click();
    await nextTick();
    expect(save.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(499);
    expect(save.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(save.loading).toBe(true);
    save.click();
    expect(ui.writes()).toHaveLength(1);
    expect(ui.writes()[0]?.forced_co2_inputs).toEqual(coldInputs);
    heldSave.reject({ code: "connection_lost" });
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    vi.useRealTimers();
  }
  const beforeReadback = ui.callWS.mock.calls.length;
  await ui.click(/^Read saved session$/);
  await vi.waitFor(() => expect(ui.button(/^CO₂ mass balance$/)).toBeTruthy());
  compactBalance();
  expect(ui.root.textContent).toContain("Initial equilibrium estimate below 1.5 vols");
  expect(metricValue(ui.root, "Actual total supplied CO₂")).toBe("0 g");
  const readback = ui.callWS.mock.calls.findIndex(
    ([request], index) => index >= beforeReadback && request.type === "brewery/carbonation/get",
  );
  expect(readback).toBeGreaterThanOrEqual(beforeReadback);
  expect(ui.writes()).toHaveLength(1);
  const accepted = { ...original, forced_co2: { inputs: coldInputs, calculation: coldResult } };
  await expect(ui.callWS.mock.results[readback]?.value).resolves.toMatchObject({
    batch: { carbonations: [accepted] },
  });
  expect(ui.rows.get("A")).toEqual([accepted]);
  await ui.click(/^CO₂ mass balance$/);
  expect(ui.field(/^Initial beer temperature/).value).toBe("12");
  expect(ui.field(/^Target carbonation$/).value).toBe("2.4");
  await ui.click(/^Cancel$/);
  await ui.click(/^Record actual mass$/);
  expect(ui.field(/^Actual total supplied/).value).toBe("0");
  await ui.click(/^Save actual mass$/);
  await vi.waitFor(() => expect(ui.button(/^CO₂ mass balance$/)).toBeTruthy());
  expect(ui.writes()).toHaveLength(2);
  expect(ui.writes()[1]?.forced_co2_inputs).toBeUndefined();
  expect(ui.rows.get("A")).toEqual([accepted]);
});

it("keeps optional gas readings and the inactive target volume across source and volume changes", async () => {
  const ui = mount();
  await ui.click(/^A$/);
  await ui.click(/^CO₂ mass balance$/);
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview).not.toHaveBeenCalled();
  expect(ui.root.textContent).toContain("Enter beer volumes, target temperature and carbonation.");
  const source = ui.root.querySelector("ha-select[data-field=forced-source]")!;
  const choose = async (value: string) => {
    source.dispatchEvent(new CustomEvent("selected", { detail: { value } }));
    await nextTick();
  };
  const same = ui.root.querySelector("ha-checkbox") as HTMLElement & { checked: boolean };
  const sameVolume = async (checked: boolean) => {
    same.checked = checked;
    same.dispatchEvent(new Event("change"));
    await nextTick();
  };
  await sameVolume(false);
  ui.input(/^Target beer volume$/, "14,125");
  ui.input(/^Target beer temperature$/, "4");
  ui.input(/^Initial headspace$/, "0");
  ui.input(/^Initial gauge pressure$/, "bad");
  await choose("manual_measurement");
  ui.input(/^Initial dissolved CO₂$/, "0");
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview).not.toHaveBeenCalled();
  const gas = ui.root.querySelector(".forced-gas") as HTMLElement & { expanded: boolean };
  expect(gas.expanded).toBe(true);
  expect(
    ui
      .field(/^Initial gauge pressure/)
      .closest(".decimal")
      ?.classList.contains("invalid"),
  ).toBe(true);
  expect(ui.root.querySelector(".forced-gas-summary")?.textContent).toContain(
    "Initial gauge pressure · Invalid value",
  );
  ui.input(/^Initial gauge pressure$/, "0");
  await nextTick();
  expect(ui.root.querySelector(".forced-gas .decimal.invalid")).toBeNull();
  expect(ui.root.querySelector(".forced-gas-summary")?.textContent).not.toContain("Invalid value");
  ui.input(/^Initial CO₂ mole fraction$/, "0,6");
  ui.preview.mockResolvedValue({
    model: "forced-co2-v1",
    liquid_delta_g: -0.5,
    residual_vols: 0,
    limited_estimate: false,
    reason: "unknown_headspace",
  });
  await ui.click(/^Calculate estimate$/);
  const manual = {
    liquid_initial_l: 15,
    liquid_target_l: 14.125,
    target_temperature_c: 4,
    target_vols: 2,
    initial_pressure_bar: 0,
    headspace_initial_l: 0,
    initial_co2_fraction: 0.6,
    residual_source: "manual_measurement",
    residual_vols: 0,
  };
  expect(ui.preview.mock.lastCall?.[0].inputs).toEqual(manual);
  await choose("manual_estimate");
  await sameVolume(true);
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview.mock.lastCall?.[0].inputs).toEqual({
    ...manual,
    liquid_target_l: 15,
    residual_source: "manual_estimate",
  });
  await sameVolume(false);
  await choose("equilibrium");
  expect(ui.field(/^Target beer volume$/).value).toBe("14,125");
  expect(ui.field(/^Initial gauge pressure$/).value).toBe("0");
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview.mock.lastCall?.[0].inputs).toEqual({
    ...manual,
    residual_source: "equilibrium",
    residual_vols: undefined,
  });
  await choose("unknown");
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview.mock.lastCall?.[0].inputs).toEqual({
    ...manual,
    residual_source: "unknown",
    residual_vols: undefined,
  });
  gas.expanded = false;
  ui.preview.mockResolvedValue({ model: "forced-co2-v1", reason: "outside_model" });
  ui.input(/^Target beer temperature$/, "30");
  await ui.click(/^Calculate estimate$/);
  await vi.waitFor(() =>
    expect(ui.root.textContent).toContain("Values outside the equilibrium model range."),
  );
  expect(gas.expanded).toBe(false);
  expect(ui.button(/^Save estimate$/)).toBeTruthy();
  expect(ui.writes()).toHaveLength(0);
});

it("reuses exact tiny stored amounts as decimal inputs", async () => {
  const inputs = { ...coldInputs, headspace_initial_l: 1e-7 };
  const entry = {
    ...row,
    forced_co2: { inputs, calculation: coldResult },
    forced_actual_mass_g: 1e-7,
  };
  const ui = mount([entry]);
  await ui.click(/^A$/);
  await ui.click(/^CO₂ mass balance$/);
  expect(ui.field(/^Initial headspace$/).value).toBe("0.0000001");
  ui.preview.mockResolvedValue(coldResult);
  await ui.click(/^Calculate estimate$/);
  expect(ui.preview.mock.lastCall?.[0].inputs).toEqual(inputs);
  await ui.click(/^Cancel$/);
  await ui.click(/^Record actual mass$/);
  expect(ui.field(/^Actual total supplied/).value).toBe("0.0000001");
  await ui.click(/^Save actual mass$/);
  expect(ui.writes()).toHaveLength(1);
  expect(ui.writes()[0]?.session?.forced_actual_mass_g).toBe(1e-7);
  expect(ui.rows.get("A")).toEqual([entry]);
});

it.each([undefined, "2026-07-14T01:00:00Z"])(
  "edits actual CO₂ independently for a forced session ending %s",
  async (ended_at) => {
    const entry = {
      ...row,
      ended_at,
      forced_actual_mass_g: 0,
      forced_co2: { inputs: coldInputs, calculation: coldResult },
      facts: [{ id: "gauge", kind: "pressure_reading" as const, at: started, pressure_bar: 0.9 }],
    };
    const ui = mount([entry]);
    await ui.click(/^A$/);
    await ui.click(/^Record actual mass$/);
    expect(ui.field(/^Actual total supplied/).value).toBe("0");
    expect(ui.button(/^Calculate estimate$/)).toBeUndefined();
    ui.input(/^Actual total supplied/, "");
    const save = ui.button(/^Save actual mass$/) as HTMLElement & { disabled: boolean };
    await nextTick();
    expect(save.disabled).toBe(true);
    for (const invalid of ["-1", "invalid"]) {
      ui.input(/^Actual total supplied/, invalid);
      await ui.click(/^Save actual mass$/);
      expect(ui.writes()).toHaveLength(0);
    }
    ui.input(/^Actual total supplied/, "1,125");
    await ui.click(/^Cancel$/);
    await ui.click(/^Record actual mass$/);
    expect(ui.field(/^Actual total supplied/).value).toBe("0");
    ui.input(/^Actual total supplied/, "1,125");
    const reply = Promise.withResolvers<never>();
    ui.callWS.mockReturnValueOnce(reply.promise);
    vi.useFakeTimers();
    try {
      const action = ui.button(/^Save actual mass$/) as HTMLElement & {
        loading: boolean;
        disabled: boolean;
      };
      action.click();
      await nextTick();
      expect(action.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(499);
      expect(action.loading).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(action.loading).toBe(true);
      action.click();
      expect(ui.writes()).toHaveLength(1);
      reply.reject({ code: "invalid_carbonation" });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    expect(ui.root.querySelector('[role="alert"]')).toBeTruthy();
    expect(ui.rows.get("A")).toEqual([entry]);
    expect(ui.field(/^Actual total supplied/).value).toBe("1,125");
    await ui.click(/^Save actual mass$/);
    await ui.click(/^Record actual mass$/);
    expect(ui.field(/^Actual total supplied/).value).toBe("1.125");
    expect(ui.writes()).toHaveLength(2);
    expect(ui.writes()[0]).toEqual(ui.writes()[1]);
    expect(ui.writes()[1]?.forced_co2_inputs).toBeUndefined();
    expect(ui.rows.get("A")).toEqual([{ ...entry, forced_actual_mass_g: 1.125 }]);
    expect(ui.preview).not.toHaveBeenCalled();
  },
);

it.each([
  [100.49, 100.45, true],
  [100.45, 100.49, false],
  [100.45, 100.45, false],
])(
  "compares raw required %s g to %s g even when both display as 100 g",
  async (required, remaining, shortage) => {
    const calculation = {
      ...coldResult,
      required_g: required,
      gas_delta_g: -0.06,
      liquid_delta_g: 0.06,
    };
    const entry = {
      ...row,
      target_vols: coldInputs.target_vols,
      forced_co2: { inputs: coldInputs, calculation },
    };
    const ui = mount([entry], [], undefined, remaining);
    await ui.click(/^A$/);
    await vi.waitFor(() => expect(ui.button(/^CO₂ mass balance$/)).toBeTruthy());
    const summary = ui.root.textContent!;
    expect(metricValue(ui.root, "Theoretical external CO₂")).toBe("100 g");
    expect(summary).toContain(">\u00a0-1 g");
    expect(summary).toContain("<\u00a01 g");
    await ui.click(/^CO₂ mass balance$/);
    const picker = [...ui.root.querySelectorAll("ha-select")].find((item) =>
      (item as HTMLElement & { options?: { value: string }[] }).options?.some(
        ({ value }) => value === "sensor.cylinder",
      ),
    )!;
    picker.dispatchEvent(new CustomEvent("selected", { detail: { value: "sensor.cylinder" } }));
    await nextTick();
    expect(ui.root.textContent).toMatch(/· 100 g ·/);
    expect(
      ui.root.textContent!.includes("Last known mass is below the complete theoretical estimate."),
    ).toBe(shortage);
    expect(ui.writes()).toHaveLength(0);
    expect(ui.rows.get("A")).toEqual([entry]);
  },
);

it.each([
  [27, 2.4, true],
  [26.9, 2.4, false],
  [27, 2, false],
] as const)(
  "checks a 27 → 26.9 L balance against a %s L / %s vols session",
  async (volume_l, target_vols, matches) => {
    const inputs = { ...coldInputs, liquid_initial_l: 27, liquid_target_l: 26.9 };
    const entry = {
      ...row,
      volume_l,
      target_vols,
      forced_co2: {
        inputs,
        calculation: { ...coldResult, required_g: 100.49 },
      },
    };
    const ui = mount([entry], [], undefined, 100.45);
    await ui.click(/^A$/);
    await ui.click(/^CO₂ mass balance$/);
    ui.root
      .querySelector("ha-select[data-field=cylinder]")!
      .dispatchEvent(new CustomEvent("selected", { detail: { value: "sensor.cylinder" } }));
    await nextTick();
    const shortage = "Last known mass is below the complete theoretical estimate.";
    const mismatch = "The estimate uses a different initial beer volume or carbonation target.";
    expect(ui.root.textContent).toContain("Initial beer volume · 27 L");
    expect(ui.root.textContent).toContain("Target beer volume · 26.9 L");
    expect(ui.root.textContent!.includes(mismatch)).toBe(!matches);
    expect(ui.root.textContent!.includes(shortage)).toBe(matches);
    ui.input(/^Target carbonation$/, "2.3");
    await nextTick();
    expect(ui.root.textContent).not.toContain(shortage);
    ui.input(/^Target carbonation$/, "2.4");
    ui.preview.mockResolvedValue({ ...coldResult, required_g: 100.49 });
    await ui.click(/^Calculate estimate$/);
    await vi.waitFor(() => expect(ui.root.textContent!.includes(shortage)).toBe(matches));
    expect(ui.writes()).toHaveLength(0);
  },
);

it.each([
  [30, "15"],
  [null, "15"],
  [30, ""],
] as const)(
  "preserves explicit volume with transfer %s and manual entry %j across methods",
  async (transfer, volume) => {
    const ui = mount([], [], undefined, undefined, transfer);
    await ui.click(/^New session$/);
    await vi.waitFor(() => expect(ui.field(/^Volume/)).toBeTruthy());
    ui.input(/^Volume/, volume);
    for (const method of ["spunding", "priming", "forced"]) {
      await selectPriming(ui, "method", method);
      expect(ui.field(/^Volume/).value).toBe(volume);
    }
    await ui.click(/^Start$/);
    expect(ui.writes()[0]?.session?.volume_l).toBe(volume ? Number(volume) : undefined);
    await ui.click(/^All sessions$/);
    await ui.click(/Forced/);
    await ui.selectSessionAction("edit");
    expect(ui.field(/^Volume/).value).toBe(volume);
  },
);

it("renders a saved priming basis and preserves its full calculation when editing the actual mass", async () => {
  const calculation = {
    model: "priming-v1",
    residual_vols: 0.002,
    factor: 4.433123,
    mass_g: 0.6,
  } as const;
  const entry: Row = {
    ...row,
    method: "priming",
    priming: {
      primer: "dextrose_monohydrate",
      source: "closed",
      fermentation: "finished",
      source_at: started,
      temperature_c: 12.345678,
      pressure_bar: 0.123456,
      actual_mass_g: 123.456789,
      calculation,
    },
  };
  const ui = mount([entry]);
  ui.client.value = { ...ui.client.value, locale: { number_format: "decimal_comma" } };
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("123,5 g"));
  expect(metricValue(ui.root, "Calculated dose")).toBe("Less than 1 g");
  for (const text of ["< 0,1 vols", "4,433 g/(L·vol)", "12,3 °C", "0,12 bar"])
    expect(ui.root.textContent).toContain(text);
  await ui.click(/^Correct added mass$/);
  expect(ui.field(/^Added$/).value).toBe("123.456789");
  await ui.click(/^Save$/);
  await vi.waitFor(() => expect(ui.button(/^Correct added mass$/)).toBeTruthy());
  expect(ui.writes()).toHaveLength(1);
  expect(ui.rows.get("A")).toEqual([entry]);
});

it("shows regional pressure, temperature and gravity in the completed spunding summary and history", async () => {
  const entry: Row = {
    ...row,
    method: "spunding",
    ended_at: "2026-12-26T09:00:00Z",
    final_measurements: { pressure_bar: 0.123456, temperature_c: 12.345678 },
    facts: [
      {
        id: "p",
        kind: "pressure_reading",
        at: started,
        pressure_bar: 0.123456,
        temperature_c: 12.345678,
      },
      { id: "sg", kind: "gravity_reading", at: started, sg_20_20: 1.021 },
    ],
  };
  const ui = mount([entry]);
  ui.client.value = { ...ui.client.value, locale: { number_format: "decimal_comma" } };
  await ui.click(/^A$/);
  const scope = ui.root.querySelector("fieldset.carbonation")!;
  const history = () => [...scope.querySelectorAll(".journal li")].map((item) => item.textContent);
  await vi.waitFor(() => {
    expect(metricValue(scope, "Final gauge pressure")).toBe("0,12 bar");
    expect(metricValue(scope, "Final beer temperature")).toBe("12,3 °C");
  });
  await openJournal(ui);
  await vi.waitFor(() => {
    expect(history()).toEqual(
      expect.arrayContaining([
        expect.stringContaining("0,12 bar"),
        expect.stringContaining("1,0210"),
      ]),
    );
    expect(history().join(" ")).toContain("12,3 °C");
  });
  ui.client.value = { ...ui.client.value, locale: { number_format: "comma_decimal" } };
  await vi.waitFor(() => expect(history().join(" ")).toContain("1.0210"));
  await ui.click(/^Back$/);
  expect(metricValue(scope, "Final gauge pressure")).toBe("0.12 bar");
  expect(ui.writes()).toHaveLength(0);
  expect(ui.rows.get("A")).toEqual([entry]);
});

it("recovers a priming snapshot after lost acknowledgment and corrects mass after completion", async () => {
  const ui = mount([]);
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  expect(ui.root.textContent).toContain("30 L from the transfer");
  expect(ui.field(/^Volume/).value).toBe("");
  ui.input(/^Volume/, "15");
  ui.input(/^Target/, "2.4");
  ui.loseNext();
  await ui.click(/^Start$/);
  await ui.click(/^Read saved session$/);
  await vi.waitFor(() => expect(ui.root.querySelector("form")).toBeNull());
  expect(ui.writes()).toHaveLength(1);
  const session = ui.rows.get("A")![0]!;
  expect(session).toMatchObject({ method: "priming", volume_l: 15, target_vols: 2.4 });
  expect(metricValue(ui.root, "Calculated dose")).toBe("Unknown");
  await ui.click(/^Record added mass$/);
  ui.input(/^Added$/, "60");
  await ui.click(/^Save$/);
  await ui.click(/^Finish$/);
  const note = ui.root.querySelector<HTMLTextAreaElement>("ha-textarea")!;
  note.value = "Chilled overnight.\nPacked in two kegs.";
  note.dispatchEvent(new Event("input"));
  await ui.click(/^Finish$/);
  await ui.click(/^Correct added mass$/);
  ui.input(/^Added$/, "123.456789");
  await ui.click(/^Save$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("123.5 g"));
  await ui.click(/^Correct added mass$/);
  expect(ui.field(/^Added$/).value).toBe("123.456789");
  expect(ui.rows.get("A")![0]?.priming?.actual_mass_g).toBe(123.456789);
  expect(ui.writes()).toHaveLength(4);
  expect(ui.rows.get("A")![0]?.final_measurements?.note).toBe(note.value);
  expect(ui.rows.get("A")![0]?.facts).toBeUndefined();
  expect(ui.rows.get("A")![0]?.priming?.calculation?.reason).toBe("missing_inputs");
});

it("clears incompatible evidence and discards the previous source response", async () => {
  const ui = mount([]);
  const late = Promise.withResolvers<unknown>();
  ui.preview.mockImplementation(async ({ priming, volume_l }) => {
    if (priming?.source === "atmospheric" && priming.temperature_c === 20 && priming.source_at) {
      return { residual_vols: 0.8422111503, mass_g: volume_l === 27 ? 186.4584786 : 103.5880437 };
    }
    if (priming?.source === "atmospheric" && priming.temperature_c === 21) return late.promise;
    if (
      priming?.source === "closed" &&
      priming.pressure_bar === 1 &&
      priming.temperature_c === 12 &&
      priming.source_at
    ) {
      return { residual_vols: 2.1497298166, mass_g: 23.5 };
    }
    if (priming?.source === "manual_estimate" && priming.residual_vols === 0 && priming.source_at) {
      return { residual_vols: 0, mass_g: 0.6 };
    }
    return {};
  });
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  ui.input(/^Volume/, "15");
  ui.input(/^Target/, "2.4");
  await selectPriming(ui, "source", "atmospheric");
  ui.input(/^Evidence time$/, "2026-01-01T12:00");
  ui.input(/^Effective fermentation temperature$/, "20");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("0.8 vols"));
  expect(ui.root.textContent).toContain("104 g");
  const calls = ui.preview.mock.calls.length;
  for (const [preset, dose] of [
    ["0.33", "2.3"],
    ["0.45", "3.1"],
    ["0.5", "3.5"],
    ["0.75", "5.2"],
    ["1", "6.9"],
  ]) {
    await ui.click(new RegExp(`^${preset.replace(".", "\\.")} L$`));
    expect(ui.root.textContent).toContain(`Per bottle · ${dose} g`);
  }
  ui.input(/^Beer volume in the bottle$/, "0,948");
  await nextTick();
  // Rounding the portion to 104 g first would give 6.6 g.
  expect(ui.root.textContent).toContain("Per bottle · 6.5 g");
  for (const raw of ["", "0", "-1", "bad", "16"]) {
    ui.input(/^Beer volume in the bottle$/, raw);
    await nextTick();
    expect(ui.root.textContent).not.toContain("Per bottle");
  }
  expect(ui.root.textContent).toContain("Bottle volume exceeds the portion volume");
  ui.input(/^Beer volume in the bottle$/, "0.5");
  await nextTick();
  expect(ui.preview).toHaveBeenCalledTimes(calls);
  expect(ui.writes()).toHaveLength(0);
  ui.input(/^Started/, "");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("Calculated dose · Unknown"));
  expect(ui.root.textContent).not.toContain("Per bottle");
  ui.input(/^Started/, "2026-12-26T12:00");
  ui.input(/^Volume/, "27");
  await vi.waitFor(() =>
    expect(ui.preview).toHaveBeenLastCalledWith(expect.objectContaining({ volume_l: 27 })),
  );
  await vi.waitFor(() => expect(ui.root.textContent).toContain("186 g"));
  expect(ui.root.textContent).toContain("Per bottle · 3.5 g");
  ui.input(/^Effective fermentation temperature$/, "21");
  await vi.waitFor(() =>
    expect(ui.preview).toHaveBeenLastCalledWith(
      expect.objectContaining({ priming: expect.objectContaining({ temperature_c: 21 }) }),
    ),
  );
  await selectPriming(ui, "source", "closed");
  expect(ui.field(/^Evidence time$/).value).toBe("");
  expect(ui.field(/^Measured beer temperature$/).value).toBe("");
  expect(ui.field(/^Volume/).value).toBe("27");
  expect(ui.field(/^Target/).value).toBe("2.4");
  late.resolve({ residual_vols: 0.8422111503, mass_g: 186.4584786 });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await nextTick();
  expect(ui.root.textContent).not.toContain("0.8 vols");
  expect(ui.root.textContent).not.toContain("186 g");
  expect(ui.root.textContent).toContain("Closed fermentation estimate · Unknown");
  expect(ui.root.textContent).not.toContain("Per bottle");
  expect(ui.root.textContent).toContain("Calculated dose · Unknown");
  ui.input(/^Evidence time$/, "2026-01-01T12:00");
  ui.input(/^Measured beer temperature$/, "12");
  ui.input(/^Measured gauge pressure$/, "1");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("2.1 vols"));
  expect(ui.root.textContent).toContain("24 g");
  expect(ui.root.textContent).toContain("Per bottle · 0.4 g");
  expect(ui.root.textContent).not.toContain("186 g");
  await selectPriming(ui, "source", "manual_estimate");
  ui.input(/^Evidence time$/, "2026-01-01T12:00");
  ui.input(/^Residual CO₂$/, "0");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("Less than 1 g"));
  expect(ui.root.textContent).toContain("Manual CO₂ estimate · 0 vols");
  expect(ui.root.textContent).toContain("Per bottle · less than 0.1 g");
  await selectPriming(ui, "source", "manual_measurement");
  expect(ui.field(/^Evidence time$/).value).toBe("");
  expect(ui.field(/^Residual CO₂$/).value).toBe("");
  ui.input(/^Started/, "2026-12-26T12:00:00");
  ui.input(/^Evidence time$/, "2026-12-26T12:00:17");
  await nextTick();
  const invalid = ui.field(/^Evidence time$/);
  expect(invalid.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(invalid.getAttribute("aria-describedby")!)?.textContent).toContain(
    "2026-12-26 12:00:00",
  );
  expect(ui.button(/^Start$/)?.disabled).toBe(true);
});

it("shows a confirmed zero dose after correcting a late evidence timestamp", async () => {
  const ui = mount([]);
  ui.preview.mockImplementation(async ({ priming, volume_l }) =>
    volume_l === 15 && Date.parse(priming?.source_at ?? "") === Date.parse(started)
      ? { model: "priming-v1", residual_vols: 2.5, mass_g: 0, reason: "target_exceeded" }
      : { reason: "missing_inputs" },
  );
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  await selectPriming(ui, "source", "manual_measurement");
  await selectPriming(ui, "fermentation", "finished");
  ui.input(/^Volume/, "15");
  ui.input(/^Target/, "2");
  ui.input(/^Residual CO₂$/, "2.5");
  ui.input(/^Started/, "2026-12-26T12:00:00");
  ui.input(/^Evidence time$/, "2026-12-26T12:00:17");
  await nextTick();
  expect(ui.root.textContent).not.toContain("No primer is required");
  expect(ui.button(/^Start$/)?.disabled).toBe(true);
  ui.input(/^Evidence time$/, "2026-12-26T12:00:00");
  await vi.waitFor(() => {
    expect(ui.root.textContent).toContain("No primer is required");
    expect(ui.root.textContent).toContain("Calculated dose · 0 g");
  });
  await ui.click(/^Start$/);
  expect(Date.parse(ui.writes()[0]!.session!.priming!.source_at!)).toBe(Date.parse(started));
  expect(ui.rows.get("A")?.[0]?.priming?.residual_vols).toBe(2.5);
});

it("keeps unavailable priming doses distinct and conditional zero explicit", async () => {
  const ui = mount([]);
  ui.preview.mockImplementation(async ({ priming, volume_l }) => {
    const residual_vols = priming?.residual_vols;
    if (priming?.primer === "other") return { reason: "other_primer" };
    if (volume_l === 16) throw new Error("Preview refused");
    if (priming?.fermentation === "unfinished")
      return { residual_vols, reason: "fermentation_unfinished" };
    if (volume_l === undefined || residual_vols === undefined)
      return { residual_vols, reason: "missing_inputs" };
    return { residual_vols, mass_g: 0, reason: "target_exceeded" };
  });
  const result = () => ui.root.textContent;
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  ui.input(/^Target$/, "2");
  ui.input(/^Volume/, "15");
  await vi.waitFor(() => expect(result()).toContain("Unknown · Unknown"));
  expect(result()).toContain("Calculated dose · Unknown");
  expect(result()).not.toContain("Per bottle");
  await selectPriming(ui, "source", "manual_measurement");
  ui.input(/^Evidence time$/, "2026-01-01T10:00");
  ui.input(/^Residual CO₂$/, "2.5");
  await vi.waitFor(() => {
    expect(result()).toContain("Calculated dose · 0 g");
    expect(result()).toContain("If fermentation has finished, no primer is required.");
    expect(result()).not.toContain("No primer is required.");
  });
  const localCalls = ui.callWS.mock.calls.length;
  await ui.click(/^0\.45 L$/);
  expect(result()).toContain("Per bottle · 0 g");
  expect(ui.callWS.mock.calls).toHaveLength(localCalls);
  await selectPriming(ui, "primer", "other");
  await vi.waitFor(() => expect(result()).toContain("Calculated dose · Unknown"));
  expect(result()).not.toContain("Per bottle");
  await selectPriming(ui, "primer", "dextrose_monohydrate");
  ui.input(/^Volume/, "16");
  await vi.waitFor(() => expect(result()).toContain("Could not calculate"));
  expect(result()).not.toContain("Per bottle");
  ui.input(/^Volume/, "15");
  await selectPriming(ui, "fermentation", "unfinished");
  await vi.waitFor(() => {
    expect(result()).toContain("Fermentation is still in progress. A dose is unavailable.");
    expect(result()).toContain("2.5 vols");
    expect(result()).toContain("Calculated dose · Unknown");
    expect(result()).not.toContain("primer is required");
    expect(result()).not.toContain("Per bottle");
  });
  await selectPriming(ui, "fermentation", "finished");
  ui.input(/^Volume/, "");
  await vi.waitFor(() => {
    expect(result()).toContain("Enter the portion volume, target and residual CO₂ evidence.");
    expect(result()).toContain("2.5 vols");
    expect(result()).toContain("Calculated dose · Unknown");
    expect(result()).not.toContain("primer is required");
    expect(result()).not.toContain("Per bottle");
  });
  await ui.click(/^Start$/);
  expect(ui.writes()).toHaveLength(1);
  expect(ui.writes()[0]?.session?.volume_l).toBeUndefined();
});

it("reports nonexistent wall times on their own priming fields", async () => {
  const ui = mount([]);
  ui.client.value = {
    ...ui.client.value,
    config: { ...ui.client.value.config, time_zone: "America/New_York" },
  } as HomeAssistant;
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  await selectPriming(ui, "source", "manual_measurement");
  ui.input(/^Evidence time$/, "2026-03-08T01:57:00");
  ui.input(/^Started/, "2026-03-08T02:30:00");
  await nextTick();
  expect(ui.field(/^Started/).getAttribute("aria-invalid")).toBe("true");
  expect(ui.field(/^Evidence time$/).hasAttribute("aria-invalid")).toBe(false);
  expect(ui.root.textContent).not.toContain("no later than");
  ui.input(/^Started/, "2026-03-08T03:30:00");
  ui.input(/^Evidence time$/, "2026-03-08T02:30:00");
  await nextTick();
  expect(ui.field(/^Started/).getAttribute("aria-invalid")).toBe("false");
  const source = ui.field(/^Evidence time$/);
  expect(source.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(source.getAttribute("aria-describedby")!)?.textContent).toContain(
    "unambiguous time",
  );
});

it.each([undefined, "2026-12-26T09:00:00Z"])(
  "keeps legacy priming read-only with ending %s",
  async (ended_at) => {
    const ui = mount([
      {
        id: "legacy",
        method: "priming",
        ended_at,
        priming: {
          primer: "sucrose",
          source: "unknown",
          fermentation: "unknown",
        },
      },
    ]);
    await vi.waitFor(() => expect(ui.button(/^Priming$/)).toBeTruthy());
    const item = ui.button(/^Priming$/)!;
    expect(item.querySelector('[slot="start"]')?.getAttribute("icon")).toBe(
      "mdi:help-circle-outline",
    );
    const summary = item.querySelector('[slot="supporting-text"]')?.textContent;
    expect(summary).toContain("Start unknown");
    expect(summary?.includes("Ended")).toBe(Boolean(ended_at));
    await ui.click(/^Priming$/);
    expect(ui.button(/^Record added mass$/)).toBeUndefined();
    expect(ui.button(/^Finish$/)).toBeUndefined();
    await ui.selectSessionAction("delete");
    await ui.click(/^Confirm session deletion$/);
    expect(ui.writes()).toHaveLength(1);
    expect(ui.writes()[0]).toMatchObject({ session_id: "legacy", expected_revision: 1 });
    expect(ui.writes()[0]?.session).toBeUndefined();
  },
);

it("records a historical portion with a valve, seconds and an explicit zero", async () => {
  const ui = mount([
    {
      ...row,
      spunding_assignments: [{ id: "assignment", source_id: "valve", started_at: started }],
    },
  ]);
  await vi.waitFor(() => {
    expect(ui.root.querySelector("ha-dropdown-item")?.textContent?.trim()).toBe(
      "Record a completed session",
    );
  });
  ui.root
    .querySelector("ha-dropdown")!
    .dispatchEvent(new CustomEvent("wa-select", { detail: { item: { value: "historical" } } }));
  await nextTick();
  ui.input(/^Started/, "2026-12-25T18:01:23");
  ui.input(/^Ended/, "2026-12-25T20:04:56");
  ui.input(/^Portion or vessel$/, "Cornelius B");
  ui.input(/^Final gauge pressure$/, "0");
  const valve = ui.root.querySelector<HTMLElement & { options: { value: string }[] }>(
    'ha-select[data-field="valve"]',
  )!;
  expect(valve.options.map(({ value }) => value)).toContain("valve");
  valve.dispatchEvent(new CustomEvent("selected", { detail: { value: "valve" } }));
  await ui.click(/^Record a completed session$/);
  const saved = ui.writes()[0]?.session;
  expect(saved?.destination).toBe("Cornelius B");
  expect(new Date(saved!.started_at!).toISOString()).toBe("2026-12-25T13:01:23.000Z");
  expect(new Date(saved!.ended_at!).toISOString()).toBe("2026-12-25T15:04:56.000Z");
  expect(saved?.final_measurements).toMatchObject({ pressure_bar: 0 });
  expect(saved?.final_measurements?.temperature_c).toBeUndefined();
  expect(saved?.spunding_assignments).toMatchObject([
    { source_id: "valve", started_at: saved!.started_at, ended_at: saved!.ended_at },
  ]);
});

it("keeps otherwise identical portions addressable in the list, header and mass form", async () => {
  const portion: Row = {
    ...row,
    method: "priming",
    destination: undefined,
    priming: { primer: "sucrose", source: "unknown", fermentation: "unknown" },
  };
  const ui = mount([
    { ...portion, id: "portion-a" },
    { ...portion, id: "portion-b", started_at: "2026-12-26T14:59:00+05:00" },
  ]);
  const headlines = () =>
    [...ui.root.querySelectorAll('ha-list-item-button [slot="headline"]')].map((entry) =>
      entry.textContent?.trim(),
    );
  await vi.waitFor(() => expect(headlines()[1]).toBe("Priming · #portion-b"));
  const originalOrder = headlines();
  expect(originalOrder).toEqual([
    expect.stringContaining("#portion-a"),
    expect.stringContaining("#portion-b"),
  ]);
  await vi.waitFor(() =>
    expect(ui.callWS).toHaveBeenCalledWith({ type: "brewery/carbonation/get", batch_id: "A" }),
  );
  const forced = { ...row, method: "forced" } as const;
  let recentEntry = new Date(Date.now() - 3.5 * 60_000).toISOString();
  const olderEntry = new Date(Date.now() - 17.5 * 60_000).toISOString();
  const repeatedEntry = new Date(Date.now() - 0.5 * 60_000).toISOString();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const read = ui.callWS.getMockImplementation()!;
  ui.callWS.mockImplementation((request) => {
    const result = read(request);
    if (request.type !== "brewery/carbonation/get" || request.batch_id !== "B") return result;
    return result.then((snapshot) => ({
      ...(snapshot as object),
      forced_processes: {
        continuous: {
          mode: "continuous",
          stage: "checking",
          entered_at: recentEntry,
          commands: [],
        },
        periodic: { mode: "periodic", stage: "resting", entered_at: olderEntry, commands: [] },
        legacy: { commands: [] },
      },
    }));
  });
  ui.rows.set("B", [
    { ...portion, id: "unique-hidden", destination: "Unique portion" },
    {
      ...forced,
      id: "continuous",
      destination: "Continuous",
      facts: [{ id: "old-charge", kind: "co2_added", at: started, pressure_after_bar: 1.2 }],
    },
    { ...forced, id: "periodic", destination: "Periodic" },
    { id: "legacy", method: "forced", ended_at: started },
    { ...forced, id: "completed", destination: "Finished", ended_at: olderEntry },
  ]);
  ui.viewId.value = "B";
  await vi.waitFor(() =>
    expect(ui.callWS).toHaveBeenCalledWith(
      expect.objectContaining({ type: "brewery/carbonation/get", batch_id: "B" }),
    ),
  );
  expect(headlines()).toEqual([
    "Unique portion",
    "Continuous",
    "Periodic",
    "Forced carbonation",
    "Finished",
  ]);
  const summary = (id: string) =>
    ui.root.querySelector(`[data-session-id="${id}"] [slot="supporting-text"]`)?.textContent;
  const statusLine = (id: string) =>
    ui.root
      .querySelector(`[data-session-id="${id}"] [slot="supporting-text"] > span:last-child`)
      ?.textContent?.trim();
  expect(summary("continuous")).toContain("Continuous supply");
  expect(statusLine("continuous")).toBe("In progress · Checking · 3 min");
  expect(summary("periodic")).toContain("Periodic supply");
  expect(statusLine("periodic")).toBe("In progress · Resting · 17 min");
  expect(statusLine("legacy")).toBe(
    `Start unknown · Ended · ${formatDateTime(started, ui.client.value)}`,
  );
  expect(statusLine("completed")).toBe(
    `Completed · Ended · ${formatDateTime(olderEntry, ui.client.value)}`,
  );

  ui.client.value = { ...ui.client.value, connection };
  const bReads = () =>
    ui.callWS.mock.calls.filter(
      ([request]) => request.type === "brewery/carbonation/get" && request.batch_id === "B",
    ).length;
  await vi.waitFor(() => expect(bReads()).toBe(2));
  await ui.callWS.mock.results.at(-1)?.value;
  await nextTick();
  const originalRow = ui.root.querySelector('[data-session-id="continuous"]');
  const beforeReconnect = bReads();
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  await nextTick();
  recentEntry = repeatedEntry;
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await vi.waitFor(() => expect(statusLine("continuous")).toBe("In progress · Checking · < 1 min"));
  expect(bReads()).toBeGreaterThan(beforeReconnect);
  expect(ui.root.querySelector('[data-session-id="continuous"]')).toBe(originalRow);
  expect(summary("continuous")).toContain("Continuous supply");
  expect(statusLine("periodic")).toBe("In progress · Resting · 17 min");
  ui.rows.get("A")!.reverse();
  const reversed = [...originalOrder].reverse();
  const readCount = ui.callWS.mock.calls.length;
  ui.viewId.value = "A";
  await vi.waitFor(() => {
    expect(ui.callWS.mock.calls.slice(readCount)).toContainEqual([
      expect.objectContaining({ type: "brewery/carbonation/get", batch_id: "A" }),
    ]);
    expect(headlines()).toEqual(reversed);
  });
  await ui.click(/#portion-b/);
  await vi.waitFor(() => expect(ui.root.querySelector("h4")?.textContent).toContain("#portion-b"));
  await ui.click(/^Record added mass$/);
  expect(ui.root.querySelector("h4")?.textContent).toContain("#portion-b");
  expect(ui.root.querySelector("form")?.textContent).not.toContain("#portion-b");
  ui.input(/^Added$/, "60");
  await ui.click(/^Save$/);
  expect(ui.writes()[0]?.session_id).toBe("portion-b");
  await ui.click(/^All sessions$/);
  expect(headlines()).toEqual(reversed);
  await ui.click(/#portion-a/);
  await ui.selectSessionAction("delete");
  expect(document.querySelector("brewery-delete-dialog")?.shadowRoot?.textContent).toContain(
    "#portion-a",
  );
  await ui.click(/^Confirm session deletion$/);
  expect(ui.writes().at(-1)?.session_id).toBe("portion-a");
  expect(headlines()).toEqual([originalOrder[1]?.replace(/ · #portion-b$/, "")]);
  expect(ui.rows.get("A")?.map(({ id }) => id)).toEqual(["portion-b"]);
});

it.each([
  ["Pressure reading", "pressure_reading"],
  ["Spunding setpoint", "spunding_setting"],
] as const)(
  "shows the valve recorded for a manual %s at the assignment boundary",
  async (label, kind) => {
    const boundary = "2026-12-26T09:00:00Z";
    const ui = mount([
      {
        ...row,
        spunding_assignments: [
          {
            id: "assignment-a",
            source_id: "retained-a",
            started_at: "2026-12-26T08:00:00Z",
            ended_at: boundary,
          },
          { id: "assignment-b", source_id: "valve", started_at: boundary },
        ],
      },
    ]);
    const form = () => ui.root.querySelector("form");
    async function toggle(name: string, checked: boolean) {
      const box = form()?.querySelector<HTMLElement & { checked: boolean }>(
        `ha-checkbox[aria-label="${name}"]`,
      );
      expect(box).toBeTruthy();
      box!.checked = checked;
      box!.dispatchEvent(new Event("change"));
      await nextTick();
    }
    await ui.click(/^A$/);
    await ui.click(new RegExp(`^${label}$`));
    expect(form()?.textContent).toContain("Spunding valve · Valve");
    await toggle("Record through Home Assistant", false);
    expect(form()?.textContent).toContain("Spunding valve · Valve");
    ui.input(/^Gauge pressure/, "0.7");
    await ui.click(/^Save$/);
    const current = ui.writes()[0]?.session?.facts?.at(-1);
    expect(current).toMatchObject({
      kind,
      pressure_bar: 0.7,
      spunding_assignment_id: "assignment-b",
    });
    await openJournal(ui);
    expect(ui.root.querySelector("li")?.textContent).toContain("Valve");
    await ui.click(/^Back$/);
    await ui.click(new RegExp(`^${label}$`));
    await toggle("Record through Home Assistant", false);
    await toggle("Record now", false);
    ui.input(/^Time of action$/, "");
    await nextTick();
    expect(form()?.textContent).not.toContain("Spunding valve ·");
    expect(ui.writes()).toHaveLength(1);

    const readings = [
      ["2026-12-26T13:59:59", "assignment-a", "retained-a"],
      ["2026-12-26T14:00:00", "assignment-b", "Valve"],
      ["2026-12-26T12:30:00", undefined, undefined],
    ] as const;
    for (const [index, [time, assignment, name]] of readings.entries()) {
      if (index) {
        await ui.click(new RegExp(`^${label}$`));
        await toggle("Record through Home Assistant", false);
        await toggle("Record now", false);
      }
      ui.input(/^Time of action$/, time);
      ui.input(/^Gauge pressure/, "0.8");
      await nextTick();
      if (name) expect(form()?.textContent).toContain(`Spunding valve · ${name}`);
      else expect(form()?.textContent).not.toContain("Spunding valve ·");
      await ui.click(/^Save$/);
      const saved = ui.writes().at(-1)?.session?.facts?.at(-1);
      expect(saved).toMatchObject({ kind, pressure_bar: 0.8 });
      expect(saved?.spunding_assignment_id).toBe(assignment);
      expect(Date.parse(saved!.at)).toBe(Date.parse(`${time}+05:00`));
      await openJournal(ui);
      const entry = [...ui.root.querySelectorAll("li")].find(
        (item) => Date.parse(item.querySelector("time")?.dateTime ?? "") === Date.parse(saved!.at),
      );
      expect(entry?.textContent).toContain(label);
      if (name) expect(entry?.textContent).toContain(name);
      else expect(entry?.textContent).not.toMatch(/retained-a|Valve/);
      expect(entry).toBeTruthy();
      selectFactAction(entry!, "edit");
      await nextTick();
      if (name) expect(form()?.textContent).toContain(`Spunding valve · ${name}`);
      else expect(form()?.textContent).not.toContain("Spunding valve ·");
      ui.input(/^Gauge pressure/, "0.9");
      await ui.click(/^Save$/);
      expect(
        ui
          .writes()
          .at(-1)
          ?.session?.facts?.find(({ id }) => id === saved!.id),
      ).toEqual({
        ...saved,
        pressure_bar: 0.9,
      });
      await ui.click(/^Back$/);
    }
    expect(ui.writes()).toHaveLength(1 + 2 * readings.length);
  },
);

it("waits for a current carbonation list after an empty snapshot is superseded", async () => {
  const ui = mount([]);
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  document.body.append(host);
  shadow.append(ui.root);
  onTestFinished(() => host.remove());
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  ui.client.value = { ...ui.client.value, connection };
  const empty = () => ui.root.querySelector(".empty-state");
  const reads = () =>
    ui.callWS.mock.calls.filter(([{ type }]) => type === "brewery/carbonation/get");
  await vi.waitFor(() => expect(empty()?.textContent).toContain("No carbonation sessions"));
  expect(reads()).toHaveLength(0);
  await ui.click(/^New session$/);
  await vi.waitFor(() => expect(ui.root.querySelector("form")).toBeTruthy());
  expect(empty()).toBeNull();
  await ui.click(/^Cancel$/);
  await vi.waitFor(() => expect(empty()).toBeTruthy());
  expect(reads()).toHaveLength(1);
  expect(ui.writes()).toHaveLength(0);

  const held = Promise.withResolvers<never>();
  ui.callWS.mockImplementationOnce(() => held.promise);
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  ui.batchStale.value = true;
  await nextTick();
  expect(empty()).toBeNull();

  ui.addConcurrent({ ...row, destination: "Remote keg" });
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  ui.publishSessions();
  await nextTick();
  expect(reads()).toHaveLength(1);
  ui.batchStale.value = false;
  await vi.waitFor(() => expect(reads()).toHaveLength(2));
  expect(empty()).toBeNull();
  expect(ui.button(/^Remote keg$/)).toBeUndefined();

  held.reject({ code: "unauthorized" });
  await vi.waitFor(() => expect(ui.root.querySelector('[role="alert"]')).toBeTruthy());
  expect(empty()).toBeNull();
  expect(reads()).toHaveLength(2);

  ui.visible.value = false;
  await nextTick();
  ui.visible.value = true;
  await vi.waitFor(() => expect(ui.button(/^Remote keg$/)).toBeTruthy());
  expect(reads()).toHaveLength(3);
  expect(empty()).toBeNull();
  expect(ui.root.querySelector('[role="alert"]')).toBeNull();
  expect(ui.writes()).toHaveLength(0);

  await ui.click(/^Remote keg$/);
  await ui.selectSessionAction("delete");
  await ui.click(/^Confirm session deletion$/);
  await vi.waitFor(() => {
    expect(empty()?.textContent).toContain("No carbonation sessions");
    expect(shadow.activeElement).toBe(ui.button(/^New session$/));
  });
  expect(ui.button(/^Remote keg$/)).toBeUndefined();
  expect(ui.rows.get("A")).toEqual([]);
  expect(ui.writes()).toEqual([
    {
      type: "brewery/carbonation/save",
      batch_id: "A",
      session_id: row.id,
      expected_revision: 2,
    },
  ]);
  expect(reads()).toHaveLength(3);
});

it("refreshes the authoritative list once after reconnecting on the same connection", async () => {
  const ui = mount();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const reads = () =>
    ui.callWS.mock.calls.filter(([{ type }]) => type === "brewery/carbonation/get");
  await vi.waitFor(() => expect(reads()).toHaveLength(1));
  ui.client.value = { ...ui.client.value, connection };
  await vi.waitFor(() => expect(reads()).toHaveLength(2));
  await ui.callWS.mock.results.at(-1)?.value;
  await nextTick();
  ui.visible.value = false;
  await nextTick();
  ui.visible.value = true;
  await nextTick();
  expect(reads()).toHaveLength(2);

  const old = Promise.withResolvers<void>();
  const implementation = ui.callWS.getMockImplementation()!;
  ui.callWS.mockImplementationOnce(async (request) => {
    const response = await implementation(request);
    await old.promise;
    return response;
  });
  const ended = "2026-12-27T18:00:00Z";
  ui.setConcurrent({ ended_at: ended });
  ui.publishSessions();
  await vi.waitFor(() => expect(reads()).toHaveLength(3));
  ui.visible.value = false;
  await nextTick();
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  ui.rows.get("A")!.push({ ...row, id: "created-remotely", destination: "Remote keg" });
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  ui.publishSessions();
  await nextTick();
  expect(reads()).toHaveLength(3);

  ui.visible.value = true;
  await vi.waitFor(() => expect(ui.button(/Remote keg/)).toBeTruthy());
  expect(reads()).toHaveLength(4);
  expect(ui.root.textContent).toContain("Completed");
  old.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ui.button(/Remote keg/)).toBeTruthy();
  expect(reads()).toHaveLength(4);
  await ui.click(/Remote keg/);
  expect(ui.root.querySelector("h4")?.textContent).toContain("Remote keg");
  expect(reads()).toHaveLength(4);
});

it.each(["return", "new", "historical"])(
  "retries a failed deferred list refresh on %s without using the previous snapshot",
  async (entry) => {
    const ui = mount();
    const reads = () =>
      ui.callWS.mock.calls.filter(([{ type }]) => type === "brewery/carbonation/get");
    await vi.waitFor(() => expect(reads()).toHaveLength(1));
    await ui.callWS.mock.results.at(-1)?.value;
    ui.visible.value = false;
    await nextTick();
    ui.rows.get("A")!.push({ ...row, id: "remote", destination: "Fresh portion" });
    ui.setConcurrent({});
    ui.publishSessions();
    ui.callWS.mockRejectedValueOnce({ code: "connection_lost" });
    ui.visible.value = true;
    await vi.waitFor(() => expect(ui.root.querySelector('[role="alert"]')).toBeTruthy());
    expect(reads()).toHaveLength(2);
    expect(ui.button(/Fresh portion/)).toBeUndefined();

    async function enter() {
      if (entry === "new") await ui.click(/^New session$/);
      else {
        ui.root
          .querySelector("ha-dropdown")!
          .dispatchEvent(
            new CustomEvent("wa-select", { detail: { item: { value: "historical" } } }),
          );
        await nextTick();
      }
    }

    if (entry === "return") {
      ui.visible.value = false;
      await nextTick();
      ui.visible.value = true;
      await vi.waitFor(() => expect(ui.button(/Fresh portion/)).toBeTruthy());
      ui.visible.value = false;
      await nextTick();
      ui.visible.value = true;
      await nextTick();
      expect(reads()).toHaveLength(3);
    } else {
      ui.callWS.mockRejectedValueOnce({ code: "connection_lost" });
      await enter();
      await ui.callWS.mock.results.at(-1)?.value.catch(() => undefined);
      await nextTick();
      expect(reads()).toHaveLength(3);
      expect(ui.root.querySelector("form")).toBeNull();
      await enter();
      await vi.waitFor(() => expect(ui.root.querySelector("form")).toBeTruthy());
      expect(reads()).toHaveLength(4);
      await ui.click(/^Cancel$/);
      expect(ui.button(/Fresh portion/)).toBeTruthy();
    }
    expect(ui.root.querySelector('[role="alert"]')).toBeNull();
    expect(ui.writes()).toHaveLength(0);
  },
);

it("discards the previous party's held priming preview in the new party's form", async () => {
  const ui = mount([]);
  const old = Promise.withResolvers<unknown>();
  ui.preview.mockReturnValueOnce(old.promise);
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  await vi.waitFor(() => expect(ui.preview).toHaveBeenCalledTimes(1));

  ui.viewId.value = "B";
  await nextTick();
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  ui.input(/^Portion or vessel$/, "New party's keg");
  await vi.waitFor(() => expect(ui.preview).toHaveBeenCalledTimes(2));
  old.resolve({ model: "priming-v1", mass_g: 123 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ui.root.textContent).not.toContain("123 g");
  expect(ui.field(/^Portion or vessel$/).value).toBe("New party's keg");
  expect(ui.callWS.mock.calls.map(([{ type, batch_id }]) => [type, batch_id])).toEqual([
    ["brewery/carbonation/get", "A"],
    ["brewery/carbonation/priming_preview", undefined],
    ["brewery/carbonation/get", "B"],
    ["brewery/carbonation/priming_preview", undefined],
  ]);
});

it("ignores a held priming preview across tab and method changes and reconciles a hidden save", async () => {
  const ui = mount([]);
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  ui.client.value = { ...ui.client.value, connection };
  await ui.click(/^New session$/);
  await vi.waitFor(() => expect(ui.root.querySelector("ha-dropdown")).toBeNull());
  const latePreview = Promise.withResolvers<unknown>();
  ui.preview.mockReturnValueOnce(latePreview.promise);
  await selectPriming(ui, "method", "priming");
  ui.input(/^Portion or vessel$/, "Kept across tabs");
  ui.input(/^Volume$/, "15");
  await vi.waitFor(() =>
    expect(ui.preview).toHaveBeenCalledWith(
      expect.objectContaining({ type: "brewery/carbonation/priming_preview", volume_l: 15 }),
    ),
  );
  const reads = () =>
    ui.callWS.mock.calls.filter(([{ type }]) => type === "brewery/carbonation/get");
  const calculationCalls = () =>
    ui.callWS.mock.calls.filter(([{ type }]) => type === "brewery/carbonation/calculate");
  const readCount = reads().length;
  ui.visible.value = false;
  await nextTick();
  expect(ui.field(/^Portion or vessel$/).value).toBe("Kept across tabs");
  expect(calculationCalls()).toHaveLength(0);
  ui.visible.value = true;
  await nextTick();
  await selectPriming(ui, "method", "forced");
  latePreview.resolve({ model: "priming-v1", mass_g: 123 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ui.root.textContent).not.toContain("123 g");
  expect(reads()).toHaveLength(readCount);

  const lost = Promise.withResolvers<never>();
  ui.loseNext(() => lost.promise);
  await ui.click(/^Start$/);
  ui.visible.value = false;
  await nextTick();
  lost.reject({ code: "connection_lost" });
  await vi.waitFor(() => expect(ui.button(/^Read saved session$/)).toBeTruthy());
  expect(ui.root.querySelector("ha-dropdown")).toBeNull();
  expect(reads()).toHaveLength(readCount);
  expect(calculationCalls()).toHaveLength(0);

  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  ui.publishSessions();
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  ui.visible.value = true;
  await nextTick();
  expect(ui.field(/^Portion or vessel$/).value).toBe("Kept across tabs");
  await ui.click(/^Read saved session$/);
  await vi.waitFor(() => expect(ui.root.querySelector("form")).toBeNull());
  expect(ui.writes()).toHaveLength(1);
  expect(reads()).toHaveLength(readCount + 1);
  expect(ui.rows.get("A")?.[0]?.destination).toBe("Kept across tabs");
  await ui.click(/^All sessions$/);
  expect(ui.root.querySelector("ha-dropdown")).toBeTruthy();
});

it("calculates spunding pressure independently and keeps cooling and manual SG in the session", async () => {
  const ui = mount([]);
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "spunding");
  ui.input(/^Target$/, "2.4");
  ui.input(/^Beer temperature$/, "20");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.87 bar"));
  expect(ui.root.querySelector("ha-selector[name=fermentation-anchor]")).toBeNull();
  await ui.click(/^Start$/);
  await ui.click(/^Record manual SG 20\/20$/);
  ui.input(/^Manual SG 20\/20$/, "1.021");
  await ui.click(/^Save$/);
  expect(ui.rows.get("A")![0]?.facts?.at(-1)).toMatchObject({
    kind: "gravity_reading",
    sg_20_20: 1.021,
    at: expect.stringMatching(/^\d{4}-/),
  });
  await ui.click(/^Temperature reading$/);
  ui.input(/^Beer temperature$/, "12");
  await ui.click(/^Save$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.23 bar"));
  expect(ui.rows.get("A")).toHaveLength(1);
  expect(ui.rows.get("A")![0]?.facts?.at(-1)).toMatchObject({ temperature_c: 12 });
  const writesBeforeFinish = ui.writes().length;
  ui.loseNext();
  await ui.click(/^Finish$/);
  await ui.click(/^Finish$/);
  expect(ui.writes()).toHaveLength(writesBeforeFinish + 1);
  await ui.click(/^Read saved session$/);
  await vi.waitFor(() => expect(ui.root.querySelector("form")).toBeNull());
  expect(ui.writes()).toHaveLength(writesBeforeFinish + 1);
  expect(ui.rows.get("A")![0]?.ended_at).toBeTruthy();
  await ui.click(/^All sessions$/);
  await ui.click(/^New session$/);
  await ui.click(/^Start$/);
  expect(ui.rows.get("A")!.map(({ method }) => method)).toEqual(["spunding", "forced"]);
});

it("selects only the designated fermentation and never treats cached SG as a new physical sample", async () => {
  const ui = mount(
    [],
    [
      {
        type: "transfer",
        id: "a",
        name: "Portion A",
        fermentation_batch_id: "batch-a",
        fermentation_entry_id: "entry-a",
      },
      {
        type: "transfer",
        id: "b",
        name: "Portion B",
        fermentation_batch_id: "batch-b",
        fermentation_entry_id: "entry-b",
      },
      { type: "transfer", id: "c", name: "Unlinked portion" },
    ],
  );
  const states = (value: string, timestamp: string, end = "unknown", name?: string) => {
    ui.client.value = {
      ...ui.client.value,
      states: {
        ...(value && {
          "sensor.a_sg": {
            state: value,
            last_updated: timestamp,
            attributes: { friendly_name: name },
          },
        }),
        "sensor.a_beer": {
          state: "12",
          last_updated: "2026-01-01T10:00:00Z",
          attributes: { unit_of_measurement: "°C", friendly_name: "Cellar probe" },
        },
        "sensor.b_sg": { state: "1.011", last_updated: timestamp },
        "sensor.a_end": { state: end },
      },
    } as HomeAssistant;
  };
  states("1.019", "2026-01-01T10:00:00Z");
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "spunding");
  const source = ui.root.querySelector<
    HTMLElement & { selector: { select: { options: { value: string }[] } } }
  >("ha-selector[name=fermentation-anchor]")!;
  expect(source.selector.select.options.map((option) => option.value)).toEqual([
    "manual",
    "a",
    "b",
  ]);
  await selectPriming(ui, "fermentation-anchor", "a");
  ui.input(/^Started/, "2026-12-26T12:00");
  ui.input(/^Target$/, "2.4");
  ui.input(/^Beer temperature$/, "12");
  await ui.click(/^Start$/);
  expect(ui.rows.get("A")![0]?.fermentation_anchor_id).toBe("a");
  await vi.waitFor(() =>
    expect(ui.root.textContent).toContain("Physical sample freshness unknown"),
  );
  selectFactAction(ui.root.querySelector(".more-actions")!, "equipment_history");
  await nextTick();
  expect(ui.root.textContent).toContain("Fermentation of this portion · Portion A");
  await ui.click(/^Back$/);
  expect(ui.root.textContent).not.toContain("1.011");
  expect(ui.root.textContent).toContain("sensor.a_sg");
  const readsBeforeRename = ui.callWS.mock.calls.length;
  states("1.019", "2026-12-28T10:00:00Z", "unknown", "Gravity probe");
  await nextTick();
  expect(ui.root.textContent).toContain("Gravity probe");
  expect(ui.callWS.mock.calls).toHaveLength(readsBeforeRename);
  states("1.019", "2026-12-28T10:00:00Z", "unknown", "Cellar probe");
  await nextTick();
  expect(ui.root.textContent).toContain("Cellar probe (a sg)");
  expect(ui.root.textContent).toContain("Cellar probe (a beer)");
  expect(ui.root.textContent).not.toContain("sensor.a_sg");
  expect(ui.root.textContent).toContain("Physical sample freshness unknown");
  expect(ui.root.textContent).toContain("1.019");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.23 bar"));
  expect(ui.callWS).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "brewery/carbonation/calculate",
      temperature_c: 12,
      target_vols: 2.4,
    }),
  );
  expect(ui.writes()).toHaveLength(1);
  expect(ui.writes()[0]?.session?.facts).toEqual([
    expect.objectContaining({ kind: "temperature_reading", temperature_c: 12 }),
  ]);
  await ui.click(/^Record manual SG 20\/20$/);
  expect(ui.field(/^Manual SG 20\/20$/).value).toBe("");
  const recordNow = ui.root.querySelector<HTMLElement & { checked: boolean }>(
    'ha-checkbox[aria-label="Record now"]',
  )!;
  recordNow.checked = false;
  recordNow.dispatchEvent(new Event("change"));
  await nextTick();
  ui.input(/^Time of action$/, "2026-12-26T12:15:00");
  ui.input(/^Manual SG 20\/20$/, "1.021");
  await ui.click(/^Save$/);
  expect(ui.writes()).toHaveLength(2);
  const manual = ui.writes()[1]?.session?.facts?.at(-1);
  expect(manual).toMatchObject({
    kind: "gravity_reading",
    sg_20_20: 1.021,
  });
  expect(new Date(manual!.at).toISOString()).toBe("2026-12-26T07:15:00.000Z");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.23 bar"));
  const calculations = ui.callWS.mock.calls
    .map(([request]) => request)
    .filter(({ type }) => type === "brewery/carbonation/calculate");
  expect(calculations.at(-1)).toMatchObject({ temperature_c: 12, target_vols: 2.4 });
  states("unavailable", "2026-12-28T10:01:00Z", "unknown", "Cellar probe");
  await nextTick();
  expect(ui.root.textContent).toContain("Current SG unavailable");
  states("", "2026-12-28T10:01:00Z");
  await nextTick();
  expect(ui.root.textContent).not.toContain("Cellar probe (a sg)");
  expect(ui.root.textContent).toContain("Current SG unavailable");
  expect(ui.root.textContent).not.toContain("1.019");
  states("1.019", "2026-12-28T10:02:00Z", "2026-01-01T10:00:00Z");
  await nextTick();
  expect(ui.root.textContent).toContain("Fermentation ended");
  expect(ui.root.textContent).not.toContain("1.019");
  expect(ui.rows.get("A")![0]?.facts?.at(-1)).toEqual(manual);
  expect(ui.root.textContent).toContain("1.021");
  expect(ui.writes()).toHaveLength(2);
  states("1.019", "2026-12-28T10:03:00Z", "unknown", "Cellar probe");
  await nextTick();
  expect(ui.root.textContent).toContain("Cellar probe (a sg)");
  await ui.click(/^Finish$/);
  await ui.click(/^Finish$/);
  expect(ui.rows.get("A")![0]?.ended_at).toBeTruthy();
  expect(ui.root.textContent).not.toMatch(
    /1\.019|Physical sample freshness unknown|Cellar probe \(a sg\)/,
  );
});

it("uses the current assignment interval for temperature and clears obsolete pressure", async () => {
  const ui = mount([
    {
      ...row,
      method: "spunding",
      target_vols: 2.4,
      temperature_assignments: [{ id: "beer", source_id: "sensor.beer", started_at: started }],
      facts: [{ id: "manual", kind: "temperature_reading", at: started, temperature_c: 12 }],
    },
  ]);
  const publish = (temperature: string, last_updated: string, sensor = "sensor.beer") => {
    ui.client.value = {
      ...ui.client.value,
      states: {
        ...ui.client.value.states,
        [sensor]: {
          state: temperature,
          last_updated,
          attributes: { unit_of_measurement: "°C" },
        },
      },
    } as HomeAssistant;
  };
  publish("20", "2026-12-26T06:59:59Z");
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.23 bar"));
  expect(ui.callWS).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "brewery/carbonation/calculate",
      temperature_c: 12,
      target_vols: 2.4,
    }),
  );
  publish("20", started);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.87 bar"));
  expect(ui.root.textContent).toContain("sensor.beer");
  const late = Promise.withResolvers<unknown>();
  ui.callWS.mockImplementationOnce(() => late.promise);
  publish("12", started);
  await nextTick();
  publish("30", started);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("outside the Haffmans model range"));
  expect(ui.root.textContent).not.toContain("1.87 bar");
  late.resolve({ recommended_pressure_bar: 1.234381 });
  await nextTick();
  expect(ui.root.textContent).not.toContain("1.23 bar");
  publish("0", started);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("0.49 bar"));
  await ui.selectSessionAction("edit");
  ui.input(/^Target$/, "1.5");
  await ui.click(/^Save$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("non-negative gauge pressure"));
  expect(ui.root.textContent).not.toContain("1.87 bar");
  expect(ui.root.textContent).not.toContain("0.49 bar");
  expect(ui.callWS).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "brewery/carbonation/calculate",
      temperature_c: 0,
      target_vols: 1.5,
    }),
  );
  await ui.selectSessionAction("edit");
  ui.input(/^Target$/, "2.4");
  await ui.click(/^Save$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("0.49 bar"));
  publish("20", started, "sensor.other_beer");
  selectFactAction(ui.root.querySelector(".more-actions")!, "equipment_history");
  await ui.click(/^Change equipment$/);
  await selectPriming(ui, "beer-temperature-sensor", "sensor.other_beer");
  await ui.click(/^Save$/);
  await ui.click(/^Back$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.23 bar"));
  expect(ui.rows.get("A")![0]?.temperature_assignments?.at(-1)?.source_id).toBe(
    "sensor.other_beer",
  );
  const assignedAt = ui.rows.get("A")![0]!.temperature_assignments!.at(-1)!.started_at;
  expect(Date.parse(assignedAt)).toBeGreaterThan(Date.parse(started));
  expect(ui.root.textContent).toContain("Waiting for the first reading");
  publish("20", assignedAt, "sensor.other_beer");
  await vi.waitFor(() => expect(ui.root.textContent).toContain("1.87 bar"));
  const currentTemperature = metric(ui.root, "Beer temperature");
  expect(currentTemperature?.textContent).toContain("sensor.other_beer");
  expect(currentTemperature?.textContent).toContain(formatDateTime(assignedAt, ui.client.value));
  expect(
    ui.callWS.mock.calls
      .filter(([request]) => request.type === "brewery/carbonation/calculate")
      .at(-1)?.[0],
  ).toMatchObject({
    temperature_c: 20,
    target_vols: 2.4,
  });
});

it.each(["forced", "spunding"] as const)(
  "keeps the session temperature distinct from a pressure reading's older sample and closes %s",
  async (method) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const date = (time: string) => `2026-12-26T${time}:00+05:00`;
    const tick = (time: string) => vi.setSystemTime(new Date(date(time)));
    try {
      tick("14:24");
      const ui = mount([
        {
          ...row,
          method,
          target_vols: 1.9,
          temperature_assignments: [{ id: "A", source_id: "sensor.a", started_at: started }],
        },
      ]);
      const publish = (name: string, value: string, updated: string, reported = updated) => {
        ui.client.value = {
          ...ui.client.value,
          states: {
            ...ui.client.value.states,
            [name]: {
              state: value,
              last_updated: updated,
              last_reported: reported,
              attributes: { unit_of_measurement: "°C", friendly_name: "Keg probe" },
            },
          },
        } as HomeAssistant;
      };
      const count = (command: string) =>
        ui.callWS.mock.calls.filter(
          ([request]) => request.type === `brewery/carbonation/${command}`,
        ).length;
      const temperatureLine = () => metric(ui.root, "Beer temperature")?.textContent;
      publish("sensor.a", "20", date("14:20"));
      await ui.click(/^A$/);
      await ui.click(/^Temperature reading$/);
      ui.input(/^Beer temperature/, "4");
      await ui.click(/^Save$/);
      await vi.waitFor(() => expect(temperatureLine()).toContain("Manual reading"));
      expect(temperatureLine()).toContain(formatDateTime(date("14:24"), ui.client.value));
      tick("14:30");
      await ui.click(/^Pressure reading$/);
      expect(ui.field(/^Beer temperature/).value).toBe("20");
      ui.input(/^Gauge pressure/, "0.8");
      await ui.click(/^Save$/);
      expect(ui.writes().at(-1)?.session?.facts?.at(-1)).toMatchObject({
        at: expect.stringMatching(/^2026-12-26T09:30:00\.\d{3}Z$/),
        temperature_c: 20,
        temperature_assignment_id: "A",
        temperature_at: date("14:20"),
      });
      await openJournal(ui);
      const pressureEntry = ui.root.querySelector("li");
      expect(pressureEntry?.textContent).toMatch(/20 °C · Keg probe +· Updated in HA at 2:20 PM/);
      expect(pressureEntry?.textContent).not.toContain("sensor.a");
      expect(pressureEntry?.querySelector("time")?.dateTime).toMatch(/09:30:00/);
      await ui.click(/^Back$/);
      const assertCurrent = async () => {
        await vi.waitFor(() =>
          expect(metricValue(ui.root, "Equilibrium gauge pressure")).toBe("0.35 bar"),
        );
        await vi.waitFor(() =>
          expect(ui.root.textContent).toContain(
            "Deviation at the measured temperature · -0.47 bar",
          ),
        );
        expect(temperatureLine()).toContain("Manual reading");
      };
      await assertCurrent();
      await ui.click(/^All sessions$/);
      await ui.click(/^A$/);
      await assertCurrent();

      publish("sensor.b", "4", date("14:20"));
      await ui.click(/^Change equipment$/);
      await selectPriming(ui, "beer-temperature-sensor", "sensor.b");
      await ui.click(/^Save$/);
      await vi.waitFor(() => expect(ui.button(/^Change equipment$/)).toBeTruthy());
      tick("14:31");
      const before = count("calculate");
      publish("sensor.b", "4", date("14:20"), date("14:31"));
      publish("sensor.a", "20", date("14:31"));
      publish("sensor.other_portion", "20", date("14:31"));
      await nextTick();
      expect(temperatureLine()).toContain("Manual reading");
      publish("sensor.b", "4", date("14:31"));
      await vi.waitFor(() => expect(temperatureLine()).toContain("Keg probe (b)"));
      expect(temperatureLine()).toContain(formatDateTime(date("14:31"), ui.client.value));
      expect(count("calculate")).toBe(before);

      await ui.click(/^Finish$/);
      ui.input(/^Final gauge pressure/, "0.6");
      ui.input(/^Final beer temperature/, "4");
      await ui.click(/^Finish$/);
      const assertClosed = async () => {
        await vi.waitFor(() =>
          expect(metricValue(ui.root, "Estimate assuming equilibrium")).toBe("2.2 vols"),
        );
        expect(ui.root.textContent).not.toMatch(
          /Equilibrium gauge pressure|Latest gauge pressure reading|Deviation at the measured temperature|Above the declared/,
        );
        await openJournal(ui);
        expect(ui.root.querySelector("li")?.textContent).toContain("Pressure reading");
        await ui.click(/^Back$/);
      };
      await assertClosed();
      await ui.click(/^All sessions$/);
      const summary = ui.root.querySelector('[data-session-id] [slot="supporting-text"]');
      expect(summary?.textContent).toContain(
        `Completed · Ended · ${formatDateTime(ui.rows.get("A")![0].ended_at!, ui.client.value)}`,
      );
      expect(summary?.textContent).not.toContain("Estimate assuming equilibrium");
      await ui.click(/^A$/);
      await assertClosed();
      expect(count("calculate")).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("recomputes the manual temperature after correcting time and deleting a fact", async () => {
  const ui = mount([
    {
      ...row,
      facts: [
        {
          id: "separate",
          kind: "temperature_reading",
          at: "2026-12-26T09:00:00Z",
          temperature_c: 20,
        },
        { id: "gas", kind: "co2_added", at: "2026-12-26T09:02:00Z", temperature_c: 4 },
        { id: "no-temperature", kind: "co2_added", at: "2026-12-26T09:03:00Z" },
      ],
    },
  ]);
  await ui.click(/^A$/);
  const summary = () =>
    metric(ui.root, "Beer temperature")?.textContent?.replace(/\s+/g, " ").trim();
  await vi.waitFor(() => expect(summary()).toMatch(/Beer temperature4 °C Manual reading/));
  const correction = () =>
    [...ui.root.querySelectorAll(".journal-entry")].find((item) =>
      item.textContent?.includes("20 °C"),
    );
  await openJournal(ui);
  selectFactAction(correction()!, "edit");
  await nextTick();
  ui.input(/^Time of action$/, "2026-12-26T14:04");
  await ui.click(/^Save$/);
  await ui.click(/^Back$/);
  await vi.waitFor(() => expect(summary()).toMatch(/Beer temperature20 °C Manual reading/));
  await openJournal(ui);
  selectFactAction(correction()!, "delete");
  await ui.click(/^Confirm entry deletion$/);
  await ui.click(/^Back$/);
  await vi.waitFor(() => expect(summary()).toMatch(/Beer temperature4 °C Manual reading/));
});

it.each([{ temperature_c: 4 }, { temperature_c: 40, pressure_bar: 0.6 }])(
  "distinguishes a partial final pair from a complete pair outside the model: %j",
  async (final_measurements) => {
    const ui = mount([{ ...row, ended_at: "2026-12-26T10:00:00Z", final_measurements }]);
    await ui.click(/^A$/);
    const expected =
      "pressure_bar" in final_measurements
        ? /outside the Haffmans model range/i
        : /requires final pressure and beer temperature/i;
    await vi.waitFor(() => expect(ui.root.textContent).toMatch(expected));
    expect(
      ui.callWS.mock.calls.some(([request]) => request.type === "brewery/carbonation/calculate"),
    ).toBe(false);
  },
);

it.each(["before opening", "during the opening read", "with a changed assignment"] as const)(
  "refreshes an assigned valve measurement %s",
  async (timing) => {
    const initial: NonNullable<Row["facts"]>[number] = {
      id: "p",
      kind: "pressure_reading",
      at: started,
      pressure_bar: 0.8,
      temperature_c: 4,
    };
    const ui = mount(
      [
        {
          ...row,
          target_vols: 1.9,
          spunding_assignments: [{ id: "valve", source_id: "valve", started_at: started }],
          facts: [initial],
        },
      ],
      [],
      undefined,
      undefined,
      30,
      {
        "sensor.valve": { state: "0.8", last_updated: started, attributes: {} },
      },
    );
    const readCount = () =>
      ui.callWS.mock.calls.filter(([request]) => request.type === "brewery/carbonation/get").length;
    const publish = (pressure: number, minute: number) => {
      const at = `2026-12-26T09:${minute}:00Z`;
      const facts = [
        ...ui.rows.get("A")![0]!.facts!,
        {
          ...initial,
          id: `p-${minute}`,
          at,
          pressure_bar: pressure,
        },
      ];
      ui.setConcurrent({ facts });
      ui.client.value = {
        ...ui.client.value,
        states: {
          "sensor.valve": { state: String(pressure), last_updated: at, attributes: {} },
        },
      };
    };
    await vi.waitFor(() => expect(readCount()).toBe(1));
    const getIndex = ui.callWS.mock.calls.findIndex(
      ([request]) => request.type === "brewery/carbonation/get",
    );
    await ui.callWS.mock.results[getIndex]?.value;
    await nextTick();
    const previousStates = ui.client.value.states;
    publish(0.9, 10);
    if (timing === "with a changed assignment") {
      const at = "2026-12-26T09:10:00Z";
      const previous = ui.rows.get("A")![0]!.spunding_assignments![0]!;
      ui.setConcurrent({
        spunding_assignments: [
          { ...previous, ended_at: at },
          { ...previous, id: "replacement", started_at: at },
        ],
      });
      ui.publishSessions();
      ui.client.value = { ...ui.client.value, states: previousStates };
    }
    if (timing === "during the opening read") {
      const gate = Promise.withResolvers<void>();
      const implementation = ui.callWS.getMockImplementation()!;
      ui.callWS.mockImplementationOnce(async (request) => {
        const response = await implementation(request);
        await gate.promise;
        return response;
      });
      await ui.click(/^A$/);
      expect(readCount()).toBe(2);
      publish(1, 11);
      gate.resolve();
    } else {
      await ui.click(/^A$/);
    }
    const newest = timing === "during the opening read" ? "1" : "0.9";
    const deviation = timing === "during the opening read" ? "0.65" : "0.55";
    const expectedReads = timing === "during the opening read" ? 3 : 2;
    await vi.waitFor(() => {
      expect(metricValue(ui.root, "Latest gauge pressure reading")).toBe(`${newest} bar`);
      expect(ui.root.textContent).toContain(
        `Deviation at the measured temperature · ${deviation} bar`,
      );
    });
    await openJournal(ui);
    expect(
      [...ui.root.querySelectorAll("li")].some((item) =>
        item.textContent?.includes(`${newest} bar`),
      ),
    ).toBe(true);
    await ui.click(/^Back$/);
    expect(readCount()).toBe(expectedReads);
    publish(1.1, 12);
    await vi.waitFor(() =>
      expect(metricValue(ui.root, "Latest gauge pressure reading")).toBe("1.1 bar"),
    );
    expect(readCount()).toBe(expectedReads + 1);
    const calculations = () =>
      ui.callWS.mock.calls.filter(([request]) => request.type === "brewery/carbonation/calculate")
        .length;
    const before = calculations();
    await ui.click(/^Finish$/);
    ui.input(/^Final gauge pressure/, "0.6");
    ui.input(/^Final beer temperature/, "4");
    await ui.click(/^Finish$/);
    expect(ui.writes().at(-1)?.expected_revision).toBe(
      expectedReads + (timing === "with a changed assignment" ? 2 : 1),
    );
    await vi.waitFor(() =>
      expect(metricValue(ui.root, "Estimate assuming equilibrium")).toBe("2.2 vols"),
    );
    publish(1.2, 13);
    await nextTick();
    expect(readCount()).toBe(expectedReads + 1);
    expect(calculations()).toBe(before);
  },
);

it("uses one read and one scalar calculation for matching inputs and discards a late result on completion", async () => {
  const ui = mount(
    [
      {
        ...row,
        target_vols: 1.9,
        spunding_assignments: [{ id: "valve", source_id: "valve", started_at: started }],
        facts: [
          { id: "p", kind: "pressure_reading", at: started, pressure_bar: 0.8, temperature_c: 4 },
        ],
      },
    ],
    [],
    undefined,
    undefined,
    30,
    {
      "sensor.valve": { state: "0.8", last_updated: started, attributes: {} },
    },
  );
  const late = Promise.withResolvers<unknown>();
  const implementation = ui.callWS.getMockImplementation()!;
  ui.callWS.mockImplementation((request) =>
    request.type === "brewery/carbonation/calculate" ? late.promise : implementation(request),
  );
  const count = (command: string) =>
    ui.callWS.mock.calls.filter(([request]) => request.type === `brewery/carbonation/${command}`)
      .length;
  await nextTick();
  ui.client.value = { ...ui.client.value, states: structuredClone(ui.client.value.states) };
  await ui.click(/^A$/);
  expect(count("get")).toBe(1);
  expect(count("calculate")).toBe(1);
  ui.client.value = { ...ui.client.value, states: structuredClone(ui.client.value.states) };
  await nextTick();
  expect(count("get")).toBe(1);
  expect(count("calculate")).toBe(1);
  ui.client.value = {
    ...ui.client.value,
    states: {
      "sensor.valve": { state: "0.9", last_updated: "2026-12-26T09:00:00Z", attributes: {} },
    },
  };
  await vi.waitFor(() => expect(count("get")).toBe(2));
  expect(count("calculate")).toBe(1);
  await ui.click(/^Finish$/);
  ui.input(/^Final gauge pressure/, "0.6");
  ui.input(/^Final beer temperature/, "4");
  await ui.click(/^Finish$/);
  late.resolve({ recommended_pressure_bar: 0.35 });
  await nextTick();
  expect(ui.root.textContent).not.toContain("0.35 bar");
  expect(count("calculate")).toBe(1);
});

it.each(["sensor.ambient", ""])(
  "keeps an explicit temperature choice %j when an old proposal resolves",
  async (manual) => {
    const ui = mount(
      [],
      ["a", "b"].map((id) => ({
        type: "transfer",
        id,
        portion_id: id,
        fermentation_batch_id: `batch-${id}`,
        fermentation_entry_id: `entry-${id}`,
      })),
    );
    const sensor = () =>
      ui.root.querySelector<HTMLElement & { value?: string }>(
        "ha-selector[name=beer-temperature-sensor]",
      )?.value;
    ui.client.value = {
      ...ui.client.value,
      states: {
        "sensor.ambient": { state: "18", attributes: { unit_of_measurement: "°C" } },
        "sensor.a_beer": { state: "12", attributes: { unit_of_measurement: "°C" } },
        "sensor.b_beer": { state: "15", attributes: { unit_of_measurement: "°C" } },
      },
    };
    await ui.click(/^New session$/);
    await selectPriming(ui, "method", "spunding");
    expect(sensor()).toBeUndefined();
    await selectPriming(ui, "fermentation-anchor", "a");
    await vi.waitFor(() => expect(sensor()).toBe("sensor.a_beer"));
    await selectPriming(ui, "fermentation-anchor", "b");
    await vi.waitFor(() => expect(sensor()).toBe("sensor.b_beer"));
    await selectPriming(ui, "beer-temperature-sensor", manual);
    const gate = Promise.withResolvers<void>();
    ui.holdFermentation(gate.promise);
    await selectPriming(ui, "fermentation-anchor", "a");
    gate.resolve();
    await nextTick();
    await nextTick();
    expect(sensor() ?? "").toBe(manual);
    ui.input(/^Started/, "2026-12-26T12:00");
    await ui.click(/^Start$/);
    const saved = ui.writes()[0]?.session;
    expect(saved?.fermentation_anchor_id).toBe("a");
    expect(saved?.temperature_assignments?.map((row) => row.source_id) ?? []).toEqual(
      manual ? [manual] : [],
    );
  },
);

it("removes the automatic temperature of ended partial-role fermentation and keeps an explicit choice", async () => {
  const ui = mount(
    [],
    [
      {
        type: "transfer",
        id: "a",
        fermentation_batch_id: "batch-a",
        fermentation_entry_id: "entry-a",
      },
    ],
  );
  const batch = ui.fermentation.batches[0]!;
  delete (batch.roles as Record<string, string>).end;
  const sensor = () =>
    ui.root.querySelector<HTMLElement & { value?: string }>(
      "ha-selector[name=beer-temperature-sensor]",
    )?.value ?? "";
  const publish = (state: string) => {
    ui.client.value = {
      ...ui.client.value,
      states: {
        "sensor.a_sg": { state },
        "sensor.a_beer": { state: state === "unavailable" ? state : "12" },
        "sensor.ambient": { state: "19" },
      },
    };
  };
  publish("1.020");
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "spunding");
  await selectPriming(ui, "fermentation-anchor", "a");
  await vi.waitFor(() => expect(sensor()).toBe("sensor.a_beer"));
  const reads = () =>
    ui.callWS.mock.calls.filter(([request]) => request.type === "fermentation/batches").length;
  async function holdInterval(end: number | null, state: string) {
    const gate = Promise.withResolvers<void>();
    const before = reads();
    ui.holdFermentation(gate.promise);
    batch.end = end;
    publish(state);
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
    await nextTick();
    return async () => {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await nextTick();
    };
  }
  const end = await holdInterval(2, "unavailable");
  expect(sensor()).toBe("sensor.a_beer");
  await end();
  expect(sensor()).toBe("");
  const resume = await holdInterval(null, "1.019");
  expect(sensor()).toBe("");
  await resume();
  expect(sensor()).toBe("sensor.a_beer");
  await selectPriming(ui, "beer-temperature-sensor", "sensor.ambient");
  const explicitEnd = await holdInterval(2, "unavailable");
  await explicitEnd();
  expect(sensor()).toBe("sensor.ambient");
});

it("shows only missing recommendation inputs and distinguishes pending, failure and model range", async () => {
  const ui = mount([]);
  const pending = Promise.withResolvers<never>();
  const calculate = ui.callWS.getMockImplementation()!;
  ui.callWS.mockImplementation((request) =>
    request.type === "brewery/carbonation/calculate" && request.temperature_c === 10
      ? pending.promise
      : calculate(request),
  );
  const summary = () => ui.root.textContent;
  await ui.click(/^New session$/);
  await vi.waitFor(() =>
    expect(summary().split("Enter the target and beer temperature.")).toHaveLength(2),
  );
  ui.input(/^Target$/, "1.9");
  await nextTick();
  expect(summary()).toContain("Enter the beer temperature.");
  ui.input(/^Target$/, "");
  ui.input(/^Beer temperature$/, "10");
  await nextTick();
  expect(summary()).toContain("Enter the target.");
  ui.input(/^Target$/, "1.9");
  await nextTick();
  expect(summary()).not.toContain("Enter the");
  expect(ui.button(/^Start$/)?.disabled).not.toBe(true);
  pending.reject(new Error("Unavailable"));
  await vi.waitFor(() =>
    expect(summary()).toContain("Could not calculate the equilibrium pressure."),
  );
  ui.input(/^Beer temperature$/, "30");
  await vi.waitFor(() => expect(summary()).toContain("outside the Haffmans model range"));
  expect(summary()).not.toContain("Could not calculate");
  await ui.click(/^Start$/);
  expect(ui.writes()).toHaveLength(1);
});

it.each([undefined, "valve-assignment"])(
  "corrects a compact journal reading with assignment %s independently",
  async (assignment) => {
    const entry: Row = {
      ...row,
      started_at: "2026-12-26T09:15:00Z",
      ended_at: "2026-12-26T09:31:00Z",
      target_vols: 1.9,
      final_measurements: { pressure_bar: 0.6, temperature_c: 6 },
      spunding_assignments: [
        {
          id: "valve-assignment",
          source_id: "valve",
          started_at: "2026-12-26T09:15:00Z",
          ended_at: "2026-12-26T09:31:00Z",
        },
      ],
      temperature_assignments: [
        {
          id: "beer",
          source_id: "sensor.beer",
          started_at: "2026-12-26T09:15:00Z",
          ended_at: "2026-12-26T09:31:00Z",
        },
      ],
      facts: [
        {
          id: "reading",
          kind: "pressure_reading",
          at: "2026-12-26T09:24:37Z",
          pressure_bar: 0.8,
          ...(assignment ? { spunding_assignment_id: assignment } : {}),
          temperature_c: 4,
          temperature_assignment_id: "beer",
          temperature_at: "2026-12-26T09:23:51Z",
        },
        { id: "before", kind: "co2_added", at: "2026-12-26T09:25:00Z", pressure_before_bar: 0 },
        { id: "after", kind: "co2_added", at: "2026-12-26T09:26:00Z", pressure_after_bar: 0.6 },
        { id: "empty", kind: "co2_added", at: "2026-12-26T09:27:00Z" },
        {
          id: "both",
          kind: "co2_added",
          at: "2026-12-26T09:30:00Z",
          pressure_before_bar: 0.8,
          pressure_after_bar: 1.2,
        },
      ],
    };
    entry.process_execution = {
      process: {} as NonNullable<Row["process_execution"]>["process"],
      entries: [
        {
          id: "finish",
          stage: "completed",
          at: entry.ended_at!,
          command: "finish",
          skipped: [],
          final_fact: entry.facts![0]!,
        },
      ],
    };
    const ui = mount([entry]);
    ui.client.value = {
      ...ui.client.value,
      locale: { time_format: "24", number_format: "decimal_comma" },
    };
    await ui.click(/^A$/);
    const event = (index: number) =>
      ui.root
        .querySelectorAll('[id^="carbonation-fact-"] .journal-content')
        [index]!.textContent!.replace(/\s+/g, " ")
        .trim();
    await vi.waitFor(() => expect(ui.root.textContent).toContain("16 min"));
    expect(metricValue(ui.root, "Target")).toBe("1,9 vols");
    expect(metricValue(ui.root, "Final gauge pressure")).toBe("0,6 bar");
    const finalTemperature = metric(ui.root, "Final beer temperature");
    expect(metricValue(ui.root, "Final beer temperature")).toBe("6 °C");
    expect(finalTemperature?.querySelector(".hint")?.textContent?.trim()).toBe(
      "Corrected final value",
    );
    await openJournal(ui);
    expect(event(0)).toMatch(/^CO₂ added14:30 · 0,8 → 1,2 bar/);
    expect(event(1)).toMatch(/^CO₂ added14:27$/);
    expect(event(2)).toContain("after 0,6 bar");
    expect(event(3)).toContain("before 0 bar");
    const entryMenu = ui.root.querySelector("#carbonation-fact-reading")!;
    expect(entryMenu.querySelector("ha-icon-button")?.getAttribute("label")).toMatch(
      /Pressure reading.*14:24/,
    );
    selectFactAction(entryMenu, "edit");
    await nextTick();
    expect(ui.field(/^Time of action$/).value).toBe("2026-12-26T14:24:37");
    ui.input(/^Gauge pressure$/, "0.9");
    ui.loseNext();
    await ui.click(/^Save$/);
    expect(ui.writes()[0]?.expected_revision).toBe(1);
    expect(ui.writes()[0]?.session).toEqual({
      ...entry,
      facts: [{ ...entry.facts![0], pressure_bar: 0.9 }, ...entry.facts!.slice(1)],
    });
    await ui.click(/^Read saved session$/);
    await vi.waitFor(() => expect(ui.root.querySelector("form")).toBeNull());
    expect(ui.rows.get("A")![0]).toEqual(ui.writes()[0]?.session);
    expect(ui.writes()).toHaveLength(1);
  },
);

it.each([
  ["2026-12-31T19:00:20Z", "Jan 1, 2027, 00:00", "< 1 min"],
  ["2027-01-01T22:01:50Z", "Jan 2, 2027, 03:01", "1 d 3 h 2 min"],
])(
  "shows the full journal date across the HA year boundary through %s",
  async (end, label, duration) => {
    const ui = mount([
      {
        ...row,
        started_at: "2026-12-31T18:59:50Z",
        ended_at: end,
        facts: [
          { id: "previous-year", kind: "co2_added", at: "2026-12-31T18:59:50Z" },
          { id: "next-year", kind: "co2_added", at: end },
        ],
      },
    ]);
    ui.client.value = {
      ...ui.client.value,
      locale: { time_format: "24", number_format: "language" },
    };
    await ui.click(/^A$/);
    await openJournal(ui);
    const times = [...ui.root.querySelectorAll("li time")].map((node) => node.textContent);
    expect(times.map((time) => time?.replace(/, (?=\d{2}:)/, " "))).toEqual([
      label.replace(/, (?=\d{2}:)/, " "),
      "Dec 31, 2026 23:59",
    ]);
    await ui.click(/^Back$/);
    await vi.waitFor(() => expect(ui.root.textContent).toContain(duration));
  },
);

it.each([
  ["editor", "before GET acceptance"],
  ["verify", "before GET acceptance"],
  ["editor", "after GET acceptance"],
  ["verify", "after GET acceptance"],
] as const)(
  "rejects a held %s GET superseded by a newer parent revision on the same connection %s",
  async (kind, timing) => {
    const ui = mount();
    const reads = () =>
      ui.callWS.mock.calls.filter(([request]) => request.type === "brewery/carbonation/get");
    const held = Promise.withResolvers<unknown>();
    const captured = Promise.withResolvers<{ batch: { carbonations: Row[] } }>();
    const implementation = ui.callWS.getMockImplementation()!;
    const markWrite = vi.fn();
    const list = vi.fn();
    const confirmed = vi.fn();
    const interrupted = kind === "verify";
    await vi.waitFor(() => expect(ui.button(/^A$/)).toBeTruthy());
    if (interrupted) {
      ui.navigation.value = {
        interrupted,
        position: { sessionId: row.id },
        markWrite,
        list,
        confirmed,
        open: vi.fn(),
        back: vi.fn(),
      };
      await vi.waitFor(() => expect(ui.root.querySelector("h4")).toBeTruthy());
    }
    const before = reads().length;
    const historyLength = history.length;
    ui.callWS.mockImplementationOnce((request) => {
      expect(request.type).toBe("brewery/carbonation/get");
      void implementation(request).then((response) =>
        captured.resolve(response as { batch: { carbonations: Row[] } }),
      );
      return held.promise;
    });
    if (interrupted) await ui.click(/^Read saved session$/);
    else
      ui.navigation.value = {
        interrupted,
        position: { sessionId: row.id, editor: { kind: "edit" } },
        markWrite,
        list,
        confirmed,
        open: vi.fn(),
        back: vi.fn(),
      };
    await vi.waitFor(() => expect(reads()).toHaveLength(before + 1));
    expect(ui.carbonation.value?.navigationBlocked).toBe(interrupted);
    const old = await captured.promise;
    if (!interrupted) old.batch.carbonations = [];
    const publish = () => {
      ui.setConcurrent({ destination: "Fresh revision" });
      ui.publishSessions();
    };
    if (timing === "before GET acceptance") {
      publish();
      await nextTick();
    } else {
      // Publishing queues the Vue render behind the already scheduled GET
      // continuation, but ahead of the awaiting restorePosition continuation.
      queueMicrotask(publish);
    }
    held.resolve(old);
    await vi.waitFor(() => {
      const retry = ui.button(/^Read saved session$/);
      expect(retry).toBeTruthy();
      expect(retry?.disabled).not.toBe(true);
    });
    expect(ui.root.querySelector("form, h4")).toBeNull();
    expect(ui.button(/^I checked the result$/)).toBeUndefined();
    expect(markWrite).not.toHaveBeenCalled();
    const latest = ui.listedSessions.value!;
    ui.listedSessions.value = { ...latest };
    await nextTick();
    ui.listedSessions.value = { revision: latest.revision - 1, sessions: [] };
    await nextTick();
    expect(reads()).toHaveLength(before + 1);
    await ui.click(/^Read saved session$/);
    await vi.waitFor(() => {
      if (interrupted) {
        expect(ui.root.querySelector("h4")?.textContent).toContain("Fresh revision");
        expect(ui.button(/^I checked the result$/)).toBeTruthy();
      } else {
        expect(ui.field(/^Portion or vessel$/).value).toBe("Fresh revision");
      }
    });
    expect(reads()).toHaveLength(before + 2);
    expect(markWrite).not.toHaveBeenCalled();
    if (interrupted) {
      await ui.click(/^I checked the result$/);
      expect(markWrite).toHaveBeenCalledExactlyOnceWith(false);
    }
    expect(list).not.toHaveBeenCalled();
    expect(confirmed).not.toHaveBeenCalled();
    expect(ui.writes()).toHaveLength(0);
    expect(history.length).toBe(historyLength);
  },
);

it("projects equal-time regulator facts and updates the setting after correcting or deleting one", async () => {
  const at = "2026-12-26T07:01:00Z";
  const setting = { id: "setting", kind: "regulator_setting", at, pressure_bar: 0 } as const;
  const disconnect = { id: "disconnect", kind: "regulator_disconnected", at } as const;
  const ui = mount([{ ...row, facts: [setting, disconnect] }]);
  const value = () => metricValue(ui.root, "CO₂ supply");
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(value()).toBe("Regulator disconnected"));
  const settingEntry = () =>
    [...ui.root.querySelectorAll(".journal-entry")].find((item) =>
      item.textContent?.includes("Regulator setting"),
    )!;
  await openJournal(ui);
  selectFactAction(settingEntry(), "edit");
  await nextTick();
  ui.input(/^Time of action$/, "2026-12-26T12:02");
  await ui.click(/^Save$/);
  await ui.click(/^Back$/);
  await vi.waitFor(() => expect(value()).toBe("0 bar"));
  await openJournal(ui);
  selectFactAction(settingEntry(), "delete");
  await ui.click(/^Confirm entry deletion$/);
  await ui.click(/^Back$/);
  await vi.waitFor(() => expect(value()).toBe("Regulator disconnected"));
});

it("uses the assignment ID for setpoints even when a valve is assigned again", async () => {
  const at = "2026-12-26T07:01:00Z";
  const entry: Row = {
    ...row,
    spunding_assignments: [
      { id: "previous", source_id: "valve", started_at: started, ended_at: at },
      { id: "current", source_id: "valve", started_at: at },
    ],
    facts: [
      {
        id: "old",
        kind: "spunding_setting",
        at,
        pressure_bar: 1.5,
        spunding_assignment_id: "previous",
      },
    ],
  };
  const ui = mount([
    entry,
    {
      ...entry,
      id: "with-setting",
      destination: "With setpoint",
      facts: [
        {
          id: "new",
          kind: "spunding_setting",
          at,
          pressure_bar: 0,
          spunding_assignment_id: "current",
        },
        ...entry.facts!,
      ],
    },
    {
      ...row,
      id: "manual",
      destination: "Manual",
      facts: [{ id: "manual-setting", kind: "spunding_setting", at, pressure_bar: 0 }],
    },
  ]);
  const setpoint = () =>
    [...ui.root.querySelectorAll(".metric-card")].find(
      (card) => card.querySelector("dt")?.textContent === "Recorded spunding setpoint",
    );
  const value = () => setpoint()?.querySelector("dd")?.textContent?.trim();
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(value()).toBe("Unknown"));
  await ui.click(/^All sessions$/);
  await ui.click(/^With setpoint$/);
  await vi.waitFor(() => expect(value()).toMatch(/^0(?:[.,]00)? bar$/));
  await ui.click(/^All sessions$/);
  await ui.click(/^Manual$/);
  await vi.waitFor(() => expect(value()).toMatch(/^0(?:[.,]00)? bar$/));
  expect(setpoint()?.textContent).toContain("Recorded without a device");
});

it("scopes the water target gas to the saved session across Back and a late calculation", async () => {
  const temperature = {
    id: "water-t",
    kind: "temperature_reading",
    at: started,
    temperature_c: 4,
  } as const;
  const ui = mount(
    [
      { ...row, method: "forced", target_vols: 3, target_co2_fraction: 1, facts: [temperature] },
      {
        ...row,
        id: "other",
        destination: "B",
        method: "forced",
        target_vols: 3,
        facts: [temperature],
      },
    ],
    [],
    undefined,
    undefined,
    30,
    undefined,
    true,
  );
  const old = Promise.withResolvers<unknown>();
  const implementation = ui.callWS.getMockImplementation()!;
  const calls: unknown[] = [];
  ui.callWS.mockImplementation((request) => {
    if (request.type !== "brewery/carbonation/calculate") return implementation(request);
    calls.push(request);
    return "co2_fraction" in request
      ? old.promise
      : Promise.resolve({ recommendation_reason: "unknown_gas" });
  });
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toMatchObject({ batch_id: "A", co2_fraction: 1 });
  await ui.click(/^All sessions$/);
  await ui.click(/^B$/);
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).not.toHaveProperty("co2_fraction");
  old.resolve({ recommended_pressure_bar: 2.73 });
  await nextTick();
  expect(ui.root.textContent).not.toContain("2.73");
  await ui.click(/^All sessions$/);
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]).toMatchObject({ co2_fraction: 1 });
  expect(ui.writes()).toHaveLength(0);
});

it("recovers a saved zero water target fraction after a lost acknowledgement", async () => {
  const ui = mount(
    [{ ...row, method: "forced", target_co2_fraction: 1 }],
    [],
    undefined,
    undefined,
    30,
    undefined,
    true,
  );
  await ui.click(/^A$/);
  await ui.selectSessionAction("edit");
  const pending = Promise.withResolvers<never>();
  ui.loseNext(() => pending.promise);
  ui.input(/^Assumed target CO₂ fraction/, "0");
  await ui.click(/^Save$/);
  expect(ui.writes()).toHaveLength(1);
  expect(ui.writes()[0]?.session).toMatchObject({ target_co2_fraction: 0 });
  ui.viewId.value = "B";
  await nextTick();
  pending.reject({ code: "connection_lost" });
  await nextTick();
  expect(ui.root.querySelector('[role="alert"]')).toBeNull();
  ui.viewId.value = "A";
  await nextTick();
  await ui.click(/^A$/);
  await ui.selectSessionAction("edit");
  expect(ui.field(/^Assumed target CO₂ fraction/).value).toBe("0");
  expect(ui.writes()).toHaveLength(1);
});

it.each(["0", ""])(
  "marks a saved water estimate historical after editing target gas to %j",
  async (fraction) => {
    const historical: ForcedSnapshot = {
      inputs: { ...atmosphericInputs, initial_co2_fraction: undefined, target_co2_fraction: 1 },
      calculation: { ...atmosphericResult, model: "forced-co2-water-weiss-v1" },
    };
    const ui = mount(
      [
        {
          ...row,
          method: "forced",
          target_vols: historical.inputs.target_vols,
          initial_co2_fraction: 0.4,
          target_co2_fraction: 1,
          forced_co2: historical,
        },
      ],
      [],
      undefined,
      1,
      30,
      undefined,
      true,
    );
    const mismatch = "This estimate uses a different initial water volume";
    await ui.click(/^A$/);
    expect(ui.root.textContent).not.toContain(mismatch);
    await ui.selectSessionAction("edit");
    ui.input(/^Assumed target CO₂ fraction/, fraction);
    await ui.click(/^Save$/);
    await vi.waitFor(() => expect(ui.root.textContent).toContain(mismatch));
    ui.viewId.value = "B";
    await nextTick();
    ui.viewId.value = "A";
    await nextTick();
    await ui.click(/^A$/);
    await vi.waitFor(() => expect(ui.root.textContent).toContain(mismatch));
    const readback = (await ui.callWS({ type: "brewery/carbonation/get", batch_id: "A" })) as {
      batch: { carbonations: Row[] };
    };
    expect(readback.batch.carbonations[0]?.forced_co2).toEqual(historical);
    await ui.click(/^CO₂ mass balance$/);
    expect(ui.field(/^Initial CO₂ mole fraction/).value).toBe("");
    expect(ui.field(/^Assumed target CO₂ fraction/).value).toBe("1");
    ui.root
      .querySelector("ha-select[data-field=cylinder]")!
      .dispatchEvent(new CustomEvent("selected", { detail: { value: "sensor.cylinder" } }));
    await nextTick();
    expect(ui.root.textContent).toContain("1 g");
    expect(ui.root.textContent).not.toContain(
      "Last known mass is below the complete theoretical estimate.",
    );
  },
);

it("distinguishes unknown water target gas in the balance from unknown final gas", async () => {
  const unknown: ForcedSnapshot = {
    inputs: { ...atmosphericInputs, target_co2_fraction: undefined },
    calculation: {
      model: "forced-co2-water-weiss-v1",
      limited_estimate: false,
      reason: "unknown_gas",
    },
  };
  const ui = mount(
    [
      {
        ...row,
        method: "forced",
        target_co2_fraction: 1,
        target_vols: unknown.inputs.target_vols,
        ended_at: "2026-12-01T10:30:00Z",
        final_measurements: { pressure_bar: 1, temperature_c: 4 },
        forced_co2: unknown,
      },
    ],
    [],
    undefined,
    undefined,
    30,
    undefined,
    true,
    { [row.id]: "unknown_gas" },
  );
  const mass = "Enter the assumed target CO₂ fraction to calculate the CO₂ mass.";
  await ui.click(/^A$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain(mass));
  expect(ui.root.textContent).toContain(
    "Final estimate unavailable because the final CO₂ fraction is unknown.",
  );
  await ui.click(/^CO₂ mass balance$/);
  expect(ui.field(/^Assumed target CO₂ fraction/).value).toBe("");
  ui.preview.mockResolvedValue(unknown.calculation);
  await ui.click(/^Calculate estimate$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain(mass));
  expect(ui.preview.mock.calls.at(-1)?.[0].inputs).not.toHaveProperty("target_co2_fraction");
  expect(ui.writes()).toHaveLength(0);
  await ui.click(/^Cancel$/);
  await ui.click(/^Record actual mass$/);
  ui.input(/^Actual total supplied CO₂$/, "0");
  await ui.click(/^Save actual mass$/);
  expect(ui.writes()[0]?.session).toMatchObject({ forced_actual_mass_g: 0 });
});

it.each([
  {
    method: "forced",
    command: "continue_rest",
    stage: "resting",
    button: /^Continue resting$/,
    title: "Resting",
  },
  {
    method: "spunding",
    command: "continue_spunding",
    stage: "spunding",
    button: /^Continue spunding$/,
    title: "Spunding",
  },
] as const)(
  "recovers a $method transition by entry ID without resending",
  async ({ method, command, stage, button, title }) => {
    const ui = mount();
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    ui.client.value = { ...ui.client.value, connection };
    const implementation = ui.callWS.getMockImplementation()!;
    let entry = {
      id: "checking-entry",
      stage: "checking",
      at: started,
      ...(method === "forced" ? { mode: "periodic" as const } : {}),
      command: "check",
      skipped: [],
    };
    let existing: Row & { process_execution: NonNullable<Row["process_execution"]> } = {
      ...row,
      method,
      process_execution: {
        process: { initial_stage: "checking", stages: [{ name: "checking" }] },
        entries: [entry],
      },
    };
    let accepted: Row | undefined;
    let readbackUnavailable = false;
    let revision = 2;
    ui.callWS.mockImplementation(async (request) => {
      if (request.type === "brewery/carbonation/execute") {
        expect(request).toMatchObject({
          batch_id: "A",
          session_id: row.id,
          expected_revision: revision,
          command,
          confirm_skips: true,
          payload: {
            entry_id: expect.any(String),
            from_entry_id: entry.id,
          },
        });
        accepted = {
          ...existing,
          process_execution: {
            ...existing.process_execution,
            entries: [
              entry,
              {
                ...entry,
                id: request.payload!.entry_id!,
                stage,
                command,
                skipped: ["check_pressure"],
              },
            ],
          },
        };
        throw new Error("ACK lost");
      }
      const result = await implementation(request);
      if (request.type !== "brewery/carbonation/get") return result;
      if (readbackUnavailable) throw new Error("Readback unavailable");
      return {
        ...(result as object),
        revision: accepted ? revision + 1 : revision,
        batch: { id: "A", carbonations: [accepted ?? existing] },
        [`${method}_processes`]: {
          [row.id]: accepted
            ? { stage, entered_at: started, commands: [{ name: "check" }] }
            : {
                stage: "checking",
                entered_at: started,
                commands: [{ name: command, skipped_actions: ["check_pressure"] }],
              },
        },
      };
    });
    const commands = () =>
      ui.callWS.mock.calls.filter(([request]) => request.type === "brewery/carbonation/execute");
    ui.setConcurrent({ method, process_execution: existing.process_execution });
    ui.publishSessions();
    await ui.click(/^A$/);
    await ui.click(button);
    expect(ui.root.querySelector("brewery-transition-dialog")?.shadowRoot?.textContent).toContain(
      "There is no pressure reading for this check.",
    );
    expect(commands()).toHaveLength(0);
    await ui.click(/^Cancel$/);
    expect(ui.root.querySelector("brewery-transition-dialog")).toBeNull();
    expect(commands()).toHaveLength(0);
    await ui.click(button);

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    const first = entry;
    entry = { ...entry, id: "another-checking-entry", at: "2026-12-26T12:05:00Z" };
    existing = {
      ...existing,
      process_execution: {
        ...existing.process_execution,
        entries: [first, entry],
      },
    };
    revision++;
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    ui.setConcurrent({ method, process_execution: existing.process_execution });
    ui.publishSessions();
    await vi.waitFor(() => {
      expect(ui.root.querySelector("brewery-transition-dialog")).toBeNull();
      expect(ui.button(button)).toBeTruthy();
    });
    expect(commands()).toHaveLength(0);
    await ui.click(button);
    expect(ui.root.querySelector("brewery-transition-dialog")?.shadowRoot?.textContent).toContain(
      "There is no pressure reading for this check.",
    );
    await ui.click(/^Finish stage$/);
    await vi.waitFor(() => expect(ui.button(/^Read saved session$/)).toBeTruthy());
    readbackUnavailable = true;
    await ui.click(/^Read saved session$/);
    await vi.waitFor(() => expect(ui.button(/^Read saved session$/)?.disabled).toBe(false));
    expect(commands()).toHaveLength(1);
    readbackUnavailable = false;
    await ui.click(/^Read saved session$/);
    await vi.waitFor(() => expect(ui.button(/^Check carbonation$/)).toBeTruthy());
    expect(ui.root.textContent).toContain(title);
    expect(commands()).toHaveLength(1);
  },
);

it.each(["portion", "revision"] as const)(
  "holds an exact forced transition and rejects an obsolete ACK after changing %s",
  async (change) => {
    const ui = mount();
    const implementation = ui.callWS.getMockImplementation()!;
    const held = Promise.withResolvers<unknown>();
    const other = { ...row, id: "other", destination: "Other portion" };
    const entries = [
      {
        id: "offered-check",
        stage: "checking",
        at: started,
        mode: "periodic" as const,
        command: "check",
        skipped: [],
      },
    ] as [NonNullable<Row["process_execution"]>["entries"][number]];
    const process_execution: NonNullable<Row["process_execution"]> = {
      process: { initial_stage: "checking", stages: [{ name: "checking" }] },
      entries,
    };
    ui.callWS.mockImplementation(async (request) => {
      if (request.type === "brewery/carbonation/execute") return held.promise;
      const result = await implementation(request);
      if (request.type !== "brewery/carbonation/get" || request.batch_id !== "A") return result;
      return {
        ...(result as object),
        revision: 2,
        batch: { id: "A", carbonations: [{ ...row, process_execution }, other] },
        forced_processes: {
          [row.id]: {
            stage: "checking",
            entered_at: started,
            commands: [{ name: "continue_rest", skipped_actions: ["check_pressure"] }],
          },
        },
      };
    });
    ui.setConcurrent({ process_execution });
    ui.publishSessions();
    await ui.click(/^A$/);
    await ui.click(/^Continue resting$/);
    await ui.click(/^Finish stage$/);
    expect(ui.button(/^Continue resting$/)?.disabled).toBe(true);
    expect(ui.button(/^All sessions$/)?.closest("fieldset")?.disabled).toBe(true);
    const writes = ui.callWS.mock.calls.filter(
      ([request]) => request.type === "brewery/carbonation/execute",
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).toMatchObject({
      batch_id: "A",
      session_id: row.id,
      expected_revision: 2,
      command: "continue_rest",
      confirm_skips: true,
      payload: { entry_id: expect.any(String) },
    });
    if (change === "portion") {
      ui.navigation.value = {
        position: { sessionId: other.id },
        interrupted: false,
        open: vi.fn(),
        back: vi.fn(),
        list: vi.fn(),
        markWrite: vi.fn(),
        confirmed: vi.fn(),
      };
      await vi.waitFor(() =>
        expect(ui.root.querySelector("h4")?.textContent).toContain("Other portion"),
      );
    } else {
      ui.setConcurrent({ destination: "Concurrent revision" });
      ui.setConcurrent({ destination: "Newer revision" });
      ui.publishSessions();
    }
    await nextTick();
    held.resolve({
      revision: 3,
      batch: { id: "A", carbonations: [{ ...row, destination: "Late ACK" }] },
    });
    if (change === "revision") {
      await vi.waitFor(() => expect(ui.button(/^Read saved session$/)).toBeTruthy());
    } else {
      await nextTick();
      expect(ui.root.querySelector("h4")?.textContent).toContain("Other portion");
      expect(ui.root.querySelector('[role="alert"]')).toBeNull();
    }
    expect(ui.root.textContent).not.toContain("Late ACK");
    expect(
      ui.callWS.mock.calls.filter(([request]) => request.type === "brewery/carbonation/execute"),
    ).toHaveLength(1);
  },
);

it.each([
  { pinned: false, interrupted: false },
  { pinned: false, interrupted: true },
  { pinned: true, interrupted: false },
  { pinned: true, interrupted: true },
])(
  "normalizes a restored spunding finish route ($pinned, $interrupted) without saving",
  async ({ pinned, interrupted }) => {
    const ui = mount();
    const implementation = ui.callWS.getMockImplementation()!;
    const checking = {
      id: "recovered-check",
      stage: "checking",
      at: started,
      command: "adopt_spunding",
      skipped: [],
    };
    const execution: Row["process_execution"] = {
      process: { initial_stage: "checking", stages: [{ name: "checking" }] },
      entries: [checking],
    };
    let saved: Row = {
      ...row,
      method: "spunding",
      ...(pinned ? { process_execution: execution } : {}),
    };
    let revision = 2;
    ui.setConcurrent({ method: "spunding", process_execution: saved.process_execution });
    ui.publishSessions();
    ui.callWS.mockImplementation(async (request) => {
      if (!["brewery/carbonation/get", "brewery/carbonation/execute"].includes(request.type))
        return implementation(request);
      const response = (await implementation({
        ...request,
        type: "brewery/carbonation/get",
      })) as object;
      if (request.type === "brewery/carbonation/execute") {
        const expected = saved.process_execution ? "finish" : "adopt_spunding";
        expect(request).toMatchObject({
          session_id: row.id,
          expected_revision: revision,
          command: expected,
          confirm_skips: expected === "finish",
          payload: { entry_id: expect.any(String) },
        });
        if (expected === "finish") {
          expect(request.payload?.from_entry_id).toBe(saved.process_execution?.entries[0].id);
          saved = {
            ...saved,
            ended_at: started,
            final_measurements: {},
            process_execution: {
              ...execution,
              entries: [
                saved.process_execution!.entries[0],
                {
                  ...checking,
                  id: request.payload!.entry_id!,
                  stage: "completed",
                  command: "finish",
                },
              ],
            },
          };
        } else {
          expect(request.payload?.stage).toBe("checking");
          saved = {
            ...saved,
            process_execution: {
              ...execution,
              entries: [{ ...checking, id: request.payload!.entry_id! }],
            },
          };
        }
        revision++;
      }
      const projected = saved.process_execution
        ? {
            stage: saved.ended_at ? "completed" : "checking",
            commands: saved.ended_at
              ? []
              : [{ name: "finish", skipped_actions: ["check_pressure"] }],
          }
        : { commands: [{ name: "adopt_spunding", stages: ["checking"] }] };
      return {
        ...response,
        revision,
        batch: { id: "A", carbonations: [saved] },
        spunding_processes: { [row.id]: projected },
      };
    });

    const showSession = (id = row.id) => {
      ui.navigation.value = { ...ui.navigation.value!, position: { sessionId: id } };
    };
    const confirmed = vi.fn(showSession);
    const markWrite = vi.fn((pending: boolean) => {
      ui.navigation.value = { ...ui.navigation.value!, interrupted: pending && interrupted };
    });
    const commands = () =>
      ui.callWS.mock.calls.filter(([request]) => request.type === "brewery/carbonation/execute");
    ui.navigation.value = {
      position: { sessionId: row.id, editor: { kind: "finish" } },
      interrupted,
      markWrite,
      open: vi.fn(),
      back: vi.fn(),
      list: vi.fn(),
      confirmed,
    };
    if (interrupted) {
      await ui.click(/^Read saved session$/);
      await ui.click(/^I checked the result$/);
    }
    await vi.waitFor(() => {
      expect(confirmed).toHaveBeenCalledExactlyOnceWith(row.id);
      expect(ui.root.querySelector("h4")?.textContent).toContain("A");
      expect(ui.root.querySelector("form")).toBeNull();
    });
    // Browser Back can restore the same obsolete child again.
    ui.navigation.value = {
      ...ui.navigation.value!,
      position: { sessionId: row.id, editor: { kind: "finish" } },
    };
    await vi.waitFor(() => expect(confirmed).toHaveBeenCalledTimes(2));
    expect(ui.writes()).toHaveLength(0);
    expect(commands()).toHaveLength(0);
    if (!pinned) {
      await ui.click(/^Resume existing session$/);
      await ui.click(/^Checking$/);
    }
    await ui.click(/^Finish$/);
    expect(commands()).toHaveLength(pinned ? 0 : 1);
    await ui.click(/^Finish stage$/);
    await vi.waitFor(() => expect(ui.root.textContent).toContain("Completed"));
    expect(commands()).toHaveLength(pinned ? 1 : 2);
    expect(ui.writes()).toHaveLength(0);
  },
);

it("starts and confirms a pinned priming portion through the offered stages", async () => {
  const ui = mount([]);
  const original = ui.callWS.getMockImplementation()!;
  const at = () => new Date(Date.UTC(2026, 11, 27, 14, step)).toISOString();
  const calculation = {
    model: "priming-v1",
    mass_g: 103.5880437,
    residual_vols: 0,
    limited_estimate: true,
  } as const;
  const outcomes = [
    ["start_priming", "adding_primer", "confirm_primer"],
    ["confirm_primer", "conditioning", "check"],
    ["check", "checking", "continue_conditioning", "finish"],
    ["continue_conditioning", "conditioning", "check"],
    ["check", "checking", "continue_conditioning", "finish"],
    ["finish", "completed"],
  ];
  let step = 0;
  let row: Row | undefined;
  let revisionOffset = 0;
  const other: Row = {
    id: "other",
    destination: "Other portion",
    method: "priming",
    started_at: started,
    volume_l: 10,
    priming: {
      primer: "sucrose",
      source: "unknown",
      fermentation: "unknown",
      calculation: { model: "priming-v1", mass_g: 20 },
    },
    process_execution: {
      process: { initial_stage: "preparing", stages: [{ name: "preparing" }] },
      entries: [
        {
          id: "other-entry",
          command: "start_priming",
          stage: "adding_primer",
          at: started,
          skipped: [],
        },
      ],
    },
  };
  const response = () => ({
    revision: step + 1 + revisionOffset,
    devices: [],
    batch: { id: "A", carbonations: row ? [row, other] : [other] },
    priming_processes: row
      ? {
          [row.id]: {
            stage: outcomes[step - 1]![1],
            entered_at: at(),
            commands: outcomes[step - 1]!.slice(2).map((name) => ({ name })),
          },
        }
      : {
          other: {
            stage: "adding_primer",
            entered_at: started,
            commands: [{ name: "confirm_primer" }],
          },
        },
  });
  const read = () => {
    const data = response();
    return {
      ...data,
      priming_processes: {
        ...data.priming_processes,
        other: {
          stage: "adding_primer",
          entered_at: started,
          commands: [{ name: "confirm_primer" }],
        },
      },
    };
  };
  ui.callWS.mockImplementation(async (request) => {
    if (request.type === "brewery/carbonation/get") return structuredClone(read());
    if (request.type !== "brewery/carbonation/execute") return original(request);
    const payload = JSON.parse(JSON.stringify(request.payload));
    const [command, stage] = outcomes[step]!;
    expect(request.command).toBe(command);
    expect(request.expected_revision).toBe(++step + revisionOffset);
    expect(request.confirm_skips).toBe(false);
    if (!row) {
      expect(payload.session).toMatchObject({ method: "priming", volume_l: 15, target_vols: 2.4 });
      expect(payload.session.priming.actual_mass_g).toBeUndefined();
      row = {
        ...payload.session,
        priming: { ...payload.session.priming, calculation },
        process_execution: {
          process: { initial_stage: "preparing", stages: [{ name: "preparing" }] },
          entries: [],
        },
      };
    } else {
      expect(request.session_id).toBe(row.id);
      expect(payload.from_entry_id).toBe(row.process_execution?.entries.at(-1)?.id);
    }
    const current = row!;
    current.process_execution!.entries.push({
      id: payload.entry_id,
      stage: stage!,
      at: at(),
      command: command!,
      skipped: [],
    });
    if (command === "confirm_primer") {
      expect(payload.actual_mass_g).toBe(0);
      current.priming!.actual_mass_g = 0;
    }
    if (command === "finish") {
      expect(payload.note).toBeUndefined();
      current.final_measurements = {};
      current.ended_at = at();
    }
    if (command === "confirm_primer") throw new Error("ACK lost after primer addition");
    return structuredClone(read());
  });
  function primingScreen(stage: string, value: string, menu: string[], transitions: string[]) {
    expect(ui.root.querySelector(".working-stage h5")?.textContent?.trim()).toBe(stage);
    expect(
      [...ui.root.querySelectorAll(".working-metrics dt")].map((node) => node.textContent?.trim()),
    ).toEqual([
      "Target",
      "Primer",
      "Calculated dose",
      ...(stage === "Primer addition" ? [] : ["Time since addition"]),
      "Added",
    ]);
    expect(metricValue(ui.root, "Added")).toBe(value);
    expect(ui.root.querySelectorAll(".working-stage ~ section ha-list-item-button")).toHaveLength(
      0,
    );
    expect(
      [...ui.root.querySelectorAll(".more-actions ha-dropdown-item")].map((node) =>
        node.getAttribute("value"),
      ),
    ).toEqual(menu);
    expect(
      [...ui.root.querySelectorAll(".transitions ha-button")].map((node) =>
        node.textContent?.trim(),
      ),
    ).toEqual(transitions);
  }
  await ui.click(/^New session$/);
  await selectPriming(ui, "method", "priming");
  ui.input(/^Volume/, "15");
  ui.input(/^Target/, "2.4");
  await ui.click(/^Start$/);
  await vi.waitFor(() => expect(ui.root.textContent).toContain("Primer addition"));
  primingScreen("Primer addition", "Unknown", ["journal", "details"], ["Confirm primer addition"]);
  expect(ui.root.textContent).toContain("limited validation");
  selectFactAction(ui.root.querySelector(".more-actions")!, "details");
  await nextTick();
  expect(metricValue(ui.root, "Residual CO₂")).toBe("0 vols");
  await ui.click(/^Back to stage$/);
  await ui.click(/^0.45 L$/);
  expect(ui.root.textContent).toContain("Per bottle · 3.1 g");
  await ui.click(/^Confirm primer addition$/);
  expect(ui.field(/^Added$/).value).toBe("");
  ui.input(/^Added$/, "47");
  const portionId = row!.id;
  await ui.click(/^All sessions$/);
  await ui.click(/Other portion/);
  const localCalls = ui.callWS.mock.calls.length;
  await ui.click(/^0\.45 L$/);
  expect(ui.root.textContent).toContain("Per bottle · 0.9 g");
  expect(ui.callWS.mock.calls).toHaveLength(localCalls);
  await ui.click(/^Confirm primer addition$/);
  expect(ui.field(/^Added$/).value).toBe("");
  await ui.click(/^Cancel$/);
  await ui.click(/^All sessions$/);
  const originalPortion = ui.root.querySelector<HTMLElement>(`[data-session-id="${portionId}"]`)!;
  originalPortion.click();
  await ui.click(/^Confirm primer addition$/);
  ui.input(/^Added$/, "19");
  revisionOffset++;
  ui.listedSessions.value = { revision: step + 1 + revisionOffset, sessions: [row!, other] };
  await nextTick();
  expect(ui.button(/^Cancel$/)).toBeUndefined();
  expect(step).toBe(1);
  await ui.click(/^Confirm primer addition$/);
  expect(ui.field(/^Added$/).value).toBe("");
  ui.input(/^Added$/, "0");
  await ui.click(/^Confirm primer addition$/);
  await ui.click(/^Read saved session$/);
  await vi.waitFor(() => expect(metricValue(ui.root, "Added")).toBe("0 g"));
  primingScreen(
    "Conditioning",
    "0 g",
    ["journal", "details", "priming_mass"],
    ["Check carbonation"],
  );
  const addition = row!.process_execution!.entries[1]!;
  expect(addition.at).toBe("2026-12-27T14:02:00.000Z");
  const confirms = ui.callWS.mock.calls
    .map(([request]) => request)
    .filter((request) => request.command === "confirm_primer");
  expect(confirms).toHaveLength(1);
  expect(confirms[0]?.payload?.entry_id).toBe(addition.id);
  expect(ui.root.textContent).not.toContain("Per bottle");
  await ui.click(/^Check carbonation$/);
  primingScreen(
    "Checking",
    "0 g",
    ["journal", "details", "priming_mass"],
    ["Finish", "Continue conditioning"],
  );
  const lastResult = ui.callWS.mock.results.at(-1)?.value;
  await expect(lastResult).resolves.toMatchObject({ revision: 5 });
  await ui.click(/^Continue conditioning$/);
  await ui.click(/^Check carbonation$/);
  await ui.click(/^Finish$/);
  await vi.waitFor(() => expect(ui.button(/^Finish$/)).toBeUndefined());
  expect(ui.root.querySelector("brewery-transition-dialog")).toBeNull();
  expect(ui.button(/^Finish$/)).toBeUndefined();
  await openJournal(ui);
  expect(
    [...ui.root.querySelectorAll(".journal-entry strong")].map((node) => node.textContent?.trim()),
  ).toEqual([
    "Completed",
    "Checking",
    "Conditioning",
    "Checking",
    "Conditioning",
    "Primer addition",
  ]);
  expect(ui.root.querySelector(".journal-entry ha-dropdown")).toBeNull();
  expect(step).toBe(6);
  expect(ui.writes()).toHaveLength(0);
});

it("rejects an invalid soda fraction before asking to skip the pressure check", async () => {
  const saved: Row = {
    ...row,
    process_execution: {
      process: { initial_stage: "checking", stages: [{ name: "checking" }] },
      entries: [{ id: "check", stage: "checking", at: started, command: "check", skipped: [] }],
    },
  };
  const ui = mount([], [], undefined, undefined, 30, undefined, true);
  ui.rows.set("B", [saved]);
  const read = ui.callWS.getMockImplementation()!;
  ui.callWS.mockImplementation(async (request) => {
    const result = await read(request);
    if (request.type !== "brewery/carbonation/get") return result;
    return {
      ...(result as object),
      forced_processes: {
        [saved.id]: {
          stage: "checking",
          commands: [{ name: "finish", skipped_actions: ["check_pressure"] }],
        },
      },
    };
  });

  ui.viewId.value = "B";
  await ui.click(/^A$/);
  const fraction = /^Final measured CO₂ fraction/;
  await vi.waitFor(() => expect(ui.field(fraction)).toBeTruthy());
  ui.input(fraction, "1.1");
  await ui.click(/^Finish$/);
  expect(ui.field(fraction)).toMatchObject({
    invalid: true,
    validationMessage: "From 0 to 1",
  });
  expect(ui.root.querySelector("brewery-transition-dialog")).toBeNull();
  expect(ui.callWS.mock.calls.filter(([{ type }]) => type.endsWith("/execute"))).toHaveLength(0);
  ui.input(fraction, "0");
  await ui.click(/^Finish$/);
  expect(ui.root.querySelector("brewery-transition-dialog")).toBeTruthy();
});

it.each([
  [
    "connecting",
    "continuous",
    ["connect", "switch_periodic", "finish_early"],
    ["Confirm connection"],
    [],
  ],
  [
    "saturating",
    "continuous",
    ["check", "finish_early"],
    ["Check carbonation"],
    ["Regulator setting", "Temperature reading"],
  ],
  [
    "charging",
    "periodic",
    ["charge", "switch_continuous", "finish_early"],
    ["Start resting"],
    ["Regulator setting"],
  ],
  [
    "resting",
    "periodic",
    ["check", "finish_early"],
    ["Check carbonation"],
    ["Temperature reading"],
  ],
  [
    "checking",
    "continuous",
    ["continue_saturation", "finish"],
    ["Finish", "Continue carbonating"],
    ["Pressure reading"],
  ],
  [
    "checking",
    "periodic",
    ["continue_rest", "repeat_charge", "finish"],
    ["Finish", "Continue resting", "Charge again"],
    ["Pressure reading"],
  ],
  ["checking", "periodic", [], [], ["Pressure reading"]],
] as const)(
  "lays out the offered forced commands at %s in %s mode",
  async (stage, mode, commands, transitions, operations) => {
    let entered = new Date(Date.now() - 13.5 * 60_000).toISOString();
    const previousCharge = new Date(Date.now() - 126 * 60_000).toISOString();
    const process_execution: NonNullable<Row["process_execution"]> = {
      process: { initial_stage: stage, stages: [{ name: stage }] },
      entries: [{ id: "current", stage, at: entered, mode, command: "check", skipped: [] }],
    };
    const saved: Row = {
      ...row,
      started_at: new Date(Date.now() - 210.5 * 60_000).toISOString(),
      process_execution,
      facts: [
        { id: "charge", kind: "co2_added", at: previousCharge },
        {
          id: "pressure",
          at: entered,
          kind: "pressure_reading",
          pressure_bar: 0,
          temperature_c: 4,
        },
        {
          id: "temperature",
          kind: "temperature_reading",
          at: new Date(Date.parse(entered) + 60_000).toISOString(),
          temperature_c: 12,
        },
      ],
    };
    const ui = mount([]);
    ui.rows.set("B", [saved]);
    ui.viewId.value = "B";
    const read = ui.callWS.getMockImplementation()!;
    ui.callWS.mockImplementation(async (request) => {
      if (request.type === "brewery/carbonation/execute") throw { code: "unauthorized" };
      const result = await read(request);
      if (request.type !== "brewery/carbonation/get") return result;
      return {
        ...(result as object),
        batch: { id: "B", carbonations: [structuredClone(saved)] },
        forced_processes: {
          [row.id]: {
            stage,
            mode,
            entered_at: entered,
            commands: commands.map((name) => ({
              name,
              skipped_actions: name === "continue_rest" ? ["check_pressure"] : [],
            })),
          },
        },
      };
    });
    const textOf = (selector: string) =>
      Array.from(ui.root.querySelectorAll(selector), (node) => node.textContent?.trim());
    await ui.click(/^A$/);
    await vi.waitFor(() => expect(textOf(".working-stage span")).toEqual(["13 min"]));
    expect(textOf(".working-metrics dt")).toEqual([
      "Target",
      "Equilibrium gauge pressure",
      ...(stage === "connecting" ? [] : ["Latest gauge pressure reading"]),
      "Beer temperature",
      ...(stage === "resting" ? [] : ["CO₂ supply"]),
      ...(mode === "periodic" && (stage === "resting" || stage === "checking")
        ? ["Time since last CO₂ addition", "CO₂ charges"]
        : []),
    ]);
    expect(metricValue(ui.root, "Beer temperature")).toBe("12 °C");
    expect(metricValue(ui.root, "Equilibrium gauge pressure")).toBe("1.23 bar");
    expect(textOf(".transitions ha-button")).toEqual(transitions);
    expect(textOf(".carbonation ha-list-item-button [slot=headline]")).toEqual(operations);
    expect(
      ui.root.querySelector(".more-actions ha-dropdown-item[value=finish_early]") !== null,
    ).toBe(commands.some((name) => name === "finish_early"));
    expect(
      ui.root.querySelector(".more-actions ha-dropdown-item[value=spunding_setting]"),
    ).toBeTruthy();
    expect(metricValue(ui.root, "Latest gauge pressure reading")).toBe(
      stage === "connecting" ? undefined : "0 bar",
    );
    expect(metricValue(ui.root, "CO₂ charges")).toBe(
      mode === "periodic" && (stage === "resting" || stage === "checking") ? "1" : undefined,
    );
    expect(ui.root.querySelectorAll("ha-expansion-panel")).toHaveLength(0);
    if (stage === "checking") {
      expect(
        metric(ui.root, "Latest gauge pressure reading")?.textContent?.replace(/\s+/g, " "),
      ).toContain("Deviation at the measured temperature · -0.35 bar · 4 °C");
      expect(
        metric(ui.root, "Equilibrium gauge pressure")?.textContent?.replace(/\s+/g, " "),
      ).toContain("Beer temperature · 12 °C");
    }
    expect(
      ui.callWS.mock.calls.some(
        ([{ type }]) => type.endsWith("/execute") || type.endsWith("/save"),
      ),
    ).toBe(false);
    if (stage === "charging") {
      await ui.click(/^Start resting$/);
      expect(ui.field(/^Pressure before charge/).value).toBe("");
      ui.input(/^Pressure before charge/, "0");
      await ui.click(/^Cancel$/);
      expect(ui.callWS.mock.calls.filter(([{ type }]) => type.endsWith("/execute"))).toHaveLength(
        0,
      );
      await ui.click(/^Start resting$/);
      expect(ui.field(/^Pressure before charge/).value).toBe("");
      ui.input(/^Pressure before charge/, "0");
      ui.input(/^Pressure before charge/, "-1");
      await ui.click(/^Start resting$/);
      expect(ui.field(/^Pressure before charge/)).toMatchObject({
        invalid: true,
        validationMessage: "At least 0",
      });
      expect(ui.callWS.mock.calls.filter(([{ type }]) => type.endsWith("/execute"))).toHaveLength(
        0,
      );
      ui.input(/^Pressure before charge/, "0");
      ui.input(/^Temperature/, "-1");
      ui.root
        .querySelector('ha-selector[name="forced-supply"]')!
        .dispatchEvent(new CustomEvent("value-changed", { detail: { value: "disconnected" } }));
      await ui.click(/^Start resting$/);
      expect(
        ui.callWS.mock.calls
          .filter(([{ type }]) => type.endsWith("/execute"))
          .map(([request]) => request),
      ).toEqual([
        expect.objectContaining({
          session_id: row.id,
          command: "charge",
          confirm_skips: false,
          payload: {
            entry_id: expect.any(String),
            from_entry_id: "current",
            pressure_before_bar: 0,
            pressure_after_bar: undefined,
            temperature_c: -1,
            supply: "disconnected",
          },
        }),
      ]);
    }
    if (stage === "checking" && mode === "periodic" && transitions.length) {
      const connection = Object.assign(new EventTarget(), {
        connected: true,
        subscribeMessage: async () => async () => {},
      });
      ui.client.value = { ...ui.client.value, connection };
      await vi.waitFor(() =>
        expect(
          ui.callWS.mock.calls.filter(([{ type }]) => type.endsWith("/get")).length,
        ).toBeGreaterThan(1),
      );
      await nextTick();
      const sessionHeading = ui.root.querySelector("h4")?.textContent;
      const total = ui.root.querySelector(".session-status")?.textContent;
      const chargeAge = metricValue(ui.root, "Time since last CO₂ addition");
      connection.connected = false;
      connection.dispatchEvent(new Event("disconnected"));
      entered = new Date(Date.now() - 3.5 * 60_000).toISOString();
      process_execution.entries.push({
        id: "return-check",
        stage,
        at: entered,
        mode,
        command: "check",
        skipped: [],
      });
      connection.connected = true;
      connection.dispatchEvent(new Event("ready"));
      await vi.waitFor(() => expect(textOf(".working-stage span")).toEqual(["3 min"]));
      expect(ui.root.querySelector("h4")?.textContent).toBe(sessionHeading);
      expect(ui.root.querySelector(".session-status")?.textContent).toBe(total);
      expect(metricValue(ui.root, "Time since last CO₂ addition")).toBe(chargeAge);
      await ui.click(/^Continue resting$/);
      expect(ui.root.querySelector("brewery-transition-dialog")?.shadowRoot?.textContent).toContain(
        "no pressure reading",
      );
      expect(ui.callWS.mock.calls.filter(([{ type }]) => type.endsWith("/execute"))).toHaveLength(
        0,
      );
      await ui.click(/^Finish stage$/);
      await vi.waitFor(() =>
        expect(ui.root.querySelector('[role="alert"]')?.textContent).toContain("Could not confirm"),
      );
      expect(
        ui.callWS.mock.calls
          .filter(([{ type }]) => type.endsWith("/execute"))
          .map(([request]) => request),
      ).toEqual([
        expect.objectContaining({
          batch_id: "B",
          session_id: row.id,
          command: "continue_rest",
          confirm_skips: true,
        }),
      ]);
      expect(textOf(".working-stage span")).toEqual(["3 min"]);
      expect(ui.writes()).toHaveLength(0);
    }
  },
);

it.each([
  [
    false,
    { required_g: 0, limited_estimate: true },
    0,
    "Theoretical external CO₂",
    "0 g",
    "limited applicability",
  ],
  [
    true,
    { liquid_delta_g: 0, reason: "unknown_headspace" },
    undefined,
    "Change in dissolved CO₂",
    "0 g",
    "Incomplete gas-phase data",
  ],
  [
    true,
    { reason: "unqualified_juice" },
    0,
    "Theoretical external CO₂",
    "Unknown",
    "CO₂ estimates are unavailable for mixtures with juice",
  ],
] as const)(
  "preserves read-only active CO₂ balance (soda=%s, result %j)",
  async (soda, calculation, actual, label, value, reason) => {
    const saved: Row = {
      ...row,
      forced_actual_mass_g: actual,
      forced_co2: {
        inputs: atmosphericInputs,
        calculation: { model: "forced-co2-v1", limited_estimate: false, ...calculation },
      },
      process_execution: {
        process: { initial_stage: "connecting", stages: [{ name: "connecting" }] },
        entries: [
          {
            id: "pinned",
            stage: "connecting",
            at: started,
            command: "start_continuous",
            skipped: [],
          },
        ],
      },
    };
    const ui = mount([], [], undefined, undefined, 30, undefined, soda);
    ui.rows.set("B", [saved]);
    ui.viewId.value = "B";
    const read = ui.callWS.getMockImplementation()!;
    ui.callWS.mockImplementation(async (request) => {
      const result = await read(request);
      if (request.type !== "brewery/carbonation/get") return result;
      return {
        ...(result as object),
        forced_processes: {
          [row.id]: { stage: "connecting", mode: "continuous", entered_at: started, commands: [] },
        },
      };
    });
    await ui.click(/^A$/);
    await vi.waitFor(() => expect(ui.root.textContent).toContain(reason));
    expect(metricValue(ui.root, label)).toBeUndefined();
    selectFactAction(ui.root.querySelector(".more-actions")!, "details");
    await nextTick();
    expect(metricValue(ui.root, label)).toBe(value);
    expect(metricValue(ui.root, "Actual total supplied CO₂")).toBe(
      actual === undefined ? "Unknown" : "0 g",
    );
    expect(metric(ui.root, label)?.textContent).toContain(reason);
    expect(metric(ui.root, label)?.textContent).toMatch(/different initial (beer|water) volume/);
    expect(ui.button(/^CO₂ mass balance$/)).toBeUndefined();
    expect(ui.button(/^Record actual mass$/)).toBeUndefined();
    await ui.click(/^Back to stage$/);
    expect(metricValue(ui.root, label)).toBeUndefined();
    expect(ui.writes()).toHaveLength(0);
  },
);
