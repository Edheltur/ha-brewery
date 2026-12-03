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

it("passes hass across mount, updates and reconnect", async () => {
  const card = document.createElement("brewery-card") as CardElement;
  const first = vi.fn(async () => []);
  const updated = vi.fn(async () => [1]);
  const cardRoot = card.shadowRoot!;
  card.hass = { language: "en", callWS: first as HomeAssistant["callWS"] };
  document.body.append(card);

  await vi.waitFor(() =>
    expect(cardRoot.querySelector("button")?.textContent).toContain("Refresh"),
  );
  cardRoot.querySelector("button")?.click();
  expect(first).toHaveBeenCalledExactlyOnceWith({ type: "brewery/recipes/list" });
  await vi.waitFor(() =>
    expect(cardRoot.querySelector("[role=status]")?.textContent).toContain("No recipes"),
  );

  card.hass = { language: "en", callWS: updated as HomeAssistant["callWS"] };
  await nextTick();
  cardRoot.querySelector("button")?.click();
  expect(updated).toHaveBeenCalledExactlyOnceWith({ type: "brewery/recipes/list" });
  await vi.waitFor(() =>
    expect(cardRoot.querySelector("[role=status]")?.textContent).toContain("1 recipe"),
  );

  card.remove();
  expect(cardRoot.querySelector("section")).toBeNull();
  document.body.append(card);
  await vi.waitFor(() => expect(cardRoot.querySelectorAll("button")).toHaveLength(1));
  cardRoot.querySelector("button")?.click();
  expect(updated).toHaveBeenCalledTimes(2);
});
