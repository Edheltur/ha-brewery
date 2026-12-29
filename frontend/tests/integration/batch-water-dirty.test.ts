// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { nextTick } from "vue";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { planningReviewFixture } from "../fixtures/batch-planning";
import { waitForUi } from "../wait-for-ui";

installBreweryCardFixture();

it("compares automatic water previews to the accepted plan through edit, save and reopen", async () => {
  const submitted = Promise.withResolvers<never>();
  const volume = (value: number) => ({
    volume: { value, unit: "l" },
    temperature: { value: 20, unit: "C" },
  });
  const salt = "calcium_chloride_dihydrate";
  const profile = {
    calcium: 12,
    magnesium: 0,
    sodium: 0,
    chloride: 21,
    sulfate: 0,
    bicarbonate: 0,
  };
  const accepted = {
    mash_water_volume: volume(23),
    sparge_water_volume: volume(15),
    sparge_water_reserve_volume: volume(2),
    salt_additions: { [salt]: { mash: { value: 1.15, unit: "g" } } },
    salt_additions_basis: "a".repeat(64),
    calculated_profiles_mg_l: { mash: profile, sparge: profile },
  };
  const plan = planningReviewFixture("accepted-water", "accepted-water", 15, () => {
    plan.state.savedResidual = 3;
    plan.state.batchRevision++;
    return submitted.promise;
  });
  plan.state.waterTargets = { sulfate: 50 };
  plan.state.canStart = true;
  plan.state.waterPlan = accepted;
  plan.state.kettleResidualEnabled = true;

  const preview = (confirmation: string, mass = 1.15) => ({
    confirmation,
    expected_water_plan: {
      ...accepted,
      calculated_profiles_mg_l: { sparge: profile, mash: profile },
      salt_additions: { [salt]: { mash: { unit: "g", value: mass } } },
    },
    doses_g_l: {},
    mash: { masses_g: { [salt]: mass }, concentrations_mg_l: profile, deviations_mg_l: {} },
    sparge: { masses_g: {}, concentrations_mg_l: profile, deviations_mg_l: {} },
  });
  const mash = 'input[id$="-mash_water_volume"]';
  const residue = 'input[id$="-expected_kettle_residual_volume"]';
  const dirty = () => plan.root().querySelector(".water-dirty");
  const unexpectedNotes: Node[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (
          node instanceof Element &&
          (node.matches(".water-dirty") || node.querySelector(".water-dirty"))
        )
          unexpectedNotes.push(node);
      }
    }
  });
  onTestFinished(() => observer.disconnect());
  observer.observe(plan.root(), { childList: true, subtree: true });

  await plan.open(true, "Edit water preparation");
  await waitForUi(() => expect(plan.waterPreviews).toHaveLength(1));
  expect(dirty()).toBeNull();
  expect(plan.confirm().disabled).toBe(true);
  plan.waterPreviews[0]!.resolve(preview("initial"));
  await waitForUi(() => expect(plan.confirm().disabled).toBe(false));
  expect(dirty()).toBeNull();
  expect(unexpectedNotes).toEqual([]);
  expect(plan.writes()).toEqual([]);
  observer.disconnect();

  plan.enter(mash, "24");
  await waitForUi(() => {
    expect(dirty()).not.toBeNull();
    expect(plan.waterPreviews).toHaveLength(2);
  });
  plan.enter(mash, "23");
  await waitForUi(() => {
    expect(dirty()).toBeNull();
    expect(plan.waterPreviews).toHaveLength(3);
  });
  plan.waterPreviews[2]!.resolve(preview("repeat"));
  await waitForUi(() => expect(plan.confirm().disabled).toBe(false));
  plan.waterPreviews[1]!.resolve(preview("obsolete", 9.99));
  await nextTick();
  expect(dirty()).toBeNull();
  expect(plan.root().textContent).not.toContain("9.99");
  expect(plan.writes()).toEqual([]);

  plan.enter(residue, "3");
  await waitForUi(() => expect(dirty()).not.toBeNull());
  const readCount = plan.requests("brewery/batches/get").length;
  plan.confirm().click();
  await waitForUi(() => expect(plan.writes()).toHaveLength(1));
  submitted.reject(new Error("Lost ACK"));
  await waitForUi(() => expect(plan.input(mash)).toBeNull());
  expect(plan.requests("brewery/batches/get")).toHaveLength(readCount + 1);
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      type: "brewery/batches/set_water_volumes",
      expected_revision: 10,
      expected_recipe_revision: 1,
      expected_kettle_residual_volume: 3,
      mineralization: expect.objectContaining({ confirmation: "repeat" }),
    }),
  ]);

  plan.button("Edit water preparation")!.click();
  await waitForUi(() => expect(plan.waterPreviews).toHaveLength(4));
  expect(plan.input(residue).value).toBe("3");
  expect(dirty()).toBeNull();
  plan.waterPreviews[3]!.resolve(preview("replacement", 2.45));
  await waitForUi(() => {
    expect(dirty()).not.toBeNull();
    expect(plan.root().textContent).toContain("Saving will replace the accepted salt additions");
    expect(plan.root().textContent).toContain("2.45");
  });
  plan.button("Discard changes")!.click();
  await waitForUi(() => expect(plan.input(mash)).toBeNull());
  expect(plan.waterPreviews).toHaveLength(4);
  expect(plan.requests("brewery/batches/get")).toHaveLength(readCount + 1);
  expect(plan.writes()).toHaveLength(1);
});
