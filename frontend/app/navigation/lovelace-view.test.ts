// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { sameLovelaceView } from "./lovelace-view";

it("matches only explicit aliases for the card's composed Lovelace view", () => {
  const root = Object.assign(document.createElement("hui-root"), { route: { prefix: "/lab" } });
  const view = Object.assign(document.createElement("hui-view"), {
    index: 0,
    lovelace: { config: { views: [{ path: "brew" }, { path: "other" }, { path: "01" }] } },
  });
  const layout = document.createElement("hui-panel-view");
  const card = document.createElement("brewery-card");
  root.attachShadow({ mode: "open" }).append(view);
  view.attachShadow({ mode: "open" }).append(layout);
  layout.attachShadow({ mode: "open" }).append(card);

  expect(sameLovelaceView(card, "/lab/brew", "/lab/0")).toBe(true);
  expect(sameLovelaceView(card, "/lab/0", "/lab/brew")).toBe(true);
  for (const other of ["/lab/other", "/lab/1", "/else/0", "/lab/unknown", "/lab/%", "/lab/0/sub"]) {
    expect(sameLovelaceView(card, "/lab/brew", other)).toBe(false);
  }
  view.index = 2;
  expect(sameLovelaceView(card, "/lab/2", "/lab/01")).toBe(false);
  expect(sameLovelaceView(document.createElement("div"), "/lab/brew", "/lab/0")).toBe(false);
});
