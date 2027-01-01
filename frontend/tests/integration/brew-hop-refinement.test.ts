// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { BrewState, Commands } from "../../websocket/models.jsonschema";
import { brewFixture } from "../fixtures/active-brew";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { brewSnapshot } from "../fixtures/brew-snapshots";

installBreweryCardFixture();

const basis = {
  post_boil_l: 28,
  volume_source: "plan",
  post_boil_sg: 1.047,
  density_source: "plan",
  post_boil_ph: 5.2,
  ph_source: "sample",
};
const context = {
  basis,
  target_ibu_42: 26.1,
  rows: [
    {
      index: 0,
      name: "East Kent Golding",
      grams: 31.5,
      timing: { use: "add_to_boil", time: { value: 60, unit: "min" } },
    },
    {
      index: 1,
      name: "Saaz",
      grams: 12.34,
      timing: { use: "add_to_boil", time: { value: 10, unit: "min" } },
    },
    { index: 2, name: "Zero", grams: 0, timing: { use: "add_to_boil" } },
    { index: 3, name: "Unknown", grams: null, timing: { use: "add_to_boil" } },
  ],
} satisfies NonNullable<BrewState["hop_refinement"]>;
const refinementAction = {
  kind: "action",
  name: "refine_hop_weights",
  action_type: "hop_refinement",
  parameters: {},
  form: { schema: [], data: {} },
  hints: [],
  timing: [],
} satisfies BrewState["commands"][number];
const heating = brewSnapshot({
  stage: "pre_boil",
  hop_refinement: context,
  commands: [
    refinementAction,
    {
      kind: "transition",
      name: "start_boil",
      to: "boil",
      skipped_actions: [],
      blocking_actions: [],
    },
  ],
});
const proposal: Commands["brewery/brews/calculate_hop_refinement"]["result"] = {
  batch_id: heating.batch_id,
  revision: heating.revision,
  basis,
  current: { status: "available", ibu_42: 25.3 },
  current_grams: [31.5, 12.34, 0, null],
  target_ibu_42: 26.1,
  proposal_id: "proposal-one",
  proposed_grams: [35, 12.34, 0, null],
  proposed_ibu_42: 26.1,
};
const corrected = brewSnapshot({
  ...heating,
  revision: 2,
  hop_refinement: {
    ...context,
    rows: [{ ...context.rows[0], grams: 35 }, ...context.rows.slice(1)],
  },
  hop_correction: {
    proposal_id: "proposal-one",
    grams: { "0": 35 },
    forecast: { baseline_ibu: 26.1, model_version: "smph-1", input_basis: "pinned" },
    basis,
    calculated_at: heating.observed_at,
  },
});
const startDose = {
  kind: "hop",
  index: 0,
  number: 1,
  name: "East Kent Golding",
  amount: { value: 31.5, unit: "g" },
  command: "add_hop",
  phase: "boil",
  from_start_seconds: 0,
  to_end_seconds: 3600,
  temperature: null,
  step: null,
  step_offset_seconds: null,
} satisfies NonNullable<BrewState["additions"]>[number];
const refinedDose = { ...startDose, amount: { ...startDose.amount, value: 35 } };
const calculate = "brewery/brews/calculate_hop_refinement";
const apply = "brewery/brews/apply_hop_refinement";
const reset = "brewery/brews/reset_hop_refinement";

it("shows a start-plan forecast blocker in the standard action without calculating", async () => {
  const fixture = brewFixture(
    { ...heating, hop_refinement: { reason: "no_accepted_forecast" } },
    () => {
      throw new Error("Unexpected request");
    },
  );
  await fixture.open();
  const control = fixture.button("Refine hop doses")!;
  expect(control).toHaveProperty("disabled", true);
  expect(control.querySelector(".command-blocking-reason")?.textContent).toBe(
    "The start plan has no IBU forecast.",
  );
  expect(control.querySelector("ha-icon")?.getAttribute("icon")).toBe("mdi:scale");
  expect(fixture.callWS.mock.calls.some(([request]) => request.type === calculate)).toBe(false);
});

it("updates the current forecast from the accepted state without searching", async () => {
  const fixture = brewFixture(heating, () => {
    throw new Error("Unexpected request");
  });
  const detail = () =>
    fixture.root.querySelector("#brew-hop-refinement-search .command-details")?.textContent ?? "";
  await fixture.open();
  expect(detail()).not.toContain("Current IBU at 42 days");

  fixture.push({
    ...heating,
    revision: 2,
    hop_refinement: { ...context, current: { status: "available", ibu_42: 0 } },
  });
  await waitForUi(() => expect(detail()).toContain("Current IBU at 42 days · 0"));
  fixture.push({
    ...corrected,
    revision: 3,
    hop_refinement: { ...context, current: { status: "available", ibu_42: 24.9 } },
  });
  await waitForUi(() => expect(detail()).toContain("Current IBU at 42 days · 24.9"));
  expect(fixture.root.querySelector(".refinement-focus > p")?.textContent).toContain("26.1");

  fixture.push({
    ...heating,
    revision: 2,
    hop_refinement: { ...context, current: { status: "available", ibu_42: 0 } },
  });
  await nextTick();
  expect(detail()).toContain("Current IBU at 42 days · 24.9");

  fixture.push({
    ...corrected,
    revision: 4,
    hop_refinement: { ...context, current: { status: "budget" } },
  });
  await waitForUi(() => expect(detail()).not.toContain("Current IBU at 42 days"));
  expect(detail()).toContain("26.1");
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", false);
  expect(fixture.callWS.mock.calls.some(([request]) => request.type === calculate)).toBe(false);
});

it("explains a calculation timeout and retries only on request", async () => {
  let attempts = 0;
  const fixture = brewFixture(heating, (request) => {
    if (request.type !== calculate) throw new Error(String(request.type));
    if (++attempts === 1) throw { code: "hop_calculation_timeout" };
    return proposal;
  });
  const status = () => fixture.root.querySelector('.refinement [role="status"]');
  await fixture.open();
  await fixture.click("Refine hop doses");
  expect(status()?.textContent?.trim()).toBe("Calculation timed out. Run it again.");
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", false);
  expect(fixture.button("Apply")).toBeUndefined();

  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(1);
  } finally {
    vi.useRealTimers();
  }

  await fixture.click("Refine hop doses");
  expect(attempts).toBe(2);
  expect(status()).toBeNull();
  expect(fixture.button("Apply")).toHaveProperty("disabled", false);
  expect(fixture.root.querySelector(".refinement .dose-list")?.textContent).toContain("35");
});

it("replaces the search with the dose and forecast comparisons, and Keep makes no write", async () => {
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate) return proposal;
    throw new Error(String(request.type));
  });
  const commands = () => fixture.callWS.mock.calls.map(([r]) => r.type);
  await fixture.open();
  const section = fixture.root.querySelector(".refinement")!;
  expect(section.querySelector("ha-expansion-panel, .dose-list, .forecasts")).toBeNull();
  expect(commands()).not.toContain(calculate);
  await fixture.click("Refine hop doses");
  expect(section.textContent).toContain("25.3");
  expect(fixture.button("Refine hop doses")).toBeUndefined();
  expect(section.querySelector("ha-expansion-panel")).toBeNull();
  expect(section.textContent).not.toContain("Post-boil");
  expect(section.textContent).toMatch(/60\s+min before the end of the boil/);
  expect(
    [...section.querySelectorAll(".dose-values")].map((row) => row.getAttribute("aria-label")),
  ).toEqual([
    "Current dose 31.5 g, proposed dose 35 g",
    "Current dose 12.3 g, proposed dose 12.3 g",
    "Current dose 0 g, proposed dose 0 g",
    "Current dose — g, proposed dose — g",
  ]);
  expect(
    [...section.querySelectorAll(".dose-after.accent")].map((dose) => dose.textContent?.trim()),
  ).toEqual(["35\u00a0g"]);
  expect(
    [...section.querySelectorAll(".forecasts dt")].map((term) => term.textContent?.trim()),
  ).toEqual(["Before", "After", "Target"]);
  expect(section.textContent).toContain("35");
  expect(fixture.root.querySelector(".transition ha-button")).not.toHaveProperty("disabled", true);
  await fixture.click("Keep");
  expect(fixture.button("Apply")).toBeUndefined();
  expect(section.querySelector(".proposal-card")).toBeNull();
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", false);
  expect(commands()).not.toContain(apply);
  expect(commands()).not.toContain(reset);
});

it("keeps result diagnostics and unknown forecasts when a search has no applicable proposal", async () => {
  const basisFromResult = {
    volume_source: "balance",
    density_source: "balance",
    density_issue: "plan_pre_boil_volume",
    post_boil_ph: 5.25,
    ph_source: "default",
    ph_issue: "no_control",
  };
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate)
      return {
        ...proposal,
        basis: basisFromResult,
        current: { status: "budget" },
        target_ibu_42: 0,
        proposed_ibu_42: undefined,
        proposal_id: undefined,
        reason: "unreachable",
      };
    throw new Error(String(request.type));
  });
  await fixture.open();
  const panel = fixture.root.querySelector(".refinement")!;
  expect(panel.querySelector(".diagnostics")?.textContent).toContain("planned gravity");
  await fixture.click("Refine hop doses");
  expect([...panel.querySelectorAll(".diagnostics li")].map((item) => item.textContent)).toEqual([
    "Using the model default pH (5.25).",
    "The forecast uses a planned volume.",
  ]);
  expect([...panel.querySelectorAll(".forecasts dd")].map((cell) => cell.textContent)).toEqual([
    "—",
    "0",
  ]);
  expect(panel.textContent).toContain("The target is outside the attainable range.");
  expect(panel.querySelector("ha-expansion-panel, .proposal-card, .dose-list")).toBeNull();
  expect(fixture.button("Apply")).toBeUndefined();
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", false);
});

it.each(["en", "ru"])("keeps the proposed mass exact when applied in %s", async (language) => {
  const grams = 32.07;
  const rows = heating.hop_refinement!.rows!.map((row, i) => (i === 1 ? { ...row, grams } : row));
  const state = { ...heating, hop_refinement: { ...heating.hop_refinement, rows } };
  const proposalWithRaw = {
    ...proposal,
    current_grams: [31.5, grams, 0, null],
    proposed_grams: [35, grams, 0, null],
  };
  const saved = {
    ...corrected,
    hop_correction: { ...corrected.hop_correction!, grams: { "0": 35, "1": grams } },
  };
  const fixture = brewFixture(
    state,
    (request) => {
      if (request.type === calculate) return proposalWithRaw;
      if (request.type === apply) {
        expect(request).toMatchObject({
          proposal_id: proposalWithRaw.proposal_id,
          expected_revision: heating.revision,
        });
        expect(request).not.toHaveProperty("grams");
        return { outcome: "applied", state: saved };
      }
      throw new Error(String(request.type));
    },
    language,
  );
  await fixture.open();
  const dose = () =>
    fixture.root.querySelectorAll(".refinement .dose-values")[1]?.getAttribute("aria-label");
  expect(dose()).toBeUndefined();
  await fixture.click(language === "ru" ? "Уточнить навески хмеля" : "Refine hop doses");
  expect(dose()).toBe(
    language === "ru"
      ? "Действующая навеска 32,1 г, предложенная 32,1 г"
      : "Current dose 32.1 g, proposed dose 32.1 g",
  );
  await fixture.click(language === "ru" ? "Применить" : "Apply");
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === apply)).toHaveLength(1);
});

it("discards a late proposal after a newer fact and resets accepted doses after losing the last reading", async () => {
  const delayed = Promise.withResolvers<typeof proposal>();
  const noControl: BrewState = {
    ...corrected,
    additions: [refinedDose],
    hop_refinement: { ...corrected.hop_refinement, reason: "no_control" },
  };
  const fixture = brewFixture({ ...heating, additions: [startDose] }, (request) => {
    if (request.type === calculate) return delayed.promise;
    if (request.type === reset)
      return {
        outcome: "applied",
        state: {
          ...noControl,
          revision: 3,
          additions: [startDose],
          hop_correction: undefined,
          hop_refinement: { ...context, reason: "no_control" },
        },
      };
    throw new Error(String(request.type));
  });
  await fixture.open();
  await fixture.click("Refine hop doses");
  fixture.push(noControl);
  delayed.resolve(proposal);
  await waitForUi(() =>
    expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", true),
  );
  expect(fixture.button("Apply")).toBeUndefined();
  expect(fixture.root.querySelector(".additions .addition-amount")?.textContent).toBe("35 g");
  await fixture.click("Restore start-plan doses");
  await waitForUi(() => {
    expect(fixture.root.querySelector(".additions .addition-amount")?.textContent).toBe("31.5 g");
    expect(fixture.button("Restore start-plan doses")).toBeUndefined();
  });
  expect(fixture.button("Apply")).toBeUndefined();
  expect(fixture.root.querySelector(".refinement .proposal-card")).toBeNull();
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === reset)).toEqual([
    [{ type: reset, batch_id: heating.batch_id, expected_revision: 2 }],
  ]);
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === calculate)).toHaveLength(1);
});

it("reconciles an apply with lost acknowledgement from live revision and proposal identity", async () => {
  const fixture = brewFixture({ ...heating, additions: [startDose] }, (request) => {
    if (request.type === calculate) return proposal;
    if (request.type === apply) throw new Error("Connection lost");
    throw new Error(String(request.type));
  });
  await fixture.open();
  vi.useFakeTimers();
  try {
    fixture.button("Refine hop doses")!.click();
    await vi.advanceTimersByTimeAsync(0);
    const applyButton = fixture.button("Apply")!;
    applyButton.tabIndex = 0;
    applyButton.focus();
    expect(fixture.root.activeElement).toBe(applyButton);
    const beforePause = fixture.callWS.mock.calls.length;
    const text = fixture.root.querySelector(".refinement")?.textContent;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.button("Apply")).toBe(applyButton);
    expect(fixture.root.activeElement).toBe(applyButton);
    expect(fixture.root.querySelector(".refinement")?.textContent).toBe(text);
    expect(fixture.callWS.mock.calls).toHaveLength(beforePause);
  } finally {
    vi.useRealTimers();
  }
  await fixture.click("Apply");
  await waitForUi(() => expect(fixture.button("Check saved doses")).toBeDefined());
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", true);
  fixture.disconnect();
  await fixture.readyWithoutSnapshot();
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", true);
  expect(fixture.root.querySelector(".additions")?.textContent).toContain("31.5");
  fixture.push({
    ...corrected,
    additions: [refinedDose],
  });
  await waitForUi(() => expect(fixture.button("Check saved doses")).toBeUndefined());
  expect(fixture.root.querySelector(".refinement")?.textContent).toContain("Hop doses refined");
  expect(fixture.root.querySelector(".additions")?.textContent).toContain("35");
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === apply)).toEqual([
    [
      {
        type: apply,
        batch_id: heating.batch_id,
        expected_revision: 1,
        proposal_id: "proposal-one",
      },
    ],
  ]);
  fixture.push({ ...corrected, revision: 3, stage: "boil", hop_refinement: undefined });
  await waitForUi(() => expect(fixture.root.querySelector(".refinement")).toBeNull());
});

it("ignores an explicit readback that completes after a user change", async () => {
  const heldRead = Promise.withResolvers<BrewState>();
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate) return proposal;
    if (request.type === apply) throw new Error("Connection lost");
    throw new Error(String(request.type));
  });
  fixture.card.setConfig({});
  await fixture.open();
  const previousReads = fixture.readBrew.mock.calls.length;
  fixture.readBrew.mockImplementationOnce(() => heldRead.promise);
  await fixture.click("Refine hop doses");
  await fixture.click("Apply");
  await fixture.click("Check saved doses");
  expect(fixture.readBrew).toHaveBeenCalledTimes(previousReads + 1);

  fixture.card.hass = { ...fixture.client, user: { ...fixture.client.user!, id: "another-user" } };
  await waitForUi(() => expect(fixture.button("Check saved doses")).toBeUndefined());
  await fixture.open();
  heldRead.resolve(corrected);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(fixture.button("Stop waiting")).toBeUndefined();
  expect(fixture.button("Restore start-plan doses")).toBeUndefined();
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", false);
  expect(fixture.callWS.mock.calls.filter(([request]) => request.type === apply)).toHaveLength(1);
});

it.each(["apply", "reset"] as const)(
  "allows a deliberate new %s after transport failure and a same-revision read",
  async (kind) => {
    const initial = kind === "apply" ? heating : corrected;
    const command = kind === "apply" ? apply : reset;
    const fixture = brewFixture(initial, (request) => {
      if (request.type === calculate) return { ...proposal, proposal_id: "new-proposal" };
      if (request.type === command) throw new Error("Request did not reach server");
      throw new Error(String(request.type));
    });
    const writes = () =>
      fixture.callWS.mock.calls.flatMap(([r]) => (r.type === command ? [r] : []));
    const label = kind === "apply" ? "Apply" : "Restore start-plan doses";
    async function attempt() {
      if (kind === "apply") await fixture.click("Refine hop doses");
      await fixture.click(label);
    }
    await fixture.open();
    await attempt();
    await waitForUi(() => expect(fixture.button("Check saved doses")).toBeDefined());
    expect(fixture.button("Stop waiting")).toBeUndefined();
    await fixture.click("Check saved doses");
    await waitForUi(() => expect(fixture.button("Stop waiting")).toBeDefined());
    expect(writes()).toHaveLength(1);
    expect(fixture.root.querySelector(".refinement")?.textContent).toContain(
      "The outcome of the hop dose change is unknown",
    );
    fixture.disconnect();
    await fixture.readyWithoutSnapshot();
    fixture.push(initial);
    await waitForUi(() => expect(fixture.button("Stop waiting")).toBeUndefined());
    await fixture.click("Check saved doses");
    await fixture.click("Stop waiting");
    expect(fixture.root.querySelector(".refinement")?.textContent).toContain("still unconfirmed");
    expect(writes()).toHaveLength(1);
    expect(fixture.root.querySelector(".transition ha-button")).not.toHaveProperty(
      "disabled",
      true,
    );
    await attempt();
    expect(writes().map((r) => r.expected_revision)).toEqual([initial.revision, initial.revision]);
  },
);

it.each([
  ["apply", "same", "deadline"],
  ["reset", "same", "deadline"],
  ["apply", "match", "deadline"],
  ["reset", "match", "deadline"],
  ["apply", "conflict", "deadline"],
  ["reset", "conflict", "deadline"],
  ["apply", "same", "projected"],
  ["reset", "same", "projected"],
] as const)("reconciles pending %s with %s (%s)", async (kind, read, closure) => {
  const resetting = kind === "reset";
  const command = resetting ? reset : apply;
  const initial = brewSnapshot({
    ...(resetting ? corrected : heating),
    stage: "boil",
    commands: [
      refinementAction,
      {
        kind: "transition",
        name: "finish_boil",
        to: "cooling",
        skipped_actions: [],
        blocking_actions: [],
      },
    ],
  });
  const closed = {
    ...initial,
    commands: initial.commands.filter((command) => command.kind === "transition"),
    hop_refinement: undefined,
  };
  const accepted = {
    ...closed,
    revision: initial.revision + 1,
    hop_correction: resetting ? undefined : corrected.hop_correction,
  };
  const heldWrite = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const fixture = brewFixture(initial, (request) => {
    if (request.type === calculate) return proposal;
    if (request.type === command) return heldWrite.promise;
    throw new Error(String(request.type));
  });
  const button = resetting ? "Restore start-plan doses" : "Apply";
  const check = "Check saved doses";
  const stop = "Stop waiting";
  const writes = () => fixture.callWS.mock.calls.filter(([request]) => request.type === command);
  const panel = () => fixture.root.querySelector(".refinement");
  const transition = () => fixture.root.querySelector(".transition ha-button");
  await fixture.open();
  const previousReads = fixture.readBrew.mock.calls.length;
  vi.useFakeTimers();
  try {
    fixture.push({
      ...initial,
      hop_refinement: {
        ...initial.hop_refinement,
        deadline: new Date(Date.parse(initial.observed_at) + 1_000).toISOString(),
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    if (!resetting) {
      fixture.button("Refine hop doses")!.click();
      await vi.advanceTimersByTimeAsync(0);
    }
    fixture.button(button)!.click();
    await vi.advanceTimersByTimeAsync(999);
    expect(panel()?.getAttribute("aria-busy")).toBe("true");
    expect(fixture.button(check)).toBeUndefined();
    expect(transition()).toHaveProperty("disabled", false);
    if (closure === "projected") fixture.push(closed);
    await vi.advanceTimersByTimeAsync(closure === "deadline" ? 1 : 0);
    expect(panel()?.getAttribute("aria-busy")).toBe("false");
    expect(fixture.button(check)).toHaveProperty("disabled", false);
  } finally {
    vi.useRealTimers();
  }
  expect(fixture.socket.connected).toBe(true);
  expect(fixture.button("Refine hop doses")).toBeUndefined();
  expect(fixture.button(button)).toBeUndefined();
  expect(fixture.button(stop)).toBeUndefined();
  expect(transition()).toHaveProperty("disabled", false);
  expect(fixture.readBrew).toHaveBeenCalledTimes(previousReads);
  expect(writes()).toHaveLength(1);

  async function finishLateWrite() {
    heldWrite.resolve({
      outcome: "applied",
      state: { ...accepted, revision: accepted.revision + 1 },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (read === "same") {
    await finishLateWrite();
    expect(fixture.button(check)).toHaveProperty("disabled", false);
    expect(fixture.button(stop)).toBeUndefined();
  }

  const readback =
    read === "same"
      ? closed
      : read === "match"
        ? accepted
        : {
            ...accepted,
            hop_correction: { ...corrected.hop_correction!, proposal_id: "different-proposal" },
          };
  fixture.readBrew.mockResolvedValueOnce(readback);
  await fixture.click(check);
  if (read === "same") {
    expect(fixture.button(stop)).toBeDefined();
    fixture.disconnect();
    await fixture.readyWithoutSnapshot();
    fixture.push(closed);
    await waitForUi(() => expect(fixture.button(stop)).toBeUndefined());
    await fixture.click(check);
    await fixture.click(stop);
    expect(panel()?.textContent).toContain("still unconfirmed");
  } else {
    expect(fixture.button(stop)).toBeUndefined();
    if (read === "match") expect(panel()).toBeNull();
    else expect(panel()?.textContent).toContain("The brew changed");
  }
  const settledText = panel()?.textContent;
  if (read !== "same") await finishLateWrite();
  expect(panel()?.textContent).toBe(settledText);
  expect(fixture.button(check)).toBeUndefined();
  expect(fixture.readBrew).toHaveBeenCalledTimes(previousReads + (read === "same" ? 2 : 1));
  expect(writes()).toHaveLength(1);
});

it("ignores an abandoned ACK, then accepts the later authoritative revision during a new search", async () => {
  const oldWrite = Promise.withResolvers<{ outcome: "applied"; state: BrewState }>();
  const newSearch = Promise.withResolvers<typeof proposal>();
  let searches = 0;
  const start = { ...heating, additions: [startDose] };
  const authoritative = { ...corrected, additions: [refinedDose] };
  const fixture = brewFixture(start, (request) => {
    if (request.type === calculate) return ++searches === 1 ? proposal : newSearch.promise;
    if (request.type === apply) return oldWrite.promise;
    throw new Error(String(request.type));
  });
  await fixture.open();
  await fixture.click("Refine hop doses");
  const applyButton = fixture.button("Apply")!;
  applyButton.tabIndex = 0;
  applyButton.focus();
  await fixture.click("Apply");
  const heading = fixture.root.querySelector(".refinement-focus");
  expect(fixture.root.activeElement).toBe(heading);
  expect(fixture.button("Check saved doses")).toBeUndefined();
  fixture.disconnect();
  await fixture.readyWithoutSnapshot();
  fixture.push(start);
  await waitForUi(() => expect(fixture.button("Check saved doses")).toBeDefined());
  await fixture.click("Check saved doses");
  await fixture.click("Stop waiting");
  await fixture.click("Refine hop doses");
  oldWrite.resolve({ outcome: "applied", state: authoritative });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const amount = () => fixture.root.querySelector(".additions .addition-amount")?.textContent;
  const panel = () => fixture.root.querySelector(".refinement");
  expect(amount()).toBe("31.5 g");
  expect(panel()?.querySelector(".proposal-card")).toBeNull();
  expect(panel()?.getAttribute("aria-busy")).toBe("true");

  fixture.push(authoritative);
  await waitForUi(() => {
    expect(amount()).toBe("35 g");
    expect(panel()?.textContent).toContain("Hop doses refined");
    expect(panel()?.getAttribute("aria-busy")).toBe("false");
  });
  newSearch.resolve({ ...proposal, proposal_id: "new-proposal" });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(panel()?.querySelector(".proposal-card")).toBeNull();
  expect(amount()).toBe("35 g");
  expect(fixture.button("Apply")).toBeUndefined();
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === calculate)).toHaveLength(2);
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === apply)).toHaveLength(1);
});

it.each([
  [
    "en",
    "temperature_outside_correction",
    true,
    "The sample temperature is outside the correction range",
    "Refine hop doses",
  ],
  [
    "ru",
    "reading_outside_table",
    false,
    "Показание плотности вне таблицы поправок",
    "Уточнить навески хмеля",
  ],
  [
    "en",
    "invalid_corrected_density",
    false,
    "The corrected density is outside the physical range",
    "Refine hop doses",
  ],
] as const)(
  "explains %s density issue %s with pH=%s",
  async (language, issue, ph, reason, label) => {
    const fixture = brewFixture(
      {
        ...heating,
        hop_refinement: {
          ...context,
          reason: ph ? undefined : "no_control",
          basis: {
            ...basis,
            density_issue: issue,
            post_boil_ph: ph ? 5.2 : 5.25,
            ph_source: ph ? "sample" : "default",
            ph_issue: ph ? undefined : "no_control",
          },
        },
      },
      (request) => {
        throw new Error(String(request.type));
      },
      language,
    );
    await fixture.open();
    const panel = fixture.root.querySelector(".refinement")!;
    if (!ph) {
      expect(panel.querySelector(".diagnostics")?.textContent).toContain(
        language === "ru"
          ? "Подставлен pH по умолчанию (5,25)."
          : "Using the model default pH (5.25).",
      );
    }
    expect(panel.textContent).toContain(reason);
    expect(panel.textContent).not.toMatch(/1[.,]047/);
    expect(Boolean((fixture.button(label) as HTMLButtonElement).disabled)).toBe(!ph);
    expect(fixture.callWS.mock.calls.some(([r]) => r.type === calculate)).toBe(false);
  },
);

it.each(["apply", "reset"] as const)(
  "keeps focus on the refinement conflict when a concurrent addition closes an attempted %s",
  async (kind) => {
    const initial = { ...(kind === "apply" ? heating : corrected), stage: "boil" };
    const pending = Promise.withResolvers<{ outcome: "revision_conflict"; state: BrewState }>();
    const fixture = brewFixture(initial, (request) => {
      if (request.type === calculate) return proposal;
      if (request.type === (kind === "apply" ? apply : reset)) return pending.promise;
      throw new Error(String(request.type));
    });
    await fixture.open();
    if (kind === "apply") await fixture.click("Refine hop doses");
    const control = fixture.button(kind === "apply" ? "Apply" : "Restore start-plan doses")!;
    control.tabIndex = 0;
    control.focus();
    await fixture.click(control.textContent!.trim());
    expect(fixture.root.activeElement).toBe(fixture.root.querySelector(".refinement-focus"));

    const afterAddition = {
      ...initial,
      revision: initial.revision + 1,
      hop_refinement: undefined,
    };
    fixture.push(afterAddition);
    await waitForUi(() =>
      expect(fixture.root.querySelector(".refinement")?.textContent).toContain(
        "The brew changed. Check the current doses.",
      ),
    );
    expect(fixture.button("Refine hop doses")).toBeUndefined();
    expect(fixture.button("Check saved doses")).toBeUndefined();
    const status = fixture.root.querySelector(".refinement-focus");
    expect(fixture.root.activeElement).toBe(status);

    pending.resolve({ outcome: "revision_conflict", state: afterAddition });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fixture.root.activeElement).toBe(status);
  },
);

it("does not move the keyboard focus back after the user leaves the pending search", async () => {
  const pending = Promise.withResolvers<typeof proposal>();
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate) return pending.promise;
    throw new Error(String(request.type));
  });
  await fixture.open();
  const search = fixture.button("Refine hop doses")!;
  search.tabIndex = 0;
  search.focus();
  await fixture.click("Refine hop doses");
  const transition = fixture.root.querySelector<HTMLElement>(".transition ha-button")!;
  transition.tabIndex = 0;
  transition.focus();
  pending.resolve(proposal);
  await waitForUi(() => expect(fixture.button("Apply")).toBeDefined());
  expect(fixture.root.activeElement).toBe(transition);
});

it.each(["Apply", "Keep", "outside"] as const)(
  "preserves keyboard position when a new reading invalidates the offer with focus on %s",
  async (focus) => {
    const fixture = brewFixture(heating, (request) => {
      if (request.type === calculate) return proposal;
      throw new Error(String(request.type));
    });
    await fixture.open();
    await fixture.click("Refine hop doses");
    const heading = fixture.root.querySelector(".refinement-focus");
    const applyButton = fixture.button("Apply")!;
    applyButton.tabIndex = 0;
    applyButton.focus();
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      if (focus === "outside") outside.focus();
      else {
        const control = fixture.button(focus)!;
        control.tabIndex = 0;
        control.focus();
      }
      fixture.push({
        ...heating,
        revision: heating.revision + 1,
        hop_refinement: { ...context, basis: { ...basis, post_boil_ph: 5.3 } },
      });
      await waitForUi(() => expect(fixture.button("Apply")).toBeUndefined());
      expect(fixture.root.querySelector(".refinement-focus")).toBe(heading);
      if (focus === "outside") expect(document.activeElement).toBe(outside);
      else expect(fixture.root.activeElement).toBe(heading);
      expect(fixture.callWS.mock.calls.filter(([r]) => r.type === calculate)).toHaveLength(1);
    } finally {
      outside.remove();
    }
  },
);
