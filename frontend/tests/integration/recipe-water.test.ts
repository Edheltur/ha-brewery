// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, vi } from "vitest";
import { nextTick } from "vue";
import meadWaterProfiles from "../../../custom_components/brewery/data/mead_water_profiles.json";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { installBreweryCardFixture, type ExpansionPanel } from "../fixtures/brewery-card";
import { mountCatalog, recipeEntry, stout } from "../fixtures/brewery-card-helpers";

installBreweryCardFixture();

function waterConnection(connected = true) {
  return Object.assign(new EventTarget(), {
    connected,
    subscribeMessage: vi.fn(async () => async () => {}),
  });
}

async function mountWaterProfileEditor(
  write?: (message: unknown, commit: () => void) => Promise<unknown>,
  options: {
    duplicateAuthor?: boolean;
    mead?: true | "M1A" | "M1B" | "M1C";
    extract?: boolean;
    noTarget?: boolean;
    nonAdmin?: boolean;
    custom?: boolean;
    qaProfile?: boolean;
    userId?: string;
    diagnose?: (request: number) => Record<string, number> | Promise<Record<string, number>>;
    readBack?: () => Promise<void>;
    connection?: HomeAssistant["connection"];
  } = {},
) {
  const author = {
    name: "Sparge water",
    values: { sulfate: 40.5, sodium: 0, ...(options.mead ? { potassium: 23 } : {}) },
    diagnostics: {},
  };
  const meadStyle = typeof options.mead === "string" ? options.mead : undefined;
  const recipe = {
    ...stout,
    ...(options.mead && {
      bjcp_style: meadStyle && {
        family: "mead",
        edition: 2026,
        code: meadStyle,
        name: { M1A: "Dry Mead", M1B: "Semi-Sweet Mead", M1C: "Sweet Mead" }[meadStyle],
      },
    }),
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        ...(options.mead ? { type: "mead" } : options.extract ? { type: "extract" } : {}),
        ingredients: {
          fermentable_additions: [
            { ...stout.recipe.beerjson.ingredients.fermentable_additions[0], type: "grain" },
          ],
        },
      },
    },
    water: {
      targets: options.noTarget
        ? {}
        : options.qaProfile
          ? { calcium: 60, magnesium: 5, sodium: 10, chloride: 75, sulfate: 45, bicarbonate: 20 }
          : options.custom
            ? { sodium: 0, sulfate: 40.5 }
            : { sulfate: 150, chloride: 50, calcium: 80.005 },
      author: options.duplicateAuthor
        ? [author, { ...author, values: { sulfate: 42, sodium: 0 } }]
        : [author],
      catalog: [
        ...(options.mead
          ? meadWaterProfiles.profiles.map(({ name, bjcp_styles, ions }) => ({
              name,
              kind: "functional",
              styles: [],
              diagnostics: {},
              values: ions.values,
              ...(meadStyle && bjcp_styles.includes(meadStyle) ? { matches_style: true } : {}),
            }))
          : options.extract
            ? []
            : [
                {
                  name: "pale_hoppy",
                  kind: "functional",
                  styles: [],
                  diagnostics: { ratio: 3, chloride_sulfate: 200 },
                  values: { sulfate: 150, chloride: 50, calcium: 80 },
                  matches_style: true,
                },
              ]),
        {
          name: "pilsen",
          kind: "historical",
          styles:
            options.mead || options.extract
              ? []
              : [{ edition: 2021, code: "3A", name: "Czech Pale Lager" }],
          diagnostics:
            options.mead || options.extract
              ? {}
              : { total: 817, alkalinity: 10.722, chloride_sulfate: 700 },
          values: {
            calcium: 51,
            magnesium: 5,
            sodium: 0,
            chloride: 0,
            sulfate: 700,
            bicarbonate: 61,
          },
        },
        ...(options.extract
          ? [
              {
                name: "extract_e00",
                kind: "functional",
                styles: [],
                values: {
                  calcium: 0,
                  magnesium: 0,
                  sodium: 0,
                  chloride: 0,
                  sulfate: 0,
                  bicarbonate: 0,
                },
                diagnostics: {},
                matches_style: false,
              },
            ]
          : []),
      ],
    },
  };
  const firstDiagnosis = Promise.withResolvers<Record<string, number>>();
  let diagnosisCount = 0;
  let saved = recipe;
  const replaceWater = () => {
    saved = {
      ...recipe,
      revision: 2,
      water: { ...recipe.water, targets: { calcium: 99, sulfate: 150, chloride: 50 } },
    };
  };
  const callWS = vi.fn(async (message: { type: string; values?: Record<string, number> }) => {
    switch (message.type) {
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/list":
        return [recipeEntry(recipe)];
      case "brewery/recipes/get":
        if (saved !== recipe) await options.readBack?.();
        return saved;
      case "brewery/recipes/diagnose_water_targets":
        diagnosisCount++;
        return options.diagnose
          ? options.diagnose(diagnosisCount)
          : diagnosisCount === 1
            ? firstDiagnosis.promise
            : { sulfate: 30 };
      case "brewery/recipes/set_water_targets": {
        const commit = () => {
          saved = {
            ...recipe,
            revision: 2,
            water: { ...recipe.water, targets: message.values! },
            recipe: {
              ...recipe.recipe,
            },
          };
        };
        if (write) await write(message, commit);
        commit();
        return saved;
      }
    }
  });
  const card = mountCatalog(
    callWS as HomeAssistant["callWS"],
    !options.nonAdmin,
    undefined,
    options.connection,
  );
  if (options.userId) {
    card.setConfig({ navigation_history: false });
    card.hass = {
      language: "en",
      callWS: callWS as HomeAssistant["callWS"],
      user: { id: options.userId, is_admin: !options.nonAdmin },
      connection: options.connection,
    };
  }
  const root = card.shadowRoot!;
  await waitForUi(() => root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click());
  const editor = await waitForUi(() => {
    const section = root.querySelector<HTMLElement>(".recipe-water");
    expect(section).toBeTruthy();
    return section!;
  });
  const overview = () => editor.querySelector(".profile-overview");
  const toggle = () =>
    editor.querySelector<HTMLElementTagNameMap["ha-button"]>(
      ".profile-heading > :is(ha-button, ha-icon-button)",
    )!;
  const actions = root.querySelector(".planning-actions")!;
  expect(editor.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(root.querySelector("ha-expansion-panel:has(> .row)")).toBeNull();
  const expand = async (expanded: boolean) => {
    toggle().click();
    await nextTick();
    expect(toggle().getAttribute("aria-expanded")).toBe(String(expanded));
  };
  const tab = async (label: string) => {
    const button = await waitForUi(() => {
      const match = [...editor.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (tab) => tab.textContent?.trim() === label,
      );
      expect(match).toBeTruthy();
      return match!;
    });
    button.click();
    await nextTick();
  };
  const saveButton = () =>
    editor.querySelector(
      ".actions ha-button[appearance=filled]",
    ) as HTMLElementTagNameMap["ha-button"];
  const save = async () => {
    saveButton().click();
    await nextTick();
  };
  const requests = (suffix: string) =>
    callWS.mock.calls.filter(([message]) => message.type.endsWith(suffix));
  const choose = async (index: number) => {
    editor.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index].click();
    await nextTick();
  };
  const input = (index: number) =>
    editor.querySelectorAll<HTMLInputElement>('input[type="text"]')[index];
  return {
    card,
    callWS: callWS as HomeAssistant["callWS"],
    recipe,
    editor,
    overview,
    toggle,
    expand,
    tab,
    save,
    saveButton,
    requests,
    choose,
    input,
    replaceWater,
    firstDiagnosis,
  };
}

it("keeps extract water unset until the reverse-osmosis profile is explicitly saved", async () => {
  const { card, callWS, editor, overview, expand, choose, save, requests } =
    await mountWaterProfileEditor(undefined, { extract: true, noTarget: true });
  expect(overview()?.textContent).toContain("Not set");
  expect(editor.textContent).toContain("start with reverse-osmosis water");
  await expand(true);
  expect(editor.querySelector(".matrix")).toBeNull();
  expect(editor.querySelector('input[type="radio"]:checked')).toBeNull();
  expect(requests("set_water_targets")).toHaveLength(0);
  await choose(0);
  expect(requests("set_water_targets")).toHaveLength(0);
  await save();
  await waitForUi(() => expect(overview()?.textContent).toContain("Reverse osmosis"));
  expect(requests("set_water_targets")).toEqual([
    [
      expect.objectContaining({
        expected_revision: 1,
        values: { calcium: 0, magnesium: 0, sodium: 0, chloride: 0, sulfate: 0, bicarbonate: 0 },
      }),
    ],
  ]);
  card.hass = { language: "ru", callWS, user: { is_admin: true } };
  await waitForUi(() => expect(overview()?.textContent).toContain("Осмос"));
});

it.each(["saved", "newly selected"])(
  "uses author water instead of the %s target",
  async (start) => {
    const { recipe, editor, expand, tab, save, requests, choose, input, firstDiagnosis } =
      await mountWaterProfileEditor();
    await expand(true);
    expect(editor.querySelector(".profile-summary dd")?.textContent).toBe("80.005");
    expect(editor.querySelector(".profile-summary")?.textContent?.match(/mg\/l/g)).toHaveLength(1);
    if (start === "newly selected") {
      await tab("History");
      await choose(0);
    }
    await tab("Custom");
    expect(input(0).value).toBe(start === "saved" ? "80.005" : "51");
    expect(editor.querySelector(".author ha-select")).toBeNull();
    expect(editor.querySelector(".author")?.textContent).toContain("Sparge water");
    expect([...editor.querySelectorAll(".author-preview dd")].map((e) => e.textContent)).toContain(
      "0",
    );
    expect(editor.querySelector(".author-preview")?.textContent).toContain("—");
    const useAuthor = editor.querySelector<HTMLElement>(".author-preview ha-button")!;
    const heading = editor.querySelector<HTMLElement>(".target-heading")!;
    const customTab = editor.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    const root = editor.getRootNode() as ShadowRoot;
    const initialFocus = start === "saved" ? useAuthor : customTab;
    initialFocus.focus();
    expect(root.activeElement).toBe(initialFocus);
    useAuthor.click();
    await nextTick();
    expect(heading.hasAttribute("tabindex")).toBe(false);
    expect(root.activeElement).toBe(customTab);
    expect(input(0).value).toBe("");
    expect(input(2).value).toBe("0");
    expect(input(4).value).toBe("40.5");
    expect(editor.querySelector(".author-preview")).toBeNull();
    await waitForUi(() => expect(requests("/diagnose_water_targets")).toHaveLength(1));

    if (start === "newly selected") {
      const sulfate = input(4);
      sulfate.focus();
      sulfate.value = "120,5";
      sulfate.setSelectionRange(3, 3);
      sulfate.dispatchEvent(new Event("input"));
      await waitForUi(() =>
        expect(editor.querySelector(".diagnosis")?.textContent).toContain("Outside tolerance"),
      );
      expect(editor.querySelector(".author-preview")).toBeTruthy();
      expect(input(4)).toBe(sulfate);
      expect(root.activeElement).toBe(sulfate);
      expect(sulfate.selectionStart).toBe(3);
      firstDiagnosis.resolve({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(editor.querySelector(".diagnosis")?.textContent).toContain("Outside tolerance");
    }
    expect(requests("/set_water_targets")).toHaveLength(0);
    await save();
    const values = { sodium: 0, sulfate: start === "saved" ? 40.5 : 120.5 };
    await waitForUi(() => expect(requests("/set_water_targets")).toHaveLength(1));
    expect(requests("/set_water_targets")[0][0]).toEqual({
      type: "brewery/recipes/set_water_targets",
      recipe_id: recipe.recipe.id,
      expected_revision: recipe.revision,
      values,
    });
    await waitForUi(() => expect(editor.querySelector("form")).toBeNull());
    await expand(true);
    expect(input(2).value).toBe("0");
    expect(input(4).value).toBe(String(values.sulfate));
  },
);

it("shows no description gap before choosing a science water target", async () => {
  const { editor, expand, choose, requests } = await mountWaterProfileEditor(undefined, {
    noTarget: true,
  });
  await expand(true);
  expect(editor.querySelector(".summary-description")).toBeNull();
  await choose(0);
  expect(editor.querySelector(".summary-description")).toBeTruthy();
  expect(requests("/set_water_targets")).toHaveLength(0);
});

it.each(["keyboard", "touch", "focus moved"] as const)(
  "applies the second same-name author composition with %s activation",
  async (activation) => {
    const { editor, expand, tab, input, requests } = await mountWaterProfileEditor(undefined, {
      duplicateAuthor: true,
    });
    await expand(true);
    await tab("Custom");
    const selector = editor.querySelector<HTMLElement & { options: { label: string }[] }>(
      ".author ha-select",
    )!;
    expect(selector.options.map(({ label }) => label)).toEqual([
      "Sparge water (1)",
      "Sparge water (2)",
    ]);
    selector.dispatchEvent(new CustomEvent("selected", { detail: { value: 1 } }));
    await nextTick();
    const button = editor.querySelector<HTMLElement>(".author-preview ha-button")!;
    const customTab = editor.querySelector<HTMLElement>('ha-tab-group-tab[panel="custom"]')!;
    const root = editor.getRootNode() as ShadowRoot;
    const field = input(0);
    button.focus();
    if (activation === "focus moved") field.focus();
    button.dispatchEvent(
      new PointerEvent("click", {
        bubbles: true,
        detail: activation === "touch" ? 1 : 0,
        pointerType: activation === "touch" ? "touch" : "",
      }),
    );
    await nextTick();
    const expectedFocus = { keyboard: customTab, touch: null, "focus moved": field };
    expect(root.activeElement).toBe(expectedFocus[activation]);
    expect(editor.querySelector(".author-preview")).toBeNull();
    expect(input(4).value).toBe("42");
    expect(requests("/set_water_targets")).toHaveLength(0);
  },
);

it("retains raw water input during tab visits and replaces it on explicit profile choice", async () => {
  const { editor, expand, tab, save, saveButton, choose, input, requests } =
    await mountWaterProfileEditor();
  await expand(true);
  await tab("History");
  await save();
  expect(requests("/set_water_targets")).toHaveLength(0);

  await expand(true);
  await tab("Custom");
  expect(input(0).value).toBe("80.005");
  input(4).value = ",";
  input(4).dispatchEvent(new Event("input"));
  await nextTick();
  input(4).dispatchEvent(new Event("focusout", { bubbles: true }));
  await nextTick();
  expect(input(4).closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(
    "Enter a number",
  );
  input(4).value = "-1";
  input(4).dispatchEvent(new Event("input"));
  await nextTick();
  expect(input(4).closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(
    "At least 0 mg/l",
  );
  input(4).value = ",";
  input(4).dispatchEvent(new Event("input"));
  for (const name of ["Science", "History"]) {
    await tab(name);
    expect(saveButton().disabled).toBe(true);
    expect(editor.querySelector(".save-reason")?.textContent).toContain("Check the concentrations");
    await save();
    editor.querySelector<HTMLElement>(".save-reason ha-button")!.click();
    await waitForUi(() =>
      expect((input(4).getRootNode() as ShadowRoot).activeElement).toBe(input(4)),
    );
    expect(input(4).value).toBe(",");
    expect(input(4).getAttribute("aria-invalid")).toBe("true");
  }
  expect(requests("/set_water_targets")).toHaveLength(0);

  await tab("History");
  await choose(0);
  expect(editor.querySelector(".save-reason")).toBeNull();
  expect(saveButton().disabled).toBe(false);
  await tab("Custom");
  expect(input(0).value).toBe("51");
  expect(input(4).value).toBe("700");
  expect(requests("/diagnose_water_targets")).toHaveLength(0);
  input(4).value = "120,5";
  input(4).dispatchEvent(new Event("input"));
  await tab("Science");
  await save();
  await waitForUi(() => expect(requests("/set_water_targets")).toHaveLength(1));
  expect(requests("/set_water_targets")[0][0].values).toEqual({
    calcium: 51,
    magnesium: 5,
    sodium: 0,
    chloride: 0,
    sulfate: 120.5,
    bicarbonate: 61,
  });
});

it("saves only the ions of the explicitly selected replacement water profile", async () => {
  const { recipe, expand, tab, choose, save, requests } = await mountWaterProfileEditor();
  await expand(true);
  await tab("History");
  await choose(0);
  await tab("Science");
  await choose(0);
  await save();
  await waitForUi(() =>
    expect(requests("/set_water_targets")[0]?.[0]).toEqual({
      type: "brewery/recipes/set_water_targets",
      recipe_id: recipe.recipe.id,
      expected_revision: recipe.revision,
      values: { calcium: 80, sulfate: 150, chloride: 50 },
    }),
  );
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it.each([
  [{ nonAdmin: true }, "Pale hoppy", ["80.005", "—", "—", "50", "150", "—"]],
  [{ nonAdmin: true, custom: true }, "Custom composition", ["—", "—", "0", "—", "40.5", "—"]],
  [{ nonAdmin: true, noTarget: true }, "Not set", []],
] as const)(
  "shows saved goals and editing actions to a non-admin",
  async (options, title, values) => {
    const { overview, toggle, requests } = await mountWaterProfileEditor(undefined, options);
    expect(overview()?.textContent).toContain(title);
    expect([...overview()!.querySelectorAll("dd")].map((item) => item.textContent)).toEqual(values);
    expect(toggle()).toBeTruthy();
    expect(requests("/set_water_targets")).toHaveLength(0);
  },
);

it("retains a collapsed invalid water draft until explicit cancellation", async () => {
  const { card, callWS, editor, overview, toggle, expand, tab, input, requests } =
    await mountWaterProfileEditor(undefined, { duplicateAuthor: true });
  await expand(true);
  await tab("Custom");
  const sulfate = input(4);
  sulfate.value = ",";
  sulfate.dispatchEvent(new Event("input"));
  const author = editor.querySelector<HTMLElement & { value: number }>(".author ha-select")!;
  author.dispatchEvent(new CustomEvent("selected", { detail: { value: 1 } }));
  await nextTick();
  await expand(false);
  expect(editor.querySelector("[hidden][inert] form")).toBeTruthy();
  expect(overview()?.textContent).toContain("80.005");
  expect(overview()?.textContent).toContain("There are unsaved changes");
  card.hass = { callWS, language: "ru", user: { is_admin: true } };
  await nextTick();
  await expand(true);
  expect(overview()).toBeNull();
  expect(input(4)).toBe(sulfate);
  expect(sulfate.value).toBe(",");
  expect(author.value).toBe(1);
  editor.querySelector<HTMLElement>(".actions ha-button[appearance=plain]")!.click();
  await nextTick();
  await waitForUi(() => expect((editor.getRootNode() as ShadowRoot).activeElement).toBe(toggle()));
  await expand(true);
  expect(input(4)).toBeUndefined();
  await tab("Свой");
  expect(input(4).value).toBe("150");
  expect(requests("/set_water_targets")).toHaveLength(0);
});

it("retains a rejected water draft and waits for a fresh read after explicit retry", async () => {
  const reply = Promise.withResolvers<void>();
  const readBack = Promise.withResolvers<void>();
  const write = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValueOnce(undefined);
  const { editor, overview, toggle, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(write, { readBack: () => readBack.promise });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  expect(saveButton().disabled).toBe(true);
  expect(toggle().disabled).toBe(true);
  await save();
  expect(write).toHaveBeenCalledTimes(1);
  reply.reject({ code: "invalid_water_targets" });
  await waitForUi(() => expect(editor.querySelector("[role=alert]")).toBeTruthy());
  expect(saveButton().disabled).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  await save();
  expect(saveButton().disabled).toBe(true);
  expect(overview()).toBeNull();
  readBack.resolve();
  await waitForUi(() => expect(overview()?.textContent).toContain("Pilsen"));
  const attempts = requests("/set_water_targets");
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});

it("keeps an unknown water result locked after a reconnect read overtakes the commit", async () => {
  const acknowledgement = Promise.withResolvers<void>();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: vi.fn(async () => async () => {}),
  });
  let commitLater!: () => void;
  const { editor, overview, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(
      async (_message, commit) => {
        commitLater = commit;
        await acknowledgement.promise;
      },
      { connection },
    );
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await waitForUi(() => expect(requests("/get")).toHaveLength(2));
  acknowledgement.reject({ code: "unknown_error" });
  await waitForUi(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain(
      "The save was not confirmed",
    ),
  );
  expect(requests("/get")).toHaveLength(3);
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(requests("/set_water_targets")).toHaveLength(1);
  commitLater();
  editor.querySelector<HTMLElement>(":scope > ha-button")!.click();
  await waitForUi(() => expect(overview()?.textContent).toContain("Pilsen"));
  expect(requests("/get")).toHaveLength(4);
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("keeps the original water draft on conflict after a lost reply and opens the new baseline after Cancel", async () => {
  const { editor, overview, expand, tab, choose, save, saveButton, requests, replaceWater, input } =
    await mountWaterProfileEditor(async () => {
      throw { code: "unknown_error" };
    });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  await waitForUi(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain(
      "The save was not confirmed",
    ),
  );
  expect(saveButton().disabled).toBe(true);
  replaceWater();
  editor.querySelector<HTMLElement>(":scope > ha-button")!.click();
  await waitForUi(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain("The recipe changed"),
  );
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(saveButton().disabled).toBe(true);
  editor.querySelector<HTMLElement>(".actions ha-button[appearance=plain]")!.click();
  await waitForUi(() => expect(overview()?.textContent).toContain("99"));
  await expand(true);
  expect(input(0).value).toBe("99");
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("blocks another save when reconnect finds a newer water revision before the reply", async () => {
  const reply = Promise.withResolvers<void>();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: vi.fn(async () => async () => {}),
  });
  const { editor, expand, tab, choose, save, saveButton, replaceWater, requests } =
    await mountWaterProfileEditor(() => reply.promise, { connection });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  replaceWater();
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await waitForUi(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain("The recipe changed"),
  );
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(requests("/set_water_targets")).toHaveLength(1);
  reply.reject({ code: "revision_conflict" });
});

it("allows Back while retaining an unanswered water write across reopening the recipe", async () => {
  const never = Promise.withResolvers<void>();
  const { card, callWS, replaceWater, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(() => never.promise);
  const root = card.shadowRoot!;
  const back = () =>
    root.querySelector<HTMLElementTagNameMap["ha-button"]>(".navigation ha-button")!;
  await expand(true);
  await tab("History");
  await choose(0);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await save();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(saveButton().disabled).toBe(true);
    await save();
    expect(back().disabled).toBe(false);
    card.hass = { callWS, language: "en", user: undefined };
    await nextTick();
    back().click();
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    vi.useRealTimers();
  }
  await waitForUi(() => root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click());
  await waitForUi(() =>
    expect(root.querySelector(".recipe-water [role=alert]")?.textContent).toContain(
      "The save was not confirmed",
    ),
  );
  const section = root.querySelector(".recipe-water")!;
  expect(section.querySelector(".profile-overview")?.textContent).toContain("Pale hoppy");
  expect(section.querySelector("ha-icon-button")).toBeNull();
  replaceWater();
  section.querySelector<HTMLElement>(":scope > ha-button")!.click();
  await waitForUi(() =>
    expect(section.querySelector(".profile-overview")?.textContent).toContain("99"),
  );
  card.hass = { callWS, language: "en", user: { is_admin: true } };
  await nextTick();
  const edit = section.querySelector<HTMLElementTagNameMap["ha-button"]>("ha-icon-button")!;
  expect(edit.disabled).toBe(false);
  edit.click();
  await waitForUi(() =>
    expect(section.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("99"),
  );
  const reads = requests("/get").length;
  never.reject({ code: "revision_conflict" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(section.querySelector("[role=alert]")).toBeNull();
  expect(section.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("99");
  expect(requests("/get")).toHaveLength(reads);
  expect(requests("/set_water_targets")).toHaveLength(1);
});

it("reconciles an unanswered water write and ignores its late acknowledgement", async () => {
  const acknowledgement = Promise.withResolvers<void>();
  const { overview, expand, tab, choose, save, requests } = await mountWaterProfileEditor(
    async (_message, commit) => {
      commit();
      await acknowledgement.promise;
    },
  );
  await expand(true);
  await tab("History");
  await choose(0);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await save();
    expect(overview()).toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(overview()?.textContent).toContain("Pilsen");
    acknowledgement.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests("/get")).toHaveLength(2);
    expect(requests("/set_water_targets")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["ack", "reconnect", "timeout", "refused"] as const)(
  "reconciles an accepted water write after the user becomes unavailable (%s)",
  async (scenario) => {
    const reply = Promise.withResolvers<void>();
    const readBack = Promise.withResolvers<void>();
    const connection = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: vi.fn(async () => async () => {}),
    });
    const { card, callWS, editor, overview, toggle, expand, tab, choose, save, requests } =
      await mountWaterProfileEditor(() => reply.promise, {
        readBack: () => readBack.promise,
        connection,
      });
    const back = () =>
      card.shadowRoot!.querySelector<HTMLElementTagNameMap["ha-button"]>(".navigation ha-button")!;
    await expand(true);
    await tab("History");
    await choose(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await save();
      const reads = requests("/get").length;
      card.hass = { callWS, language: "en", user: undefined, connection };
      await nextTick();
      expect(editor.querySelector("form")).toBeNull();
      expect(toggle()).toBeNull();
      expect(back().disabled).toBe(true);
      expect(overview()?.textContent).toContain("Pale hoppy");

      if (scenario === "reconnect") {
        connection.connected = false;
        connection.dispatchEvent(new Event("disconnected"));
        connection.connected = true;
        connection.dispatchEvent(new Event("ready"));
        await vi.advanceTimersByTimeAsync(0);
      } else if (scenario === "timeout") {
        await vi.advanceTimersByTimeAsync(15_000);
      }
      const earlyReads = scenario === "reconnect" || scenario === "timeout" ? 1 : 0;
      expect(requests("/get")).toHaveLength(reads + earlyReads);
      expect(overview()?.textContent).toContain("Pale hoppy");
      if (scenario !== "timeout") expect(back().disabled).toBe(true);

      if (scenario === "timeout") {
        card.hass = { callWS, language: "en", user: { is_admin: true }, connection };
        await nextTick();
        expect(toggle().disabled).toBe(true);
        toggle().click();
        await nextTick();
        expect(editor.querySelector("form")).toBeNull();
        card.hass = { callWS, language: "en", user: undefined, connection };
      }
      if (scenario === "refused") reply.reject({ code: "invalid_water_targets" });
      else reply.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests("/get")).toHaveLength(reads + earlyReads + 1);
      if (scenario === "refused") {
        card.hass = { callWS, language: "en", user: { is_admin: true }, connection };
        await nextTick();
        expect(toggle().disabled).toBe(false);
        expect(overview()?.textContent).toContain("Pale hoppy");
        expect(requests("/set_water_targets")).toHaveLength(1);
        return;
      }
      expect(overview()?.textContent).toContain("Pale hoppy");
      expect(toggle()).toBeNull();
      readBack.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(overview()?.textContent).toContain("Pilsen");
      expect(editor.querySelector("form")).toBeNull();
      expect(toggle()).toBeNull();
      expect(back().disabled).toBe(false);
      expect(requests("/set_water_targets")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps the water draft and its revision on a conflict, through loss of admin rights", async () => {
  const { card, callWS, editor, expand, tab, choose, save, saveButton, requests } =
    await mountWaterProfileEditor(async () => {
      throw { code: "revision_conflict" };
    });
  await expand(true);
  await tab("History");
  await choose(0);
  await save();
  await waitForUi(() =>
    expect(editor.querySelector("[role=alert]")?.textContent).toContain("The recipe changed"),
  );
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(saveButton().disabled).toBe(true);
  await save();
  expect(requests("/set_water_targets")[0][0]).toMatchObject({ expected_revision: 1 });
  expect(requests("/set_water_targets")).toHaveLength(1);
  card.hass = { callWS, language: "en", user: { is_admin: false } };
  await nextTick();
  expect(editor.querySelector("form")).toBeTruthy();
  expect(editor.querySelector(".profile-summary")?.textContent).toContain("Pilsen");
  expect(saveButton().disabled).toBe(true);
});

it("keeps a pending and expanded water diagnosis across CardRuntime hass updates", async ({
  onTestFinished,
}) => {
  const connection = waterConnection();
  const user = { id: "brewer-a", is_admin: true };
  const { card, callWS, editor, expand, input, requests, firstDiagnosis } =
    await mountWaterProfileEditor(undefined, { qaProfile: true, connection, userId: user.id });
  const session = { callWS, language: "en", user, connection };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const settleDebounce = async () => {
    await nextTick();
    await vi.advanceTimersByTimeAsync(251);
  };
  const commands = () => requests("/diagnose_water_targets").map(([command]) => command);
  const expected = [qaDiagnosis(45)];
  const churn = (index: number) => {
    card.hass = { ...session, states: { "sensor.unrelated": { state: String(index) } } };
  };
  const status = () => editor.querySelector('.diagnosis [role="status"]')?.textContent?.trim();
  const panel = () => editor.querySelector<ExpansionPanel>(".diagnosis ha-expansion-panel");
  await expand(true);
  await settleDebounce();
  expect(commands()).toEqual(expected);

  churn(0);
  await settleDebounce();
  expect(commands()).toEqual(expected);
  firstDiagnosis.resolve({ sulfate: 30 });
  await nextTick();
  await waitForUi(() => expect(status()).toBe("Outside tolerance"));
  const details = panel()!;
  details.expanded = true;
  const deviations = details.querySelector("ul")?.textContent;
  expect(deviations).toContain("30 mg/l");
  const field = input(0);
  field.focus();
  const expectStable = (label: string, value: string) => {
    expect(commands()).toEqual(expected);
    expect(status()).toBe(label);
    expect(panel()).toBe(details);
    expect(details.expanded).toBe(true);
    expect(input(0)).toBe(field);
    expect(field.value).toBe(value);
    expect(card.shadowRoot?.activeElement).toBe(field);
  };
  for (let index = 1; index <= 100; index++) {
    churn(index);
    await nextTick();
    expect(status()).toBe("Outside tolerance");
    if (index % 10 === 0) {
      await settleDebounce();
      expectStable("Outside tolerance", "60");
      expect(details.querySelector("ul")?.textContent).toBe(deviations);
    }
  }

  card.hass = { ...session, language: "ru", locale: { number_format: "decimal_comma" } };
  await settleDebounce();
  await waitForUi(() => expect(status()).toBe("Вне допусков"));
  expectStable("Вне допусков", "60");

  field.value = "60,0";
  field.dispatchEvent(new Event("input"));
  await settleDebounce();
  expectStable("Вне допусков", "60,0");
  expect(requests("/set_water_targets")).toHaveLength(0);
});

function qaDiagnosis(sulfate: number) {
  return {
    type: "brewery/recipes/diagnose_water_targets",
    values: { calcium: 60, magnesium: 5, sodium: 10, chloride: 75, sulfate, bicarbonate: 20 },
  };
}

it("diagnoses current targets once per eligible connection and permissions context", async ({
  onTestFinished,
}) => {
  const connection = waterConnection();
  const user = { id: "brewer-a", is_admin: true };
  const reconnect = Promise.withResolvers<Record<string, number>>();
  const replaced = Promise.withResolvers<Record<string, number>>();
  const oldRights = Promise.withResolvers<Record<string, number>>();
  const oldUser = Promise.withResolvers<Record<string, number>>();
  const answers = [
    reconnect.promise,
    { sulfate: 30 },
    replaced.promise,
    { sulfate: 31 },
    oldRights.promise,
    { sulfate: 32 },
    oldUser.promise,
    { sulfate: 33 },
    { sulfate: 34 },
  ];
  const { card, callWS, editor, expand, input, requests } = await mountWaterProfileEditor(
    undefined,
    { qaProfile: true, connection, userId: user.id, diagnose: (request) => answers[request - 1] },
  );
  const session = { callWS, language: "en", user, connection };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const settleDebounce = async () => {
    await nextTick();
    await vi.advanceTimersByTimeAsync(251);
  };
  const expectCommands = (...sulfates: number[]) =>
    expect(requests("/diagnose_water_targets").map(([command]) => command)).toEqual(
      sulfates.map(qaDiagnosis),
    );
  const editSulfate = (value: string) => {
    input(4).value = value;
    input(4).dispatchEvent(new Event("input"));
  };
  const expectResult = (section: HTMLElement, target: number, actual: number) => {
    expect(section.querySelector('.diagnosis [role="status"]')?.textContent?.trim()).toBe(
      "Outside tolerance",
    );
    const deviations = section.querySelector(".diagnosis ha-expansion-panel ul")?.textContent;
    expect(deviations).toContain(`${target} mg/l`);
    expect(deviations).toContain(`${actual} mg/l`);
    expect(deviations).not.toContain("99 mg/l");
  };
  await expand(true);
  await settleDebounce();
  expectCommands(45);

  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  editSulfate("120,5");
  await settleDebounce();
  expectCommands(45);
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await settleDebounce();
  expectCommands(45, 120.5);
  reconnect.resolve({ sulfate: 99 });
  await settleDebounce();
  expectResult(editor, 120.5, 30);

  editSulfate("121");
  await settleDebounce();
  expectCommands(45, 120.5, 121);
  const replacement = waterConnection(false);
  const replacementSession = { ...session, connection: replacement };
  card.hass = replacementSession;
  connection.dispatchEvent(new Event("ready"));
  await settleDebounce();
  expectCommands(45, 120.5, 121);
  expect(editor.querySelector("form")).toBeTruthy();
  expect(editor.querySelector(".diagnosis ha-expansion-panel")).toBeNull();
  replacement.connected = true;
  replacement.dispatchEvent(new Event("ready"));
  await settleDebounce();
  expectResult(editor, 121, 31);
  replaced.resolve({ sulfate: 99 });
  await settleDebounce();
  expectResult(editor, 121, 31);
  expectCommands(45, 120.5, 121, 121);

  editSulfate("122");
  await settleDebounce();
  expectCommands(45, 120.5, 121, 121, 122);
  const ordinarySession = { ...replacementSession, user: { ...user, is_admin: false } };
  card.hass = ordinarySession;
  await settleDebounce();
  expectResult(editor, 122, 32);
  oldRights.resolve({ sulfate: 99 });
  await settleDebounce();
  expectResult(editor, 122, 32);
  expectCommands(45, 120.5, 121, 121, 122, 122);

  editSulfate("123");
  await settleDebounce();
  expectCommands(45, 120.5, 121, 121, 122, 122, 123);
  const nextSession = { ...ordinarySession, user: { id: "brewer-b", is_admin: false } };
  const root = card.shadowRoot!;
  const oldMount = root.firstElementChild;
  card.hass = nextSession;
  const openRecipe = async () => {
    await waitForUi(() => root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click());
    return waitForUi(() => {
      const section = root.querySelector<HTMLElement>(".recipe-water");
      expect(section).toBeTruthy();
      return section!;
    });
  };
  const openEditor = async (section: HTMLElement) => {
    expect(section.querySelector("form")).toBeNull();
    section
      .querySelector<HTMLElement>(".profile-heading > :is(ha-button, ha-icon-button)")!
      .click();
    await settleDebounce();
    expect(section.querySelectorAll<HTMLInputElement>('input[type="text"]')[4].value).toBe("45");
  };
  await waitForUi(() => expect(root.firstElementChild).not.toBe(oldMount));
  const current = await openRecipe();
  expect(current).not.toBe(editor);
  expect(editor.isConnected).toBe(false);
  await settleDebounce();
  expectCommands(45, 120.5, 121, 121, 122, 122, 123);
  await openEditor(current);
  expectResult(current, 45, 33);
  oldUser.resolve({ sulfate: 99 });
  await settleDebounce();
  expectResult(current, 45, 33);
  expectCommands(45, 120.5, 121, 121, 122, 122, 123, 45);

  expect(current.querySelector("form")).toBeTruthy();
  card.hass = { ...nextSession, user: undefined };
  await nextTick();
  replacement.dispatchEvent(new Event("ready"));
  await settleDebounce();
  expect(root.querySelector(".recipe-water form")).toBeNull();
  expectCommands(45, 120.5, 121, 121, 122, 122, 123, 45);

  const anonymousMount = root.firstElementChild;
  card.hass = nextSession;
  await waitForUi(() => expect(root.firstElementChild).not.toBe(anonymousMount));
  const restored = await openRecipe();
  await settleDebounce();
  expectCommands(45, 120.5, 121, 121, 122, 122, 123, 45);
  await openEditor(restored);
  expectResult(restored, 45, 34);
  expectCommands(45, 120.5, 121, 121, 122, 122, 123, 45, 45);
  expect(requests("/set_water_targets")).toHaveLength(0);
});

it("keeps the reopened water editor diagnosis when the closed editor responds late", async () => {
  const { editor, expand, tab, input, requests, firstDiagnosis } = await mountWaterProfileEditor();
  await expand(true);
  await tab("Custom");
  input(4).value = "149";
  input(4).dispatchEvent(new Event("input"));
  await waitForUi(() => expect(requests("/diagnose_water_targets")).toHaveLength(1));

  await expand(false);
  expect(editor.querySelector("[hidden][inert] form")).toBeTruthy();
  await expand(true);
  await tab("Custom");
  input(4).value = "120,5";
  input(4).dispatchEvent(new Event("input"));
  const status = () => editor.querySelector('.diagnosis [role="status"]')?.textContent;
  await waitForUi(() => expect(status()).toContain("Outside tolerance"));
  expect(requests("/diagnose_water_targets").map(([message]) => message)).toEqual([
    {
      type: "brewery/recipes/diagnose_water_targets",
      values: { calcium: 80.005, sulfate: 149, chloride: 50 },
    },
    {
      type: "brewery/recipes/diagnose_water_targets",
      values: { calcium: 80.005, sulfate: 120.5, chloride: 50 },
    },
  ]);
  const details = editor.querySelector<ExpansionPanel>(".diagnosis ha-expansion-panel")!;
  details.expanded = true;
  const deviations = details.querySelector("ul")?.textContent;
  expect(deviations).toContain("120.5 mg/l");
  expect(deviations).toContain("30 mg/l");

  firstDiagnosis.resolve({});
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(status()).toContain("Outside tolerance");
  expect(editor.querySelector(".diagnosis ha-expansion-panel ul")?.textContent).toBe(deviations);
});

it.each([true, "M1A", "M1B", "M1C"] as const)(
  "offers Mead water profiles and saves M00 explicitly (style %s)",
  async (mead) => {
    const { editor, overview, expand, tab, choose, input, save, requests } =
      await mountWaterProfileEditor(undefined, { mead, noTarget: true });
    expect(overview()?.textContent).toContain("Not set");
    await expand(true);
    expect(editor.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe(
      "Science",
    );
    expect(editor.querySelector(".matrix")).toBeNull();
    expect(editor.querySelector('input[type="radio"]:checked')).toBeNull();
    const tiles = [...editor.querySelectorAll(".special label")];
    const titles = tiles.map((tile) => tile.querySelector("strong")?.textContent);
    expect(titles).toEqual([
      "Minimal mineralization",
      "Light mineralization",
      "Minimal mineralization with added alkalinity",
      "Light mineralization with added alkalinity",
    ]);
    expect(
      tiles.flatMap((tile, index) => (tile.querySelector(".star") ? [titles[index]] : [])),
    ).toEqual(mead === true ? [] : ["Minimal mineralization", "Light mineralization"]);

    await tab("History");
    expect(editor.querySelector(".cities .star")).toBeNull();
    await choose(0);
    await tab("Custom");
    expect(input(0).value).toBe("51");
    expect(editor.querySelector(".author")?.textContent).toContain("Sparge water");
    editor.querySelector<HTMLElement>(".author-preview ha-button")!.click();
    await nextTick();
    expect(input(4).value).toBe("40.5");
    expect(input(6).value).toBe("23");

    await tab("Science");
    await choose(0);
    expect(requests("set_water_targets")).toHaveLength(0);
    await save();
    await waitForUi(() => expect(overview()?.textContent).toContain("Minimal mineralization"));
    expect(requests("set_water_targets")).toEqual([
      [
        expect.objectContaining({
          expected_revision: 1,
          values: {
            calcium: 0,
            magnesium: 0,
            sodium: 0,
            chloride: 0,
            sulfate: 0,
            bicarbonate: 0,
            potassium: 0,
          },
        }),
      ],
    ]);
  },
);
