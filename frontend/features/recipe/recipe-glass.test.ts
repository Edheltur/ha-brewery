// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { createApp, h } from "vue";
import RecipeGlass from "./recipe-glass.vue";

it("clips decorative liquid and bubbles independently for each glass", () => {
  const container = document.createElement("div");
  const app = createApp({
    render: () => [
      h(RecipeGlass, { glass: "highball", carbonated: true }),
      h(RecipeGlass, { glass: "tumbler", carbonated: true }),
      h(RecipeGlass, { glass: "mead_glass", fill: "#d7a93e" }),
      h(RecipeGlass, { glass: "pint", fill: "#d7a93e", carbonated: true }),
      h(RecipeGlass, { glass: "mead_glass" }),
      h(RecipeGlass, { glass: "unknown", fill: "#d7a93e", carbonated: true }),
    ],
  });
  app.mount(container);
  onTestFinished(() => app.unmount());

  const glasses = [...container.querySelectorAll("svg")];
  const outlines = glasses.map((glass) => glass.querySelector(":scope > path")?.getAttribute("d"));
  expect(new Set(outlines).size).toBe(4);
  const clipIds = glasses.flatMap((glass) =>
    [...glass.querySelectorAll("clipPath")].map((clip) => clip.id),
  );
  expect(clipIds).toHaveLength(4);
  expect(new Set(clipIds).size).toBe(4);
  expect(glasses.map((glass) => glass.querySelectorAll("circle").length)).toEqual([
    3, 3, 0, 0, 0, 0,
  ]);
  expect(glasses.map((glass) => Boolean(glass.querySelector('[fill="#f4ead6"]')))).toEqual([
    false,
    false,
    false,
    true,
    false,
    false,
  ]);
  glasses.forEach((glass, index) => {
    expect(glass.getAttribute("width")).toBe("32");
    expect(glass.getAttribute("height")).toBe("40");
    expect(glass.getAttribute("aria-hidden")).toBe("true");
    const content = glass.querySelector("[clip-path]");
    if (index < 4) {
      expect(content?.getAttribute("clip-path")).toBe(`url(#${clipIds[index]})`);
    } else {
      expect(content).toBeNull();
    }
  });
  expect(glasses[0]?.querySelector("[clip-path] > path")).toBeNull();
  expect(glasses[1]?.querySelector("[clip-path] > path")?.getAttribute("fill")).toMatch(/^rgba/);
});
