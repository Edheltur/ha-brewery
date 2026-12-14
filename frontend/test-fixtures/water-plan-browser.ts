import { createApp, h } from "vue";
import BrewProgram from "../screens/brew-program.vue";
import { provideRecipeScreenUi } from "../screens/recipe-screen-ui";
import WaterPlanDetails from "../screens/water-plan-details.vue";

const params = new URLSearchParams(location.search);
const language = params.get("lang") === "ru" ? "ru" : "en";
document.documentElement.lang = language;
document.documentElement.classList.toggle("dark", params.has("dark"));
document.documentElement.style.fontSize = params.has("large") ? "200%" : "";
const card = document.querySelector<HTMLElement>("#card")!;
const result = document.querySelector<HTMLElement>("#result")!;
const anhydrous = "calcium_chloride_anhydrous";
const dihydrate = "calcium_chloride_dihydrate";
const gypsum = "calcium_sulfate_dihydrate";
const concentrations = {
  calcium: 74.11,
  magnesium: 5,
  sodium: 0,
  chloride: 85,
  sulfate: 0.1,
  bicarbonate: 25,
};
const mash = {
  masses_g: { [anhydrous]: 3.7, [gypsum]: 1.25 },
  concentrations_mg_l: concentrations,
  deviations_mg_l: { calcium: 0.11 },
};
const sparge = {
  masses_g: { [dihydrate]: 0.4, [gypsum]: 0.15 },
  concentrations_mg_l: { ...concentrations, calcium: 74.31 },
  deviations_mg_l: { calcium: 0.31 },
};
const preview = { confirmation: "fixture", doses_g_l: {}, mash, sparge };
const mass = (value: number) => ({ value, unit: "g" as const });
const volume = (value: number) => ({ value, unit: "l" as const });
const plan = {
  salt_additions: {
    [anhydrous]: { mash: mass(3.7) },
    [gypsum]: { mash: mass(1.25), sparge: mass(0.15) },
    [dihydrate]: { sparge: mass(0.4) },
  },
  calculated_profiles_mg_l: {
    mash: concentrations,
    sparge: { ...concentrations, calcium: 78 },
  },
};

createApp({
  setup() {
    provideRecipeScreenUi(() => ({
      language,
      callWS: async () => {
        throw new Error("Unexpected WS request");
      },
    }));
    return () => [
      h(WaterPlanDetails, { preview, id: "preview" }),
      h(WaterPlanDetails, { plan, id: "accepted" }),
      h(WaterPlanDetails, { preview: { ...preview, sparge: null }, id: "zero" }),
      h(WaterPlanDetails, {
        plan: { salt_additions: { [dihydrate]: { mash: mass(1) } } },
        id: "unknown",
      }),
      h("div", { id: "preparation" }, [
        h(BrewProgram, {
          section: "water",
          timeZone: "UTC",
          program: {
            mash_water: volume(20),
            sparge_with_reserve: volume(2),
            salts: [
              { salt: anhydrous, vessel: "mash", mass: mass(3.7) },
              { salt: gypsum, vessel: "mash", mass: mass(1.25) },
              { salt: gypsum, vessel: "sparge", mass: mass(0.15) },
              { salt: dihydrate, vessel: "sparge", mass: mass(0.4) },
            ],
          },
        }),
      ]),
    ];
  },
}).mount(card);

function assert(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

async function check() {
  const selector = language === "ru" ? "Промывка" : "Sparge";
  for (let attempt = 0; !card.textContent?.includes(selector) && attempt < 100; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(card.textContent?.includes(selector), "Locale did not load");
  const accepted = card.querySelector<HTMLDetailsElement>("#accepted")!;
  const unknown = card.querySelector<HTMLDetailsElement>("#unknown")!;
  assert(!accepted.open && !unknown.open, "Saved plans should start collapsed");
  accepted.querySelector("summary")!.click();
  unknown.querySelector("summary")!.click();
  assert(accepted.open && unknown.open, "Saved details did not expand");

  const rows = (parent: string) =>
    Array.from(card.querySelectorAll(`${parent} tbody tr`), (row) =>
      Array.from(row.querySelectorAll("td"), (cell) => cell.textContent?.trim()),
    );
  const decimal = (n: number) => new Intl.NumberFormat(language).format(n);
  const expectedRows = [
    [decimal(3.7), "—"],
    [decimal(1.25), decimal(0.15)],
    ["—", decimal(0.4)],
  ];
  for (const id of ["#preview", "#accepted", "#preparation"]) {
    assert(JSON.stringify(rows(id)) === JSON.stringify(expectedRows), id + " doses");
    const table = card.querySelector(id + " table")!;
    assert(table.querySelectorAll("th[scope=col]").length === 3, id + " column headers");
    const names = Array.from(table.querySelectorAll("th[scope=row]"), (cell) =>
      cell.textContent?.trim(),
    );
    assert(
      new Set(names).size === 3 && names.every((name) => name && !name.includes("_")),
      id + " chemical forms",
    );
  }
  const profiles = (parent: string) =>
    Array.from(card.querySelectorAll(parent + " .ions"), (row) =>
      Array.from(row.querySelectorAll("dd"), (cell) => cell.textContent),
    );
  const shared = ["74", "5", "0", "85", "<1", "25"];
  assert(
    JSON.stringify(profiles("#preview")) === JSON.stringify([shared]),
    "Equal displayed profiles",
  );
  assert(
    JSON.stringify(profiles("#accepted")) === JSON.stringify([shared, ["78", ...shared.slice(1)]]),
    "Different profiles",
  );
  assert(JSON.stringify(profiles("#zero")) === JSON.stringify([shared]), "Zero water profile");
  assert(profiles("#unknown").length === 0, "Unknown water profile");
  assert(
    card.querySelector("#preparation small:last-child") &&
      card.querySelector("#preparation thead")?.textContent?.includes("2"),
    "Preparation volumes",
  );
  assert(!card.textContent?.includes("Δ"), "Unexpected deviation column");

  const viewport = document.documentElement.clientWidth;
  assert(document.documentElement.scrollWidth <= viewport, "Page overflow");
  const bounds = card.getBoundingClientRect();
  for (const cell of card.querySelectorAll("th, td, dt, dd, h4, h5")) {
    const rect = cell.getBoundingClientRect();
    assert(
      rect.left >= bounds.left && rect.right <= bounds.right,
      "Cell overflow: " + cell.textContent,
    );
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      for (const word of node.textContent!.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const lines = range.getClientRects();
        assert(lines.length <= 1, "Split word: " + word[0]);
        for (const line of lines)
          assert(
            line.left >= rect.left - 1 && line.right <= rect.right + 1,
            "Text overflow: " + word[0],
          );
      }
    }
  }
  result.textContent = "PASS";
}

void check().catch((error: unknown) => {
  result.textContent = "FAIL " + String(error);
});
