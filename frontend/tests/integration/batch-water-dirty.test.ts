// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { nextTick } from "vue";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { stout } from "../fixtures/brewery-card-helpers";
import { planningReviewFixture } from "../fixtures/batch-planning";
import { waitForUi } from "../wait-for-ui";

installBreweryCardFixture();

const chloride = "calcium_chloride_anhydrous";
const gypsum = "calcium_sulfate_dihydrate";
const dihydrate = "calcium_chloride_dihydrate";
const fields = {
  mash: 'input[id$="-mash_water_volume"]',
  sparge: 'input[id$="-sparge_water_volume"]',
  reserve: 'input[id$="-sparge_water_reserve_volume"]',
  residue: 'input[id$="-expected_kettle_residual_volume"]',
};
const volume = (value: number) => ({
  volume: { value, unit: "l" },
  temperature: { value: 20, unit: "C" },
});
const targets = (dose: number) => ({
  calcium: 361.1 * dose,
  chloride: 638.9 * dose,
  magnesium: 0,
  sodium: 0,
  sulfate: 0,
  bicarbonate: 0,
});

// Responses model rounded vessel doses for the catalog's anhydrous calcium chloride.
function waterPreview(
  confirmation: string,
  { mash = 23, sparge = 15, reserve = 2, dose = 0.05, basis = "a" } = {},
) {
  const vessel = (liters: number) => {
    const mass = Number((liters * dose).toFixed(2));
    return {
      masses_g: { [chloride]: mass },
      concentrations_mg_l: targets(mass / liters),
      deviations_mg_l: {
        calcium: 361.1 * (mass / liters - dose),
        chloride: 638.9 * (mass / liters - dose),
      },
    };
  };
  const mashResult = vessel(mash);
  const spargeResult = vessel(sparge + reserve);
  return {
    confirmation,
    expected_water_plan: {
      mash_water_volume: volume(mash),
      sparge_water_volume: volume(sparge),
      sparge_water_reserve_volume: volume(reserve),
      salt_additions_basis: basis.repeat(64),
      calculated_profiles_mg_l: {
        sparge: spargeResult.concentrations_mg_l,
        mash: mashResult.concentrations_mg_l,
      },
      salt_additions: {
        [chloride]: {
          sparge: { unit: "g", value: spargeResult.masses_g[chloride] },
          mash: { unit: "g", value: mashResult.masses_g[chloride] },
        },
      },
    },
    doses_g_l: { [chloride]: dose },
    mash: mashResult,
    sparge: spargeResult,
  };
}

function dirty(plan: ReturnType<typeof planningReviewFixture>) {
  return plan.root().querySelector(".water-dirty");
}

it("compares automatic water previews to the accepted plan through edit, save and reopen", async () => {
  const submitted = Promise.withResolvers<never>();
  const accepted = waterPreview("stored").expected_water_plan;
  const plan = planningReviewFixture("accepted-water", "accepted-water", 15, () => {
    plan.state.savedResidual = 3;
    plan.state.batchRevision++;
    return submitted.promise;
  });
  plan.state.waterTargets = targets(0.05);
  plan.state.waterPlanStatus = "accepted";
  // Different object key order, identical persisted contents.
  plan.state.waterPlan = {
    ...accepted,
    calculated_profiles_mg_l: {
      mash: accepted.calculated_profiles_mg_l.mash,
      sparge: accepted.calculated_profiles_mg_l.sparge,
    },
  };
  plan.state.kettleResidualEnabled = true;

  const { mash, residue } = fields;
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
  expect(dirty(plan)).toBeNull();
  expect(plan.confirm().disabled).toBe(true);
  plan.waterPreviews[0]!.resolve(waterPreview("initial"));
  await waitForUi(() => expect(plan.confirm().disabled).toBe(false));
  expect(dirty(plan)).toBeNull();
  expect(unexpectedNotes).toEqual([]);
  expect(plan.writes()).toEqual([]);
  observer.disconnect();

  plan.enter(mash, "24");
  await waitForUi(() => {
    expect(dirty(plan)).not.toBeNull();
    expect(plan.waterPreviews).toHaveLength(2);
  });
  plan.waterPreviews[1]!.resolve(waterPreview("changed-mash", { mash: 24, basis: "b" }));
  await waitForUi(() => {
    expect(plan.confirm().disabled).toBe(false);
    expect(
      plan.root().querySelectorAll(".mineralization .salt-doses table")[1]?.textContent,
    ).toContain("1.2");
    expect(dirty(plan)).not.toBeNull();
  });

  plan.enter(mash, "23");
  await waitForUi(() => {
    expect(dirty(plan)).toBeNull();
    expect(plan.waterPreviews).toHaveLength(3);
  });
  for (const [field, changed, saved, requestCount] of [
    [fields.sparge, "16", "15", 4],
    [fields.reserve, "3", "2", 6],
  ] as const) {
    plan.enter(field, changed);
    await waitForUi(() => {
      expect(dirty(plan)).not.toBeNull();
      expect(plan.waterPreviews).toHaveLength(requestCount);
    });
    plan.enter(field, saved);
    await waitForUi(() => {
      expect(dirty(plan)).toBeNull();
      expect(plan.waterPreviews).toHaveLength(requestCount + 1);
    });
  }
  plan.waterPreviews[6]!.resolve(waterPreview("repeat"));
  await waitForUi(() => expect(plan.confirm().disabled).toBe(false));
  plan.waterPreviews[2]!.resolve(waterPreview("obsolete-equivalent"));
  plan.waterPreviews[3]!.resolve(waterPreview("obsolete-sparge", { sparge: 16, basis: "c" }));
  plan.waterPreviews[4]!.resolve(waterPreview("obsolete-equivalent-again"));
  plan.waterPreviews[5]!.resolve(waterPreview("obsolete-reserve", { reserve: 3, basis: "d" }));
  await nextTick();
  expect(dirty(plan)).toBeNull();
  expect(plan.root().querySelector(".mineralization table")?.textContent).toContain("1.15");
  expect(plan.writes()).toEqual([]);

  for (const [value, changed] of [
    ["-", true],
    ["", false],
    ["3", true],
  ] as const) {
    plan.enter(residue, value);
    await waitForUi(() => expect(Boolean(dirty(plan))).toBe(changed));
    expect(plan.input(residue).value).toBe(value);
  }
  expect(plan.writes()).toEqual([]);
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
  await waitForUi(() => expect(plan.waterPreviews).toHaveLength(8));
  expect(plan.input(residue).value).toBe("3");
  expect(dirty(plan)).toBeNull();
  plan.waterPreviews[7]!.resolve(waterPreview("reopened"));
  await waitForUi(() => expect(plan.confirm().disabled).toBe(false));
  expect(dirty(plan)).toBeNull();

  // A small recipe target adjustment changes the basis and still rounds to the same masses.
  plan.state.waterTargets = targets(0.0501);
  plan.state.waterPlanStatus = "outdated";
  plan.state.revision++;
  plan.reconnect();
  await waitForUi(() => expect(plan.waterPreviews).toHaveLength(9));
  expect(dirty(plan)).toBeNull();
  plan.waterPreviews[8]!.resolve(waterPreview("updated-basis", { dose: 0.0501, basis: "e" }));
  const mineralization = () => plan.root().querySelector(".mineralization")!;
  await waitForUi(() => {
    expect(dirty(plan)).not.toBeNull();
    expect(mineralization().textContent).toContain("The water plan is out of date");
    expect(mineralization().textContent).not.toContain("Saving will replace");
    expect(mineralization().querySelectorAll(".salt-doses table")).toHaveLength(1);
  });

  plan.state.waterTargets = targets(0.10652);
  plan.state.revision++;
  plan.reconnect();
  await waitForUi(() => expect(plan.waterPreviews).toHaveLength(10));
  plan.waterPreviews[9]!.resolve(waterPreview("replacement", { dose: 0.10652, basis: "f" }));
  await waitForUi(() => {
    expect(dirty(plan)).not.toBeNull();
    expect(mineralization().textContent).toContain(
      "Saving will replace the accepted salt additions",
    );
    const rows = [...mineralization().querySelectorAll(".salt-doses table tbody tr")];
    expect(rows.map((row) => row.querySelector("th")?.textContent?.trim())).toEqual([
      "Calcium chloride, anhydrous",
      "Calcium chloride, anhydrous",
    ]);
    expect(rows.map((row) => row.querySelector("td span:last-child")?.textContent)).toEqual([
      "1.15",
      "2.45",
    ]);
  });
  plan.button("Discard changes")!.click();
  await waitForUi(() => expect(plan.input(mash)).toBeNull());
  expect(plan.waterPreviews).toHaveLength(10);
  expect(plan.requests("brewery/batches/get")).toHaveLength(readCount + 3);
  expect(plan.previews).toHaveLength(0);
  expect(plan.writes()).toHaveLength(1);
});

it("tracks the selected forms and the preferred calcium chloride through restoration", async () => {
  const plan = planningReviewFixture("water-salt-selection", "water-salt-selection");
  plan.state.waterTargets = targets(0.05);
  plan.state.waterPlanStatus = "accepted";
  plan.state.waterPlan = waterPreview("stored").expected_water_plan;
  const checkbox = (label: string) =>
    [
      ...plan
        .root()
        .querySelectorAll<HTMLElement & { checked: boolean }>(".mineralization ha-checkbox"),
    ].find((element) => element.textContent?.trim() === label)!;
  const prefer = (label: string) =>
    plan
      .root()
      .querySelector<HTMLElement>(`.mineralization ha-button[aria-label="Prefer ${label}"]`)!;
  const latestForms = () => {
    const request = plan.requests("brewery/batches/preview_draft_water_plan").at(-1)!;
    return (request.calculation as { preferred_forms: string[] }).preferred_forms;
  };
  const waitForPreview = (count: number, changed: boolean) =>
    waitForUi(() => {
      expect(plan.waterPreviews).toHaveLength(count);
      expect(Boolean(dirty(plan))).toBe(changed);
      expect(plan.confirm().disabled).toBe(true);
    });
  const replyWithEquivalent = async (count: number) => {
    plan.waterPreviews[count - 1]!.resolve(waterPreview(`equivalent-${count}`));
    await waitForUi(() => {
      expect(plan.confirm().disabled).toBe(false);
      expect(dirty(plan)).toBeNull();
    });
  };

  await plan.open(true, "Edit water preparation");
  await waitForPreview(1, false);
  const initial = latestForms();
  await replyWithEquivalent(1);
  const toggleGypsum = (checked: boolean) => {
    const control = checkbox("Calcium sulfate dihydrate (gypsum)");
    control.checked = checked;
    control.dispatchEvent(new Event("change"));
  };
  toggleGypsum(false);
  await waitForPreview(2, true);
  expect(latestForms()).toEqual(initial.filter((form) => form !== gypsum));
  toggleGypsum(true);
  await waitForPreview(3, false);
  const reordered = [...initial.filter((form) => form !== gypsum), gypsum];
  expect(latestForms()).toEqual(reordered);
  await replyWithEquivalent(3);
  plan.waterPreviews[1]!.resolve(waterPreview("obsolete-gypsum"));

  prefer("Calcium chloride dihydrate").click();
  await waitForPreview(4, true);
  expect(latestForms().slice(0, 2)).toEqual([dihydrate, chloride]);
  const reads = plan.requests("brewery/batches/get").length;
  plan.replace();
  await waitForPreview(5, true);
  expect(latestForms().slice(0, 2)).toEqual([dihydrate, chloride]);
  expect(prefer("Calcium chloride, anhydrous")).not.toBeNull();
  prefer("Calcium chloride, anhydrous").click();
  await waitForPreview(6, false);
  expect(latestForms()).toEqual(reordered);
  await replyWithEquivalent(6);
  plan.waterPreviews[3]!.resolve(waterPreview("obsolete-before-restore"));
  plan.waterPreviews[4]!.resolve(waterPreview("obsolete-after-restore"));
  await nextTick();
  expect(dirty(plan)).toBeNull();
  expect(plan.waterPreviews).toHaveLength(6);
  expect(plan.requests("brewery/batches/get")).toHaveLength(reads + 1);
  expect(plan.previews).toHaveLength(0);
  expect(plan.writes()).toEqual([]);
});

it("tracks a saved scale independently of water volumes and undoes legacy salt removal", async () => {
  const plan = planningReviewFixture("water-saved-scale", "water-saved-scale");
  Object.assign(plan.state, {
    legacySalts: true,
    savedScale: 2,
    basis: { mash: 11.5, sparge: 7.5 },
  });
  const recipe = {
    ...stout.recipe,
    beerjson: { ...stout.recipe.beerjson, batch_size: { unit: "l", value: 20 } },
  };
  const resolveScale = async (count: number, scale: number, changed: boolean) => {
    await waitForUi(() => expect(plan.previews).toHaveLength(count));
    plan.previews[count - 1]!.resolve({
      recipe_revision: plan.state.revision,
      recipe_scale: scale,
      volumes: { mash: 23, sparge: 15 },
      original: recipe,
      effective: {
        ...recipe,
        beerjson: { ...recipe.beerjson, batch_size: { unit: "l", value: 20 * scale } },
      },
    });
    await waitForUi(() => {
      expect(plan.confirm().disabled).toBe(false);
      expect(Boolean(dirty(plan))).toBe(changed);
    });
    expect(plan.input(fields.mash).value).toBe("23");
    expect(plan.input(fields.sparge).value).toBe("15");
    expect(plan.input(fields.reserve).value).toBe("2");
  };

  await plan.open(true, "Edit water preparation");
  await waitForUi(() => expect(plan.previews).toHaveLength(1));
  expect(dirty(plan)).toBeNull();
  await resolveScale(1, 2, false);
  plan.scaling(false);
  await waitForUi(() => expect(dirty(plan)).not.toBeNull());
  await resolveScale(2, 1, true);
  plan.scaling(true);
  await resolveScale(3, 2, false);

  plan.button("Remove salt additions")!.click();
  await waitForUi(() => expect(dirty(plan)).not.toBeNull());
  plan.button("Cancel")!.click();
  await waitForUi(() => expect(dirty(plan)).toBeNull());

  // A reimport can change the ratio while restoring to the same entered water volumes.
  plan.button("Discard changes")!.click();
  await waitForUi(() => expect(plan.input(fields.mash)).toBeNull());
  const reads = plan.requests("brewery/batches/get").length;
  plan.state.revision++;
  plan.state.basis = { mash: 23, sparge: 15 };
  plan.state.scalingOutdated = true;
  plan.reconnect();
  await waitForUi(() =>
    expect(plan.button("Edit water preparation")).toMatchObject({ disabled: false }),
  );
  plan.button("Edit water preparation")!.click();
  await resolveScale(4, 1, true);
  plan.button("Restore original water volumes")!.click();
  await resolveScale(5, 1, true);
  expect(plan.requests("brewery/batches/preview_scaling").at(-1)).toMatchObject({
    expected_recipe_revision: 2,
    enabled: true,
    anchor: "restore",
  });
  expect(plan.requests("brewery/batches/get")).toHaveLength(reads + 1);
  expect(plan.waterPreviews).toHaveLength(0);
  expect(plan.previews).toHaveLength(5);
  expect(plan.writes()).toEqual([]);
});
