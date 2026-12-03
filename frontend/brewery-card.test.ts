// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import "./brewery-card";
import type { HomeAssistant } from "./brewery-card";

type CardElement = HTMLElement & { hass: HomeAssistant };

afterEach(() => document.body.replaceChildren());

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
  expect(cardRoot.querySelector("link")?.href).toMatch(/\/brewery-card\.css$/);
  expect(document.querySelector("link")).toBeNull();
});
