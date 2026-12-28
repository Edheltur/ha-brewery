// @vitest-environment happy-dom
import { waitForUi } from "../wait-for-ui";
import { expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { stylesheetUrl } from "../../app/stylesheet-url";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { createBreweryCard, installBreweryCardFixture } from "../fixtures/brewery-card";
import { mountCatalog } from "../fixtures/brewery-card-helpers";

const { fetchStylesheet } = installBreweryCardFixture();

it("waits for the first catalog before showing interactive controls", async ({
  onTestFinished,
}) => {
  const catalog = Promise.withResolvers<void>();
  const started = vi.fn();
  vi.doMock("../../../custom_components/brewery/data/locales/en.json", async (importOriginal) => {
    started();
    await catalog.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    catalog.resolve();
    vi.doUnmock("../../../custom_components/brewery/data/locales/en.json");
  });

  const card = mountCatalog(vi.fn(async () => []) as HomeAssistant["callWS"], true);
  await waitForUi(() => expect(started).toHaveBeenCalledOnce());
  expect(card.shadowRoot!.querySelector("ha-button")).toBeNull();

  catalog.resolve();
  await waitForUi(() => expect(card.shadowRoot!.textContent).toContain("Import recipe"));
});

it("lists Brewery in the Lovelace card picker", () => {
  expect(window.customCards).toContainEqual(
    expect.objectContaining({
      type: "brewery-card",
      name: "Brewery",
    }),
  );
});

it("resolves versioned CSS beside the entry module", () => {
  const entry = "https://ha.example/brewery/frontend/brewery-card.js?other=1&v=0.2.0-rc.1%2Bbuild";
  expect(stylesheetUrl(entry).href).toBe(
    "https://ha.example/brewery/frontend/brewery-card.css?v=0.2.0-rc.1%2Bbuild",
  );
});

it("loads CSS once and shares the sheet across separate shadow roots", async () => {
  const first = createBreweryCard();
  const second = createBreweryCard();
  document.body.append(first, second);

  const firstRoot = first.shadowRoot!;
  const secondRoot = second.shadowRoot!;
  await waitForUi(() => expect(secondRoot.adoptedStyleSheets).toHaveLength(1));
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
