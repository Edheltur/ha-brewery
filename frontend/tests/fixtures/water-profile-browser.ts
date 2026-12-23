import { createApp, h, nextTick, shallowRef } from "vue";
import { profiles } from "../../../custom_components/brewery/data/water_profiles.json";
import { createBreweryLocalization } from "../../shared/localization/localization";
import { createQuantityFormatter } from "../../shared/formatting/quantity-format";
import { ions, ionScales } from "../../features/water/water-ions";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import WaterProfilePicker from "../../features/water/water-profile-picker.vue";
import { sameTargets, type Targets } from "../../features/water/water-profile-selection";

import { registerStubHaTabs } from "./ha-tabs";

registerStubHaTabs();

const params = new URLSearchParams(location.search);
const language = params.get("lang") === "ru" ? "ru" : "en";
document.documentElement.lang = language;
document.documentElement.classList.toggle("dark", params.has("dark"));
document.documentElement.style.fontSize = params.has("large") ? "200%" : "";
const card = document.querySelector<HTMLElement>("#card")!;
const result = document.querySelector<HTMLElement>("#result")!;
const control = params.get("control");
const negativeControls = {
  reserve:
    ".summary-description { min-block-size: 0 !important } .summary-description .summary-sizer { display: none !important }",
  layers: ".summary-description .summary-sizer { visibility: visible !important }",
  selected: ".summary-description p:not(.summary-sizer) { visibility: hidden !important }",
  "conditional-star-reserve": ".cell:not(:has(.star)) { padding-block-start: 4px !important }",
  star: ".cell { padding-block-start: 4px !important } .cell .star { line-height: 1.5 !important }",
};
if (control && Object.hasOwn(negativeControls, control)) {
  const style = document.createElement("style");
  style.textContent = negativeControls[control as keyof typeof negativeControls];
  document.head.append(style);
}
const recommended = new Set([
  profiles.filter((entry) => entry.kind === "functional")[5]?.name,
  profiles.find((entry) => entry.kind === "historical")?.name,
]);
const withRecommendations = !params.has("no-recommendations");
const catalog = profiles.map(({ name, kind, ions }) => ({
  name,
  kind: kind === "historical" ? ("historical" as const) : ("functional" as const),
  values: ions.values,
  diagnostics: {},
  styles: [],
  matches_style: withRecommendations && recommended.has(name),
}));
const activeCatalog = shallowRef(catalog);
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

const visible = (element: Element) =>
  element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
const clean = (text: string | null | undefined) => text?.trim().replace(/\s+/g, " ") ?? "";
const contains = (outer: DOMRect, inner: DOMRect) =>
  inner.left >= outer.left - 1 &&
  inner.right <= outer.right + 1 &&
  inner.top >= outer.top - 1 &&
  inner.bottom <= outer.bottom + 1;
const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function textRects(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return [...range.getClientRects()];
}

function checkText(element: Element, within: Element) {
  assert(visible(element) && clean(element.textContent), "Missing visible text");
  const fragments = textRects(element);
  const box = bounds(within);
  assert(
    fragments.length && fragments.every((fragment) => contains(box, fragment)),
    `Text outside ${within.className}: ${element.textContent}`,
  );
}

function visibleText(element: Element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement && visible(node.parentElement)) parts.push(node.textContent ?? "");
  }
  return clean(parts.join(" "));
}

type Entry = (typeof catalog)[number];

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
          water: { targets: {}, catalog: activeCatalog.value, author: [] },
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
  const tabs = all<HTMLElement>('[role="tab"]');
  assert(
    tabs[0].textContent?.trim() === locale.t("water.profiles.functional"),
    "Locale did not load",
  );
  const save = one<HTMLElement>('.actions ha-button[appearance="filled"]');
  const format = createQuantityFormatter(locale, language);
  const summaryTitle = () => one(".summary-title > strong");
  const recommendation = one('[id$="-recommended"]');
  assert(
    clean(recommendation.textContent) === locale.t("water.messages.profile_matches_style"),
    "Missing localized recommendation explanation",
  );
  const checkTiles = (entries: Map<HTMLInputElement, Entry>, chosen?: Entry) => {
    assert(card.scrollWidth <= card.clientWidth, "Horizontal overflow");
    for (const [radio, entry] of entries) {
      const tile = radio.parentElement!;
      const box = bounds(tile);
      assert(box.left >= 0 && box.right <= innerWidth, "Tile outside the viewport");
      const checked = entry === chosen;
      assert(radio.checked === checked, `Wrong selected state for ${entry.name}`);
      const css = getComputedStyle(tile);
      assert(
        css.borderColor === (checked ? selectedBorder : unselectedBorder),
        `Wrong selected border for ${entry.name}`,
      );
      assert((css.boxShadow !== "none") === checked, `Wrong selected outline for ${entry.name}`);
      const cityCopy = tile.querySelector(".city-copy > span");
      const describedBy = [cityCopy?.id, entry.matches_style ? recommendation.id : undefined]
        .filter(Boolean)
        .join(" ");
      assert(
        (radio.getAttribute("aria-describedby") ?? "") === describedBy &&
          (entry.kind !== "historical" || Boolean(cityCopy?.id)),
        `Wrong aria-describedby for ${entry.name}`,
      );
      const stars = [...tile.querySelectorAll(".star")];
      assert(stars.length === Number(entry.matches_style), `Wrong star count for ${entry.name}`);
      for (const star of stars) {
        const marker = bounds(star);
        assert(
          visible(star) &&
            clean(star.textContent) &&
            marker.width > 0 &&
            marker.height > 0 &&
            contains(box, marker),
          `Star hidden or outside tile for ${entry.name}`,
        );
        const content = [
          ...tile.querySelectorAll(".city-copy strong, .city-copy > span, .special strong"),
        ].flatMap(textRects);
        content.push(
          ...[...tile.querySelectorAll(".malt ha-icon, .hop ha-icon, .thumbnail")].map(bounds),
        );
        assert(
          content.every((rect) => !overlaps(marker, rect)),
          `Star overlaps content for ${entry.name}`,
        );
      }
    }
  };
  const borderColor = (property: string) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${property})`;
    card.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  };
  const selectedBorder = borderColor("--primary-color");
  const unselectedBorder = borderColor("--divider-color");
  const checkSummary = (heading: string | undefined, values: Targets, copy?: string) => {
    const summary = one(".profile-summary");
    assert(heading && clean(summaryTitle().textContent) === clean(heading), "Wrong summary title");
    checkText(summaryTitle(), summary);
    const area = card.querySelector(".summary-description");
    const layers = all(".summary-description p");
    const shown = layers.filter(visible);
    assert(shown.length === Number(Boolean(copy)), "Wrong number of visible description layers");
    assert(
      layers.every((layer) => layer.hasAttribute("aria-hidden") === !visible(layer)),
      "Wrong accessible description layers",
    );
    if (area) {
      const height = 2 * parseFloat(getComputedStyle(area).lineHeight);
      assert(bounds(area).height >= height - 0.1, "Description reserve is less than two lines");
    }
    const paragraph = shown[0];
    if (copy && paragraph && area) {
      assert(clean(paragraph.textContent) === clean(copy), "Wrong visible description");
      const areaBounds = bounds(area);
      assert(
        areaBounds.top >= bounds(summaryTitle().parentElement!).bottom &&
          areaBounds.bottom <= bounds(one(".profile-summary dl")).top,
        "Description area overlaps title or ions",
      );
      checkText(paragraph, area);
    }
    const readings = all(".profile-summary dl > div");
    assert(readings.length === ions.length, "Wrong number of summary ions");
    const columns = readings.filter((el) => bounds(el).top === bounds(readings[0]).top).length;
    assert(columns === 3 || columns === 6, "Uneven ion grid");
    const expected = ions.map((ion, index) => {
      const value = values[ion];
      const label = ionScales[ion].symbol;
      const reading = value === undefined ? "—" : format.number(value, "mg/l", "source");
      const term = readings[index].querySelector("dt");
      const definition = readings[index].querySelector("dd");
      assert(
        term &&
          definition &&
          clean(term.textContent) === label &&
          clean(definition.textContent) === clean(reading),
        `Wrong summary concentration for ${ion}`,
      );
      checkText(term, readings[index]);
      checkText(definition, readings[index]);
      return `${label} ${reading}`;
    });
    assert(
      visibleText(summary) ===
        clean(
          [heading, locale.t("water.fields.concentration_unit"), copy, ...expected]
            .filter(Boolean)
            .join(" "),
        ),
      "Unexpected visible summary text",
    );
    return paragraph;
  };
  const selected = () => all<HTMLInputElement>('[type="radio"]:checked');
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
  };

  assert(!selected().length, "Unexpected initial selection");
  const noTarget = locale.t("water.messages.no_targets");
  checkSummary(noTarget, {});
  save.click();
  assert(
    saves.length === 1 && saves[0] === undefined,
    "Empty selection should save without mutation",
  );
  await go(1);
  assert(!selected().length, "Viewing history created a selection");
  checkSummary(noTarget, {});
  await go(0);
  assert(!selected().length, "Returning to science created a selection");
  checkSummary(noTarget, {});
  const scienceTiles = ".matrix .cell, .matrix .cell ha-icon, .special .tile, .special strong";
  const originalGeometry = snapshot(scienceTiles);
  const originalStarCount = all(".matrix .star").length;
  activeCatalog.value = catalog.map((entry) => ({
    ...entry,
    matches_style: !withRecommendations && recommended.has(entry.name),
  }));
  await nextTick();
  assert(
    withRecommendations
      ? originalStarCount > 0 && !all(".matrix .star").length
      : originalStarCount === 0 && all(".matrix .star").length > 0,
    "Matrix recommendations did not change",
  );
  assert(
    snapshot(scienceTiles) === originalGeometry,
    "Science tiles or icons moved with recommendations",
  );
  activeCatalog.value = catalog;
  await nextTick();
  assert(
    snapshot(scienceTiles) === originalGeometry,
    "Science tiles or icons moved after restoring recommendations",
  );
  let baseline: string | undefined;
  const functional = catalog.filter((entry) => entry.kind === "functional");
  const radios = all<HTMLInputElement>(".matrix input, .special input");
  const lineCounts = new Set<number>();
  assert(radios.length === functional.length, "Functional options are missing");
  const functionalRadios = new Map(
    radios.map((radio) => {
      const name =
        radio.getAttribute("aria-label") ??
        radio.parentElement?.querySelector("strong")?.textContent?.trim();
      const entry = functional.find((candidate) => title(candidate.name) === name);
      assert(entry, `Unexpected functional option: ${name}`);
      return [radio, entry] as const;
    }),
  );
  assert(
    new Set(functionalRadios.values()).size === functional.length,
    "Duplicate functional options",
  );
  checkTiles(functionalRadios);
  for (const [radio, entry] of functionalRadios) {
    await pick(radio);
    checkTiles(functionalRadios, entry);
    const copy = description(entry.name);
    assert(copy, `Missing localized description for ${entry.name}`);
    const paragraph = checkSummary(title(entry.name), entry.values, copy);
    assert(paragraph, "Missing visible description");
    lineCounts.add(
      Math.round(bounds(paragraph).height / parseFloat(getComputedStyle(paragraph).lineHeight)),
    );
    const geometry = snapshot(".profile-summary dl > div, .profile-summary dt, .actions ha-button");
    baseline ??= geometry;
    assert(geometry === baseline, `Summary or actions moved for ${entry.name}`);
  }

  await go(1);
  assert(!selected().length, "Tab changed the functional target");
  const lastFunctional = [...functionalRadios.values()].at(-1)!;
  checkSummary(title(lastFunctional.name), lastFunctional.values);
  const cities = all(".city");
  const historical = catalog.filter((entry) => entry.kind === "historical");
  assert(cities.length === historical.length, "Historical options are missing");
  const historicalRadios = new Map(
    cities.map((city, index) => [
      city.querySelector<HTMLInputElement>("input")!,
      historical[index],
    ]),
  );
  checkTiles(historicalRadios);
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
  }
  for (const [radio, entry] of historicalRadios) {
    await pick(radio);
    checkTiles(historicalRadios, entry);
    assert(snapshot(".city") === cityGeometry, "City tiles moved after selection");
    checkSummary(title(entry.name), entry.values);
  }

  await go(2);
  const input = one<HTMLInputElement>(".custom input");
  input.focus();
  input.value = "42.125";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  assert(document.activeElement === input, "Typing lost focus");
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const concentrations = one<HTMLElement>(".concentrations");
  assert(contains(bounds(card), bounds(concentrations)), "Concentrations exceed the card width");
  assert(concentrations.scrollWidth <= concentrations.clientWidth, "Concentrations overflow");
  await go(0);
  assert(!selected().length, "Viewing science replaced custom target");
  const customTitle = locale.t("water.profiles.custom");
  const customTargets = { ...historical.at(-1)!.values, [ions[0]]: 42.125 };
  checkSummary(customTitle, customTargets);
  await go(1);
  assert(
    snapshot(".city") === cityGeometry && !selected().length,
    "Returning to history replaced custom target",
  );
  checkSummary(customTitle, customTargets);
  await go(2);
  assert(one<HTMLInputElement>(".custom input").value === "42.125", "Tab visit lost custom draft");
  await go(1);
  await pick(one<HTMLInputElement>(".city input"));
  checkSummary(title(historical[0].name), historical[0].values);
  await go(0);
  assert(!selected().length, "Viewing science replaced historical target");
  checkSummary(title(historical[0].name), historical[0].values);
  const firstRadio = one<HTMLInputElement>(".matrix input");
  const firstFunctional = [...functionalRadios.values()][0];
  await pick(firstRadio);
  checkSummary(
    title(firstFunctional.name),
    firstFunctional.values,
    description(firstFunctional.name),
  );
  await go(2);
  assert(
    one<HTMLInputElement>(".custom input").value === String(firstFunctional.values[ions[0]] ?? ""),
    "Explicit selection did not update the custom editor",
  );
  save.click();
  assert(
    saves[1] && sameTargets(saves[1], firstFunctional.values),
    "Save did not use the selected functional targets",
  );

  await go(0);
  assert(selected().length === 1, "Tab change lost the selected profile");
  checkSummary(
    title(firstFunctional.name),
    firstFunctional.values,
    description(firstFunctional.name),
  );
  result.textContent = `PASS · ${innerWidth}px · ${language} · ${getComputedStyle(document.documentElement).fontSize} · visible description lines ${[...lineCounts]}`;
}

void check().catch((error: unknown) => {
  result.textContent = `FAIL · ${String(error)}`;
  throw error;
});
