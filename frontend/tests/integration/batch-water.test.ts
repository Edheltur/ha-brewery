// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { nextTick } from "vue";
import { sessionKey } from "../../app/navigation/navigation-session";
import { installBreweryCardFixture } from "../fixtures/brewery-card";
import { stout } from "../fixtures/brewery-card-helpers";
import { planningReviewFixture } from "../fixtures/batch-planning";

installBreweryCardFixture();

it.each([3, 1])(
  "reconciles an unacknowledged kettle residue using the saved value %s",
  async (stored) => {
    const submitted = Promise.withResolvers<never>();
    const plan = planningReviewFixture("kettle-reconnect", "kettle-reconnect", 15, () => {
      plan.state.savedResidual = stored;
      plan.state.batchRevision++;
      return submitted.promise;
    });
    plan.state.kettleResidualEnabled = true;
    await plan.open();
    const field = 'input[id$="-expected_kettle_residual_volume"]';
    await vi.waitFor(() => expect(plan.input(field)?.value).toBe(""));
    plan.enter(field, "3");
    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    submitted.reject(new Error("Lost ACK"));
    if (stored === 3) {
      await vi.waitFor(() => expect(plan.input(field)).toBeNull());
    } else {
      await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
      expect(plan.input(field).value).toBe("3");
    }
    expect(plan.writes()).toEqual([
      expect.objectContaining({ expected_kettle_residual_volume: 3 }),
    ]);
  },
);

const storedWater = (mash = 23) => ({
  mash_water_volume: { volume: { value: mash, unit: "l" }, temperature: { value: 20, unit: "C" } },
  sparge_water_volume: { volume: { value: 15, unit: "l" }, temperature: { value: 20, unit: "C" } },
  sparge_water_reserve_volume: {
    volume: { value: 2, unit: "l" },
    temperature: { value: 20, unit: "C" },
  },
});
it.each([1, undefined])(
  "reconciles an unacknowledged non-grain water plan using the saved scale %s",
  async (storedScale) => {
    const submitted = Promise.withResolvers<never>();
    const plan = planningReviewFixture("mead-water", "mead-water", 0, (request) => {
      plan.state.savedMash = request.mash_water_volume as number;
      plan.state.savedSparge = request.sparge_water_volume as number;
      plan.state.savedScale = storedScale;
      plan.state.batchRevision++;
      return submitted.promise;
    });
    plan.state.nonGrain = true;
    plan.state.basis = { mash: 20, sparge: 0 };
    plan.state.savedMash = 12;
    plan.state.savedSparge = 8;
    plan.state.savedScale = 1;
    await plan.open();
    const mash = 'input[id$="-mash_water_volume"]';
    const dilution = 'input[id$="-sparge_water_volume"]';
    await vi.waitFor(() => expect(plan.input(dilution)?.value).toBe("8"));
    plan.enter(mash, "16");
    plan.enter(dilution, "4");
    await vi.waitFor(() =>
      expect(plan.requests("brewery/batches/preview_scaling").at(-1)).toMatchObject({
        enabled: true,
        mash: 16,
        sparge: 4,
        reserve: 2,
      }),
    );
    const preview = {
      recipe_revision: 1,
      recipe_scale: 1,
      volumes: { mash: 16, sparge: 4 },
      original: stout.recipe,
      effective: stout.recipe,
    };
    plan.previews.at(-1)!.resolve(preview);
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    const previewCount = plan.previews.length;
    submitted.reject(new Error("Lost ACK"));
    if (storedScale === 1) {
      await vi.waitFor(() => expect(plan.input(dilution)).toBeNull());
    } else {
      await vi.waitFor(() => expect(plan.previews).toHaveLength(previewCount + 1));
      plan.previews.at(-1)!.resolve(preview);
      await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
      expect(plan.input(dilution).value).toBe("4");
    }
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        expected_recipe_revision: 1,
        expected_revision: 10,
        mash_water_volume: 16,
        sparge_water_volume: 4,
        sparge_water_reserve_volume: 2,
        recipe_scale: 1,
      }),
    ]);
  },
);

const storedMineralization = {
  salt_additions: { gypsum: { mash: { value: 1, unit: "g" } } },
  salt_additions_basis: "a".repeat(64),
  calculated_profiles_mg_l: { mash: { sulfate: 50 } },
};
it("uses the same reserve-only salt column in technology and ingredients", async () => {
  const plan = planningReviewFixture("reserve-salts", "reserve-salts", 0);
  plan.state.nonGrain = true;
  plan.state.canStart = true;
  plan.state.savedMash = 0;
  plan.state.waterPlan = {
    ...storedWater(0),
    sparge_water_volume: { volume: { value: 0, unit: "l" }, temperature: { value: 20, unit: "C" } },
    salt_additions: { gypsum: { sparge: { value: 0.12, unit: "g" } } },
  };
  await plan.open(false);
  plan.root().querySelector<HTMLElement>("#batch-tab-ingredients")!.click();
  const labels = (panel: string) =>
    Array.from(
      plan.root().querySelectorAll(`#batch-panel-${panel} .salt-doses th[scope="col"] span`),
    ).map((cell) => cell.textContent?.trim());
  await vi.waitFor(() => expect(labels("ingredients")).toEqual(["Dilution and reserve vessel"]));
  plan.root().querySelector<HTMLElement>("#batch-tab-technology")!.click();
  const details = plan
    .root()
    .querySelector<HTMLElement>("#batch-panel-technology ha-expansion-panel");
  expect(details).toBeTruthy();
  await vi.waitFor(() => expect(labels("technology")).toEqual(labels("ingredients")));
});

const residueInput = 'input[id$="-expected_kettle_residual_volume"]';

it("shows only the current QA-01 draft volumes and commits them atomically", async () => {
  const plan = planningReviewFixture("qa-01", "qa-01", 12, (request) => {
    plan.state.savedMash = Number(request.mash_water_volume);
    plan.state.savedSparge = Number(request.sparge_water_volume);
    plan.state.savedScale = Number(request.recipe_scale);
    if (typeof request.expected_kettle_residual_volume === "number")
      plan.state.savedResidual = request.expected_kettle_residual_volume;
    plan.state.batchRevision++;
    return {};
  });
  const original = {
    ...stout.recipe,
    beerjson: {
      ...stout.recipe.beerjson,
      batch_size: { value: 20, unit: "l" },
      ingredients: {
        fermentable_additions: [{ type: "grain", amount: { value: 5, unit: "kg" } }],
      },
    },
  };
  const preview = (scale: number) => ({
    recipe_revision: 1,
    recipe_scale: scale,
    volumes: { mash: 20 * scale, sparge: 12 * scale },
    original,
    effective: {
      ...original,
      beerjson: {
        ...original.beerjson,
        batch_size: { value: 20 * scale, unit: "l" },
        ingredients: {
          fermentable_additions: [{ type: "grain", amount: { value: 5 * scale, unit: "kg" } }],
        },
      },
    },
  });
  Object.assign(plan.state, {
    originalTarget: 20,
    savedMash: 20,
    basis: { mash: 20, sparge: 12 },
    savedReserve: 3,
    savedResidual: 3,
    kettleResidualEnabled: true,
  });
  const metric = (label: string) =>
    [...plan.root().querySelectorAll(".water-metrics dt")]
      .filter((node) => node.textContent === label)
      .map((node) => node.nextElementSibling?.textContent?.trim());
  const pair = () => [metric("Target in fermenters"), metric("Kettle volume after boil")];
  const expectPair = async (target: string, kettle: string) => {
    await vi.waitFor(() => expect(pair()).toEqual([[target], [kettle]]));
  };
  const unknown = () => plan.root().textContent?.includes("Kettle residue is unaccounted for");
  const mash = 'input[id$="-mash_water_volume"]';
  await plan.open(false);
  await expectPair("20 L", "23 L");
  plan.button("Add water preparation")!.click();
  await expectPair("20 L", "23 L");
  plan.scaling(true);
  await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
  plan.enter(mash, "25");
  await vi.waitFor(() => expect(plan.previews).toHaveLength(2));
  await expectPair("Loading…", "Loading…");
  plan.previews[1]!.resolve(preview(1.25));
  await expectPair("25 L", "28 L");
  plan.previews[0]!.resolve(preview(1));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(pair()).toEqual([["25 L"], ["28 L"]]);
  for (const [raw, kettle, hasCaveat] of [
    ["1", "26 L", false],
    ["0", "25 L", false],
    ["", "25 L", true],
    ["-", "Unavailable", false],
    ["-1", "Unavailable", false],
    ["3", "28 L", false],
  ] as const) {
    plan.enter(residueInput, raw);
    await expectPair(kettle === "Unavailable" ? kettle : "25 L", kettle);
    expect(unknown()).toBe(hasCaveat);
    expect(metric("Mash ratio")).toEqual(["4 L/kg"]);
    expect(metric("Total water")).toEqual(["43 L"]);
    expect(plan.previews).toHaveLength(2);
    expect(plan.writes()).toHaveLength(0);
  }
  expect(plan.root().textContent).toContain("43 L");
  expect(plan.root().textContent).toContain("×1.25");
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.input(residueInput)).toBeNull());
  await expectPair("25 L", "28 L");
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      recipe_scale: 1.25,
      mash_water_volume: 25,
      sparge_water_volume: 15,
      sparge_water_reserve_volume: 3,
    }),
  ]);
  plan.button("Add water preparation")!.click();
  await vi.waitFor(() => expect(plan.previews).toHaveLength(3));
  plan.previews[2]!.resolve(preview(1.25));
  await expectPair("25 L", "28 L");
  plan.scaling(false);
  await vi.waitFor(() => expect(plan.previews).toHaveLength(4));
  plan.previews[3]!.reject(new Error("Preview unavailable"));
  await expectPair("Unavailable", "Unavailable");
  plan.button("Discard changes")!.click();
  await expectPair("25 L", "28 L");
  expect(plan.writes()).toHaveLength(1);
});

it.each([
  "preserved",
  "salt_additions",
  "salt_additions_basis",
  "calculated_profiles_mg_l",
  "cleared",
] as const)("reconciles an unacknowledged atomic Save with mineralization %s", async (change) => {
  const submitted = Promise.withResolvers<null>();
  const plan = planningReviewFixture("kettle-minerals", "kettle-minerals", 15, () => {
    const expected =
      change === "cleared" ? storedWater(24) : { ...storedWater(), ...storedMineralization };
    const replacement = {
      salt_additions: {},
      salt_additions_basis: "b".repeat(64),
      calculated_profiles_mg_l: { mash: { sulfate: 51 } },
    };
    plan.state.waterPlan =
      change in replacement
        ? { ...expected, [change]: replacement[change as keyof typeof replacement] }
        : expected;
    if (change === "cleared") plan.state.savedMash = 24;
    plan.state.savedResidual = 3;
    plan.state.batchRevision++;
    return submitted.promise;
  });
  plan.state.kettleResidualEnabled = true;
  plan.state.waterPlan = { ...storedWater(), ...storedMineralization };
  await plan.open(true, "Edit water preparation");
  await vi.waitFor(() => expect(plan.input(residueInput)).toBeTruthy());
  if (change === "cleared") plan.enter('input[id$="-mash_water_volume"]', "24");
  plan.enter(residueInput, "3");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const timers = vi.spyOn(globalThis, "setTimeout");
  onTestFinished(() => timers.mockRestore());
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
  const timeout = timers.mock.calls.find(([, delay]) => delay === 15_000)?.[0];
  expect(timeout).toBeTypeOf("function");
  (timeout as () => void)();
  if (change === "preserved" || change === "cleared") {
    await vi.waitFor(() => expect(plan.input(residueInput)).toBeNull());
  } else {
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    expect(plan.input(residueInput).value).toBe("3");
    plan.enter(residueInput, "4");
  }
  submitted.resolve(null);
  await nextTick();
  if (change !== "preserved" && change !== "cleared")
    expect(plan.input(residueInput).value).toBe("4");
  expect(plan.writes()).toHaveLength(1);
});

it.each(["edit", "masonry", "cancel"] as const)(
  "keeps the editor action %s during delayed confirmation of the original residue",
  async (action) => {
    const user = `kettle-readback-${action}`;
    const submitted = Promise.withResolvers<null>();
    const readback = Promise.withResolvers<void>();
    const expected = { ...storedWater(), ...storedMineralization };
    const plan = planningReviewFixture(user, user, 15, () => {
      plan.state.savedResidual = 3;
      plan.state.batchRevision++;
      plan.state.readGate = readback.promise;
      return submitted.promise;
    });
    plan.state.kettleResidualEnabled = true;
    plan.state.waterPlan = expected;
    if (action === "masonry") {
      plan.state.layout = "masonry";
      plan.replace();
    }
    await plan.open(true, "Edit water preparation");
    await vi.waitFor(() => expect(plan.input(residueInput)).toBeTruthy());
    plan.enter(residueInput, "3");
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    const timers = vi.spyOn(globalThis, "setTimeout");
    onTestFinished(() => timers.mockRestore());
    const readsBeforeSave = plan.requests("brewery/batches/get").length;
    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    const timeout = timers.mock.calls.find(([, delay]) => delay === 15_000)?.[0];
    expect(timeout).toBeTypeOf("function");
    (timeout as () => void)();
    await vi.waitFor(() => {
      expect(plan.requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
      expect(plan.input(residueInput).disabled).toBe(false);
      expect(plan.confirm().disabled).toBe(true);
    });

    const key = Object.keys(sessionStorage).find(
      (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
    )!;
    if (action !== "cancel") {
      plan.enter(residueInput, "4");
      if (action === "edit")
        expect(
          JSON.parse(sessionStorage.getItem(key)!).form.numbers.expected_kettle_residual_volume,
        ).toBe("4");
    } else {
      plan.button("Discard changes")!.click();
      await vi.waitFor(() => expect(plan.input(residueInput)).toBeNull());
      expect(sessionStorage.getItem(key)).toBeNull();
    }
    const currentDraft = sessionStorage.getItem(key);
    readback.resolve();
    if (action !== "cancel") {
      await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
      expect(plan.input(residueInput).value).toBe("4");
    } else {
      await vi.waitFor(() =>
        expect(plan.button("Edit water preparation")).toMatchObject({ disabled: false }),
      );
    }

    submitted.resolve(null);
    await nextTick();
    expect(sessionStorage.getItem(key)).toBe(currentDraft);
    if (action !== "cancel") expect(plan.input(residueInput).value).toBe("4");
    else {
      plan.button("Edit water preparation")!.click();
      await vi.waitFor(() => expect(plan.input(residueInput)?.value).toBe("3"));
    }
    expect(plan.requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
    expect(plan.writes()).toEqual([
      expect.objectContaining({ expected_kettle_residual_volume: 3 }),
    ]);
  },
);

it.each(["dosed", "empty", "missing"] as const)(
  "reconciles an unacknowledged reviewed mineralization with %s additions",
  async (additions) => {
    const submitted = Promise.withResolvers<never>();
    const expected = {
      ...storedWater(),
      ...storedMineralization,
      ...(additions === "dosed"
        ? {}
        : {
            salt_additions: {},
            calculated_profiles_mg_l: { mash: { sulfate: 0 } },
          }),
    };
    const plan = planningReviewFixture("kettle-reviewed", "kettle-reviewed", 15, () => {
      plan.state.waterPlan = { ...expected };
      if (additions === "missing") delete plan.state.waterPlan.salt_additions;
      plan.state.savedResidual = 3;
      plan.state.batchRevision++;
      return submitted.promise;
    });
    plan.state.kettleResidualEnabled = true;
    plan.state.waterTargets = { sulfate: additions === "dosed" ? 50 : 0 };
    await plan.open();
    await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(1));
    plan.waterPreviews[0]!.resolve({
      confirmation: "reviewed",
      expected_water_plan: expected,
      doses_g_l: {},
      mash: null,
      sparge: null,
    });
    plan.enter(residueInput, "3");
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    const readsBeforeSave = plan.requests("brewery/batches/get").length;
    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    submitted.reject(new Error("Lost ACK"));
    if (additions === "missing") {
      await vi.waitFor(() => {
        expect(plan.requests("brewery/batches/get")).toHaveLength(readsBeforeSave + 1);
        expect(plan.input(residueInput)?.disabled).toBe(false);
      });
      expect(plan.input(residueInput).value).toBe("3");
    } else {
      await vi.waitFor(() => expect(plan.input(residueInput)).toBeNull());
    }
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        expected_kettle_residual_volume: 3,
        mineralization: expect.objectContaining({ confirmation: "reviewed" }),
      }),
    ]);
  },
);

it("keeps the submitted residue draft when write access disappears before the ACK", async () => {
  const submitted = Promise.withResolvers<null>();
  const user = "residue-rights";
  const plan = planningReviewFixture(user, "residue-rights", 15, () => submitted.promise);
  plan.state.kettleResidualEnabled = true;
  await plan.open();
  await vi.waitFor(() => expect(plan.input(residueInput)).toBeTruthy());
  plan.enter(residueInput, "3");
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
  const key = Object.keys(sessionStorage).find(
    (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
  )!;
  const before = sessionStorage.getItem(key);
  expect(before).toContain("expected_kettle_residual_volume");
  const card = plan.card();
  card.hass = { ...card.hass!, user: undefined };
  await vi.waitFor(() => expect(plan.input(residueInput)).toBeNull());
  submitted.resolve(null);
  await nextTick();
  expect(sessionStorage.getItem(key)).toBe(before);
  expect(plan.writes()).toHaveLength(1);
});

it("reopens and changes the absolute residue while the stored scale is outdated", async () => {
  const plan = planningReviewFixture("kettle-outdated", "kettle-outdated", 15, () => {
    plan.state.savedResidual = 1;
    plan.state.batchRevision++;
    return {};
  });
  plan.state.kettleResidualEnabled = true;
  plan.state.savedResidual = 3;
  plan.state.savedScale = 0.5;
  plan.state.scalingOutdated = true;
  plan.state.waterPlan = storedWater();
  await plan.open(true, "Edit water preparation");
  await vi.waitFor(() => expect(plan.input(residueInput)?.value).toBe("3"));
  expect(plan.root().textContent).toContain("Kettle volume after boil");
  expect(plan.root().textContent).toContain("Unavailable");
  plan.enter(residueInput, "1");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.input(residueInput)).toBeNull());
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      recipe_scale: 0.5,
      expected_kettle_residual_volume: 1,
    }),
  ]);
  expect(plan.previews).toHaveLength(0);
  plan.button("Edit water preparation")!.click();
  await vi.waitFor(() => expect(plan.input(residueInput)?.value).toBe("1"));
});

it.each([
  [15.2, 12, "0.8"],
  [16, 12.63, "0.842"],
])("shows a compact water plan for %s L of mash water", async (mash, summary, factor) => {
  const scale = mash / 19;
  const sparge = 15 * scale;
  const id = `precision-${mash}`;
  const plan = planningReviewFixture(id, id, 15, (request) => {
    plan.state.savedMash = request.mash_water_volume as number;
    plan.state.savedSparge = request.sparge_water_volume as number;
    plan.state.savedScale = request.recipe_scale as number;
    plan.state.batchRevision++;
    return {};
  });
  plan.state.basis = { mash: 19, sparge: 15 };
  plan.state.savedMash = mash;
  plan.state.savedSparge = sparge;
  plan.state.savedScale = scale;
  await plan.open(false);
  await vi.waitFor(() => {
    expect(plan.root().querySelector(".water-volumes div:nth-child(2) dd")?.textContent).toBe(
      `${summary} L`,
    );
    expect(plan.root().querySelector(".water-metrics")?.textContent).toContain(`×${factor}`);
  });
  const edit = plan.button("Add water preparation") ?? plan.button("Edit water preparation");
  edit!.click();
  await vi.waitFor(() =>
    expect(plan.input('input[id$="-sparge_water_volume"]')?.value).toBe(String(summary)),
  );
  expect(plan.writes()).toHaveLength(0);
  if (mash !== 16) return;

  await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
  plan.previews[0].resolve({
    recipe_revision: 1,
    recipe_scale: scale,
    volumes: { mash, sparge },
    original: stout.recipe,
    effective: stout.recipe,
  });
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const reads = () => plan.requests("brewery/batches/get");
  const count = reads().length;
  plan.confirm().click();
  await vi.waitFor(() => {
    expect(reads()).toHaveLength(count + 1);
    expect(plan.root().querySelector(".water-volumes div:nth-child(2) dd")?.textContent).toBe(
      "12.63 L",
    );
  });
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      type: "brewery/batches/set_water_volumes",
      batch_id: id,
      expected_revision: 10,
      mash_water_volume: 16,
      sparge_water_volume: sparge,
      recipe_scale: scale,
    }),
  ]);
  expect(await plan.lastRead()).toMatchObject({
    batch: { recipe_scale: scale },
    edit_form: { data: { sparge_water_volume: sparge } },
    revision: 11,
  });
  (plan.button("Add water preparation") ?? plan.button("Edit water preparation"))!.click();
  await vi.waitFor(() =>
    expect(plan.input('input[id$="-sparge_water_volume"]')?.value).toBe(String(summary)),
  );
});

it("tracks invalid raw water input in Masonry without a navigation session", async () => {
  const plan = planningReviewFixture("water-masonry", "water-masonry");
  plan.state.layout = "masonry";
  plan.state.savedMash = undefined;
  plan.state.language = "ru";
  plan.replace();
  const storage = vi.spyOn(sessionStorage, "setItem");
  onTestFinished(() => storage.mockRestore());
  await plan.open(true, "Добавить водоподготовку");
  const mash = 'input[id$="-mash_water_volume"]';
  const dirty = () => plan.root().querySelector(".water-dirty");
  await vi.waitFor(() => expect(plan.input(mash)?.value).toBe(""));
  expect(dirty()).toBeNull();

  plan.enter(mash, ",");
  await vi.waitFor(() => expect(dirty()?.textContent?.trim()).toBe("Есть несохранённые изменения"));
  expect(plan.input(mash).value).toBe(",");
  plan.enter(mash, "");
  await vi.waitFor(() => expect(dirty()).toBeNull());
  expect(plan.input(mash).value).toBe("");
  expect(plan.writes()).toHaveLength(0);
  expect(storage).not.toHaveBeenCalled();
});

it("compares restored raw water input with the latest confirmed plan", async () => {
  const save = Promise.withResolvers<never>();
  const plan = planningReviewFixture("water-dirty", "water-dirty", 15, () => save.promise);
  plan.state.savedMash = undefined;
  plan.state.language = "ru";
  plan.replace();
  await plan.open(true, "Добавить водоподготовку");
  const mash = 'input[id$="-mash_water_volume"]';
  const dirty = () => plan.root().querySelector(".water-dirty");
  await vi.waitFor(() => expect(plan.input(mash)?.value).toBe(""));
  expect(dirty()).toBeNull();
  plan.enter(mash, ",");
  await vi.waitFor(() => expect(dirty()).not.toBeNull());
  plan.replace();
  await vi.waitFor(() => {
    expect(plan.input(mash)?.value).toBe(",");
    expect(dirty()).not.toBeNull();
  });
  plan.enter(mash, "");
  await vi.waitFor(() => expect(dirty()).toBeNull());
  expect(plan.writes()).toHaveLength(0);

  plan.button("Отменить изменения")!.click();
  plan.state.savedMash = 23;
  plan.reconnect();
  await vi.waitFor(() =>
    expect(plan.button("Добавить водоподготовку")).toMatchObject({ disabled: false }),
  );
  plan.button("Добавить водоподготовку")!.click();
  await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("23"));
  expect(dirty()).toBeNull();
  plan.enter(mash, "2,125470");
  await vi.waitFor(() => expect(dirty()).not.toBeNull());
  const reads = plan.requests("brewery/batches/get").length;
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(true));
  plan.state.savedMash = 25;
  plan.state.batchRevision++;
  save.reject({ code: "planning_conflict" });
  await vi.waitFor(() => {
    expect(plan.requests("brewery/batches/get")).toHaveLength(reads + 1);
    expect(plan.confirm().disabled).toBe(false);
  });
  expect(plan.input(mash).value).toBe("2,125470");
  plan.enter(mash, "23");
  await nextTick();
  expect(dirty()).not.toBeNull();
  plan.enter(mash, "25");
  await vi.waitFor(() => expect(dirty()).toBeNull());
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      type: "brewery/batches/set_water_volumes",
      mash_water_volume: 2.12547,
    }),
  ]);
});

it("accepts only the latest automatic water preview after a failure and retry", async () => {
  const plan = planningReviewFixture("water-race", "water-race");
  plan.state.waterTargets = { sulfate: 50 };
  await plan.open();
  const reserve = 'input[id$="-sparge_water_reserve_volume"]';
  const reply = (confirmation: string, value: number) => ({
    confirmation,
    doses_g_l: {},
    mash: {
      masses_g: { calcium_chloride_dihydrate: value },
      concentrations_mg_l: { sulfate: 0 },
      deviations_mg_l: { sulfate: -50 },
    },
    sparge: null,
  });
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(1));
  plan.enter(reserve, "4.125");
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(2));
  plan.waterPreviews[1]!.reject(new Error("Preview unavailable"));
  await vi.waitFor(() => expect(plan.button("Retry")).toBeTruthy());
  expect(plan.confirm().disabled).toBe(true);
  expect(plan.writes()).toHaveLength(0);
  plan.button("Retry")!.click();
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(3));
  plan.waterPreviews[2]!.resolve(reply("current", 1.24));
  await vi.waitFor(() => {
    expect(plan.root().textContent).toContain("Outside tolerance");
    expect(plan.root().querySelector(".mineralization table")?.textContent).toContain("1.24");
    expect(plan.confirm().disabled).toBe(false);
  });
  plan.waterPreviews[0]!.resolve(reply("obsolete", 9.99));
  await nextTick();
  expect(plan.root().querySelector(".mineralization table")?.textContent).toContain("1.24");
  expect(plan.writes()).toHaveLength(0);
  plan.confirm().click();
  plan.confirm().click();
  await vi.waitFor(() =>
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        type: "brewery/batches/set_water_volumes",
        sparge_water_reserve_volume: 4.125,
        mineralization: {
          calculation: { preferred_forms: expect.any(Array) },
          confirmation: "current",
        },
      }),
    ]),
  );
});

it("tracks available potassium forms through revisions, reconnect and a late quote", async () => {
  const plan = planningReviewFixture("water-potassium", "water-potassium");
  plan.state.waterTargets = { sulfate: 50 };
  await plan.open();
  const salt = "potassium_bicarbonate";
  const checkbox = () =>
    [
      ...plan
        .root()
        .querySelectorAll<HTMLElement & { checked: boolean }>(".mineralization ha-checkbox"),
    ].find((field) => field.textContent?.trim() === "Potassium bicarbonate");
  async function check(revision: number, selected: boolean, visible: boolean) {
    await vi.waitFor(() => {
      const request = plan.requests("brewery/batches/preview_draft_water_plan").at(-1);
      expect(request?.expected_recipe_revision).toBe(revision);
      const forms = (request!.calculation as { preferred_forms: string[] }).preferred_forms;
      expect(forms.includes(salt)).toBe(selected);
      expect(!!checkbox()).toBe(visible);
      if (visible) expect(checkbox()?.checked).toBe(selected);
      expect(
        plan
          .root()
          .querySelector<HTMLElement & { header: string }>(".mineralization ha-expansion-panel")
          ?.header,
      ).toBe(`Salt forms selected: ${forms.length}`);
    });
  }
  function update(potassium?: number) {
    plan.state.waterTargets = { sulfate: 50, ...(potassium === undefined ? {} : { potassium }) };
    plan.state.revision++;
    plan.reconnect();
  }
  await check(1, false, false);
  update(0);
  await check(2, true, true);
  update(23);
  await check(3, true, true);
  checkbox()!.checked = false;
  checkbox()!.dispatchEvent(new Event("change"));
  await check(3, false, true);
  update();
  await check(4, false, false);
  update(0);
  await check(5, false, true);
  plan.waterPreviews[0]!.resolve({
    confirmation: "obsolete",
    doses_g_l: {},
    mash: null,
    sparge: null,
  });
  await nextTick();
  expect(plan.confirm().disabled).toBe(true);
  expect(plan.writes()).toHaveLength(0);
});

it("restores ordered salt preferences and parks selected KHCO₃ until available", async () => {
  const user = "water-potassium-restore";
  const scope = sessionKey(user, location.pathname, "brewery-card");
  const key = `ha-brewery/planning:${JSON.stringify([1, scope, "water", user])}`;
  const forms = [
    "calcium_chloride_anhydrous",
    "potassium_bicarbonate",
    "calcium_chloride_dihydrate",
  ];
  sessionStorage.setItem(key, JSON.stringify({ mineralization: { forms } }));
  onTestFinished(() => sessionStorage.removeItem(key));
  const plan = planningReviewFixture(user, user);
  plan.state.waterTargets = { sulfate: 50 };
  await plan.open(false);
  const preview = () => plan.requests("brewery/batches/preview_draft_water_plan").at(-1);
  await vi.waitFor(() =>
    expect(preview()?.calculation).toEqual({ preferred_forms: [forms[0], forms[2]] }),
  );
  plan.state.waterTargets = { sulfate: 50, potassium: 0 };
  plan.state.revision++;
  plan.reconnect();
  await vi.waitFor(() => expect(preview()?.calculation).toEqual({ preferred_forms: forms }));
  expect(plan.writes()).toHaveLength(0);
});

it("discards a preview on reconnect and keeps volume edits on local cancellation", async () => {
  const plan = planningReviewFixture("water-cancel", "water-cancel");
  plan.state.waterTargets = { sulfate: 50 };
  await plan.open();
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(1));
  const reserve = 'input[id$="-sparge_water_reserve_volume"]';
  plan.enter(reserve, "4.125");
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(2));
  plan.reconnect();
  plan.waterPreviews[1]!.resolve({ confirmation: "obsolete", doses_g_l: {} });
  await vi.waitFor(() => expect(plan.waterPreviews).toHaveLength(3));
  expect(plan.confirm().disabled).toBe(true);
  plan.button("Cancel mineralization editing")!.click();
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  expect(plan.input(reserve).value).toBe("4.125");
  expect(plan.writes()).toHaveLength(0);
  plan.button("Discard changes")!.click();
  await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
  expect(plan.writes()).toHaveLength(0);
});

it.each(["unchanged", "cancelled", "removed"])(
  "saves legacy salt additions without a target only according to explicit removal (%s)",
  async (action) => {
    const plan = planningReviewFixture(`legacy-${action}`, `legacy-${action}`);
    plan.state.legacySalts = true;
    await plan.open(true, "Edit water preparation");
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
    expect(plan.root().textContent).toContain("Calcium chloride dihydrate");
    expect(plan.waterPreviews).toHaveLength(0);
    if (action !== "unchanged") {
      plan.button("Remove salt additions")!.click();
      await vi.waitFor(() => expect(plan.root().textContent).toContain("Saving will remove"));
      if (action === "cancelled") {
        plan.button("Cancel")!.click();
        await vi.waitFor(() => expect(plan.button("Remove salt additions")).toBeTruthy());
      }
    }
    expect(plan.writes()).toHaveLength(0);
    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    expect(plan.writes()[0]).toMatchObject({
      mash_water_volume: 23,
      sparge_water_volume: 15,
      sparge_water_reserve_volume: 2,
    });
    if (action === "removed") expect(plan.writes()[0]?.mineralization).toBeNull();
    else expect(plan.writes()[0]).not.toHaveProperty("mineralization");
  },
);

it.each(["correction", "restore"] as const)(
  "keeps an incompatible sparge input through card replacement until explicit %s",
  async (action) => {
    const batchId = `review-zero-sparge-${action}`;
    const plan = planningReviewFixture(`review-invalid-anchor-${action}`, batchId, 0);
    const mash = 'input[id$="-mash_water_volume"]';
    const sparge = 'input[id$="-sparge_water_volume"]';
    const scaledReply = (revision: number, mash: number, scale: number) => ({
      recipe_revision: revision,
      recipe_scale: scale,
      volumes: { mash, sparge: 0 },
      original: stout.recipe,
      effective: stout.recipe,
    });
    const blocked = () => {
      expect(plan.root().textContent).toContain("This recipe or water input cannot be scaled");
      expect(plan.input(mash)?.value).toBe("11,500");
      expect(plan.input(sparge)?.value).toBe("1,25");
      expect(plan.button("Retry")).toBeUndefined();
      expect(plan.confirm().disabled).toBe(true);
      expect(plan.previews).toHaveLength(2);
      plan.confirm().click();
      expect(plan.writes()).toHaveLength(0);
    };
    await plan.open();
    await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
    plan.scaling(true);
    await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
    plan.previews[0].resolve(scaledReply(1, 23, 1));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    plan.enter(mash, "11,500");
    await vi.waitFor(() => expect(plan.previews).toHaveLength(2));
    plan.previews[1].resolve(scaledReply(1, 11.5, 0.5));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));

    plan.enter(sparge, "1,25");
    await vi.waitFor(blocked);
    plan.state.revision = 2;
    plan.state.batchRevision = 11;
    plan.replace();
    await vi.waitFor(blocked);
    plan.enter('input[id$="-sparge_water_reserve_volume"]', "2,125470");
    await vi.waitFor(blocked);
    if (action === "restore") plan.button("Restore original water volumes")!.click();
    else plan.enter(sparge, "0");
    await vi.waitFor(() => expect(plan.previews).toHaveLength(3));
    expect(plan.requests("brewery/batches/preview_scaling").at(-1)).toMatchObject({
      batch_id: batchId,
      expected_revision: 11,
      anchor: action === "restore" ? "restore" : "mash",
      volume: 11.5,
    });
    expect(plan.writes()).toHaveLength(0);
    const restored = action === "restore";
    plan.previews[2].resolve(scaledReply(2, restored ? 23 : 11.5, restored ? 1 : 0.5));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    expect(plan.input(mash).value).toBe(restored ? "23" : "11,500");
    expect(plan.input(sparge).value).toBe("0");
    plan.confirm().click();
    expect(plan.writes()).toEqual([
      expect.objectContaining({
        type: "brewery/batches/set_water_volumes",
        expected_revision: 11,
        expected_recipe_revision: 2,
        mash_water_volume: restored ? 23 : 11.5,
        sparge_water_volume: 0,
        sparge_water_reserve_volume: 2.12547,
      }),
    ]);
  },
);

it.each(
  [false, true].flatMap((restore) =>
    [false, true].map((refused) => ({
      restore,
      refused,
      scenario: `water edit, ${restore ? "original volumes" : "manual preview"}, ${refused ? "refused" : "pending"}`,
    })),
  ),
)("restores the preview requirement for $scenario", async ({ restore, refused, scenario }) => {
  const batchId = "review-water";
  const plan = planningReviewFixture(scenario, batchId);
  const reply = (revision: number, withVolumes: boolean) => ({
    recipe_revision: revision,
    recipe_scale: 1,
    ...(withVolumes ? { volumes: { mash: 23, sparge: 15 } } : {}),
    original: stout.recipe,
    effective: stout.recipe,
  });
  const restoreLabel = "Restore original water volumes";
  const error = "This recipe or water input cannot be scaled";
  await plan.open();
  await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(false));
  const reserve = 'input[id$="-sparge_water_reserve_volume"]';
  const sparge = 'input[id$="-sparge_water_volume"]';
  plan.enter(reserve, "2,125470");
  if (restore) {
    plan.button(restoreLabel)!.click();
  } else {
    plan.scaling(true);
    await vi.waitFor(() => expect(plan.previews).toHaveLength(1));
    plan.previews[0].resolve(reply(1, true));
    await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
    plan.enter(sparge, "15,000");
    plan.scaling(false);
  }
  const oldCount = restore ? 1 : 2;
  await vi.waitFor(() => expect(plan.previews).toHaveLength(oldCount));
  if (refused) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    plan.previews.at(-1)!.reject(new Error("refused"));
    await vi.waitFor(() => expect(plan.root().textContent).toContain(error));
  }
  plan.state.revision = 2;
  plan.state.batchRevision = 11;
  plan.replace();
  await vi.waitFor(() => expect(plan.confirm()?.disabled).toBe(true));
  if (refused) {
    await vi.waitFor(() => expect(plan.root().textContent).toContain(error));
    expect(plan.previews).toHaveLength(oldCount);
    plan.reconnect();
    await vi.waitFor(() => expect(plan.requests("brewery/batches/get")).toHaveLength(3));
    expect(plan.previews).toHaveLength(oldCount);
    plan.button(restore ? restoreLabel : "Retry")!.click();
  }
  await vi.waitFor(() => expect(plan.previews).toHaveLength(oldCount + 1));
  expect(plan.requests("brewery/batches/preview_scaling").at(-1)).toMatchObject({
    enabled: false,
    anchor: restore ? "restore" : "manual",
    expected_recipe_revision: 2,
    batch_id: batchId,
    expected_revision: 11,
  });
  expect(plan.confirm().disabled).toBe(true);
  expect(plan.writes()).toHaveLength(0);
  plan.previews.at(-1)!.resolve(reply(2, restore));
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  expect(plan.input(reserve).value).toBe("2,125470");
  if (!restore) expect(plan.input(sparge).value).toBe("15,000");
  expect(plan.writes()).toHaveLength(0);
  plan.confirm().click();
  expect(plan.writes()).toEqual([
    expect.objectContaining({
      expected_recipe_revision: 2,
      sparge_water_reserve_volume: 2.12547,
      batch_id: batchId,
      expected_revision: 11,
    }),
  ]);
});

it("keeps the water form during replacement and ignores a late refresh failure", async () => {
  const plan = planningReviewFixture("handoff-water", "saved-batch");
  const field = 'input[id$="-mash_water_volume"]';
  await plan.open();
  await vi.waitFor(() => expect(plan.input(field)).toBeTruthy());
  plan.enter(field, "24");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const editor = plan.input(field);
  const read = Promise.withResolvers<void>();
  plan.state.readGate = read.promise;
  const before = plan.requests("brewery/batches/get").length;
  plan.reconnect();
  await vi.waitFor(() => expect(plan.requests("brewery/batches/get")).toHaveLength(before + 1));
  plan.state.readGate = undefined;
  plan.replace();
  await vi.waitFor(() => expect(plan.requests("brewery/batches/get")).toHaveLength(before + 2));
  expect(plan.input(field)).toBe(editor);
  expect(editor.value).toBe("24");
  expect(plan.root().getElementById("batch-tab-technology")?.getAttribute("aria-selected")).toBe(
    "true",
  );
  expect(plan.root().querySelector(".initial")).toBeNull();
  read.reject({ code: "batch_not_found" });
  await nextTick();
  expect(plan.input(field)).toBe(editor);
  expect(plan.writes()).toHaveLength(0);
});

it.each([
  "reattach",
  "expiry before ACK",
  "expiry after ACK",
  "replacement before ACK",
  "replacement after ACK",
  "competing edit",
])("clears only the submitted volume draft on successful ACK across %s", async (scenario) => {
  const submitted = Promise.withResolvers<null>();
  const user = `volume-ack-${scenario}`;
  const plan = planningReviewFixture(user, "saved-batch", 15, () => submitted.promise);
  const mash = 'input[id$="-mash_water_volume"]';
  const storedDraftKey = () =>
    Object.keys(sessionStorage).find(
      (key) => key.startsWith("ha-brewery/planning:") && key.includes(user),
    );
  await plan.open();
  await vi.waitFor(() => expect(plan.input(mash)).toBeTruthy());
  plan.enter(mash, "24");
  await vi.waitFor(() => expect(plan.confirm().disabled).toBe(false));
  const key = storedDraftKey()!;
  expect(sessionStorage.getItem(key)).toContain("24");
  plan.confirm().click();
  await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));

  const card = plan.card();
  const timers = vi.spyOn(window, "setTimeout");
  onTestFinished(() => timers.mockRestore());
  card.remove();
  const expire = timers.mock.calls.find(([, delay]) => delay === 300_000)?.[0] as () => void;
  expect(expire).toBeTypeOf("function");
  if (scenario === "expiry before ACK") {
    expire();
    expect(card.shadowRoot!.querySelector("section")).toBeNull();
  }
  if (scenario === "replacement before ACK" || scenario === "competing edit") {
    if (scenario === "competing edit") expire();
    plan.replace();
    await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
    if (scenario === "competing edit") {
      const old = sessionStorage.getItem(key);
      plan.enter(mash, "25");
      await nextTick();
      plan.enter(mash, "24");
      await vi.waitFor(() => {
        expect(sessionStorage.getItem(key)).not.toBe(old);
        expect(JSON.parse(sessionStorage.getItem(key)!).form.numbers.mash_water_volume).toBe("24");
      });
    }
  }

  const beforeAck = sessionStorage.getItem(key);
  submitted.resolve(null);
  await vi.waitFor(() =>
    expect(sessionStorage.getItem(key)).toBe(scenario === "competing edit" ? beforeAck : null),
  );
  if (scenario === "replacement before ACK") {
    await vi.waitFor(() => expect(plan.input(mash)).toBeNull());
  }
  if (scenario === "reattach") {
    document.body.append(card);
    await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
    expect(plan.input(mash)).toBeNull();
  }
  if (scenario === "expiry after ACK") {
    expire();
    expect(card.shadowRoot!.querySelector("section")).toBeNull();
  }
  plan.replace();
  await vi.waitFor(() => expect(plan.root().getElementById("batch-tab-technology")).toBeTruthy());
  if (scenario === "competing edit") {
    await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
  } else {
    await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
    expect(plan.input(mash)).toBeNull();
  }
  expect(plan.writes()).toHaveLength(1);
});

it.each(["derived focus", "competing edit"] as const)(
  "settles an unversioned volume draft across cold replacement with %s",
  async (change) => {
    const submitted = Promise.withResolvers<null>();
    const user = `legacy-water-ack-${change}`;
    const batch = "saved-batch";
    const scope = sessionKey(user, location.pathname, "brewery-card");
    const key = `ha-brewery/planning:${JSON.stringify([1, scope, "water", batch])}`;
    const legacy = JSON.stringify({
      form: { edits: { mash_water_volume: 24 }, numbers: { mash_water_volume: "24" } },
    });
    sessionStorage.setItem(key, legacy);
    onTestFinished(() => sessionStorage.removeItem(key));

    const plan = planningReviewFixture(user, batch, 15, () => submitted.promise);
    const mash = 'input[id$="-mash_water_volume"]';
    await plan.open(false);
    await vi.waitFor(() => {
      expect(plan.input(mash)?.value).toBe("24");
      expect(plan.confirm()?.disabled).toBe(false);
    });
    expect(sessionStorage.getItem(key)).toBe(legacy);
    expect(plan.previews).toHaveLength(0);

    plan.confirm().click();
    await vi.waitFor(() => expect(plan.writes()).toHaveLength(1));
    expect(plan.writes()[0]).toMatchObject({ mash_water_volume: 24 });
    const accepted = JSON.parse(sessionStorage.getItem(key)!);

    plan.replace(undefined, true);
    await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
    plan.input(mash).dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await vi.waitFor(() =>
      expect(JSON.parse(sessionStorage.getItem(key)!).focus).toBe("mash_water_volume"),
    );
    expect(JSON.parse(sessionStorage.getItem(key)!).version).toBe(accepted.version);

    if (change === "competing edit") {
      plan.enter(mash, "25");
      const intermediate = JSON.parse(sessionStorage.getItem(key)!).version;
      expect(intermediate).not.toBe(accepted.version);
      await nextTick();
      plan.enter(mash, "24");
      await vi.waitFor(() => {
        const current = JSON.parse(sessionStorage.getItem(key)!);
        expect(current.form.numbers.mash_water_volume).toBe("24");
        expect(current.version).not.toBe(intermediate);
        expect(current.version).not.toBe(accepted.version);
      });
    }
    const beforeAck = sessionStorage.getItem(key);
    submitted.resolve(null);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(accepted.version).toEqual(expect.any(String));
    expect(sessionStorage.getItem(key)).toBe(change === "competing edit" ? beforeAck : null);

    plan.replace(undefined, true);
    await vi.waitFor(() => expect(plan.root().getElementById("batch-tab-technology")).toBeTruthy());
    if (change === "competing edit") {
      await vi.waitFor(() => expect(plan.input(mash)?.value).toBe("24"));
    } else {
      await vi.waitFor(() => expect(plan.button("Add water preparation")).toBeTruthy());
      expect(plan.input(mash)).toBeNull();
    }
    expect(plan.writes()).toHaveLength(1);
  },
);
