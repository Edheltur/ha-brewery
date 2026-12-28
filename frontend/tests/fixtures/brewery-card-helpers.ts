import { waitForUi } from "../wait-for-ui";
import { expect, vi } from "vitest";
import { nextTick } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { createBreweryCard } from "./brewery-card";

export const stout = {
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

export function recipeEntry(result: {
  revision: number;
  recipe: { id: string; beerjson: { name: string; style?: { name: string } } };
}) {
  const { id, beerjson } = result.recipe;
  return {
    id,
    revision: result.revision,
    name: beerjson.name,
    style: beerjson.style?.name,
    glass: "pint" as const,
  };
}

export function mountCatalog(
  callWS: HomeAssistant["callWS"],
  admin = false,
  loadBackendTranslation?: HomeAssistant["loadBackendTranslation"],
  connection?: HomeAssistant["connection"],
) {
  const card = createBreweryCard();
  card.layout = undefined;
  card.preview = false;
  card.hass = {
    language: "en",
    callWS,
    user: { is_admin: admin },
    loadBackendTranslation,
    connection,
  };
  document.body.append(card);
  return card;
}

export function expectDestination(panel: HTMLElement, path: string) {
  const navigate = vi.spyOn(history, "pushState").mockImplementation(() => {});
  try {
    panel.querySelector<HTMLElement>(".ha-destination")!.click();
    expect(navigate).toHaveBeenCalledWith(null, "", path);
  } finally {
    navigate.mockRestore();
  }
}

export function mockHistory(onTestFinished: (cleanup: () => void) => void) {
  const original = history.state;
  const previous: unknown[] = [];
  const push = vi.spyOn(history, "pushState").mockImplementation((state) => {
    previous.push(history.state);
    history.replaceState(state, "");
  });
  onTestFinished(() => {
    push.mockRestore();
    history.replaceState(original, "");
  });
  const pop = (state: unknown) => {
    history.replaceState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  };
  return { previous, pop };
}

export const coolingSchema = [
  {
    name: "chiller_type",
    label_key: "batch.fields.chiller_type",
    selector: {
      select: {
        options: [
          { value: "unspecified", label_key: "ui.planning.chiller_unspecified" },
          ...["immersion", "counterflow", "plate", "none"].map((kind) => ({
            value: kind,
            label_key: `batch.chiller_types.${kind}.title`,
          })),
        ],
      },
    },
  },
  {
    name: "use_prechiller",
    label_key: "batch.fields.use_prechiller",
    selector: { boolean: {} },
  },
];

export function batchCreateForm(form: { schema: readonly unknown[]; data: object }) {
  return {
    form: {
      schema: [...form.schema, ...coolingSchema],
      data: { chiller_type: "unspecified", use_prechiller: false, ...form.data },
    },
    recipe_name: stout.recipe.beerjson.name,
    recipe_heading: recipeEntry(stout),
    batch_size: { value: 19, unit: "l" },
    recipe_revision: stout.revision,
    water_targets: {},
  };
}

export function waterEditor(root: ShadowRoot) {
  function action(label: string) {
    return [...root.querySelectorAll<HTMLButtonElement>("ha-button, button, ha-icon-button")].find(
      (button) => (button.getAttribute("label") ?? button.textContent?.trim()) === label,
    )!;
  }
  async function click(label: string) {
    await waitForUi(() => expect(action(label)?.disabled).toBe(false));
    action(label).click();
    await nextTick();
  }
  function input(name: string) {
    return root.querySelector<HTMLInputElement>(`input[id$="-${name}"]`)!;
  }
  function enter(name: string, value: string) {
    input(name).value = value;
    input(name).dispatchEvent(new Event("input"));
  }
  return { action, click, input, enter };
}

export function selectMenuItem(item: HTMLElement) {
  item
    .closest("ha-dropdown")!
    .dispatchEvent(
      new CustomEvent("wa-select", { detail: { item: { value: item.getAttribute("value") } } }),
    );
}
