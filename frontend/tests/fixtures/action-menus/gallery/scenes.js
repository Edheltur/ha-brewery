/** @typedef {import("../../../../app/navigation/card-navigation").Screen} Screen */
/** @typedef {import("../../../../app/navigation/card-navigation").ScreenContext} ScreenContext */
/** @typedef {{screen: Screen, context?: ScreenContext}} Entry */
/** @typedef {{id: string, title: [string, string], fixture?: string, entries?: Entry[],
 * card?: "brewery-hop-packages-card", setup?: "preparation" | "measurement" | "new-session" | "hop-editor" | "hop-search"}} Scene */

/** @type {Entry} */
const catalog = { screen: { name: "catalog" } };
/** @type {Entry} */
const recipe = { screen: { name: "recipe", id: "stout" } };
/** @param {ScreenContext["tab"]} tab @returns {Entry} */
const planning = (tab) => ({
  screen: { name: "planning", recipeId: "stout", batchId: "batch-1" },
  context: { tab },
});
/** @param {"brew" | "journal" | "report"} name @returns {Entry} */
const brew = (name) => ({
  screen: { name, batchId: "batch-1", recipeId: "stout" },
});
/** @param {string} sessionId @returns {Entry[]} */
const carbonation = (sessionId) => [
  planning("carbonation"),
  {
    screen: {
      name: "planning",
      recipeId: "stout",
      batchId: "batch-1",
      planningKey: 1,
      carbonation: { sessionId },
    },
  },
];
const carbonationFixture = "batch=completed&carbonationActions&primingVisual";
const measurements = "brew&measurements&measurementStage=boil";

/** @param {string} state @param {Scene["title"]} title @returns {Scene} */
function hopping(state, title) {
  const saved = state === "saved" || state === "outdated";
  const search = ["recommendation", "limit", "unknown-aging"].includes(state);
  return {
    id: `hop-plan-${state}`,
    title,
    fixture:
      `batch=planned&hopRange&assignedHopRange&hopGallery=${state}` +
      (state === "no-packages" ? "&noHopPackages" : ""),
    entries: [planning("technology")],
    ...(saved ? {} : { setup: search ? "hop-search" : "hop-editor" }),
  };
}

/** @type {{title: [string, string], scenes: Scene[]}[]} */
export const groups = [
  {
    title: ["Catalog and brew", "Каталог и варка"],
    scenes: [
      {
        id: "catalog",
        title: ["Recipe catalog", "Каталог рецептов"],
        fixture: "recipeNotes=single",
      },
      { id: "dry-stout", title: ["Dry stout", "Dry stout"], entries: [recipe] },
      {
        id: "water-plan",
        title: ["Batch plan and water", "План партии и вода"],
        fixture: "batch=planned&waterPlanning=target&technologyInline",
        entries: [planning("technology")],
      },
      {
        id: "brew-preparation",
        title: ["Mash and boil additions", "Внесения при затирании и кипячении"],
        fixture: "brew&brewPreparation&brewHeaderNotes",
        entries: [planning("technology"), brew("brew")],
        setup: "preparation",
      },
      {
        id: "mash-heating",
        title: ["Heating mash water", "Нагрев заторной воды"],
        fixture: "brew&mashHeating",
        entries: [planning("technology"), brew("brew")],
      },
      {
        id: "boiling",
        title: ["Boiling with measurement form", "Кипячение с формой замера"],
        fixture: measurements,
        entries: [planning("technology"), brew("brew")],
        setup: "measurement",
      },
      {
        id: "journal",
        title: ["Brew journal", "Журнал варки"],
        fixture: measurements + "&spacingJournal",
        entries: [planning("technology"), brew("brew"), brew("journal")],
      },
      {
        id: "report",
        title: ["Completed brew report", "Отчёт завершённой варки"],
        fixture: "batch=completed&hopReport",
        entries: [planning("technology"), brew("report")],
      },
    ],
  },
  {
    title: ["Ingredients and fermentation", "Сырьё и брожение"],
    scenes: [
      {
        id: "hop-packages",
        title: ["Hop packages card", "Карточка упаковок хмеля"],
        fixture: "hopPassport&managePassports",
        card: "brewery-hop-packages-card",
      },
      {
        id: "hop-packages-empty",
        title: ["Empty hop packages card", "Пустая карточка упаковок хмеля"],
        fixture: "hopPassport&managePassports&emptyHopPackages",
        card: "brewery-hop-packages-card",
      },
      {
        id: "fermentation-empty",
        title: ["Empty fermentation tab", "Пустая вкладка ферментации"],
        fixture: "batch=completed",
        entries: [planning("fermentation")],
      },
      {
        id: "fermentation",
        title: ["Five prepared fermenters", "Пять подготовленных ёмкостей"],
        fixture: "batch=completed&fermentationPair&overviewMetrics",
        entries: [planning("fermentation")],
      },
    ],
  },
  {
    title: ["Hopping", "Охмеление"],
    scenes: [
      hopping("ready", ["Current hop plan", "Текущий план охмеления"]),
      hopping("recommendation", ["Adjusted hop draft", "Подобранные навески в черновике"]),
      hopping("limit", ["Improvement at the limit", "Компромисс на пределе"]),
      hopping("no-packages", ["Manual plan without packages", "Ручной план без пачек"]),
      hopping("unknown-aging", ["Unknown aging factor", "Неизвестный фактор старения"]),
      hopping("partial-range", ["Partial IBU range", "Неполный диапазон IBU"]),
      hopping("updating", ["Background IBU range", "Фоновый расчёт диапазона IBU"]),
      hopping("retry", ["IBU range timed out", "Тайм-аут расчёта диапазона IBU"]),
      hopping("saved", ["Saved hop plan", "Сохранённый план охмеления"]),
      hopping("outdated", ["Outdated hop plan", "Устаревший план охмеления"]),
    ],
  },
  {
    title: ["Carbonation", "Карбонизация"],
    scenes: [
      {
        id: "carbonation",
        title: ["Carbonation sessions", "Сеансы карбонизации"],
        fixture: carbonationFixture,
        entries: [planning("carbonation")],
      },
      {
        id: "forced-active",
        title: ["Active forced CO₂", "Активная принудительная CO₂"],
        fixture: carbonationFixture,
        entries: carbonation("session-a"),
      },
      {
        id: "spunding-completed",
        title: ["Completed spunding", "Завершённое шпунтование"],
        fixture: carbonationFixture,
        entries: carbonation("second-a"),
      },
      {
        id: "priming-saved",
        title: ["Saved priming", "Сохранённый прайминг"],
        fixture: carbonationFixture + "",
        entries: carbonation("priming-a"),
      },
      {
        id: "carbonation-new",
        title: ["New session editor", "Редактор нового сеанса"],
        fixture: carbonationFixture,
        entries: [planning("carbonation")],
        setup: "new-session",
      },
    ],
  },
  {
    title: ["Access and errors", "Доступ и ошибки"],
    scenes: [
      {
        id: "empty-catalog",
        title: ["Empty catalog", "Пустой каталог"],
        fixture: "empty",
      },
      {
        id: "read-only",
        title: ["Read-only catalog", "Каталог только для чтения"],
        fixture: "viewer",
      },
      {
        id: "read-failure",
        title: ["Recipe read rejected", "Отказ чтения рецепта"],
        fixture: "previewPocRejectRecipe",
        entries: [recipe],
      },
    ],
  },
];

export const scenes = groups.flatMap(({ scenes }) => scenes);
export const findScene = (id) => scenes.find((scene) => scene.id === id);

export function profile(query) {
  return {
    lang: query.get("lang") === "ru" ? "ru" : "en",
    theme: query.get("theme") === "dark" ? "dark" : "light",
    width: ["320", "360", "760"].includes(query.get("width")) ? query.get("width") : "free",
    size: query.get("size") === "28" ? "28" : "normal",
  };
}

export function navigationSeed(scene) {
  const entries = [catalog, ...(scene.entries ?? [])].map((entry, key) => ({ ...entry, key }));
  return { entries, cursor: entries.length - 1, nextKey: entries.length };
}
