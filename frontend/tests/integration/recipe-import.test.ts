// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { installBreweryCardFixture, HaButton, type ExpansionPanel } from "../fixtures/brewery-card";
import { mountCatalog, recipeEntry, selectMenuItem, stout } from "../fixtures/brewery-card-helpers";

installBreweryCardFixture();

async function openImport(root: ShadowRoot) {
  await vi.waitFor(() => expect(root.querySelector(".catalog-import-action")).toBeTruthy());
  root.querySelector<HTMLElement>(".catalog-import-action")?.click();
  await nextTick();
  return root.querySelector<HTMLInputElement>('input[type="file"]')!;
}

it("restores import focus to the heading if the user becomes unavailable during button rendering", async ({
  onTestFinished,
}) => {
  const gate = Promise.withResolvers<void>();
  let awaitingButton = false;
  Object.defineProperty(HaButton.prototype, "updateComplete", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList.contains("catalog-import-action")) return undefined;
      awaitingButton = true;
      return gate.promise;
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(HaButton.prototype, "updateComplete");
    gate.resolve();
  });
  const callWS = vi.fn(async () => []) as HomeAssistant["callWS"];
  const card = mountCatalog(callWS, true);
  const root = card.shadowRoot!;
  await openImport(root);
  await vi.waitFor(() => expect(root.querySelector("input[type=file]")).toBeTruthy());
  root.querySelector<HTMLElement>("ha-button")!.click();
  await vi.waitFor(() => expect(awaitingButton).toBe(true));
  card.hass = { language: "en", callWS, user: undefined };
  await vi.waitFor(() => expect(root.querySelector(".catalog-import-action")).toBeNull());
  gate.resolve();
  await vi.waitFor(() => expect(root.activeElement).toBe(root.querySelector(".empty-heading")));
});

function chooseFile(input: HTMLInputElement, contents: string) {
  const file = new File([contents], "recipes.json", { type: "application/json" });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change"));
}

it("keeps a live single-recipe import locked when remounting the same element", async () => {
  const reply = Promise.withResolvers<typeof stout>();
  const next = Promise.withResolvers<typeof stout>();
  const imported = vi.fn().mockReturnValueOnce(reply.promise).mockReturnValueOnce(next.promise);
  const callWS = vi.fn(async ({ type, recipe_id }: { type: string; recipe_id?: string }) => {
    switch (type) {
      case "brewery/batches/list":
      case "brewery/recipes/list":
        return [];
      case "brewery/recipes/preview":
        return [{ position: 0, name: "Dry stout" }];
      case "brewery/recipes/import":
        return imported();
      case "brewery/recipes/get":
        return { ...stout, recipe: { ...stout.recipe, id: recipe_id } };
      default:
        throw new Error(type);
    }
  });
  const card = mountCatalog(callWS as HomeAssistant["callWS"], true);
  const root = card.shadowRoot!;
  chooseFile(await openImport(root), "first");
  await vi.waitFor(() => expect(imported).toHaveBeenCalledOnce());
  card.remove();
  document.body.append(card);
  const input = () => root.querySelector<HTMLInputElement>('input[type="file"]')!;
  await vi.waitFor(() => expect(input()?.disabled).toBe(true));
  expect(root.textContent).not.toContain("I checked the result");
  chooseFile(input(), "duplicate");
  await nextTick();
  expect(imported).toHaveBeenCalledOnce();
  reply.resolve(stout);
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/get", recipe_id: "stout" }),
  );
  root.querySelector("ha-button")!.click();
  chooseFile(await openImport(root), "next");
  await vi.waitFor(() => expect(imported).toHaveBeenCalledTimes(2));
  next.resolve({ ...stout, recipe: { ...stout.recipe, id: "next" } });
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/get", recipe_id: "next" }),
  );
});

it("imports the second entry, returns to the catalog and reopens its ingredients", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/batches/list":
        return [];
      case "brewery/recipes/list":
        return callWS.mock.calls.length === 1 ? [] : [recipeEntry(stout)];
      case "brewery/recipes/preview":
        return [
          { position: 0, name: "Amber" },
          { position: 1, name: "Dry stout" },
        ];
      default:
        return stout;
    }
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  chooseFile(await openImport(root), "example");
  await vi.waitFor(() => expect(root.querySelectorAll("ha-radio-option")).toHaveLength(2));
  const group = root.querySelector("ha-radio-group")!;
  group.value = root.querySelectorAll("ha-radio-option")[1].getAttribute("value")!;
  group.dispatchEvent(new Event("change"));
  await nextTick();
  const secondChoice = root.querySelector<HTMLElement>(
    '.selected-file ha-icon-button[label="Choose a BeerJSON file"]',
  )!;
  const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  const openPicker = vi.spyOn(input, "click");
  const callsBeforeCancel = callWS.mock.calls.length;
  secondChoice.click();
  expect(openPicker).toHaveBeenCalledOnce();
  input.dispatchEvent(new Event("cancel"));
  await nextTick();
  expect(callWS.mock.calls).toHaveLength(callsBeforeCancel);
  expect(root.querySelector(".file-name")?.textContent).toBe("recipes.json");
  expect(group.value).toBe("1");
  [...root.querySelectorAll("ha-button")]
    .find((button) => button.textContent?.trim() === "Import recipe")!
    .click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/recipes/import",
    position: 1,
    document: "example",
  });

  root.querySelector("ha-button")?.click();
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")?.click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(
    callWS.mock.calls.filter(([message]) => message.type === "brewery/recipes/get"),
  ).toHaveLength(2);
});

it("localizes invalid BeerJSON and keeps internal errors out of the card", async () => {
  const path = "$.beerjson.recipes[1].name";
  const callWS = vi.fn(async ({ type, document }: { type: string; document?: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    if (document === "invalid") {
      throw {
        code: "invalid_document",
        translation_domain: "brewery",
        translation_key: "invalid_document",
        translation_placeholders: { path },
      };
    }
    throw new Error("backend details");
  });
  const loadBackendTranslation = vi.fn(async () =>
    vi.fn((key, values) => {
      expect(key).toBe("component.brewery.exceptions.invalid_document.message");
      return `Invalid BeerJSON at ${values.path}`;
    }),
  );
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    loadBackendTranslation,
  ).shadowRoot!;
  const input = await openImport(root);
  input.dispatchEvent(new Event("cancel"));
  expect(callWS.mock.calls.some(([{ type }]) => type === "brewery/recipes/preview")).toBe(false);
  chooseFile(input, "invalid");
  await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain(path));
  expect(root.querySelector(".file-name")?.textContent).toBe("recipes.json");
  const remove = root.querySelector<HTMLElement>(
    '.selected-file ha-icon-button[label="Remove file"]',
  )!;
  expect(remove.getAttribute("label")).toBe("Remove file");
  remove.click();
  await nextTick();
  expect(root.querySelector("[role=alert]")).toBeNull();
  expect(root.querySelector(".file-name")).toBeNull();
  expect(root.activeElement?.textContent?.trim()).toBe("Choose a BeerJSON file");
  expect(loadBackendTranslation).toHaveBeenCalledWith("exceptions", ["brewery"]);

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    chooseFile(input, "unknown");
    await vi.waitFor(() =>
      expect(root.querySelector("[role=alert]")?.textContent).toContain(
        "Could not complete the request",
      ),
    );
    expect(root.textContent).not.toContain("backend details");
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("explains an empty BeerJSON preview", async () => {
  const callWS = vi.fn(async () => []);
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  chooseFile(await openImport(root), "empty");
  await vi.waitFor(() =>
    expect(root.querySelector("[role=status]")?.textContent).toContain(
      "This file contains no recipes",
    ),
  );
  expect(root.querySelector("ha-radio-group")).toBeNull();
});

it("shows a safe message and the field path when HA has no translation", async () => {
  const path = "$.beerjson.recipes[0].name";
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    throw {
      code: "invalid_document",
      translation_domain: "brewery",
      translation_key: "invalid_document",
      translation_placeholders: { path },
    };
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    async () => () => "",
  ).shadowRoot!;
  chooseFile(await openImport(root), "invalid");
  await vi.waitFor(() => {
    const alert = root.querySelector("[role=alert]");
    expect(alert?.textContent).toContain("Could not complete the request");
    expect(alert?.querySelector("code")?.textContent).toBe(path);
  });
});

it("auto-imports a single recipe once while keeping another card independently usable", async () => {
  const submitted = Promise.withResolvers<typeof stout>();
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [recipeEntry(stout)];
    if (type === "brewery/recipes/preview") return [{ position: 0, name: "Dry stout" }];
    if (type === "brewery/recipes/import") return submitted.promise;
    return stout;
  });
  const first = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const second = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const input = await openImport(first);
  chooseFile(input, "example");
  const confirm = () => first.querySelectorAll("ha-button")[1];
  await vi.waitFor(() => expect(confirm()?.disabled).toBe(true));
  confirm().click();
  chooseFile(input, "another file");
  await nextTick();
  expect(confirm().disabled).toBe(true);
  expect(first.querySelector("ha-button")?.disabled).toBe(true);
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/preview")).toHaveLength(
    1,
  );
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/import")).toEqual([
    [{ type: "brewery/recipes/import", document: "example", position: 0 }],
  ]);
  const secondFile = await openImport(second);
  expect(secondFile.value).toBe("");
  expect(second.textContent).not.toContain("Dry stout");

  submitted.resolve(stout);
  await vi.waitFor(() => expect(first.textContent).toContain("3.8 kg"));
  expect(first.textContent).toContain("Pale malt");
  expect(second.querySelector('input[type="file"]')).toBe(secondFile);
  expect(second.textContent).not.toContain("Pale malt");
});

it("retains the selected recipe for retry after a failed import", async () => {
  const write = vi
    .fn()
    .mockRejectedValueOnce({
      code: "invalid_document",
      translation_domain: "brewery",
      translation_key: "invalid_document",
    })
    .mockResolvedValueOnce(stout);
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/batches/list") return [];
    if (type === "brewery/recipes/list") return [];
    if (type === "brewery/recipes/preview") return [{ position: 0, name: "Dry stout" }];
    if (type === "brewery/recipes/import") return write();
    return stout;
  });
  const root = mountCatalog(
    callWS as HomeAssistant["callWS"],
    true,
    async () => () => "Import failed",
  ).shadowRoot!;
  chooseFile(await openImport(root), "example");
  const confirm = () =>
    [...root.querySelectorAll("ha-button")].find(
      (button) => button.textContent?.trim() === "Import recipe",
    )!;
  await vi.waitFor(() =>
    expect(root.querySelector("[role=alert]")?.textContent).toContain("Import failed"),
  );
  expect(confirm().disabled).toBe(false);
  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("Pale malt"));
  expect(callWS.mock.calls.filter(([{ type }]) => type === "brewery/recipes/import")).toEqual([
    [{ type: "brewery/recipes/import", document: "example", position: 0 }],
    [{ type: "brewery/recipes/import", document: "example", position: 0 }],
  ]);
});

it.each(["matched", "without ranges", "without URL", "unmatched", "missing"] as const)(
  "renders a BJCP style %s",
  async (scenario) => {
    const hasRange = scenario === "matched";
    const linked = hasRange || scenario === "without ranges";
    const confirmed = linked || scenario === "without URL";
    const url = "https://www.bjcp.org/style/2021/18/18A/";
    const entry = {
      ...stout,
      recipe: {
        ...stout.recipe,
        beerjson: {
          ...stout.recipe.beerjson,
          style:
            scenario === "missing"
              ? undefined
              : {
                  name: "Blonde Ale",
                  style_guide: "BJCP 2021",
                  category_number: 18,
                  style_letter: "A",
                  url: "javascript:alert(1)",
                },
          color_estimate: { value: 10.04, unit: "SRM" },
          original_gravity: { value: 1.0404, unit: "sg" },
          ibu_estimate: { value: { value: 15.4, unit: "IBUs" } },
          alcohol_by_volume: { value: 4.25, unit: "%" },
        },
      },
    };
    const callWS = vi.fn(async ({ type }: { type: string }) =>
      type === "brewery/batches/list"
        ? []
        : type === "brewery/recipes/list"
          ? [recipeEntry(entry)]
          : {
              ...entry,
              bjcp_style: confirmed
                ? {
                    edition: 2021,
                    code: "18A",
                    name: "Blonde Ale",
                    official_url: linked ? url : undefined,
                  }
                : undefined,
              style_ranges: hasRange
                ? [{ metric: "color", code: "18A", min: 3, max: 6, outside: true }]
                : undefined,
              diagnostics: hasRange
                ? [
                    {
                      code: "bjcp",
                      severity: "warning",
                      ranges: [{ metric: "color", min: 3, max: 6, value: 10, unit: "SRM" }],
                    },
                  ]
                : [],
            },
    );
    const card = mountCatalog(callWS as HomeAssistant["callWS"]);
    const root = card.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")?.click();
    await vi.waitFor(() => expect(root.textContent).toContain("10 SRM"));

    if (hasRange) {
      expect(root.textContent).toContain("1.040 SG");
    }
    expect(root.textContent?.includes("3–6 SRM")).toBe(hasRange);
    expect(root.textContent?.match(/BJCP 18A/g) ?? []).toHaveLength(scenario === "missing" ? 0 : 1);
    expect(root.querySelector(".targets .outside")).toBeNull();
    expect(Boolean(root.querySelector('[data-code="bjcp"]'))).toBe(hasRange);
    const link = root.querySelector(".recipe-style a");
    if (linked) {
      expect(link?.getAttribute("href")).toBe(url);
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      if (hasRange) {
        card.hass = { ...card.hass, language: "ru" };
        await vi.waitFor(() =>
          expect(root.querySelector(".recipe-style")?.textContent).toContain("(Blonde Ale)"),
        );
      }
    } else {
      expect(link).toBeNull();
    }
  },
);

it("preserves imported water-agent quantities and still rounds other small doses", async () => {
  const entry = {
    ...stout,
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        ingredients: {
          ...stout.recipe.beerjson.ingredients,
          miscellaneous_additions: [
            { name: "Addition A", type: "water agent", amount: { value: 0.14, unit: "g" } },
            { name: "Addition B", type: "water agent", amount: { value: 120, unit: "mg" } },
            { name: "Addition C", type: "water agent", amount: { value: 0.1234, unit: "ml" } },
            { name: "Addition D", type: "spice", amount: { value: 0.14, unit: "g" } },
          ],
        },
      },
    },
  };
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/batches/list"
      ? []
      : type === "brewery/recipes/list"
        ? [recipeEntry(entry)]
        : entry,
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  const recipe = await vi.waitFor(() => {
    const button = root.querySelector<HTMLElement>(".recipes ha-list-item-button");
    expect(button).toBeTruthy();
    return button!;
  });
  recipe.click();

  await vi.waitFor(() => {
    const rows = [...root.querySelectorAll(".ingredient-table tbody tr")];
    const quantities = rows
      .filter((row) =>
        row.querySelector('th[scope="row"]')?.textContent?.trim().startsWith("Addition "),
      )
      .map((row) => row.querySelector("td")?.textContent?.trim());
    expect(quantities).toEqual(["0.1 g", "0.14 g", "120 mg", "0.1234 mL"]);
    const reference = root.querySelector(".author-water-treatment");
    expect(reference?.textContent).toContain("For reference");
    expect(reference?.querySelectorAll("td")).toHaveLength(3);
    expect(reference?.textContent).not.toContain("Addition D");
  });
});

it.each(["empty", "absent"] as const)(
  "keeps recipe diagnostics revision-aligned through refusal and a delayed reimport read (%s)",
  async (projection) => {
    const path = "$.beerjson.recipes[0].ingredients.culture_additions";
    const requestFailed = "Add yeast in the recipe editor";
    let current = stout;
    const refreshed = Promise.withResolvers<typeof stout & { diagnostics?: [] }>();
    const initialDiagnostics = [
      {
        code: "bjcp",
        severity: "warning",
        ranges: [
          { metric: "ibu", min: 20, max: 40, value: 40.1, unit: "IBUs" },
          { metric: "alcohol_by_volume", min: 4, max: 6, value: 6.04, unit: "%" },
        ],
      },
    ];
    const callWS = vi.fn(async (request: Record<string, unknown>) => {
      switch (request.type) {
        case "brewery/recipes/list":
          return [recipeEntry(current)];
        case "brewery/recipes/get":
          return current === stout
            ? { ...current, diagnostics: initialDiagnostics }
            : refreshed.promise;
        case "brewery/batches/list":
          return [
            { recipe_id: stout.recipe.id, status: "planned", revision: 1 },
            { recipe_id: stout.recipe.id, status: "active", revision: 2 },
            { recipe_id: "other", status: "planned", revision: 1 },
          ];
        case "brewery/recipes/preview":
          return [{ position: 0, name: "Revised stout" }];
        case "brewery/recipes/reimport":
          if (request.document === "missing yeast") {
            throw {
              code: "missing_yeast",
              translation_domain: "brewery",
              translation_key: "missing_yeast",
              translation_placeholders: { path },
            };
          }
          current = {
            ...stout,
            revision: stout.revision + 1,
            recipe: {
              ...stout.recipe,
              beerjson: { ...stout.recipe.beerjson, name: "Revised stout" },
            },
          };
          return current;
        default:
          throw new Error(String(request.type));
      }
    });
    const root = mountCatalog(
      callWS as HomeAssistant["callWS"],
      true,
      async () => (_key, values) => `${requestFailed}. ${values?.path}`,
    ).shadowRoot!;
    const reimport = () =>
      [...root.querySelectorAll<HTMLButtonElement>("ha-button, ha-dropdown-item")].find(
        (button) => button.textContent?.trim() === "Update from BeerJSON",
      );
    const writes = () =>
      callWS.mock.calls
        .map(([request]) => request)
        .filter(({ type }) => type === "brewery/recipes/reimport");
    await vi.waitFor(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
    root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
    await vi.waitFor(() => expect(reimport()).toBeTruthy());
    selectMenuItem(reimport()!);
    await vi.waitFor(() => expect(root.textContent).toContain("Replace recipe Dry stout"));
    const back = root.querySelector<HTMLElement & { accessibleLabel: string }>(
      ".navigation ha-button",
    )!;
    expect(back.textContent?.trim()).toBe("Recipe");
    expect(back.accessibleLabel).toBe("Return to recipe");
    back.click();
    await vi.waitFor(() => expect(reimport()?.localName).toBe("ha-dropdown-item"));
    expect(writes()).toHaveLength(0);
    const panel = root.querySelector<ExpansionPanel>(".recipe-diagnostics ha-expansion-panel")!;
    const callsBeforeDisclosure = callWS.mock.calls.length;
    panel.shadowRoot!.querySelector("button")!.click();
    expect(panel.expanded).toBe(true);
    expect(panel.textContent).toContain("40.1");
    expect(panel.textContent).toContain("6.04");
    expect(callWS.mock.calls).toHaveLength(callsBeforeDisclosure);
    selectMenuItem(reimport()!);
    await vi.waitFor(() => expect(root.querySelector('input[type="file"]')).toBeTruthy());
    const file = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    chooseFile(file, "missing yeast");
    await vi.waitFor(() => expect(root.textContent).toContain("Planned batches: 1."));
    expect(writes()).toHaveLength(0);
    reimport()!.click();
    await vi.waitFor(() =>
      expect(root.querySelector("[role=alert]")?.textContent).toContain(requestFailed),
    );
    expect(root.querySelector("[role=alert]")?.textContent).toContain(path);
    expect(current).toBe(stout);
    const readsAndWrites = callWS.mock.calls.length;
    const openPicker = vi.spyOn(file, "click");
    root
      .querySelector<HTMLElement>('.selected-file ha-icon-button[label="Choose a BeerJSON file"]')!
      .click();
    expect(openPicker).toHaveBeenCalledOnce();
    file.dispatchEvent(new Event("cancel"));
    await nextTick();
    expect(callWS.mock.calls).toHaveLength(readsAndWrites);
    expect(root.querySelector("[role=alert]")?.textContent).toContain(path);
    expect(root.querySelector(".file-name")?.textContent).toBe("recipes.json");
    chooseFile(file, "valid recipe");
    await nextTick();
    await vi.waitFor(() => expect(reimport()?.disabled).toBe(false));
    reimport()!.click();
    await vi.waitFor(() => {
      expect(
        callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/get"),
      ).toHaveLength(3);
      expect(root.querySelector('input[type="file"]')).toBeNull();
    });
    expect(root.textContent).not.toContain("Revised stout");
    expect(root.querySelector(".diagnostics-unavailable")).toBeNull();
    refreshed.resolve(projection === "empty" ? { ...current, diagnostics: [] } : current);
    await vi.waitFor(() => expect(root.querySelector("h2")?.textContent).toBe("Revised stout"));
    expect(root.querySelector(".recipe-diagnostics")).toBeNull();
    expect(Boolean(root.querySelector(".diagnostics-unavailable"))).toBe(projection === "absent");
    expect(root.activeElement).toBe(root.querySelector("h2"));
    expect(
      callWS.mock.calls.filter(([request]) => request.type === "brewery/recipes/get"),
    ).toHaveLength(3);
    expect(writes()).toEqual(
      ["missing yeast", "valid recipe"].map((document) => ({
        type: "brewery/recipes/reimport",
        recipe_id: stout.recipe.id,
        expected_revision: stout.revision,
        document,
        position: 0,
      })),
    );
  },
);
