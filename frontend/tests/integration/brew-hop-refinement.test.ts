// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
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
      grams: 12,
      timing: { use: "add_to_boil", time: { value: 10, unit: "min" } },
    },
  ],
} satisfies NonNullable<BrewState["hop_refinement"]>;
const heating = brewSnapshot({
  stage: "pre_boil",
  hop_refinement: context,
  commands: [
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
  current_grams: [31.5, 12],
  target_ibu_42: 26.1,
  proposal_id: "proposal-one",
  proposed_grams: [35, 12],
  proposed_ibu_42: 26.1,
};
const corrected = brewSnapshot({
  ...heating,
  revision: 2,
  hop_refinement: {
    ...context,
    rows: [{ ...context.rows[0], grams: 35 }, context.rows[1]],
  },
  hop_correction: {
    proposal_id: "proposal-one",
    grams: { "0": 35 },
    forecast: { baseline_ibu: 26.1, model_version: "smph-1", input_basis: "pinned" },
    basis,
    calculated_at: heating.observed_at,
  },
});
const calculate = "brewery/brews/calculate_hop_refinement";
const apply = "brewery/brews/apply_hop_refinement";
const reset = "brewery/brews/reset_hop_refinement";

it("shows pH-only context and discards an offer locally without blocking boil", async () => {
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate) return proposal;
    throw new Error(String(request.type));
  });
  const commands = () => fixture.callWS.mock.calls.map(([r]) => r.type);
  await fixture.open();
  const section = fixture.root.querySelector(".refinement")!;
  expect(section.textContent).toMatch(/5\.2\s+· from sample/);
  expect(section.textContent).toContain("31.5");
  expect(section.textContent).toMatch(/60\s+min before the end of the boil/);
  expect(commands()).not.toContain(calculate);
  await fixture.click("Refine hop doses");
  expect(section.textContent).toContain("25.3");
  expect(section.textContent).toContain("35");
  expect(fixture.root.querySelector(".transition ha-button")).not.toHaveProperty("disabled", true);
  await fixture.click("Keep current doses");
  expect(fixture.button("Apply")).toBeUndefined();
  expect(section.textContent).toContain("31.5");
  expect(commands()).not.toContain(apply);
  expect(commands()).not.toContain(reset);
});

it("discards a late proposal after a newer fact and resets accepted doses after losing the last reading", async () => {
  const delayed = Promise.withResolvers<typeof proposal>();
  const noControl: BrewState = {
    ...corrected,
    hop_refinement: { ...corrected.hop_refinement, reason: "no_control" },
  };
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate) return delayed.promise;
    if (request.type === reset)
      return {
        outcome: "applied",
        state: {
          ...noControl,
          revision: 3,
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
  await vi.waitFor(() =>
    expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", true),
  );
  expect(fixture.button("Apply")).toBeUndefined();
  await fixture.click("Restore start-plan doses");
  await vi.waitFor(() => expect(fixture.button("Restore start-plan doses")).toBeUndefined());
  expect(fixture.root.querySelector(".refinement")?.textContent).toContain("31.5");
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === reset)).toEqual([
    [{ type: reset, batch_id: heating.batch_id, expected_revision: 2 }],
  ]);
  expect(fixture.callWS.mock.calls.filter(([r]) => r.type === calculate)).toHaveLength(1);
});

it("reconciles an apply with lost acknowledgement from live revision and proposal identity", async () => {
  const fixture = brewFixture(heating, (request) => {
    if (request.type === calculate) return proposal;
    if (request.type === apply) throw new Error("Connection lost");
    throw new Error(String(request.type));
  });
  await fixture.open();
  await fixture.click("Refine hop doses");
  await fixture.click("Apply");
  await vi.waitFor(() => expect(fixture.button("Check saved doses")).toBeDefined());
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", true);
  fixture.disconnect();
  await fixture.readyWithoutSnapshot();
  expect(fixture.button("Refine hop doses")).toHaveProperty("disabled", true);
  fixture.push(corrected);
  await vi.waitFor(() => expect(fixture.button("Check saved doses")).toBeUndefined());
  expect(fixture.root.querySelector(".refinement")?.textContent).toContain("35");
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
  await vi.waitFor(() => expect(fixture.root.querySelector(".refinement")).toBeNull());
});
