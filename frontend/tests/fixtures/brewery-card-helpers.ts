import { expect, vi } from "vitest";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { CardElement } from "./brewery-card";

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
  const card = document.createElement("brewery-card") as CardElement;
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
