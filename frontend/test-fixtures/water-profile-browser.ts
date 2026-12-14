import { createApp, h, nextTick } from "vue";
import { profiles } from "../../custom_components/brewery/data/water_profiles.json";
import { createBreweryLocalization } from "../localization";
import { provideRecipeScreenUi } from "../screens/recipe-screen-ui";
import WaterProfilePicker from "../screens/water-profile-picker.vue";
import { sameTargets, type Targets } from "../screens/water-profile-selection";

const params = new URLSearchParams(location.search);
const language = params.get("lang") === "ru" ? "ru" : "en";
document.documentElement.lang = language;
document.documentElement.classList.toggle("dark", params.has("dark"));
document.documentElement.style.fontSize = params.has("large") ? "200%" : "";
const card = document.querySelector<HTMLElement>("#card")!;
const result = document.querySelector<HTMLElement>("#result")!;
const catalog = profiles.map(({ name, kind, ions }) => ({
  name,
  kind: kind === "historical" ? ("historical" as const) : ("functional" as const),
  values: ions.values,
  diagnostics: {},
  styles: [],
  matches_style: [
    "amber_hoppy",
    profiles.find((entry) => entry.kind === "historical")?.name,
  ].includes(name),
}));
const saves: (Targets | undefined)[] = [];
const localization = createBreweryLocalization();

function assert(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

function all<E extends Element>(selector: string) {
  return [...card.querySelectorAll<E>(selector)];
}

function one<E extends Element>(selector: string) {
  const match = card.querySelector<E>(selector);
  assert(match, `Missing ${selector}`);
  return match;
}

const bounds = (element: Element) => element.getBoundingClientRect();
const snapshot = (selector: string) =>
  JSON.stringify(
    all(selector).map((element) => {
      const { x, y, width, height } = bounds(element);
      const origin = bounds(card);
      return [x - origin.x, y - origin.y, width, height];
    }),
  );

function checkText(element: Element, within: Element) {
  assert(element.textContent?.trim(), "Missing text");
  const range = document.createRange();
  range.selectNodeContents(element);
  const fragments = [...range.getClientRects()];
  const box = bounds(within);
  assert(
    fragments.length &&
      fragments.every(
        ({ left, right, top, bottom }) =>
          left >= box.left - 1 &&
          right <= box.right + 1 &&
          top >= box.top - 1 &&
          bottom <= box.bottom + 1,
      ),
    `Text outside ${within.className}: ${element.textContent}`,
  );
}

function checkLayout() {
  assert(card.scrollWidth <= card.clientWidth, "Horizontal overflow");
  for (const tile of all(".tile")) {
    const box = bounds(tile);
    assert(box.left >= 0 && box.right <= innerWidth, "Tile outside the viewport");
    const star = tile.querySelector(".star");
    if (star) {
      const marker = bounds(star);
      assert(
        marker.width > 0 && marker.left >= box.left && marker.right <= box.right,
        "Star outside tile",
      );
      const content = tile.querySelector(".city-copy, strong");
      if (content) assert(bounds(content).right <= marker.left, "Star overlaps text");
    }
  }
}

async function check() {
  await localization.setLocale(language);
  const locale = localization.state.get();
  const description = (name: string) =>
    locale.translateOptional(`water_profiles.${name}.description`);
  const title = (name: string) => locale.translateOptional(`water_profiles.${name}.title`);
  createApp({
    setup() {
      provideRecipeScreenUi(() => ({
        language,
        callWS: async <T>() => ({ deviations_mg_l: {} }) as T,
      }));
      return () =>
        h(WaterProfilePicker, {
          water: { targets: {}, catalog, author: [] },
          disabled: false,
          onSave: (targets) => saves.push(targets),
        });
    },
  }).mount(card);
  for (
    let attempt = 0;
    one('[role="tab"]').textContent?.trim() !== locale.t("water.profiles.functional") &&
    attempt < 100;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const tabs = all<HTMLButtonElement>('[role="tab"]');
  assert(
    tabs[0].textContent?.trim() === locale.t("water.profiles.functional"),
    "Locale did not load",
  );
  const save = one<HTMLButtonElement>('[type="submit"]');
  const summaryTitle = () => one(".summary-title").querySelector("strong")?.textContent?.trim();
  const selected = () => all<HTMLInputElement>('[type="radio"]:checked');
  const visibleDescription = () => card.querySelector(".summary-description p:not([aria-hidden])");
  const go = async (index: number) => {
    tabs[index].focus();
    tabs[index].click();
    await nextTick();
    assert(document.activeElement === tabs[index], "Tab lost focus");
    assert(tabs[index].getAttribute("aria-selected") === "true", "Tab did not activate");
  };
  const pick = async (radio: HTMLInputElement) => {
    radio.focus();
    radio.click();
    await nextTick();
    assert(document.activeElement === radio && selected()[0] === radio, "Choice or focus was lost");
    const tile = radio.parentElement!;
    assert(
      getComputedStyle(tile).borderColor !==
        getComputedStyle(one(".tile:not(:has(:checked))")).borderColor,
      "Selected border is indistinguishable",
    );
    checkLayout();
  };

  assert(!selected().length && !visibleDescription(), "Unexpected initial selection");
  save.click();
  assert(
    saves.length === 1 && saves[0] === undefined,
    "Empty selection should save without mutation",
  );
  let baseline: string | undefined;
  const functional = catalog.filter((entry) => entry.kind === "functional");
  const radios = all<HTMLInputElement>(".matrix input, .special input");
  const lineCounts = new Set<number>();
  assert(radios.length === functional.length, "Functional options are missing");
  for (const entry of functional) {
    const radio = radios.find(
      (candidate) =>
        (candidate.getAttribute("aria-label") ??
          candidate.parentElement?.querySelector("strong")?.textContent?.trim()) ===
        title(entry.name),
    );
    assert(radio, `Missing ${entry.name}`);
    await pick(radio);
    const paragraph = visibleDescription();
    assert(
      paragraph?.textContent?.trim() === description(entry.name),
      `Wrong description for ${entry.name}`,
    );
    assert(paragraph, "Missing visible description");
    checkText(paragraph, one(".summary-description"));
    lineCounts.add(
      Math.round(bounds(paragraph).height / parseFloat(getComputedStyle(paragraph).lineHeight)),
    );
    const geometry = snapshot(".profile-summary dl, .actions button");
    baseline ??= geometry;
    assert(geometry === baseline, `Summary or actions moved for ${entry.name}`);
  }

  await go(1);
  assert(
    !selected().length && summaryTitle() === title(functional.at(-1)!.name),
    "Tab changed the functional target",
  );
  const cities = all(".city");
  const historical = catalog.filter((entry) => entry.kind === "historical");
  assert(cities.length === historical.length, "Historical options are missing");
  const cityGeometry = snapshot(".city");
  for (const [index, city] of cities.entries()) {
    const entry = historical[index];
    const heading = city.querySelector("strong")!;
    const copy = city.querySelector(".city-copy > span")!;
    const photo = city.querySelector(".thumbnail")!;
    assert(
      heading.textContent?.trim() === title(entry.name) &&
        copy.textContent?.trim() === description(entry.name),
      "Wrong historical copy",
    );
    checkText(heading, city);
    checkText(copy, city);
    assert(
      bounds(copy).top >= bounds(heading).bottom && bounds(copy).left >= bounds(photo).right,
      "Historical copy position",
    );
    await pick(city.querySelector("input")!);
    assert(snapshot(".city") === cityGeometry, "City tiles moved after selection");
    assert(
      !card.querySelector(".summary-description") && summaryTitle() === title(entry.name),
      "Wrong historical summary",
    );
  }

  await go(2);
  const input = one<HTMLInputElement>(".custom input");
  input.focus();
  input.value = "42.125";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  assert(document.activeElement === input, "Typing lost focus");
  await go(0);
  assert(!selected().length && !visibleDescription(), "Viewing science replaced custom target");
  await go(1);
  assert(
    snapshot(".city") === cityGeometry && !selected().length,
    "Returning to history replaced custom target",
  );
  await pick(one<HTMLInputElement>(".city input"));
  await go(0);
  assert(
    !selected().length && summaryTitle() === title(historical[0].name) && !visibleDescription(),
    "Viewing science replaced historical target",
  );
  await pick(one<HTMLInputElement>(".matrix input"));
  await go(2);
  assert(one<HTMLInputElement>(".custom input").value === "42.125", "Custom draft was lost");
  save.click();
  assert(
    saves[1] && sameTargets(saves[1], functional[0].values),
    "Save did not use the selected functional targets",
  );

  tabs[2].dispatchEvent(
    new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
  );
  await nextTick();
  assert(
    document.activeElement === tabs[0] && selected().length === 1,
    "Keyboard tab navigation lost focus or choice",
  );
  result.textContent = `PASS · ${innerWidth}px · ${language} · ${getComputedStyle(document.documentElement).fontSize} · visible description lines ${[...lineCounts]}`;
}

void check().catch((error: unknown) => {
  result.textContent = `FAIL · ${String(error)}`;
  throw error;
});
