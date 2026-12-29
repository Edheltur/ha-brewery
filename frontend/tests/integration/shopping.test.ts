// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import {
  createBreweryCard,
  installBreweryCardFixture,
  type HaCheckbox,
  type ExpansionPanel,
} from "../fixtures/brewery-card";
import {
  expectDestination,
  mockHistory,
  mountCatalog,
  recipeEntry,
  selectMenuItem,
  stout,
} from "../fixtures/brewery-card-helpers";

installBreweryCardFixture();

const compactShoppingIngredients = {
  fermentable_additions: [
    { name: "Pale Ale", type: "grain", amount: { value: 5, unit: "kg" } },
    { name: "Munich {A} ' # <b>", type: "grain", amount: { value: 1, unit: "kg" } },
  ],
  hop_additions: [
    {
      name: "Northern Brewer",
      amount: { value: 20, unit: "g" },
      alpha_acid: { value: 8.5, unit: "%" },
    },
    { name: "Cascade", amount: { value: 30, unit: "g" }, alpha_acid: { value: 5.7, unit: "%" } },
    { name: "Cascade", amount: { value: 70, unit: "g" }, alpha_acid: { value: 5.7, unit: "%" } },
  ],
  culture_additions: [{ name: "US-05", type: "ale", amount: { value: 11, unit: "g" } }],
};

it("keeps effective hop doses with distinct or unknown AA separate", async () => {
  const { openBatch } = mountShopping(
    "0",
    false,
    "en",
    undefined,
    {
      ...compactShoppingIngredients,
      hop_additions: [
        { name: "B", amount: { value: 30, unit: "g" }, alpha_acid: { value: 9, unit: "%" } },
        { name: "B", amount: { value: 20, unit: "g" }, alpha_acid: { value: 6, unit: "%" } },
        { name: "B", amount: { value: 35, unit: "g" }, alpha_acid: { value: 6, unit: "%" } },
      ],
    },
    false,
    [2],
  );
  const purchases = await openBatch();
  expect(purchases.textContent).toMatch(/B \(9(?:\.0)? % AA\)/);
  expect(purchases.textContent).toMatch(/B \(6(?:\.0)? % AA\)/);
  const hopFields = [...purchases.querySelectorAll("input[aria-label]")].filter((input) =>
    /\bB\b/.test(input.getAttribute("aria-label") ?? ""),
  );
  expect(hopFields).toHaveLength(3);
});

function mountShopping(
  state = "0",
  aggregate = false,
  language = "en",
  session?: string,
  ingredients?: Omit<typeof compactShoppingIngredients, "fermentable_additions"> & {
    fermentable_additions: ((typeof compactShoppingIngredients.fermentable_additions)[number] & {
      grain_group?: string;
    })[];
    miscellaneous_additions?: {
      name: string;
      type: string;
      amount?: { value: number; unit: string };
    }[];
  },
  effectiveExtras = false,
  unknownHopAaIndices?: number[],
) {
  const recipe = {
    ...stout,
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        ingredients: ingredients ?? {
          fermentable_additions: [
            { name: "Pale Ale", type: "grain", amount: { value: 5, unit: "kg" } },
          ],
          hop_additions: aggregate
            ? [
                {
                  name: "Cascade",
                  amount: { value: 18.75, unit: "g" },
                  alpha_acid: { value: 6.25, unit: "%" },
                },
                { name: "Northern Brewer", amount: { value: 20, unit: "g" } },
                {
                  name: "Cascade",
                  amount: { value: 0.04375, unit: "kg" },
                  alpha_acid: { value: 6.25, unit: "%" },
                },
                {
                  name: "Cascade",
                  amount: { value: 10, unit: "g" },
                  alpha_acid: { value: 7, unit: "%" },
                },
                { name: "Cascade", amount: { value: 2, unit: "g" } },
              ]
            : [{ name: "Cascade", amount: { value: 20, unit: "g" } }],
          culture_additions: [
            { name: "US-05", type: "ale", amount: { value: 11, unit: "g" } },
            { name: "Lactobacillus", type: "lacto", amount: { value: 10, unit: "ml" } },
          ],
        },
      },
    },
  };
  const planned = {
    id: "batch_1",
    ...(effectiveExtras && { recipe_scale: 30 / 23 }),
    brew: { recipe_id: recipe.recipe.id, planned_at: "2026-12-07T10:00:00Z" },
  };
  let batchRevision = 1;
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: async () => async () => {},
  });
  const registry = [
    { entity_id: "todo.shopping_list", platform: "local_todo", disabled_by: null },
    { entity_id: "todo.groceries", platform: "shopping_list", disabled_by: null },
  ];
  const addItem = vi.fn<(item: string) => Promise<void>>().mockResolvedValue(undefined);
  const beforeRegistry = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const beforeRead = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const callWS = vi.fn(async (message: { type: string; service_data?: { item: string } }) => {
    switch (message.type) {
      case "brewery/batches/list":
        return [
          {
            batch_id: planned.id,
            recipe_id: recipe.recipe.id,
            recipe_name: recipe.recipe.beerjson.name,
            planned_at: planned.brew.planned_at,
            status: "planned",
            revision: 1,
          },
        ];
      case "brewery/batches/get":
        await beforeRead();
        return structuredClone({
          batch: planned,
          revision: batchRevision,
          unknown_hop_aa_indices: unknownHopAaIndices,
          effective_recipe: {
            ...recipe.recipe,
            beerjson: {
              ...recipe.recipe.beerjson,
              ingredients: effectiveExtras
                ? {
                    ...recipe.recipe.beerjson.ingredients,
                    fermentable_additions: [
                      ...recipe.recipe.beerjson.ingredients.fermentable_additions,
                      { name: "Pale Ale", type: "grain", amount: { value: 250, unit: "g" } },
                      { name: "Pale ale", type: "grain", amount: { value: 1, unit: "kg" } },
                      { name: "Pale Ale ", type: "grain", amount: { value: 2, unit: "kg" } },
                    ],
                    miscellaneous_additions: [
                      { name: "Vanilla", type: "flavor", amount: { value: 30 / 23, unit: "tsp" } },
                      { name: "Trace", type: "flavor", amount: { value: 0.024, unit: "tsp" } },
                      { name: "Liquid", type: "flavor", amount: { value: 0.123456, unit: "l" } },
                    ],
                    culture_additions: [
                      ...recipe.recipe.beerjson.ingredients.culture_additions,
                      { name: "US-05", type: "ale", amount: { value: 0.0015, unit: "kg" } },
                      { name: "US-05", type: "ale", amount: { value: 20.123456, unit: "ml" } },
                      { name: "US-05", type: "ale", amount: { value: 1, unit: "gal" } },
                      { name: "US-05", type: "ale", amount: { value: 1, unit: "igal" } },
                      { name: "Pale Ale", type: "ale", amount: { value: 4, unit: "kg" } },
                    ],
                  }
                : recipe.recipe.beerjson.ingredients,
            },
          },
        });
      case "brewery/recipes/list":
        return [recipeEntry(recipe)];
      case "brewery/recipes/get":
        await beforeRead();
        return structuredClone(recipe);
      case "config/entity_registry/list":
        await beforeRegistry();
        return registry;
      case "call_service":
        return addItem(message.service_data!.item);
    }
  });
  const client = callWS as HomeAssistant["callWS"];
  function mount() {
    if (!session) return mountCatalog(client);
    const card = createBreweryCard();
    card.layout = "panel";
    card.preview = false;
    card.setConfig({ navigation_history: false });
    document.body.append(card);
    return card;
  }
  let card = mount();
  const root = card.shadowRoot!;
  const setState = (state: string, nextLanguage = language, numberFormat = "language") => {
    card.hass = {
      language: nextLanguage,
      user: { id: session, is_admin: false },
      locale: { number_format: numberFormat },
      connection,
      callWS: client,
      states: { "todo.groceries": { state }, "todo.shopping_list": { state: "0" } },
    };
  };
  setState(state);
  const open = async (section: "recipes" | "batches") => {
    const selector =
      section === "recipes" ? ".recipes ha-list-item-button" : ".batches ha-list-item-button";
    await waitForUi(() => expect(root.querySelector(selector)).not.toBeNull());
    root.querySelector<HTMLElement>(selector)!.click();
    if (section === "recipes") {
      await waitForUi(() => expect(root.querySelector(".planning-actions")).toBeTruthy());
      return;
    }
    await waitForUi(() => expect(root.getElementById("batch-tab-ingredients")).toBeTruthy());
    root.getElementById("batch-tab-ingredients")!.click();
    const purchases = await waitForUi(() => {
      const panel = root.querySelector<ExpansionPanel>(
        "#batch-panel-ingredients ha-expansion-panel",
      );
      expect(panel?.header).toBeTruthy();
      return panel!;
    });
    expect(purchases.expanded).toBe(false);
    purchases.expanded = true;
    return purchases;
  };
  function disconnect() {
    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
  }
  function ready() {
    batchRevision++;
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
  }
  return {
    card,
    root,
    openRecipe: () => open("recipes"),
    openBatch: async () => (await open("batches"))!,
    addItem,
    registry,
    callWS,
    setState,
    beforeRead,
    beforeRegistry,
    disconnect,
    ready,
    reconnect: async () => {
      disconnect();
      await nextTick();
      ready();
    },
    replace: async () => {
      connection.connected = false;
      connection.dispatchEvent(new Event("disconnected"));
      card.remove();
      card = mount();
      connection.connected = true;
      setState(state);
      const next = card.shadowRoot!;
      await waitForUi(() => expect(next.getElementById("batch-tab-ingredients")).toBeTruthy());
      next.getElementById("batch-tab-ingredients")!.click();
      await nextTick();
      return next.querySelector("ha-expansion-panel")!;
    },
    changeIngredients: () => {
      recipe.recipe.beerjson.ingredients.fermentable_additions[0].amount.value = 6;
    },
  };
}

function editPurchase(purchases: HTMLElement, quantity: string) {
  const malt = purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!;
  malt.value = quantity;
  malt.dispatchEvent(new Event("input"));
}

it("keeps recipe details and shopping confined to the saved batch", async () => {
  const { root, openRecipe, openBatch, reconnect, callWS } = mountShopping();
  const expectRecipe = () => {
    expect(root.querySelector("h2")?.textContent).toBe("Dry stout");
    expect(root.textContent).toContain("Pale Ale");
    expect(root.querySelector(".planning-actions")).toBeTruthy();
    expect(root.querySelector("ha-expansion-panel:has(> .row)")).toBeNull();
  };
  await openRecipe();
  expectRecipe();
  await reconnect();
  await waitForUi(() =>
    expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/get")).toHaveLength(
      2,
    ),
  );
  expectRecipe();
  root.querySelector("ha-button")!.click();
  await openBatch();
  root.querySelector("ha-button")!.click();
  await openRecipe();
  expectRecipe();
  expect(callWS.mock.calls.some(([{ type }]) => type === "config/entity_registry/list")).toBe(
    false,
  );
});

it("sends all supported purchase categories with known amounts and keeps types and units distinct", async () => {
  const { openBatch, addItem } = mountShopping("0", false, "en", undefined, {
    fermentable_additions: [
      { name: "Lactose", type: "sugar", amount: { value: 500, unit: "g" } },
      { name: "Lactose", type: "sugar", amount: { value: 0.25, unit: "kg" } },
      { name: "Lactose", type: "extract", amount: { value: 0.5, unit: "kg" } },
      {
        name: "Flaked oats",
        type: "grain",
        grain_group: "flaked",
        amount: { value: 0.4, unit: "kg" },
      },
      { name: "Raw barley", type: "grain", amount: { value: 0.3, unit: "kg" } },
    ],
    hop_additions: [],
    culture_additions: [],
    miscellaneous_additions: [
      { name: "Vanilla", type: "flavor", amount: { value: 3, unit: "g" } },
      { name: "Vanilla", type: "flavor", amount: { value: 0.002, unit: "kg" } },
      { name: "Vanilla", type: "flavor", amount: { value: 4, unit: "ml" } },
      { name: "Vanilla", type: "spice", amount: { value: 2, unit: "g" } },
      { name: "Gypsum", type: "water agent", amount: { value: 3, unit: "g" } },
      { name: "Lactic acid", type: "water agent", amount: { value: 2, unit: "ml" } },
      { name: "Unknown", type: "other" },
      { name: "Zero", type: "other", amount: { value: 0, unit: "g" } },
    ],
  });
  const purchases = await openBatch();
  expect(purchases.querySelectorAll("ha-checkbox")).toHaveLength(7);
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() =>
    expect(addItem.mock.calls).toEqual([
      ["Lactose — 750 g"],
      ["Lactose — 0.5 kg"],
      ["Flaked oats — 400 g"],
      ["Raw barley — 300 g"],
      ["Vanilla (Flavoring) — 5 g"],
      ["Vanilla — 4 mL"],
      ["Vanilla (Spice) — 2 g"],
    ]),
  );
});

it.each([
  {
    language: "en",
    labels: [
      "Malt extract (Dry extract)",
      "Malt extract (Liquid extract)",
      "Barley (Flaked grain)",
      "Barley (Roasted grain)",
      "Ordinary sugar",
      "Vanilla (Flavoring)",
      "Vanilla (Spice)",
    ],
    item: "Malt extract (Liquid extract) — 0.5 kg",
  },
  {
    language: "ru",
    labels: [
      "Malt extract (Сухой экстракт)",
      "Malt extract (Жидкий экстракт)",
      "Barley (Хлопья)",
      "Barley (Жжёное зерно)",
      "Ordinary sugar",
      "Vanilla (Вкусовая добавка)",
      "Vanilla (Пряность)",
    ],
    item: "Vanilla (Пряность) — 5 г",
  },
])(
  "distinguishes equally sized purchases with different types in $language",
  async ({ language, labels, item }) => {
    const mass = { value: 0.5, unit: "kg" };
    const dose = { value: 5, unit: "g" };
    const { openBatch, addItem } = mountShopping("0", false, language, undefined, {
      fermentable_additions: [
        { name: "Malt extract", type: "dry extract", amount: mass },
        { name: "Malt extract", type: "extract", amount: mass },
        { name: "Barley", type: "grain", grain_group: "flaked", amount: mass },
        { name: "Barley", type: "grain", grain_group: "roasted", amount: mass },
        { name: "Ordinary sugar", type: "sugar", amount: mass },
      ],
      hop_additions: [],
      culture_additions: [],
      miscellaneous_additions: [
        { name: "Vanilla", type: "flavor", amount: dose },
        { name: "Vanilla", type: "spice", amount: dose },
      ],
    });
    const panel = await openBatch();
    const rows = [...panel.querySelectorAll(".row")];
    const choices = [...panel.querySelectorAll<HaCheckbox>("ha-checkbox")];
    expect(choices.map((choice) => choice.textContent?.trim())).toEqual(labels);
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(labels);
    const fields = [...panel.querySelectorAll('input[inputmode="decimal"]')];
    expect(fields.map((field) => field.getAttribute("aria-label")?.split(" · ").at(-1))).toEqual(
      labels,
    );

    const selectedLabel = item.split(" — ")[0];
    for (const [index, choice] of choices.entries()) {
      if (labels[index] !== selectedLabel) choice.click();
    }
    await nextTick();
    panel.querySelector("ha-button")!.click();
    await waitForUi(() => expect(addItem.mock.calls).toEqual([[item]]));
  },
);

it("sends imperial malt in the metric units shown in the editable shopping list", async () => {
  const { openBatch, addItem } = mountShopping("0", false, "ru", undefined, {
    fermentable_additions: [
      { name: "Pale", type: "grain", amount: { value: 1, unit: "lb" } },
      { name: "Munich", type: "grain", amount: { value: 36, unit: "oz" } },
    ],
    hop_additions: [],
    culture_additions: [],
  });
  const purchases = await openBatch();
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() =>
    expect(addItem.mock.calls).toEqual([["Pale — 454 г"], ["Munich — 1,021 кг"]]),
  );
});

it("counts and sends only the four selected rows in the compact batch shopping editor", async () => {
  const { openBatch, addItem } = mountShopping(
    "0",
    false,
    "ru",
    undefined,
    compactShoppingIngredients,
  );
  const purchases = await openBatch();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const choices = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
  const send = purchases.querySelector("ha-button")!;
  expect(send.textContent).toContain("(5)");
  expect([...inputs].map(({ value }) => value)).toEqual(["5", "1", "20", "100", "11"]);
  expect(inputs[3].getAttribute("aria-label")).toContain("Cascade (5,7 % AA)");
  choices[4].click();
  inputs[3].value = "110,5";
  inputs[3].dispatchEvent(new Event("input"));
  await nextTick();
  expect(send.textContent).toContain("(4)");
  expect(inputs[4].disabled).toBe(true);
  send.focus();
  send.click();
  const panel = purchases.closest("#batch-panel-ingredients");
  await waitForUi(() => {
    expect(purchases.querySelector(".batch-actions > ha-button")).toBeNull();
    expect(purchases.getRootNode()).toHaveProperty("activeElement", panel);
  });
  expect(purchases.querySelector(".ha-destination")).toBeNull();
  const navigate = vi.spyOn(history, "pushState").mockImplementation(() => {});
  try {
    selectMenuItem(purchases.querySelector("ha-dropdown-item")!);
    expect(navigate).toHaveBeenCalledWith(null, "", "/todo?entity_id=todo.groceries");
  } finally {
    navigate.mockRestore();
  }
  expect(addItem.mock.calls).toEqual([
    ["Pale Ale — 5 кг"],
    ["Munich {A} ' # <b> — 1 кг"],
    ["Хмель Northern Brewer (8,5 % AA) — 20 г"],
    ["Хмель Cascade (5,7 % AA) — 110,5 г"],
  ]);
});

it("shows the effective extract dose in both batch ingredients and shopping", async () => {
  const mock = mountShopping("0", false, "en", undefined, {
    fermentable_additions: [
      { name: "Liquid malt extract", type: "extract", amount: { value: 7.5, unit: "kg" } },
    ],
    hop_additions: [],
    culture_additions: [],
  });
  const shopping = await mock.openBatch();
  const table = mock.root.querySelector("#batch-panel-ingredients .ingredient-table");
  expect(table?.textContent).toContain("Liquid malt extract");
  expect(table?.textContent).toMatch(/7\.5\s*kg/);
  expect(shopping.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("7.5");
});

it("rounds calculated purchases after combining units and preserves close AA through retry", async () => {
  const scale = 30 / 23;
  const { openBatch, addItem } = mountShopping("0", false, "ru", undefined, {
    fermentable_additions: [
      { name: "Base", type: "grain", amount: { value: 3.2 * scale, unit: "kg" } },
      { name: "Crystal", type: "grain", amount: { value: 0.6 * scale, unit: "kg" } },
      { name: "Mixed", type: "grain", amount: { value: 500.025, unit: "g" } },
      { name: "Mixed", type: "grain", amount: { value: 0.500025, unit: "kg" } },
      { name: "Below", type: "grain", amount: { value: 999.96, unit: "g" } },
      { name: "Scaled", type: "grain", amount: { value: 600.0000000000001, unit: "g" } },
    ],
    hop_additions: [5.01, 5.04].map((value) => ({
      name: "Cascade",
      alpha_acid: { value, unit: "%" },
      amount: { value: 8 * scale, unit: "g" },
    })),
    culture_additions: [
      { name: "Small", type: "ale", amount: { value: 0.024, unit: "g" } },
      { name: "Midpoint", type: "ale", amount: { value: 19.05, unit: "g" } },
    ],
  });
  const panel = await openBatch();
  const inputs = [...panel.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')];
  expect(inputs.map(({ value }) => value)).toEqual([
    "4,174",
    "783",
    "1",
    "1000",
    "600",
    "10,4",
    "10,4",
    "0,024",
    "19,1",
  ]);
  expect(inputs[5].getAttribute("aria-label")).toContain("Cascade (5,01 % AA)");
  expect(inputs[6].getAttribute("aria-label")).toContain("Cascade (5,04 % AA)");
  const boxes = panel.querySelectorAll<HaCheckbox>("ha-checkbox");
  boxes[6].click();
  boxes[6].click();
  expect(inputs[6].value).toBe("10,4");
  addItem.mockImplementation(async (item) => {
    if (item.includes("5,04 % AA")) throw new Error("Unavailable");
  });
  panel.querySelector("ha-button")!.click();
  await waitForUi(() => expect(panel.querySelector('[role="alert"]')).not.toBeNull());
  expect(addItem.mock.calls).toEqual([
    ["Base — 4,174 кг"],
    ["Crystal — 783 г"],
    ["Mixed — 1 кг"],
    [`Below — ${new Intl.NumberFormat("ru").format(1000)} г`],
    ["Scaled — 600 г"],
    ["Хмель Cascade (5,01 % AA) — 10,4 г"],
    ["Хмель Cascade (5,04 % AA) — 10,4 г"],
    ["Дрожжи Small — 0,024 г"],
    ["Дрожжи Midpoint — 19,1 г"],
  ]);
  expect(inputs[6].getAttribute("aria-label")).toContain("Cascade (5,04 % AA)");
  addItem.mockResolvedValue(undefined);
  panel.querySelector("ha-button")!.click();
  await waitForUi(() => expect(boxes[6].checked).toBe(false));
  expect(addItem.mock.calls.at(-1)).toEqual(["Хмель Cascade (5,04 % AA) — 10,4 г"]);
});

it("retains only the edited failed purchase through a batch refresh", async () => {
  const { root, openBatch, addItem, reconnect, changeIngredients, callWS } = mountShopping(
    "0",
    true,
  );
  const purchases = await openBatch();
  const choices = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const hop = 1;
  for (const [index, choice] of choices.entries()) {
    if (index !== 0 && index !== hop) choice.click();
  }
  inputs[hop].value = "63,125";
  inputs[hop].dispatchEvent(new Event("input"));
  await nextTick();
  addItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"));
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() => expect(purchases.querySelector('[role="alert"]')).not.toBeNull());

  {
    const reads = callWS.mock.calls.length;
    root.getElementById("batch-tab-overview")!.click();
    await nextTick();
    expect(root.getElementById("batch-panel-ingredients")!.style.display).toBe("none");
    root.getElementById("batch-tab-ingredients")!.click();
    await nextTick();
    expect(root.querySelector("ha-expansion-panel")).toBe(purchases);
    expect(callWS.mock.calls).toHaveLength(reads);
  }
  await reconnect();
  const remounted = await waitForUi(() => {
    const current = root.querySelector("ha-expansion-panel");
    expect(current).toBe(purchases);
    expect(current?.querySelector('[role="alert"]')?.textContent).toContain("Failed: 1");
    expect(current?.querySelector("ha-button")?.disabled).toBe(false);
    return current!;
  });
  const remaining = [...remounted.querySelectorAll<HaCheckbox>("ha-checkbox")];
  expect(remaining.map(({ checked }) => checked)).toEqual(
    remaining.map((_, index) => index === hop),
  );
  expect(
    remounted.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')[hop].value,
  ).toBe("63,125");
  expect(addItem).toHaveBeenCalledTimes(2);
  remounted.querySelector("ha-button")!.click();
  await waitForUi(() => expect(remaining[hop].checked).toBe(false));
  expect(addItem.mock.calls.slice(1)).toEqual([
    ["Hops: Cascade (6.3 % AA) — 63.125 g"],
    ["Hops: Cascade (6.3 % AA) — 63.125 g"],
  ]);

  changeIngredients();
  await reconnect();
  await waitForUi(() => {
    const current = root.querySelector("ha-expansion-panel");
    expect(current).not.toBe(remounted);
    const fresh = current!.querySelectorAll<HaCheckbox>("ha-checkbox");
    expect(fresh).toHaveLength(choices.length);
    expect([...fresh].every(({ checked }) => checked)).toBe(true);
  });
  expect(addItem).toHaveBeenCalledTimes(3);
});

it("keeps the batch shopping editor focused during stale reads and explicit Retry", async () => {
  const { root, openBatch, beforeRead, disconnect, ready, callWS, addItem } = mountShopping(
    "0",
    false,
    "en",
    undefined,
    compactShoppingIngredients,
  );
  const panel = await openBatch();
  const inputs = panel.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  expect(inputs[1].getAttribute("aria-label")).toContain("Munich {A} ' # <b>");
  const yeast = panel.querySelectorAll<HaCheckbox>("ha-checkbox")[4];
  const cascade = inputs[3];
  const send = panel.querySelector("ha-button")!;
  cascade.value = "110,5";
  cascade.dispatchEvent(new Event("input"));
  yeast.click();
  cascade.focus();
  await nextTick();

  function checkStaleEditor(focus: Element) {
    expect(panel.isConnected).toBe(true);
    expect(panel.expanded).toBe(true);
    expect(root.activeElement).toBe(focus);
    expect(cascade.value).toBe("110,5");
    expect(cascade.disabled).toBe(false);
    expect(yeast.checked).toBe(false);
    expect(send.disabled).toBe(true);
    send.click();
    expect(addItem).not.toHaveBeenCalled();
  }

  const read = Promise.withResolvers<void>();
  beforeRead.mockReturnValueOnce(read.promise);
  const reads = beforeRead.mock.calls.length;
  disconnect();
  await nextTick();
  expect(beforeRead).toHaveBeenCalledTimes(reads);
  checkStaleEditor(cascade);
  ready();
  await waitForUi(() => expect(beforeRead).toHaveBeenCalledTimes(reads + 1));
  checkStaleEditor(cascade);
  read.resolve();
  await waitForUi(() => expect(send.disabled).toBe(false));
  expect(root.activeElement).toBe(cascade);

  beforeRead.mockRejectedValueOnce(new Error("Read refused"));
  disconnect();
  await nextTick();
  ready();
  await nextTick();
  const retry = await waitForUi(() => {
    const action = [...root.querySelectorAll("ha-button")].find(
      (button) => button.textContent?.trim() === "Retry",
    );
    expect(action).toBeTruthy();
    return action!;
  });
  checkStaleEditor(cascade);
  const retryRead = Promise.withResolvers<void>();
  beforeRead.mockReturnValueOnce(retryRead.promise);
  retry.click();
  await waitForUi(() => expect(beforeRead).toHaveBeenCalledTimes(reads + 3));
  const destination = root.querySelector<HTMLElement>("#batch-tab-overview")!;
  destination.focus();
  destination.click();
  await nextTick();
  expect(root.activeElement).toBe(destination);
  expect(panel.querySelector(".batch-actions")).toBeNull();
  expect(addItem).not.toHaveBeenCalled();
  retryRead.resolve();
  await waitForUi(() => expect(beforeRead).toHaveBeenCalledTimes(reads + 3));
  expect(root.activeElement).toBe(destination);
  root.querySelector<HTMLElement>("#batch-tab-ingredients")!.click();
  await waitForUi(() =>
    expect(panel.querySelector<HTMLButtonElement>(".batch-actions > ha-button")?.disabled).toBe(
      false,
    ),
  );
  expect(panel.expanded).toBe(true);
  expect(cascade.value).toBe("110,5");
  expect(yeast.checked).toBe(false);
  expect(callWS.mock.calls.some(([{ type }]) => type === "config/entity_registry/list")).toBe(
    false,
  );
});

it("restores known batch purchases in a replacement card and keeps late results isolated", async () => {
  const mock = mountShopping("0", true, "en", "brew-214-shopping", undefined, true);
  const purchases = await mock.openBatch();
  const boxes = (panel: HTMLElement) => [...panel.querySelectorAll<HaCheckbox>("ha-checkbox")];
  const fields = (panel: HTMLElement) =>
    panel.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
  for (const [index, box] of boxes(purchases).entries()) {
    if (index !== 0 && index !== 3) box.click();
  }
  fields(purchases)[3].value = "63,125";
  fields(purchases)[3].dispatchEvent(new Event("input"));
  await nextTick();
  mock.addItem
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce({ code: "service_exception" });
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() => expect(purchases.textContent).toContain("Failed: 1"));
  const restored = await mock.replace();
  expect(restored).toBe(purchases);
  expect(restored.textContent).toContain("Failed: 1");
  expect(fields(restored)[3].value).toBe("63,125");
  expect(boxes(restored).flatMap((box, index) => (box.checked ? [index] : []))).toEqual([3]);
  expect(mock.addItem).toHaveBeenCalledTimes(2);
  const late = Promise.withResolvers<void>();
  mock.addItem.mockReturnValueOnce(late.promise);
  restored.querySelector("ha-button")!.click();
  await waitForUi(() => expect(mock.addItem).toHaveBeenCalledTimes(3));
  expect(mock.addItem.mock.calls[2]).toEqual(mock.addItem.mock.calls[1]);

  const unknown = await mock.replace();
  expect(unknown.querySelector("ha-button")?.getAttribute("aria-busy")).toBe("true");
  expect(unknown.querySelector("ha-button")).toHaveProperty("loading", false);
  expect(unknown.textContent).toContain("Failed: 1");
  expect(unknown.querySelector("ha-button")?.disabled).toBe(true);
  mock.changeIngredients();
  const changed = await mock.replace();
  late.resolve();
  await nextTick();
  await waitForUi(() => expect(boxes(changed).every((box) => box.checked)).toBe(true));
  expect(changed.textContent).not.toContain("did not confirm");
  expect(mock.addItem).toHaveBeenCalledTimes(3);
});

it("updates the AA display and outgoing AA when locale changes without rewriting input", async () => {
  const { openBatch, setState, addItem } = mountShopping("0", true, "ru");
  const purchases = await openBatch();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  inputs[1].value = "63,125";
  inputs[1].dispatchEvent(new Event("input"));
  expect(purchases.textContent).toContain("Cascade (6,3 % AA)");
  setState("0", "en", "decimal_comma");
  await nextTick();
  expect(purchases.textContent).toContain("Cascade (6,3 % AA)");
  setState("0", "en", "comma_decimal");
  await waitForUi(() => expect(purchases.textContent).toContain("Cascade (6.3 % AA)"));
  expect(inputs[1].value).toBe("63,125");
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() =>
    expect(addItem).toHaveBeenCalledWith("Hops: Cascade (6.3 % AA) — 63.125 g"),
  );
});

it("sends edited purchases and retries only failed rows on explicit request", async () => {
  const { root, openBatch, addItem, callWS } = mountShopping();
  const firstItem = Promise.withResolvers<void>();
  addItem.mockReturnValueOnce(firstItem.promise).mockRejectedValueOnce(new Error("Unavailable"));
  const purchases = await openBatch();
  expect(purchases.textContent).not.toContain("Lactobacillus");
  expect(addItem).not.toHaveBeenCalled();
  expect(purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("5");
  editPurchase(purchases, "2,125");
  purchases.querySelectorAll<HaCheckbox>("ha-checkbox")[1].click();
  await nextTick();

  const send = purchases.querySelector("ha-button")!;
  send.click();
  await waitForUi(() => expect(addItem).toHaveBeenCalledTimes(1));
  purchases.expanded = false;
  await nextTick();
  purchases.expanded = true;
  await nextTick();
  expect(send.disabled).toBe(true);
  expect(purchases.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe(
    "2,125",
  );
  expect(purchases.querySelectorAll<HaCheckbox>("ha-checkbox")[1].checked).toBe(false);
  expect(addItem).toHaveBeenCalledTimes(1);
  send.click();
  firstItem.resolve();
  await waitForUi(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain("Failed: 1"),
  );
  expect(addItem.mock.calls).toEqual([["Pale Ale — 2.125 kg"], ["Yeast: US-05 — 11 g"]]);
  expect(callWS).toHaveBeenCalledWith({
    type: "call_service",
    domain: "todo",
    service: "add_item",
    target: { entity_id: "todo.groceries" },
    service_data: { item: "Pale Ale — 2.125 kg" },
  });
  send.click();
  await waitForUi(() =>
    expect(purchases.querySelector('[role="status"]')?.textContent).toContain("Added: 1"),
  );
  expect(addItem.mock.calls.at(-1)).toEqual(["Yeast: US-05 — 11 g"]);

  root.querySelector("ha-button")!.click();
  const reopened = await openBatch();
  expect(
    [...reopened.querySelectorAll<HaCheckbox>("ha-checkbox")].every((box) => box.checked),
  ).toBe(true);
  expect(addItem).toHaveBeenCalledTimes(3);
});

it("sends a combined hop once and retries only the unconfirmed AA variant", async () => {
  const { openBatch, addItem } = mountShopping("0", true, "ru");
  const purchases = await openBatch();
  const inputs = purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]');
  const choices = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
  expect([...inputs].map(({ value }) => value)).toEqual(["5", "62,5", "20", "10", "2", "11"]);
  expect(purchases.textContent).toContain("Cascade (6,3 % AA)");
  expect(purchases.textContent).toContain("Cascade (7 % AA)");
  for (const index of [0, 2, 4, 5]) choices[index].click();

  const send = purchases.querySelector("ha-button")!;
  expect(choices[0].checked).toBe(false);
  for (const [value, message] of [
    ["", "Обязательное поле"],
    ["0", "Больше 0 г"],
    ["abc", "Введите число"],
    ["-1", "Больше 0 г"],
  ]) {
    inputs[1].value = value;
    inputs[1].dispatchEvent(new Event("input"));
    await nextTick();
    expect(send.disabled).toBe(true);
    inputs[1].dispatchEvent(new Event("focusout", { bubbles: true }));
    await nextTick();
    expect(inputs[1].closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(message);
    send.click();
  }
  expect(addItem).not.toHaveBeenCalled();
  choices[0].click();
  inputs[0].value = "0";
  inputs[0].dispatchEvent(new Event("input"));
  await nextTick();
  inputs[0].dispatchEvent(new Event("focusout", { bubbles: true }));
  await nextTick();
  expect(inputs[0].closest(".decimal")?.querySelector("[role=alert]")?.textContent).toBe(
    "Больше 0 кг",
  );
  choices[0].click();

  inputs[1].value = "63.125";
  inputs[1].dispatchEvent(new Event("input"));
  await nextTick();
  addItem.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"));
  send.click();
  await waitForUi(() => expect(purchases.querySelector('[role="alert"]')).not.toBeNull());
  expect(addItem.mock.calls.map(([item]) => item)).toEqual([
    expect.stringMatching(/Cascade \(6,3 % AA\).*63,125/),
    expect.stringMatching(/Cascade \(7 % AA\).*10/),
  ]);
  expect(choices[1].checked).toBe(false);
  expect(inputs[1].disabled).toBe(true);
  expect(choices[3].checked).toBe(true);

  send.click();
  await waitForUi(() => expect(choices[3].checked).toBe(false));
  expect(addItem).toHaveBeenCalledTimes(3);
  expect(addItem.mock.calls[2]).toEqual(addItem.mock.calls[1]);
});

it("sends purchases from the effective recipe of a saved batch", async () => {
  const { root, openBatch, addItem, callWS } = mountShopping(
    "0",
    true,
    "en",
    undefined,
    undefined,
    true,
  );
  const purchases = await openBatch();
  expect(purchases.header).toBe("Shopping list");
  const amounts = root.querySelector(".ingredient-table")?.textContent;
  expect(amounts).toContain("20 mL");
  expect(amounts).not.toContain("20.123456");
  expect(amounts).toContain("1.3 US tsp");
  expect(amounts).toContain("0.024 US tsp");
  expect(amounts).toContain("0.123 L");
  const volumes = [
    ...purchases.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]'),
  ].slice(-3);
  expect(volumes.map(({ value }) => value)).toEqual(["1.3", "0.024", "0.123"]);
  volumes[2].value = "0.1223456";
  volumes[2].dispatchEvent(new Event("input"));
  await nextTick();
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() => expect(addItem).toHaveBeenCalledTimes(13));
  expect(addItem.mock.calls).toEqual([
    ["Pale Ale — 5.25 kg"],
    ["Pale ale — 1 kg"],
    ["Pale Ale  — 2 kg"],
    ["Hops: Cascade (6.3 % AA) — 62.5 g"],
    ["Hops: Northern Brewer — 20 g"],
    ["Hops: Cascade (7 % AA) — 10 g"],
    ["Hops: Cascade — 2 g"],
    ["Yeast: US-05 — 12.5 g"],
    ["Yeast: US-05 — 8,352 mL"],
    ["Yeast: Pale Ale — 4 kg"],
    ["Vanilla — 1.3 US tsp"],
    ["Trace — 0.024 US tsp"],
    ["Liquid — 0.1223456 L"],
  ]);
  expect(callWS.mock.calls.some(([{ type }]) => type === "brewery/recipes/get")).toBe(false);
});

it("keeps explicit verification beside the warning after a lost ACK, alongside the normal menu", async () => {
  const { root, openBatch, addItem, callWS, registry, disconnect, ready, setState } =
    mountShopping();
  const purchases = await openBatch();
  let loseAck!: (error: unknown) => void;
  addItem.mockImplementationOnce(() => new Promise((_, reject) => (loseAck = reject)));
  const send = purchases.querySelector<HTMLButtonElement>(".batch-actions > ha-button")!;
  send.click();
  await waitForUi(() => expect(addItem.mock.calls).toEqual([["Pale Ale — 5 kg"]]));
  disconnect();
  loseAck({ code: 3, message: "Connection lost" });
  await waitForUi(() => expect(purchases.textContent).toContain("did not confirm"));
  ready();
  await waitForUi(() => expect(send.disabled).toBe(false));

  const first = purchases.querySelector<HaCheckbox>("ha-checkbox")!;
  expect(first.checked).toBe(true);
  expect(first.disabled).toBe(true);
  const calls = callWS.mock.calls.length;
  root.getElementById("batch-tab-overview")!.click();
  await waitForUi(() => expect(Boolean(purchases.querySelector(".batch-actions"))).toBe(false));
  root.getElementById("batch-tab-ingredients")!.click();
  await waitForUi(() => expect(Boolean(purchases.querySelector(".batch-actions"))).toBe(true));
  purchases.querySelector<HTMLElement>("ha-dropdown ha-icon-button")!.click();
  const verify = purchases.querySelector<HTMLElement>(".shopping-verification")!;
  expect(verify.previousElementSibling?.getAttribute("role")).toBe("alert");
  expect(purchases.querySelector("ha-dropdown-item")?.textContent).toContain("Open shopping list");
  expectDestination(purchases, "/todo?entity_id=todo.groceries");
  const menu = purchases.querySelector<HTMLElement>("ha-dropdown ha-icon-button")!;
  menu.focus();
  setState("unavailable");
  await nextTick();
  await waitForUi(() => {
    expect(Boolean(purchases.querySelector("ha-dropdown-item"))).toBe(false);
    expect(root.activeElement?.id).toBe("batch-panel-ingredients");
  });
  expectDestination(purchases, "/todo");
  expect(callWS).toHaveBeenCalledTimes(calls);
  setState("0");
  await nextTick();
  registry[0].platform = "shopping_list";
  registry[1].platform = "local_todo";
  purchases.querySelector<HTMLButtonElement>(".batch-actions > ha-button")!.click();
  await waitForUi(() => expect(purchases.querySelector(".batch-actions > ha-button")).toBeNull());
  expect(addItem.mock.calls.slice(1)).toEqual([["Hops: Cascade — 20 g"], ["Yeast: US-05 — 11 g"]]);
  expectDestination(purchases, "/todo?entity_id=todo.groceries");
  expect(first.disabled).toBe(true);
  expect(callWS.mock.calls.filter(([call]) => call.type === "call_service").slice(1)).toEqual([
    [expect.objectContaining({ target: { entity_id: "todo.shopping_list" } })],
    [expect.objectContaining({ target: { entity_id: "todo.shopping_list" } })],
  ]);
});

it("hides an empty action row and retries a known rejection after the list becomes available", async () => {
  const { openBatch, addItem, registry, beforeRegistry } = mountShopping();
  const purchases = await openBatch();
  const choices = [...purchases.querySelectorAll<HaCheckbox>("ha-checkbox")];
  choices.forEach((choice) => choice.click());
  await nextTick();
  expect(purchases.querySelector(".batch-actions")).toBeNull();
  choices[0].click();
  await nextTick();
  const send = purchases.querySelector<HTMLButtonElement>(".batch-actions > ha-button")!;
  const target = registry.pop()!;
  send.click();
  await waitForUi(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain("unavailable"),
  );
  expect(addItem).not.toHaveBeenCalled();

  const lookup = Promise.withResolvers<void>();
  beforeRegistry.mockReturnValueOnce(lookup.promise);
  registry.push(target);
  const rejection = Promise.withResolvers<void>();
  addItem.mockReturnValueOnce(rejection.promise);
  const unavailable = purchases.querySelector('[role="alert"]');
  send.click();
  await waitForUi(() => expect(beforeRegistry).toHaveBeenCalledTimes(2));
  expect(send.disabled).toBe(true);
  expect(purchases.querySelector('[role="alert"]')).toBe(unavailable);
  lookup.resolve();
  await waitForUi(() => expect(addItem).toHaveBeenCalledOnce());
  expect(purchases.querySelector('[role="alert"]')).toBe(unavailable);
  rejection.reject({ code: "service_exception" });
  await waitForUi(() => expect(purchases.textContent).toContain("Failed: 1"));
  expect(purchases.textContent).not.toContain("unavailable");
  expect(send.disabled).toBe(false);
  expect(choices[0].checked).toBe(true);
  expect(choices[0].disabled).toBe(false);
  expect(purchases.querySelector(".shopping-verification")).toBeNull();

  const write = Promise.withResolvers<void>();
  addItem.mockReturnValueOnce(write.promise);
  send.click();
  await waitForUi(() => expect(addItem).toHaveBeenCalledTimes(2));
  expect(purchases.querySelector(".batch-actions > ha-button")).toBe(send);
  expect(send.disabled).toBe(true);
  expect(purchases.querySelector('[role="alert"]')?.textContent).toContain("Added: 0. Failed: 1");
  write.resolve();
  await waitForUi(() => expect(purchases.querySelector(".batch-actions > ha-button")).toBeNull());
  expect(purchases.querySelector('[role="alert"]')).toBeNull();
  expect(purchases.querySelector('[role="status"]')?.textContent).toContain("1");
  expect(beforeRegistry).toHaveBeenCalledTimes(3);
  expect(addItem.mock.calls).toEqual([["Pale Ale — 5 kg"], ["Pale Ale — 5 kg"]]);
});

it("keeps all purchases selected while Shopping List is unavailable", async () => {
  const { openBatch, addItem, setState } = mountShopping("unavailable");
  const purchases = await openBatch();
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain(
      "Shopping list is unavailable",
    ),
  );
  expect(addItem).not.toHaveBeenCalled();
  expect(
    [...purchases.querySelectorAll<HaCheckbox>("ha-checkbox")].filter((box) => box.checked),
  ).toHaveLength(3);
  expect(purchases.querySelector('[role="status"]')).toBeNull();

  setState("0");
  await nextTick();
  expect(addItem).not.toHaveBeenCalled();
});

it("stops a purchase series when Shopping List becomes unavailable", async () => {
  const { openBatch, addItem, setState } = mountShopping();
  addItem.mockImplementationOnce(async () => setState("unavailable"));
  const purchases = await openBatch();
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() =>
    expect(purchases.querySelector('[role="alert"]')?.textContent).toContain(
      "Shopping list is unavailable",
    ),
  );
  expect(addItem.mock.calls).toEqual([["Pale Ale — 5 kg"]]);
  expect(
    [...purchases.querySelectorAll<HaCheckbox>("ha-checkbox")].filter((box) => box.checked),
  ).toHaveLength(2);
});

it("corrects a system Back during a shopping submission and allows Back after it settles", async ({
  onTestFinished,
}) => {
  const { previous, pop } = mockHistory(onTestFinished);
  const go = vi.spyOn(history, "go").mockImplementation(() => {});
  onTestFinished(() => go.mockRestore());

  const submitted = Promise.withResolvers<void>();
  const { card, root, addItem, openBatch } = mountShopping();
  card.setConfig({ navigation_history: true });
  addItem.mockReturnValue(submitted.promise);
  const purchases = await openBatch();
  const batch = history.state;
  const catalog = previous.at(-1);
  purchases.querySelector("ha-button")!.click();
  await waitForUi(() => expect(addItem).toHaveBeenCalled());

  pop(catalog);
  expect(go).toHaveBeenCalledExactlyOnceWith(1);
  pop(batch);
  await nextTick();
  expect(root.querySelector("h2")?.textContent).toBe("Dry stout");

  submitted.resolve();
  await waitForUi(() => expect(root.querySelector("ha-button")?.disabled).toBe(false));
  pop(catalog);
  await waitForUi(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  expect(go).toHaveBeenCalledOnce();
});

it("blocks immediately and delays shopping loading through a held write and a tab round trip", async () => {
  const { root, openBatch, addItem } = mountShopping();
  const purchases = await openBatch();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  addItem.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const primary = () => purchases.querySelector<HTMLButtonElement>(".batch-actions > ha-button")!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    primary().click();
    primary().click();
    await vi.advanceTimersByTimeAsync(499);
    expect(addItem).toHaveBeenCalledOnce();
    expect(primary().disabled).toBe(true);
    expect(primary().getAttribute("aria-busy")).toBe("true");
    expect(primary()).toHaveProperty("loading", false);
    await vi.advanceTimersByTimeAsync(2);
    expect(primary()).toHaveProperty("loading", true);
    const label = primary().textContent;
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(addItem).toHaveBeenCalledTimes(2);
    expect(primary().textContent).toBe(label);

    root.getElementById("batch-tab-overview")!.click();
    await nextTick();
    expect(primary()).toBeNull();
    await vi.advanceTimersByTimeAsync(501);
    root.getElementById("batch-tab-ingredients")!.click();
    await nextTick();
    expect(primary()).toHaveProperty("loading", false);
    expect(primary().getAttribute("aria-busy")).toBe("true");
    second.resolve();
    await vi.advanceTimersByTimeAsync(501);
    expect(primary()).toBeNull();
    expect(addItem).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["success", "rejection", "unknown"] as const)(
  "clears a quick shopping %s and isolates the next send from its old deadline",
  async (outcome) => {
    const { openBatch, addItem, beforeRegistry } = mountShopping();
    const purchases = await openBatch();
    const [, remaining, excluded] = purchases.querySelectorAll<HaCheckbox>("ha-checkbox");
    remaining.click();
    excluded.click();
    await nextTick();
    const button = () => purchases.querySelector<HTMLButtonElement>(".batch-actions > ha-button");
    const initial = button()!;
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    addItem.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      initial.click();
      await vi.advanceTimersByTimeAsync(100);
      expect(initial).toHaveProperty("loading", false);
      expect(initial.getAttribute("aria-busy")).toBe("true");
      if (outcome === "success") first.resolve();
      else first.reject({ code: outcome === "rejection" ? "service_exception" : 3 });
      await vi.advanceTimersByTimeAsync(0);
      expect(Boolean(button())).toBe(outcome === "rejection");
      expect(purchases.querySelector('ha-button[aria-busy="true"]')).toBeNull();
      if (outcome === "rejection") {
        expect(button()).toHaveProperty("loading", false);
        expect(purchases.textContent).toContain("Failed: 1");
      } else {
        expect(Boolean(purchases.querySelector(".shopping-verification"))).toBe(
          outcome === "unknown",
        );
        remaining.click();
        await nextTick();
      }

      await vi.advanceTimersByTimeAsync(200);
      const retry = button()!;
      retry.click();
      await vi.advanceTimersByTimeAsync(201);
      expect(retry).toHaveProperty("loading", false);
      expect(retry.getAttribute("aria-busy")).toBe("true");
      second.reject({ code: "service_exception" });
      await vi.advanceTimersByTimeAsync(501);
      expect(button()).toBe(retry);
      expect(retry).toHaveProperty("loading", false);
      expect(retry.getAttribute("aria-busy")).toBe("false");
      expect(retry.disabled).toBe(false);
      expect(beforeRegistry).toHaveBeenCalledTimes(2);
      expect(addItem.mock.calls).toEqual([
        ["Pale Ale — 5 kg"],
        [outcome === "rejection" ? "Pale Ale — 5 kg" : "Hops: Cascade — 20 g"],
      ]);
      expect(Boolean(purchases.querySelector(".shopping-verification"))).toBe(
        outcome === "unknown",
      );
    } finally {
      vi.useRealTimers();
    }
  },
);
