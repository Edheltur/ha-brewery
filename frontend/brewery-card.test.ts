// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import "./brewery-card";
import type { HomeAssistant } from "./brewery-card";

type CardElement = HTMLElement & { hass: HomeAssistant };

const fetchStylesheet = vi.fn(async () => new Response("section { padding: 16px; }"));

beforeAll(() => vi.stubGlobal("fetch", fetchStylesheet));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => document.body.replaceChildren());

it("waits for the first catalog before showing interactive controls", async ({
  onTestFinished,
}) => {
  const catalog = Promise.withResolvers<void>();
  const started = vi.fn();
  vi.doMock("../custom_components/brewery/data/locales/en.json", async (importOriginal) => {
    started();
    await catalog.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    catalog.resolve();
    vi.doUnmock("../custom_components/brewery/data/locales/en.json");
  });

  const card = mountCatalog(vi.fn(async () => []) as HomeAssistant["callWS"], true);
  await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
  expect(card.shadowRoot!.querySelector("button")).toBeNull();

  catalog.resolve();
  await vi.waitFor(() => expect(card.shadowRoot!.textContent).toContain("Import BeerJSON"));
});

it("lists Brewery in the Lovelace card picker", () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({
      type: "brewery-card",
      name: "Brewery",
    }),
  );
});

it("loads CSS once and shares the sheet across separate shadow roots", async () => {
  const first = document.createElement("brewery-card");
  const second = document.createElement("brewery-card");
  document.body.append(first, second);

  const firstRoot = first.shadowRoot!;
  const secondRoot = second.shadowRoot!;
  await vi.waitFor(() => expect(secondRoot.adoptedStyleSheets).toHaveLength(1));
  const sheet = secondRoot.adoptedStyleSheets[0];

  expect(firstRoot.adoptedStyleSheets).toEqual([sheet]);
  expect(firstRoot.adoptedStyleSheets[0]).toBe(sheet);
  expect(sheet.cssRules[0].cssText).toContain("padding: 16px");
  expect(fetchStylesheet).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pathname: expect.stringMatching(/\/brewery-card\.css$/) }),
  );
  expect(document.adoptedStyleSheets).toHaveLength(0);

  first.remove();
  document.body.append(first);
  await nextTick();
  expect(firstRoot.adoptedStyleSheets).toHaveLength(1);
});

const stout = {
  revision: 1,
  recipe: {
    id: "stout",
    beerjson: {
      name: "Dry stout",
      ingredients: {
        fermentable_additions: [{ name: "Pale malt", amount: { value: 3.8, unit: "kg" } }],
      },
    },
  },
};

function mountCatalog(
  callWS: HomeAssistant["callWS"],
  admin = false,
  loadBackendTranslation?: HomeAssistant["loadBackendTranslation"],
) {
  const card = document.createElement("brewery-card") as CardElement;
  card.hass = { language: "en", callWS, user: { is_admin: admin }, loadBackendTranslation };
  document.body.append(card);
  return card;
}

async function openImport(root: ShadowRoot) {
  await vi.waitFor(() =>
    expect(root.querySelector("button")?.textContent).toContain("Import BeerJSON"),
  );
  root.querySelector("button")?.click();
  await nextTick();
  return root.querySelector<HTMLInputElement>("input[type=file]")!;
}

function chooseFile(input: HTMLInputElement, contents: string) {
  const file = new File([contents], "recipes.json", { type: "application/json" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change"));
}

it("imports the second entry, returns to the catalog and reopens its ingredients", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    switch (type) {
      case "brewery/recipes/list":
        return callWS.mock.calls.length === 1 ? [] : [stout];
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
  await vi.waitFor(() => expect(root.querySelectorAll("input[type=radio]")).toHaveLength(2));
  root.querySelectorAll<HTMLInputElement>("input[type=radio]")[1].click();
  await nextTick();
  root.querySelectorAll("button")[2].click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/recipes/import",
    position: 1,
    document: "example",
  });

  root.querySelector("button")?.click();
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  root.querySelector<HTMLButtonElement>(".recipes button")?.click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(
    callWS.mock.calls.filter(([message]) => message.type === "brewery/recipes/get"),
  ).toHaveLength(2);
});

it("shows the filename below the file picker and confirms a single recipe without a selection", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/recipes/list") return [];
    if (type === "brewery/recipes/preview") return [{ position: 0, name: "Dry stout" }];
    return stout;
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  const input = await openImport(root);
  chooseFile(input, "example");
  const confirm = () => root.querySelectorAll("button")[2];
  await vi.waitFor(() => expect(confirm()?.disabled).toBe(false));

  expect(input.nextElementSibling?.tagName).toBe("DIV");
  expect(input.nextElementSibling?.textContent).toBe("recipes.json");
  expect(root.textContent).toContain("Dry stout");
  expect(root.querySelector("fieldset, ha-radio-group")).toBeNull();
  expect(root.textContent).not.toContain("Choose a recipe");

  confirm().click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/recipes/import",
    document: "example",
    position: 0,
  });
});

it("localizes invalid BeerJSON and keeps internal errors out of the card", async () => {
  const path = "$.beerjson.recipes[1].name";
  const callWS = vi.fn(async ({ type, document }: { type: string; document?: string }) => {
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
  chooseFile(input, "invalid");
  await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain(path));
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

it("shows the catalog to a non-admin without offering import", async () => {
  const callWS = vi.fn(async () => [stout]);
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  expect(root.textContent).not.toContain("Import BeerJSON");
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
  expect(root.querySelector("fieldset")).toBeNull();
});

it("shows a safe message and the field path when HA has no translation", async () => {
  const path = "$.beerjson.recipes[0].name";
  const callWS = vi.fn(async ({ type }: { type: string }) => {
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

it("refreshes with updated hass and reloads the catalog on reconnect", async () => {
  const first = vi.fn(async () => []);
  const updated = vi.fn(async () => [stout]);
  const card = mountCatalog(first as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  await vi.waitFor(() => expect(root.textContent).toContain("No recipes"));

  card.hass = { language: "en", callWS: updated as HomeAssistant["callWS"] };
  await nextTick();
  root.querySelector("button")?.click();
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  expect(updated).toHaveBeenCalledExactlyOnceWith({ type: "brewery/recipes/list" });

  card.remove();
  expect(root.querySelector("section")).toBeNull();
  document.body.append(card);
  await vi.waitFor(() =>
    expect(root.querySelector(".recipes")?.textContent).toContain("Dry stout"),
  );
  expect(updated).toHaveBeenCalledTimes(2);
});

it("imports through HA file and radio elements registered after mounting", async () => {
  class FileUpload extends HTMLElement {
    value?: File;
    disabled = false;
  }
  class RadioGroup extends HTMLElement {
    value = "";
    disabled = false;
  }
  const callWS = vi.fn(async ({ type }: { type: string }) => {
    if (type === "brewery/recipes/list") return [];
    if (type === "brewery/recipes/preview") {
      return [
        { position: 0, name: "Amber" },
        { position: 1, name: "Dry stout" },
      ];
    }
    return stout;
  });
  const root = mountCatalog(callWS as HomeAssistant["callWS"], true).shadowRoot!;
  expect(await openImport(root)).not.toBeNull();
  customElements.define("ha-file-upload", FileUpload);
  customElements.define("ha-radio-group", RadioGroup);
  customElements.define("ha-radio-option", class extends HTMLElement {});

  await vi.waitFor(() => expect(root.querySelector("ha-file-upload")).toBeInstanceOf(FileUpload));
  const upload = root.querySelector<FileUpload>("ha-file-upload")!;
  const file = new File(["example"], "recipes.json");
  upload.dispatchEvent(new CustomEvent("file-picked", { detail: { files: [file] } }));
  await vi.waitFor(() => expect(root.querySelectorAll("ha-radio-option")).toHaveLength(2));
  expect(upload.value).toBe(file);
  expect(upload.disabled).toBe(false);

  const group = root.querySelector<RadioGroup>("ha-radio-group")!;
  expect(group.value).toBe("");
  group.value = root.querySelectorAll("ha-radio-option")[1].getAttribute("value")!;
  group.dispatchEvent(new Event("change"));
  await nextTick();
  root.querySelectorAll("button")[1].click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  expect(callWS).toHaveBeenCalledWith({
    type: "brewery/recipes/import",
    document: "example",
    position: 1,
  });
});

it.each([true, false])("renders recipe targets with style ranges present=%s", async (hasRange) => {
  const entry = {
    ...stout,
    recipe: {
      ...stout.recipe,
      beerjson: {
        ...stout.recipe.beerjson,
        color_estimate: { value: 10.04, unit: "EBC" },
        original_gravity: { value: 1.0404, unit: "sg" },
        ibu_estimate: { value: { value: 15.4, unit: "IBUs" } },
        alcohol_by_volume: { value: 4.25, unit: "%" },
      },
    },
  };
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/list"
      ? [entry]
      : {
          ...entry,
          style_ranges: hasRange
            ? [{ metric: "color", code: "1A", min: 3.94, max: 5.91, outside: true }]
            : undefined,
        },
  );
  const root = mountCatalog(callWS as HomeAssistant["callWS"]).shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector(".recipes button")).toBeTruthy());
  root.querySelector<HTMLButtonElement>(".recipes button")?.click();
  await vi.waitFor(() => expect(root.textContent).toContain("10 EBC"));

  for (const text of ["Pale malt", "1.04 SG", "15 IBU", "4.3 %"]) {
    expect(root.textContent).toContain(text);
  }
  expect(root.textContent?.includes("BJCP 1A · 3.9–5.9 EBC")).toBe(hasRange);
  expect(root.textContent?.includes("Outside style range")).toBe(hasRange);
});

it("keeps the active recipe and its DOM when HA changes language", async () => {
  const callWS = vi.fn(async ({ type }: { type: string }) =>
    type === "brewery/recipes/list" ? [stout] : stout,
  );
  const card = mountCatalog(callWS as HomeAssistant["callWS"]);
  const root = card.shadowRoot!;
  const recipeButton = await vi.waitFor(() => {
    const button = [...root.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Dry stout"),
    );
    expect(button).toBeDefined();
    return button!;
  });
  recipeButton.click();
  await vi.waitFor(() => expect(root.textContent).toContain("3.8 kg"));
  const section = root.querySelector("section");
  card.hass = { language: "ru", callWS: callWS as HomeAssistant["callWS"] };

  await vi.waitFor(() => expect(root.textContent).toMatch(/3[,.]8\s+кг/));
  expect(root.querySelector("section")).toBe(section);
  expect(callWS).toHaveBeenCalledTimes(2);
});
