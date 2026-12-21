import { createApp, h } from "vue";
import BrewProgram from "../../features/brew/brew-program.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import WaterPlanDetails from "../../features/water/water-plan-details.vue";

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
      h(WaterPlanDetails, { preview, id: "preview", targets: { calcium: 69.2 } }),
      h(WaterPlanDetails, { plan, id: "accepted" }),
      h(WaterPlanDetails, {
        preview: { ...preview, sparge: null },
        id: "zero",
        targets: { sulfate: 50 },
      }),
      h(WaterPlanDetails, {
        plan: { salt_additions: { [dihydrate]: { mash: mass(1) } } },
        id: "unknown",
        targets: { sulfate: 50 },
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

  const labels =
    language === "ru"
      ? {
          headers: ["Соль", "Затор", "Промывка"],
          salts: [
            "Хлорид кальция, безводный",
            "Сульфат кальция, двуводный (гипс)",
            "Хлорид кальция, двуводный",
          ],
          volumes: ["20 л", "2 л при 20 °C"],
          profiles: ["Затор и промывка", "Заторная вода", "Промывочная вода"],
          unavailable: "Концентрации недоступны",
          warning: "Вне допусков",
        }
      : {
          headers: ["Salt", "Mash", "Sparge"],
          salts: [
            "Calcium chloride, anhydrous",
            "Calcium sulfate dihydrate (gypsum)",
            "Calcium chloride dihydrate",
          ],
          volumes: ["20 L", "2 L at 20 °C"],
          profiles: ["Mash and sparge", "Mash water", "Sparge water"],
          unavailable: "Concentrations unavailable",
          warning: "Outside tolerance",
        };
  const clean = (element: Element) => element.textContent?.trim().replace(/\s+/g, " ");
  const equal = (actual: unknown, expected: unknown, detail: string) => {
    assert(
      JSON.stringify(actual) === JSON.stringify(expected),
      detail + ": " + JSON.stringify(actual),
    );
  };
  const decimal = (n: number) => new Intl.NumberFormat(language).format(n);
  const rows = [
    [labels.salts[0], decimal(3.7), "—"],
    [labels.salts[1], decimal(1.25), decimal(0.15)],
    [labels.salts[2], "—", decimal(0.4)],
  ];
  equal(card.querySelectorAll("table").length, 5, "Table count");
  for (const [id, expectedRows] of [
    ["preview", rows],
    ["accepted", rows],
    ["preparation", rows],
    [
      "zero",
      [
        [labels.salts[0], decimal(3.7), "—"],
        [labels.salts[1], decimal(1.25), "—"],
      ],
    ],
    ["unknown", [[labels.salts[2], "1", "—"]]],
  ] as const) {
    const tables = card.querySelectorAll<HTMLTableElement>(`#${id} table`);
    equal(tables.length, 1, id + " table count");
    const table = tables[0]!;
    const heads = Array.from(table.querySelectorAll("th[scope=col]"));
    const volumes = Array.from(table.querySelectorAll("th small"), clean);
    equal(volumes, id === "preparation" ? labels.volumes : [], id + " vessel volumes");
    equal(
      heads.map(clean),
      id === "preparation"
        ? [
            labels.headers[0],
            labels.headers[1] + " " + labels.volumes[0],
            labels.headers[2] + " " + labels.volumes[1],
          ]
        : labels.headers,
      id + " salt and vessel headers",
    );
    equal(
      Array.from(table.tBodies[0]!.rows, (row) => Array.from(row.cells, clean)),
      expectedRows,
      id + " salt rows",
    );

    const stacked = params.has("large");
    const header = heads.map((cell) => cell.getBoundingClientRect());
    let previousBottom = table.tHead!.getBoundingClientRect().bottom;
    for (const row of table.tBodies[0]!.rows) {
      const rowRect = row.getBoundingClientRect();
      const [salt, mash, sparge] = Array.from(row.cells, (cell) => cell.getBoundingClientRect());
      assert(rowRect.top >= previousBottom - 1, id + " overlapping rows");
      previousBottom = rowRect.bottom;
      assert(
        mash.right <= sparge.left + 1 && Math.abs(mash.top - sparge.top) <= 1,
        id + " overlapping vessel cells",
      );
      for (const [cell, column] of [
        [mash, header[1]!],
        [sparge, header[2]!],
      ] as const) {
        assert(
          Math.abs(cell.left - column.left) <= 1 && Math.abs(cell.right - column.right) <= 1,
          id + " vessel column alignment",
        );
        assert(cell.bottom <= rowRect.bottom + 1, id + " cell below its row");
      }
      if (stacked) {
        assert(
          salt.bottom <= mash.top + 1 &&
            Math.abs(salt.left - mash.left) <= 1 &&
            Math.abs(salt.right - sparge.right) <= 1,
          id + " salt name above both vessels",
        );
      } else {
        assert(
          salt.right <= mash.left + 1 &&
            Math.abs(salt.left - header[0]!.left) <= 1 &&
            Math.abs(salt.top - mash.top) <= 1,
          id + " salt name next to vessel cells",
        );
      }
    }
  }

  const shared = ["74", "5", "0", "85", "<1", "25"];
  for (const [id, expected] of [
    ["preview", [[labels.profiles[0], shared]]],
    [
      "accepted",
      [
        [labels.profiles[1], shared],
        [labels.profiles[2], ["78", ...shared.slice(1)]],
      ],
    ],
    [
      "zero",
      [
        [labels.profiles[1], shared],
        [labels.profiles[2], labels.unavailable],
      ],
    ],
    [
      "unknown",
      [
        [labels.profiles[1], labels.unavailable],
        [labels.profiles[2], labels.unavailable],
      ],
    ],
  ] as const) {
    equal(
      Array.from(card.querySelectorAll(`#${id} section`), (section) => [
        clean(section.querySelector("h5")!),
        section.querySelector(".ions")
          ? Array.from(section.querySelectorAll("dd"), clean)
          : clean(section.querySelector("p")!),
      ]),
      expected,
      id + " profiles",
    );
  }
  const warnings = (id: string) =>
    Array.from(card.querySelectorAll(`#${id} .water-warning`), clean);
  equal(
    warnings("preview"),
    [`${labels.profiles[2]} · ${labels.warning} · Ca²⁺`],
    "Compare unrounded concentrations",
  );
  equal(warnings("accepted"), [], "Unspecified target");
  equal(
    warnings("zero"),
    [`${labels.profiles[1]} · ${labels.warning} · SO₄²⁻`],
    "Skip zero-volume vessel",
  );
  equal(warnings("unknown"), [], "Skip unknown concentrations");
  assert(!card.textContent?.includes("Δ"), "Unexpected deviation column");

  const viewport = document.documentElement.clientWidth;
  assert(document.documentElement.scrollWidth <= viewport, "Page overflow");
  const bounds = card.getBoundingClientRect();
  for (const cell of card.querySelectorAll("th, td, dt, dd, h4, h5, .water-warning")) {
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
