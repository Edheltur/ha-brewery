import { createApp, h, shallowRef } from "vue";
import Apex from "../../shared/charts/apex";
import { samplePchip, type ChartPoint } from "../../shared/charts/pchip";
import Card from "../../app/brewery-card.vue";
import ReportChemistry from "../../features/report/report-chemistry.vue";
import { createBreweryLocalization } from "../../shared/localization/localization";
import ContextMessage from "../../shared/components/context-message.vue";
import BrewReadinessGroup from "../../features/brew/brew-readiness-group.vue";
import { seriesColor, stageAppearance } from "../../features/brew/brew-stage-appearance";
import BrewControls from "../../features/brew/brew-controls.vue";
import BrewJournal from "../../features/brew/brew-journal.vue";
import BrewCooling from "../../features/brew/brew-cooling.vue";
import { provideRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import { createCardNavigation } from "../../app/navigation/card-navigation";
import type { BrewReport } from "../../features/report/use-brew-report";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { BrewState } from "../../websocket/models.jsonschema";
import { fact, fullReport, fullReportState } from "./brew-report";

const result = document.querySelector<HTMLElement>("#result")!;
const settings = new URLSearchParams(location.search);
const language = settings.get("lang") ?? "en";
const width = Number(settings.get("width") ?? 360);
const dark = settings.has("dark");
document.documentElement.lang = language;
document.documentElement.classList.toggle("dark", dark);
document.documentElement.style.fontSize = settings.has("large") ? "200%" : "";
const card = document.querySelector<HTMLElement>("#card")!;
card.style.width = width + "px";
card.style.maxWidth = "100%";
const root = card.attachShadow({ mode: "open" });
const metrics: unknown[] = [];
const operations = { render: 0, updateOptions: 0, destroy: 0 };
type Series = { type?: string; data: ChartPoint[] }[];
const rendered = new WeakMap<Element, { chart: Apex; series: Series; updates: number }>();
let rejectUpdate: Element | undefined;
for (const name of ["render", "updateOptions", "destroy"] as const) {
  const original = Apex.prototype[name];
  Apex.prototype[name] = function (this: Apex, ...args: unknown[]) {
    operations[name]++;
    if (name === "destroy") return Reflect.apply(original, this, args);
    const { el, w } = this as unknown as { el: HTMLElement; w: { config: { series: Series } } };
    const figure = el.closest(".report-chart")!;
    if (name === "updateOptions" && figure === rejectUpdate) {
      rejectUpdate = undefined;
      return Promise.reject(new Error("Fixture chart update failure"));
    }
    return Promise.resolve(Reflect.apply(original, this, args)).then((result) => {
      const previous = rendered.get(figure);
      rendered.set(figure, {
        chart: this,
        series: structuredClone(w.config.series.map(({ type, data }) => ({ type, data }))),
        updates: name === "updateOptions" ? (previous?.updates ?? 0) + 1 : 0,
      });
      return result;
    });
  };
}

function reportPair(revised = false) {
  const report = structuredClone(fullReport());
  const state = structuredClone(fullReportState());
  const hydrometer = revised ? 13 : 12.4;
  const optical = revised ? 14.04 : 13.02;
  const observedWcf = optical / hydrometer;
  state.mash_ph_target = { lower: 5.2, upper: 5.6 };
  report.density.unshift(
    {
      stage: "mashing",
      occurred_at: report.ph[0]!.occurred_at,
      density: { plato: revised ? 10.1 : 10, sg: revised ? 1.041 : 1.04 },
    },
    {
      stage: "boil",
      occurred_at: report.boil_conditions[1]!.occurred_at,
      density: { plato: 11, sg: 1.044 },
    },
  );
  for (const [index, reading] of report.density.slice(0, 2).entries()) {
    state.journal[index]!.entries.push(
      fact({
        id: "sg-" + index,
        type: "measurement",
        metric: "density",
        stage: reading.stage,
        occurred_at: reading.occurred_at,
        instrument: "hydrometer",
        temperature: { value: 20, unit: "C" },
        value: { value: reading.density!.sg, unit: "sg" },
      }),
    );
  }
  report.ph[0]!.ph = revised ? 5.4 : 5.3;
  report.boil_conditions[1]!.power_w = revised ? 1700 : 1800;
  report.cooling[1]!.temperature_c = revised ? 41.5 : 42.5;
  report.density[2]!.density = { plato: hydrometer, sg: revised ? 1.053 : 1.05 };
  const group = report.wcf[0]!;
  Object.assign(group, {
    average: observedWcf,
    minimum: observedWcf,
    maximum: observedWcf,
    delta: observedWcf - group.applied_wcf,
  });
  Object.assign(group.samples[0]!, {
    hydrometer_plato: hydrometer,
    refractometer_brix_before_wcf: optical,
    wcf: observedWcf,
  });
  const phEntry = state.journal[0]!.entries[0]!.entry;
  const hydroEntry = state.journal[2]!.entries[0]!.entry;
  const opticalEntry = state.journal[2]!.entries[1]!.entry;
  check(phEntry.type === "measurement" && phEntry.metric === "ph", "Missing pH fixture");
  check(
    hydroEntry.type === "measurement" && hydroEntry.metric === "density",
    "Missing hydrometer fixture",
  );
  check(
    opticalEntry.type === "measurement" && opticalEntry.metric === "density",
    "Missing optical fixture",
  );
  phEntry.value.value = report.ph[0]!.ph;
  hydroEntry.value.value = report.density[2]!.density.sg;
  opticalEntry.value.value = optical;
  state.journal[1]!.entries[1] = fact(report.boil_conditions[1]!);
  for (const [index, reading] of report.cooling.entries()) {
    state.journal[2]!.entries.push(
      fact({
        id: "temperature-" + index,
        type: "measurement",
        metric: "temperature",
        stage: "cooling",
        occurred_at: reading.occurred_at,
        value: { value: reading.temperature_c, unit: "C" },
      }),
    );
  }
  state.cooling = report.cooling;
  if (revised) {
    report.revision = state.revision = 2;
    report.stage = state.stage = "completed";
    report.stages[2]!.finished = true;
    const transferStart = state.observed_at;
    report.stages.push({
      stage: "transfer",
      entered_at: transferStart,
      elapsed_seconds: 60,
      finished: true,
      planned_seconds: null,
      delta_seconds: null,
    });
    state.journal.push({
      stage: "transfer",
      entered_at: transferStart,
      duration_seconds: 60,
      entries: [],
    });
    report.elapsed_seconds += 60;
    state.stage_started_at = state.observed_at = report.observed_at = "2026-12-14T10:02:30Z";
    state.time_zone = "Asia/Yekaterinburg";
  }
  return { state, report };
}

function point(x: number, y: number): ChartPoint {
  return { x, y };
}

const metrologyGroups = [
  {
    instrument: "hydrometer_sg_20c",
    title: "Vinoferm 013.007.0",
    pairs: [
      { x: 12.421, y: 0.2, sg: 1.05, rawBrix: 13.02184, contexts: [2, 2] },
      { x: 12.449, y: -0.2, sg: 1.051, rawBrix: 12.84296, contexts: [0, 1] },
    ],
  },
  {
    instrument: "stevenson_reeves_s1500",
    title: "Stevenson Reeves S1500",
    pairs: [
      { x: 5.199, y: 0, sg: 1.02, rawBrix: 5.40696, contexts: [0, 0] },
      { x: 19.043, y: 0.4, sg: 1.077, rawBrix: 20.01272, contexts: [1, 2] },
    ],
  },
] as const;

const metrologyContexts = [
  {
    stage: "mashing",
    checkpoint: "start",
    at: "08:31:12",
    en: "Mashing · Start",
    ru: "Затирание · Начало",
  },
  {
    stage: "boil",
    checkpoint: "end",
    at: "09:59:42",
    en: "Boiling · End",
    ru: "Кипячение · Конец",
  },
  {
    stage: "cooling",
    checkpoint: "end",
    at: "10:01:00",
    en: "Cooling · End",
    ru: "Охлаждение · Конец",
  },
] as const;

function addMetrologyPairs(state: BrewState, report: BrewReport) {
  const appliedWcf = 1.04;
  const optical = "kegland_kl25072";
  report.wcf = metrologyGroups.map(({ instrument, pairs }, groupIndex) => {
    const samples = pairs.map(
      ({ x, y, sg, rawBrix: brix, contexts: [hydroContext, opticalContext] }, pairIndex) => {
        const prefix = `metrology-${groupIndex}-${pairIndex}`;
        const hydrometerId = prefix + "-h";
        const opticalId = prefix + "-r";
        const hydrometerPlato = x - y / 2;
        for (const [id, source, value, unit, index, pairedWith] of [
          [hydrometerId, instrument, sg, "sg", hydroContext, undefined],
          [opticalId, optical, brix, "brix", opticalContext, hydrometerId],
        ] as const) {
          const { stage, checkpoint, at } = metrologyContexts[index];
          const journal = state.journal.find((entry) => entry.stage === stage)!;
          journal.entries.push(
            fact({
              id,
              type: "measurement",
              metric: "density",
              stage,
              checkpoint,
              occurred_at: `2026-12-14T${at}Z`,
              instrument: source,
              value: { value, unit },
              temperature: { value: 20, unit: "C" },
              ...(pairedWith && { paired_with: pairedWith }),
            }),
          );
        }
        return {
          hydrometer_entry_id: hydrometerId,
          refractometer_entry_id: opticalId,
          hydrometer_plato: hydrometerPlato,
          refractometer_brix_before_wcf: brix,
          wcf: brix / hydrometerPlato,
          sg_difference: 0,
        };
      },
    );
    const factors = samples.map(({ wcf }) => wcf);
    const average = factors.reduce((sum, factor) => sum + factor, 0) / factors.length;
    return {
      hydrometer: instrument,
      refractometer: optical,
      applied_wcf: appliedWcf,
      average,
      delta: average - appliedWcf,
      minimum: Math.min(...factors),
      maximum: Math.max(...factors),
      count: samples.length,
      samples,
    };
  });
}

function expectWholeWords(element: Element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const word of node.textContent!.matchAll(/[\p{L}\p{N}]+/gu)) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      check(
        range.getClientRects().length === 1,
        `Split or hidden word "${word[0]}" in "${element.textContent}"`,
      );
    }
  }
}

function expectMetrology(report: HTMLElement, groups: HTMLElement[]) {
  const bounds = card.getBoundingClientRect();
  const locale = language === "ru" ? "ru" : "en";
  const dateTime = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    dateStyle: "short",
    timeStyle: "medium",
  });
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const factors = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const contextText = (index: number) => {
    const { at, [locale]: title } = metrologyContexts[index]!;
    return `${title} · ${dateTime.format(new Date(`2026-12-14T${at}Z`))}`;
  };
  const expectedTerms =
    locale === "ru"
      ? ["Ареометр", "Рефрактометр", "WCF", "Рефрактометр"]
      : ["Hydrometer", "Refractometer", "WCF", "Refractometer"];
  const fits = (element: Element) => {
    const { left, right } = element.getBoundingClientRect();
    return (
      left >= bounds.left - 1 &&
      right <= bounds.right + 1 &&
      element.scrollWidth <= element.clientWidth + 1
    );
  };
  check(fits(report) && fits(report.querySelector(".metrology")!), "Report exceeds card width");
  check(groups.length === metrologyGroups.length, "Missing metrology groups");
  return groups.map((group, groupIndex) => {
    const expected = metrologyGroups[groupIndex]!;
    const title = group.querySelector("h4")!;
    const summary = group.querySelector("summary")!;
    const rows = [...group.querySelectorAll(".pairs > li")];
    const figure = group.querySelector("figure")!;
    const labels = [...figure.querySelectorAll<SVGTextElement>(".apexcharts-xaxis-label")]
      .filter(
        (label) =>
          label.checkVisibility({ visibilityProperty: true }) &&
          label.getBoundingClientRect().width > 0,
      )
      .map((label) => label.textContent?.trim() ?? "")
      .filter(Boolean);
    const ticks = labels.map((label) => Number(label.replace(",", ".")));
    const points = rendered.get(figure)?.series[0]?.data;
    check(
      ticks.length >= 2 &&
        labels.every((label) => /^-?\d+(?:[.,]\d)?$/.test(label)) &&
        ticks.every((tick, index) => !index || tick > ticks[index - 1]!) &&
        ticks[0]! <= expected.pairs[0].x &&
        ticks.at(-1)! >= expected.pairs.at(-1)!.x,
      "Invalid SVG X ticks: " + JSON.stringify(labels),
    );
    expectPoints(
      points,
      expected.pairs.map(({ x, y }) => point(x, y)),
      expected.title,
    );
    check(
      figure.querySelectorAll(".apexcharts-series-markers .apexcharts-marker").length ===
        expected.pairs.length,
      "Missing rendered scatter markers",
    );
    check(
      title.textContent?.trim() === expected.title + " / KegLand Saber KL25072",
      "Wrong instrument heading",
    );
    check(
      summary.textContent?.trim() === (locale === "ru" ? "Парные замеры" : "Paired readings"),
      "Wrong disclosure heading",
    );
    check(rows.length === expected.pairs.length, "Wrong pair count for " + expected.title);
    check(
      [
        group,
        title,
        summary,
        figure,
        ...group.querySelectorAll(".pairs, li, .pair-heading, dl, dt, dd"),
      ].every(fits),
      "Metrology content exceeds card width",
    );
    for (const element of [title, summary, ...group.querySelectorAll(".pair-heading, dt, dd")]) {
      expectWholeWords(element);
    }
    const columns = rows.map((row, pairIndex) => {
      const {
        x,
        y,
        sg,
        rawBrix,
        contexts: [hydro, optical],
      } = expected.pairs[pairIndex]!;
      const number = row.querySelector(".pair-heading strong")?.textContent?.trim();
      const shared = [...row.querySelectorAll(".pair-heading span")].map((node) =>
        node.textContent?.trim(),
      );
      const distinct = [...row.querySelectorAll(".pair-context")].map((node) =>
        node.textContent?.trim(),
      );
      check(
        number === `${locale === "ru" ? "Пара" : "Pair"} #${pairIndex + 1}`,
        "Wrong pair heading",
      );
      check(
        hydro === optical
          ? shared.length === 1 && shared[0] === contextText(hydro) && distinct.length === 0
          : shared.length === 0 &&
              distinct.length === 2 &&
              distinct[0] === contextText(hydro) &&
              distinct[1] === contextText(optical),
        "Wrong pair contexts: " + JSON.stringify({ shared, distinct }),
      );
      const terms = [...row.querySelectorAll("dt")];
      check(
        terms.length === expectedTerms.length &&
          terms.every((term, index) => term.textContent?.includes(expectedTerms[index]!)),
        "Wrong reading headings",
      );
      const brix = (x + y / 2) * 1.04;
      const hydroPlato = x - y / 2;
      const values = [...row.querySelectorAll(".pair-value")].map((node) =>
        node.textContent?.trim(),
      );
      const readings = [
        `${decimal.format(hydroPlato)} °P`,
        `${decimal.format(brix)} °Bx`,
        factors.format(brix / hydroPlato),
        `${y > 0 ? "+" : ""}${decimal.format(y)} °P`,
      ];
      check(
        values.length === readings.length &&
          values.every((value, index) => value === readings[index]),
        "Wrong pair readings: " + JSON.stringify(values),
      );
      const sources = [...row.querySelectorAll(".pair-source")];
      const original = new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 });
      check(
        sources.length === 2 &&
          sources[0]?.textContent?.includes(original.format(sg) + " SG") &&
          sources[1]?.textContent?.includes(original.format(rawBrix) + " °Bx") &&
          sources.every((source) => source.textContent?.includes("20 °C")),
        "Missing original readings or temperature",
      );
      const count = getComputedStyle(row.querySelector(".pair-values")!).gridTemplateColumns.split(
        " ",
      ).length;
      check(
        (count === 1 || count === 2) &&
          (width < 700 || count === 2) &&
          (width !== 320 || !settings.has("large") || count === 1),
        "Unexpected pair layout",
      );
      return count;
    });
    return { title: expected.title, labels, points, columns };
  });
}

function expectPoints(actual: ChartPoint[] | undefined, expected: ChartPoint[], label: string) {
  check(
    actual?.length === expected.length &&
      expected.every(({ x, y }, index) => {
        const value = actual[index]!;
        return (
          Math.abs(value.x - x) < 1e-10 &&
          (y === null ? value.y === null : value.y !== null && Math.abs(value.y - y) < 1e-10)
        );
      }),
    label + " coordinates: " + JSON.stringify(actual),
  );
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function frame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}
async function until(test: () => unknown, message: string) {
  const deadline = performance.now() + 4000;
  while (!test()) {
    check(performance.now() < deadline, message);
    await frame();
  }
}

function expectTimeGeometry(figure: Element, duration: number, hours: boolean, locale = language) {
  const box = figure.getBoundingClientRect();
  const grid = figure.querySelector(".apexcharts-gridline")!.getBoundingClientRect();
  const labels = [...figure.querySelectorAll(".time-label")];
  const marks = [...figure.querySelectorAll(".time-tick")];
  const unit = locale === "ru" ? (hours ? "ч:мин" : "мин:с") : hours ? "h:min" : "min:s";
  check(figure.querySelector(".time-title")?.textContent?.endsWith(unit), "Wrong time-axis unit");
  check(
    labels.length === marks.length &&
      (duration < 1 ? labels.length === 1 : labels.length >= 2 && labels.length <= 6),
    "Missing time ticks",
  );
  const seconds = labels.map((label, index) => {
    const text = label.textContent ?? "";
    check(/^\d+:\d{2}$/.test(text), "Invalid clock tick " + text);
    const [main, rest] = text.split(":").map(Number);
    const tick = (main! * 60 + rest!) * (hours ? 60 : 1);
    const bounds = label.getBoundingClientRect();
    const previous = labels[index - 1]?.getBoundingClientRect();
    check(
      bounds.left >= box.left - 1 && bounds.right <= box.right + 1,
      "Clipped time tick " + text,
    );
    check(!previous || bounds.left >= previous.right + 1, "Overlapping time tick " + text);
    check(
      Math.abs(
        marks[index]!.getBoundingClientRect().left -
          (grid.left + (tick / (duration || 1)) * grid.width),
      ) < 1,
      "Time tick missed its SVG coordinate",
    );
    return tick;
  });
  const step = duration < 1 ? 1 : seconds[1]! - seconds[0]!;
  check(
    step > 0 && seconds.every((tick, index) => tick === index * step && tick <= duration),
    "Uneven time ticks",
  );
  return seconds;
}

function gridBox(figure: Element) {
  return figure.querySelector(".apexcharts-gridline")!.getBoundingClientRect();
}

function expectMarkerX(figure: Element, domain: number, points: readonly ChartPoint[]) {
  const box = gridBox(figure);
  const markers = [...figure.querySelectorAll(".apexcharts-series-markers .apexcharts-marker")]
    .map((marker) => marker.getBoundingClientRect())
    .filter(({ width }) => width > 0);
  check(markers.length === points.length, "Unexpected number of visible SVG markers");
  for (const [index, { x }] of points.entries()) {
    const marker = markers[index]!;
    const expected = box.left + (x / (domain || 1)) * box.width;
    check(Math.abs(marker.left + marker.width / 2 - expected) < 1, "SVG marker shifted at " + x);
  }
  return markers;
}

function relativeLuminance(color: string) {
  const rgb = color
    .match(/\d+(?:\.\d+)?/g)
    ?.slice(0, 3)
    .map(Number);
  check(rgb?.length === 3, "Missing rendered RGB color: " + color);
  return rgb
    .map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    })
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
}

function expectContrast(colors: readonly string[]) {
  const background = relativeLuminance(getComputedStyle(card).backgroundColor);
  for (const color of colors) {
    const foreground = relativeLuminance(color);
    check(
      (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05) >= 3,
      "Insufficient contrast: " + color,
    );
  }
}
function expectStageContrast(colors: readonly string[]) {
  expectContrast(colors);
  const channels = colors.map((color) => color.match(/\d+/g)!.slice(0, 3).map(Number));
  check(
    Math.hypot(...channels[0]!.map((value, index) => value - channels[1]![index]!)) >= 40,
    "Stage colors are too similar",
  );
}

async function checkJournalLayout() {
  const snapshot = fullReportState();
  const stage = snapshot.journal.at(-1)!;
  const occurred_at = stage.entered_at;
  const value = Number("13.987654321098765");
  const reading = {
    instrument: "kegland_kl25072",
    value: { value, unit: "brix" },
  } as const;
  const common = { stage: stage.stage, occurred_at };
  const density = fact({
    ...common,
    id: "legacy-density",
    type: "measurement",
    metric: "density",
    ...reading,
    temperature: { value: 29, unit: "C" },
  });
  density.density = { reason_key: "ui.density.temperature_outside_correction" };
  density.form = {
    schema: [
      {
        name: "value",
        label_key: "brew.journal.fields.value",
        selector: {
          number: { mode: "box", step: "any", unit_label_key: "units.recipe_target.brix" },
        },
      },
    ],
    data: { value },
  };
  stage.entries = [
    density,
    fact({
      ...common,
      id: "legacy-ph",
      type: "measurement",
      metric: "ph",
      value: { value: 5.43, unit: "pH" },
    }),
    fact({
      ...common,
      id: "volume",
      type: "measurement",
      metric: "volume",
      value: { volume: { value: 29.5, unit: "l" }, temperature: { value: 100, unit: "C" } },
    }),
    fact({ ...common, id: "sample", type: "sample", refractometer: reading }),
  ];
  snapshot.journal = [stage];
  card.style.fontSize = settings.has("large") ? "28px" : "14px";
  card.style.setProperty("--secondary-background-color", dark ? "#252525" : "#f3f3f3");
  const hass = {
    language,
    user: { is_admin: true },
    themes: { darkMode: dark },
    locale: { number_format: "language", time_format: "24" },
  } as HomeAssistant;
  const app = createApp({
    setup() {
      provideRecipeScreenUi(() => hass);
      return () =>
        h(BrewJournal, {
          state: snapshot,
          live: true,
          mutate: async () => {
            throw Error("Unexpected journal mutation");
          },
        });
    },
  });
  app.mount(root.appendChild(document.createElement("div")));
  await until(
    () => root.querySelector(".entry .reading-amount")?.textContent?.endsWith("°Bx"),
    "Missing localized journal reading",
  );
  await frame();
  const [gravity, ph, volume, sample] = [...root.querySelectorAll<HTMLElement>(".entry")].slice(1);
  check(gravity && ph && volume && sample, "Missing journal entries");
  const expected = "13.987654321098764".replace(".", language === "ru" ? "," : ".");
  const amount = gravity.querySelector<HTMLElement>(".reading-amount");
  check(
    amount?.textContent?.replaceAll(" ", " ") === expected + " °Bx",
    "Source reading changed: " + JSON.stringify(amount?.textContent),
  );
  const suffix = amount.lastElementChild!;
  check(suffix.textContent?.replaceAll(" ", " ") === "4 °Bx", "Last digit separated from unit");
  check(
    !!gravity.querySelector("[data-code='ui.density.temperature_outside_correction'] .accessible"),
    "Missing density diagnostic",
  );
  check(
    gravity.querySelector(".readings")?.textContent?.includes("29"),
    "Missing sample temperature",
  );
  check(
    ph.querySelector(".readings")?.textContent?.includes(language === "ru" ? "5,43" : "5.43"),
    "Missing pH",
  );
  const edit = gravity.querySelector("ha-icon-button")!;
  const editBounds = edit.getBoundingClientRect();
  check(edit.shadowRoot && editBounds.width >= 44, "Missing Home Assistant edit control");
  check(
    suffix.getBoundingClientRect().top >= editBounds.bottom - 1,
    "Reading overlaps edit button",
  );
  const range = document.createRange();
  range.selectNodeContents(amount);
  const bounds = gravity.getBoundingClientRect();
  check(
    [...range.getClientRects()].every(
      ({ left, right }) => left >= bounds.left - 1 && right <= bounds.right + 1,
    ),
    "Source reading overflows",
  );
  for (const row of [gravity, ph, volume, sample]) {
    check(row.clientWidth > 0 && row.scrollWidth <= row.clientWidth + 1, "Journal row overflows");
  }
  check(card.scrollWidth <= card.clientWidth + 1, "Journal overflows the card");
  const left = (selector: string) => volume.querySelector(selector)!.getBoundingClientRect().left;
  check(
    left(".measurement-detail") === left(".facts > strong") && volume.textContent!.includes("100"),
    "Volume or temperature moved",
  );
  const sampleDetail = sample.querySelector(".sample-detail")!;
  check(
    sampleDetail.getBoundingClientRect().width === sample.getBoundingClientRect().width,
    "Sample lost its width",
  );
  check(
    getComputedStyle(sampleDetail).backgroundColor ===
      (dark ? "rgb(37, 37, 37)" : "rgb(243, 243, 243)"),
    "Sample lost its theme background",
  );
  app.unmount();
  metrics.push({ journal: "pass", language, width, dark, fontSize: card.style.fontSize });
}

async function run() {
  const haModule = settings.get("ha");
  const tags = [
    "ha-expansion-panel",
    "ha-button",
    "ha-alert",
    "ha-spinner",
    "ha-dropdown",
    "ha-dropdown-item",
  ];
  if (haModule) {
    const script = document.createElement("script");
    script.type = "module";
    script.src = haModule;
    const loaded = Promise.withResolvers<void>();
    script.onload = () => loaded.resolve();
    script.onerror = () => loaded.reject(new Error("Could not load HA components"));
    document.head.append(script);
    await loaded.promise;
    await until(() => tags.every((tag) => customElements.get(tag)), "HA elements did not load");
  } else {
    for (const tag of tags) customElements.define(tag, class extends HTMLElement {});
  }
  for (const style of document.querySelectorAll(
    'style[data-vite-dev-id], link[rel="stylesheet"]',
  )) {
    const copy = style.cloneNode(true);
    if (copy instanceof HTMLLinkElement) {
      const loaded = Promise.withResolvers<void>();
      copy.onload = () => loaded.resolve();
      copy.onerror = () => loaded.reject(new Error("Could not load stylesheet"));
      root.append(copy);
      await loaded.promise;
    } else {
      root.append(copy);
    }
  }

  if (settings.has("journal-layout")) return checkJournalLayout();

  const batchA = "batch-1";
  const batchB = "batch-2";
  const { state: baseState, report: baseReport } = reportPair();
  const { state: revisedState, report: newer } = reportPair(true);
  const verifyFormatting = settings.has("formatting");
  const chartColors = settings.has("chart-colors");
  const chartGeometry = chartColors || settings.has("chart-geometry");
  const boilDuration = 3593.25;
  const firstBoilReading = 11.5;
  if (chartGeometry) {
    card.style.fontSize = settings.has("large") ? "28px" : "14px";
    card.style.backgroundColor = "var(--card-background-color)";
    if (chartColors) {
      // Give cooling a visible timing segment in the compact comparison.
      baseReport.stages.find(({ stage }) => stage === "cooling")!.finished = true;
      baseReport.stage = baseState.stage = "completed";
    }
    const boil = baseReport.stages.find(({ stage }) => stage === "boil")!;
    boil.elapsed_seconds = boilDuration;
    const mash = baseReport.stages.find(({ stage }) => stage === "mashing")!;
    mash.elapsed_seconds -= 600;
    baseReport.stages.splice(baseReport.stages.indexOf(boil), 0, {
      stage: "pre_boil",
      entered_at: new Date(Date.parse(boil.entered_at) - 600000).toISOString(),
      elapsed_seconds: 600,
      finished: true,
      planned_seconds: null,
      delta_seconds: null,
    });
    const first = baseReport.boil_conditions[0]!;
    first.occurred_at = new Date(
      Date.parse(first.occurred_at) + firstBoilReading * 1000,
    ).toISOString();
    baseState.journal[1]!.entries[0] = fact(first);
    baseState.journal.splice(1, 0, {
      stage: "pre_boil",
      entered_at: baseReport.stages[1]!.entered_at,
      duration_seconds: 600,
      entries: [
        fact({
          id: "heating-note",
          stage: "pre_boil",
          type: "note",
          occurred_at: baseReport.stages[1]!.entered_at,
          text: "Heating",
        }),
      ],
    });
  }
  const sampleTime = "2026-12-19T20:17:42Z";
  if (verifyFormatting) {
    for (const [snapshot, timeZone] of [
      [baseState, "Asia/Yekaterinburg"],
      [revisedState, "UTC"],
    ] as const) {
      snapshot.time_zone = timeZone;
      snapshot.started_at = sampleTime;
      snapshot.journal[0]!.entries.push(
        fact({
          id: "zone-marker",
          stage: "mashing",
          type: "note",
          occurred_at: sampleTime,
          text: "zone marker",
        }),
      );
    }
    for (const payload of [baseReport, newer]) {
      payload.cooling[0]!.occurred_at = sampleTime;
      payload.cooling[1]!.occurred_at = "2026-12-19T20:18:42Z";
      payload.stages.find(({ stage }) => stage === "cooling")!.entered_at = sampleTime;
    }
    baseState.cooling_c_per_minute =
      baseReport.cooling_c_per_minute =
      newer.cooling_c_per_minute =
        6.386307076422063;
  }
  const metrology = settings.has("metrology");
  if (metrology) addMetrologyPairs(baseState, baseReport);
  let state = baseState;
  let ws = 0;
  const subscribers = new Set<(state: BrewState) => void>();
  const reports: ReturnType<typeof Promise.withResolvers<BrewReport>>[] = [];
  const recipes: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    async subscribeMessage(receive: (value: BrewState) => void, request: { batch_id: string }) {
      ws++;
      subscribers.add(receive);
      receive(
        request.batch_id === batchA
          ? state
          : {
              ...revisedState,
              revision: state.revision,
              batch_id: request.batch_id,
              stage: "completed",
              journal: [],
              cooling: [],
              mash_ph_target: undefined,
            },
      );
      return async () => {
        ws++;
        subscribers.delete(receive);
      };
    },
  });
  const callWS = (request: { type: string }) => {
    ws++;
    if (request.type === "brewery/brews/report") {
      const pending = Promise.withResolvers<BrewReport>();
      reports.push(pending);
      return pending.promise;
    }
    check(request.type === "brewery/batches/get", "Unexpected request " + request.type);
    const pending = Promise.withResolvers<unknown>();
    recipes.push(pending);
    return pending.promise;
  };
  const client = {
    language,
    ...(verifyFormatting && {
      config: { time_zone: "Asia/Yekaterinburg" },
      locale: { number_format: "decimal_comma", time_format: "24" } as const,
    }),
    themes: { darkMode: dark },
    connection: connection as unknown as HomeAssistant["connection"],
    callWS: callWS as HomeAssistant["callWS"],
  };
  const hass = shallowRef<HomeAssistant>(client);
  const navigation = createCardNavigation();
  navigation.push({ name: "report", batchId: batchA });
  const app = createApp(() => h(Card, { hass: hass.value, navigation, back: navigation.back }));
  app.mount(root.appendChild(document.createElement("div")));

  function publish(revision: number, snapshot = revisedState) {
    state = { ...snapshot, revision };
    for (const receive of subscribers) receive(state);
  }
  function boilRevision(revision: number, power: number) {
    const report = structuredClone(newer);
    const state = structuredClone(revisedState);
    state.revision = report.revision = revision;
    report.boil_conditions[1]!.power_w = power;
    state.journal[1]!.entries[1] = fact(report.boil_conditions[1]!);
    return { state, report };
  }
  function pinned(id: string, name: string) {
    return { batch: { id, brew: { recipe: { beerjson: { name } } } } };
  }
  const get = <T extends Element = HTMLElement>(selector: string) =>
    root.querySelector<T>(selector)!;
  const chartCount = () => root.querySelectorAll(".plot .apexcharts-svg").length;
  const heading = () => get(".report header h3")?.textContent;
  const status = () => {
    const label = get(".report-status > span:not([aria-hidden])");
    return label?.checkVisibility({ visibilityProperty: true }) ? label.textContent : undefined;
  };
  const stale = language === "ru" ? "Отчёт устарел" : "Report is out of date";
  const busy = () => get(".report").closest("ha-card")?.getAttribute("aria-busy") === "true";
  const reportRequests = (count: number) =>
    until(() => reports.length === count, "Expected " + count + " report requests");

  await reportRequests(1);
  recipes[0]!.resolve(pinned(batchA, "Pinned A"));
  reports[0]!.resolve(baseReport);
  await until(() => heading() === "Pinned A", "Report heading did not load");
  const report = get(".report");
  if (verifyFormatting) {
    check(
      Intl.DateTimeFormat().resolvedOptions().timeZone === "Europe/Berlin",
      "Wrong browser zone",
    );
    const header = get(".report header time");
    const logTime = () => [
      ...root.querySelectorAll<HTMLTimeElement>(
        `.report-chronology time[datetime="${sampleTime}"]`,
      ),
    ];
    const coolingRate = language === "ru" ? "6,4 °C/мин" : "6,4 °C/min";
    const fits = () => report.scrollWidth <= report.clientWidth;
    const assertRead = (day: number, clock: string) => {
      const expectedDay =
        language === "ru" ? `${day} декабря` : new RegExp(`(?:December ${day}|${day} December)`);
      check(
        header.getAttribute("datetime") === sampleTime &&
          header.textContent!.includes(clock) &&
          (typeof expectedDay === "string"
            ? header.textContent!.includes(expectedDay)
            : expectedDay.test(header.textContent!)) &&
          !header.textContent!.includes(":42"),
        "Calendar header ignored the HA reading zone",
      );
      check(
        logTime().length > 0 && logTime().every((time) => time.textContent === clock),
        "Journal did not display the same instant at minute precision",
      );
      check(
        report.textContent!.includes(coolingRate) && fits(),
        "Cooling summary or width regressed",
      );
    };
    const cooling = get(".report-chart[aria-label*=' · °C · ']").closest("section")!;
    const figure = cooling.querySelector("figure")!;
    const coolingTable = () => cooling.querySelector("ha-expansion-panel time")?.textContent;
    const tooltip = () => {
      const chart = rendered.get(figure)?.chart as unknown as
        | {
            w: {
              config: {
                tooltip: {
                  custom: (point: { seriesIndex: number; dataPointIndex: number }) => HTMLElement;
                };
              };
            };
          }
        | undefined;
      return chart?.w.config.tooltip.custom({ seriesIndex: 1, dataPointIndex: 0 }).textContent;
    };
    await until(() => tooltip()?.includes("01:17"), "Initial cooling tooltip did not render");
    assertRead(20, "01:17");
    check(coolingTable()?.includes("01:17"), "Initial cooling table time differs");
    const coordinates = JSON.stringify(rendered.get(figure)?.series);
    hass.value = { ...client, config: { time_zone: "UTC" } };
    await frame();
    assertRead(20, "01:17");
    const wsBefore = ws;
    const sameRevision = { ...baseState, time_zone: "UTC", observed_at: "2026-12-19T20:19:00Z" };
    publish(baseState.revision, sameRevision);
    await until(() => tooltip()?.includes("20:17"), "Cooling tooltip stayed in the old zone");
    assertRead(19, "20:17");
    check(coolingTable()?.includes("20:17"), "Cooling table stayed in the old zone");
    check(get(".report") === report, "Same-revision zone change replaced the report");
    check(
      ws === wsBefore && reports.length === 1,
      `Same-revision zone change read again (${wsBefore} → ${ws}, reports ${reports.length})`,
    );
    check(
      JSON.stringify(rendered.get(figure)?.series) === coordinates,
      "Zone change changed plot coordinates",
    );
    publish(baseState.revision, { ...sameRevision, observed_at: "2026-12-19T20:19:01Z" });
    await frame();
    check(ws === wsBefore, "Changing observed_at triggered a new WS request");
    publish(newer.revision, {
      ...revisedState,
      time_zone: "Asia/Yekaterinburg",
      observed_at: "2026-12-19T20:20:00Z",
    });
    await reportRequests(2);
    assertRead(19, "20:17");
    reports[1]!.resolve(newer);
    await until(() => header.textContent!.includes("01:17"), "New revision did not settle");
    assertRead(20, "01:17");

    connection.connected = false;
    connection.dispatchEvent(new Event("disconnected"));
    await frame();
    state = { ...state, time_zone: "UTC", observed_at: "2026-12-19T20:21:00Z" };
    connection.connected = true;
    connection.dispatchEvent(new Event("ready"));
    await reportRequests(3);
    recipes[1]!.resolve(pinned(batchA, "Pinned A"));
    reports[2]!.resolve(newer);
    await until(() => header.textContent!.includes("20:17"), "Reconnected report did not settle");
    assertRead(19, "20:17");
    const reportFontSize = getComputedStyle(report).fontSize;
    app.unmount();
    const host = root.appendChild(document.createElement("div"));
    const coolingApp = createApp({
      setup() {
        provideRecipeScreenUi(() => hass.value);
        return () => h(BrewCooling, { state: baseState });
      },
    });
    coolingApp.mount(host);
    await until(
      () => host.textContent?.includes(coolingRate),
      "Active cooling rounded differently",
    );
    check(host.scrollWidth <= host.clientWidth, "Active cooling overflows");
    coolingApp.unmount();
    metrics.push({
      language,
      width,
      fontSize: reportFontSize,
      browserZone: "Europe/Berlin",
      initial: "20 01:17",
      reread: "19 20:17",
      coolingRate,
      ha: Boolean(haModule),
    });
    return;
  }
  await until(
    () => chartCount() === (metrology ? 4 + metrologyGroups.length : 5) && heading() === "Pinned A",
    "Expected all real charts",
  );
  await until(() => get(".plot-footer").style.width, "Lid footer did not align");
  const sg = get<HTMLButtonElement>(".report .scale ha-button:nth-of-type(2)");
  const figures = [...report.querySelectorAll("figure.report-chart")];
  if (chartGeometry) {
    const [ph, density, boil, cooling, wcf] = figures;
    const expectedPower = [
      { x: 0, y: null },
      point(firstBoilReading, 2500),
      point(1800, 1800),
      point(boilDuration, 1800),
    ];
    await until(
      () => figures.every((figure) => rendered.has(figure)),
      "Charts did not finish drawing",
    );

    // Composite SVG paint over the card before measuring contrast.
    const canvas = document.createElement("canvas").getContext("2d")!;
    function expectSeries(
      figure: Element,
      quantity: Parameters<typeof seriesColor>[0],
      isDark: boolean,
    ) {
      const probe = document.createElement("span");
      probe.style.color = seriesColor(quantity, isDark);
      const color = probe.style.color;
      const lines = [...figure.querySelectorAll(".apexcharts-line")];
      const markers = [...figure.querySelectorAll(".apexcharts-series .apexcharts-marker")].filter(
        (node) => getComputedStyle(node).fill !== "rgba(0, 0, 0, 0)",
      );
      if (!figures.includes(figure)) {
        const index = quantity === "ph" ? 0 : quantity === "density" ? 1 : 3;
        check(
          figure.getAttribute("aria-label") === initialNames[index],
          "Standalone chart label " + quantity,
        );
      }
      check(quantity === "difference" || lines.length, "Missing line " + quantity);
      check(markers.length, "Missing markers " + quantity);
      for (const actual of [
        ...lines.map((node) => getComputedStyle(node).stroke),
        ...markers.map((node) => getComputedStyle(node).fill),
      ]) {
        check(
          actual === color || actual === color.replace("rgb(", "rgba(").replace(")", ", 0.85)"),
          quantity + ": " + actual + " expected " + color,
        );
        canvas.fillStyle = getComputedStyle(card).backgroundColor;
        canvas.fillRect(0, 0, 1, 1);
        canvas.fillStyle = actual;
        canvas.fillRect(0, 0, 1, 1);
        expectContrast(["rgb(" + canvas.getImageData(0, 0, 1, 1).data.slice(0, 3).join(",") + ")"]);
      }
    }
    async function expectNames(locale: string, scale: "°P" | "SG") {
      const localization = createBreweryLocalization();
      await localization.setLocale(locale);
      const { t } = localization.state.get();
      const brew = t("brew.report.time_axis.brew_hours");
      const stage = t("brew.report.time_axis.stage_minutes");
      const labels = [
        [t("brew.measurements.ph.title"), "pH", brew],
        [t("brew.measurements.density.title"), scale, brew],
        [t("brew.journal.fields.power_w"), t("units.power.W"), stage],
        [t("brew.measurements.temperature.title"), "°C", stage],
        [
          t("brew.report.metrology.chart"),
          t("brew.report.metrology.difference"),
          t("brew.report.metrology.mean_density"),
        ],
      ];
      return labels.map((parts, index) => {
        const name = parts.join(" · ");
        check(
          parts.every(Boolean) && figures[index]!.getAttribute("aria-label") === name,
          "Expected figure: " + name,
        );
        return name;
      });
    }
    const initialNames = await expectNames(language, "°P");
    function expectSeriesColors(isDark: boolean) {
      const band = ph!.querySelector<SVGPathElement>("path.apexcharts-rangeArea");
      check(band && band.getBoundingClientRect().height > 0, "Missing pH band");
      const paint = getComputedStyle(band);
      const probe = document.createElement("span");
      probe.style.color = seriesColor("ph", isDark) + "33"; // 51 / 255 = 0.2
      check(
        paint.fill === probe.style.color && paint.fillOpacity === "1" && paint.opacity === "1",
        "Unexpected pH band fill or opacity: " + paint.fill,
      );
      (["ph", "density", "power", "temperature", "difference"] as const).forEach(
        (quantity, index) => expectSeries(figures[index]!, quantity, isDark),
      );
    }
    const statuses = ["success", "warning", "error"] as const;
    const host = root.appendChild(document.createElement("div"));
    const messages = createApp({
      setup() {
        provideRecipeScreenUi(() => hass.value);
        return () => [
          ...statuses.map((severity) => h(ContextMessage, { severity }, () => severity)),
          h(BrewReadinessGroup, { label: "Ready", checked: true, pending: false, disabled: false }),
        ];
      },
    });
    messages.mount(host);
    await new Promise(requestAnimationFrame);
    const fallback = ["rgb(56, 142, 60)", "rgb(184, 95, 0)", "rgb(198, 40, 40)"];
    function expectStatuses(changed?: string) {
      statuses.forEach((name, index) => {
        const color = name === changed ? "rgb(13, 57, 91)" : fallback[index]!;
        check(getComputedStyle(host.querySelector("." + name + " ha-icon")!).color === color, name);
        if (name === "success")
          check(
            getComputedStyle(host.querySelector(".readiness-icon")!).color === color,
            "Readiness mismatch " +
              getComputedStyle(host.querySelector(".readiness-icon")!).color +
              " expected " +
              color,
          );
      });
      expectSeriesColors(dark);
    }
    expectContrast(fallback);
    expectStatuses();
    for (const name of statuses) {
      const token = "--" + name + "-color";
      card.style.setProperty(token, "rgb(13, 57, 91)");
      expectStatuses(name);
      card.style.removeProperty(token);
      expectStatuses();
    }
    messages.unmount();
    host.remove();
    const swatches = [...report.querySelectorAll<HTMLElement>(".swatch")];
    const timingSection = swatches[0]!.closest("section")!;
    const expectedColor = (stage: string, isDark: boolean) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = stageAppearance(stage)![isDark ? "dark" : "light"];
      return probe.style.backgroundColor;
    };
    const stages = ["pre_boil", "boil"] as const;
    function expectReportColors(isDark: boolean) {
      const total = baseReport.stages.reduce(
        (sum, item) => sum + (item.finished ? item.elapsed_seconds : 0),
        0,
      );
      const colors = [...stages, "cooling"].map((stage) => {
        const index = baseReport.stages.findIndex((item) => item.stage === stage);
        const segment = timingSection.querySelectorAll<HTMLElement>(".track .fill")[index]!;
        const color = expectedColor(stage, isDark);
        check(
          getComputedStyle(segment).backgroundColor === color &&
            getComputedStyle(swatches[index]!).backgroundColor === color,
          "Timing colors disagree with the stage palette",
        );
        if (stage !== "pre_boil") {
          const plot = stage === "boil" ? boil! : cooling!;
          const stroke = getComputedStyle(plot.querySelector(".apexcharts-line")!).stroke;
          check(
            stroke === color.replace("rgb(", "rgba(").replace(")", ", 0.85)"),
            stage + " line disagrees with legend",
          );
          if (chartColors)
            check(segment.getBoundingClientRect().width > 0, "Invisible segment " + stage);
        }
        check(
          Math.abs(
            parseFloat(segment.style.width) -
              (baseReport.stages[index]!.finished
                ? (100 * baseReport.stages[index]!.elapsed_seconds) / total
                : 0),
          ) < 0.001,
          "Timing proportions changed",
        );
        return color;
      });
      expectStageContrast(colors);
    }
    expectReportColors(dark);
    if (chartColors) return;
    const timing = () => {
      const phTicks = expectTimeGeometry(ph!, baseReport.elapsed_seconds, true);
      const densityTicks = expectTimeGeometry(density!, baseReport.elapsed_seconds, true);
      check(phTicks.join() === densityTicks.join(), "pH and density use different time ticks");
      const boilTicks = expectTimeGeometry(boil!, boilDuration, false);
      const coolingTicks = expectTimeGeometry(cooling!, 90, false);
      const grid = boil!.querySelector(".apexcharts-gridline")!.getBoundingClientRect();
      const spans = [...boil!.querySelectorAll(".lid-history span")];
      check(
        spans.map((span) => span.className).join() === "unknown,open,closed",
        "Wrong lid intervals",
      );
      for (const [index, time] of [firstBoilReading, 1800, boilDuration].entries()) {
        const expected = grid.left + (time / boilDuration) * grid.width;
        check(
          Math.abs(spans[index]!.getBoundingClientRect().right - expected) < 1,
          "Lid interval missed its SVG coordinate",
        );
      }
      const lineEnd = (figure: Element) => {
        const path = figure.querySelector<SVGPathElement>(
          ".apexcharts-line-series .apexcharts-line",
        )!;
        const end = path.getPointAtLength(path.getTotalLength());
        return new DOMPoint(end.x, end.y).matrixTransform(path.getScreenCTM()!).x;
      };
      check(
        Math.abs(lineEnd(boil!) - grid.right) < 1,
        "Power did not end at the observed boundary",
      );
      const coolingGrid = cooling!.querySelector(".apexcharts-gridline")!.getBoundingClientRect();
      check(
        Math.abs(lineEnd(cooling!) - (coolingGrid.left + (60 / 90) * coolingGrid.width)) < 1,
        "Cooling trace extended past the last reading",
      );
      expectPoints(rendered.get(boil!)!.series[0]!.data, expectedPower, "Exact power series");
      check(
        !wcf!.querySelector(".time-axis") && wcf!.querySelector(".apexcharts-xaxis-label"),
        "WCF lost the numeric axis",
      );
      return { phTicks, boilTicks, coolingTicks };
    };
    const before = timing();
    check(
      figures.every((figure) => !figure.querySelector("figcaption, .apexcharts-yaxis-title text")),
      "A redundant chart caption or vertical title remains",
    );
    check(
      wcf!.querySelector(".apexcharts-xaxis-title text")?.textContent?.endsWith("(°P)") &&
        [...wcf!.querySelectorAll(".apexcharts-yaxis-label")].every((label) =>
          label.textContent?.trim().endsWith("°P"),
        ),
      "WCF lost the meaning of its numeric axes",
    );
    const pairPanel = wcf!.closest(".instrument-group")!.querySelector("ha-expansion-panel")!;
    const pairHeader = pairPanel.shadowRoot?.querySelector<HTMLElement>("#summary");
    if (pairHeader) {
      pairHeader.click();
      await until(() => pairPanel.hasAttribute("expanded"), "Paired measurements did not expand");
      const pair = pairPanel.querySelector(".pair-values")!;
      const readings = [...pair.querySelectorAll(".pair-instrument .pair-value")];
      const metrics = [...pair.querySelectorAll(".pair-metric")];
      const columns = getComputedStyle(pair).gridTemplateColumns.split(" ").length;
      check(
        readings.length === 2 &&
          readings.every((reading) => getComputedStyle(reading).textAlign === "start") &&
          metrics.length === 2 &&
          metrics.every((metric) => metric.getBoundingClientRect().width === pair.clientWidth) &&
          pair.scrollWidth <= pair.clientWidth &&
          (columns === 1 ||
            readings[0]!.getBoundingClientRect().top === readings[1]!.getBoundingClientRect().top),
        "Paired readings or their summary rows are misaligned",
      );
      pairHeader.click();
    }
    const initialDensity = rendered.get(density!)!;
    sg.focus();
    sg.click();
    await until(
      () => rendered.get(density!)!.updates > initialDensity.updates,
      "SG did not update",
    );
    check(
      rendered.get(density!)!.chart === initialDensity.chart && root.activeElement === sg,
      "SG lost chart or focus",
    );
    check(
      expectTimeGeometry(density!, baseReport.elapsed_seconds, true).join() ===
        before.phTicks.join(),
      "SG changed the shared time scale",
    );
    const previousOps = { ...operations };
    const requests = ws;
    publish(baseState.revision, { ...baseState });
    await frame();
    check(
      JSON.stringify(operations) === JSON.stringify(previousOps) && ws === requests,
      "Equivalent snapshot redrew charts or requested data",
    );
    const oldWidth = get(".plot-footer").getBoundingClientRect().width;
    card.style.width = width - (width === 360 ? 35 : 18) + "px";
    await until(
      () => get(".plot-footer").getBoundingClientRect().width !== oldWidth,
      "No resized plot grid",
    );
    await frame();
    const after = timing();
    check(
      operations.render === previousOps.render &&
        operations.destroy === previousOps.destroy &&
        ws === requests,
      "Resize recreated charts or requested data",
    );
    const originalCharts = figures.map((figure) => rendered.get(figure)!.chart);
    const stableCharts = () =>
      figures.every((figure, index) => rendered.get(figure)?.chart === originalCharts[index]);
    card.style.width = width + "px";
    await until(
      () => Math.abs(get(".plot-footer").getBoundingClientRect().width - oldWidth) < 1,
      "No expanded plot grid",
    );
    timing();
    check(
      stableCharts() && root.activeElement === sg && ws === requests,
      "Width round trip lost context",
    );
    const numericWcf = JSON.stringify(rendered.get(wcf!)!.series);
    async function installReport(payload: BrewReport, snapshot: BrewState) {
      const index = reports.length;
      const before = ws;
      const plots = [boil!, cooling!];
      const updates = plots.map((plot) => rendered.get(plot)!.updates);
      publish(payload.revision, snapshot);
      await reportRequests(index + 1);
      reports[index]!.resolve(payload);
      await until(
        () => plots.every((plot, index) => rendered.get(plot)!.updates > updates[index]!),
        "Accepted revision replaced or did not update a plot",
      );
      await frame();
      check(
        stableCharts() && root.activeElement === sg && ws === before + 1,
        "Revision lost chart/focus or changed the request count",
      );
      check(
        JSON.stringify(rendered.get(wcf!)!.series) === numericWcf,
        "Revision changed the numeric WCF series",
      );
    }
    let previousY: number | undefined;
    for (const [index, duration] of [0, 0.75, 4, 0.75, 0].entries()) {
      const payload = structuredClone(baseReport);
      const snapshot = structuredClone(baseState);
      payload.revision = index + 2;
      const boilStage = payload.stages.find(({ stage }) => stage === "boil")!;
      const coolingStage = payload.stages.find(({ stage }) => stage === "cooling")!;
      boilStage.elapsed_seconds = coolingStage.elapsed_seconds = duration;
      const boilFacts = payload.boil_conditions;
      for (const fact of boilFacts) fact.occurred_at = boilStage.entered_at;
      snapshot.journal.find(({ stage }) => stage === "boil")!.entries = boilFacts.map(fact);
      const values = [point(0, 95), point(0, 42.5)];
      if (duration === 4) values.push(point(0.5, 65), point(1, 23), point(2, 9));
      else if (duration > 0) values.push(point(duration / 2, 39));
      payload.cooling = values.map(({ x, y }) => ({
        occurred_at: new Date(Date.parse(coolingStage.entered_at) + x * 1000).toISOString(),
        temperature_c: y!,
      }));
      snapshot.cooling = payload.cooling;
      const coolingEntries = snapshot.journal.find(({ stage }) => stage === "cooling")!.entries;
      coolingEntries.splice(
        0,
        coolingEntries.length,
        ...payload.cooling.map((reading, n) =>
          fact({
            id: "edge-temperature-" + n,
            type: "measurement",
            stage: "cooling",
            metric: "temperature",
            occurred_at: reading.occurred_at,
            value: { value: reading.temperature_c, unit: "C" },
          }),
        ),
      );
      await installReport(payload, snapshot);
      const power = duration ? [point(0, 1800), point(duration, 1800)] : [point(0, 1800)];
      expectPoints(rendered.get(boil!)!.series[0]!.data, power, "Coincident boil facts");
      const powerCells = [...boil!.closest("section")!.querySelectorAll("tbody td:nth-child(2)")];
      check(
        powerCells.map((cell) => cell.textContent?.replace(/\D/g, "")).join() === "2500,1800",
        "Coincident boil facts disappeared from the table",
      );
      expectPoints(rendered.get(cooling!)!.series[1]!.data, values, "Coincident cooling facts");
      expectPoints(
        rendered.get(cooling!)!.series[0]!.data,
        samplePchip(values),
        "Cooling interpolation",
      );
      const markers = expectMarkerX(cooling!, duration, values);
      check(
        Math.abs(markers[0]!.top - markers[1]!.top) > 1,
        "Coincident temperature facts lost their distinct Y positions",
      );
      expectMarkerX(boil!, duration, power);
      expectTimeGeometry(boil!, duration, false);
      expectTimeGeometry(cooling!, duration, false);
      const band = boil!.querySelector(".lid-history");
      check(
        duration
          ? band?.firstElementChild?.className === "closed" &&
              Math.abs(band.getBoundingClientRect().right - gridBox(boil!).right) < 1
          : !band,
        "Lid band extended outside the observed interval",
      );
      const markerY =
        markers[1]!.top - cooling!.querySelector(".apexcharts-svg")!.getBoundingClientRect().top;
      if (duration === 4)
        check(Math.abs(markerY - previousY!) > 1, "Report revision did not change SVG Y geometry");
      previousY = markerY;
    }
    await installReport({ ...baseReport, revision: 7 }, baseState);
    timing();
    const oppositeLanguage = language === "ru" ? "en" : "ru";
    const nextDark = !dark;
    const beforeTheme = ws;
    const scrollPosition = 40;
    sg.focus();
    scrollTo(0, scrollPosition);
    await frame();
    document.documentElement.classList.toggle("dark", nextDark);
    hass.value = { ...client, language: oppositeLanguage, themes: { darkMode: nextDark } };
    const newUnit = oppositeLanguage === "ru" ? "мин:с" : "min:s";
    await until(
      () =>
        boil!.querySelector(".time-title")?.textContent?.endsWith(newUnit) &&
        getComputedStyle(swatches[1]!).backgroundColor === expectedColor("pre_boil", nextDark) &&
        figures.every((figure) =>
          figure.querySelector(
            `.apexcharts-canvas.apexcharts-theme-${nextDark ? "dark" : "light"}`,
          ),
        ),
      "Live locale or theme did not reach the report",
    );
    await frame();
    expectTimeGeometry(boil!, boilDuration, false, oppositeLanguage);
    expectTimeGeometry(cooling!, 90, false, oppositeLanguage);
    expectReportColors(nextDark);
    expectSeriesColors(nextDark);
    await expectNames(oppositeLanguage, "SG");
    check(
      stableCharts() &&
        ws === beforeTheme &&
        scrollY === scrollPosition &&
        root.activeElement === sg &&
        sg.getAttribute("aria-pressed") === "true",
      "Theme or locale lost report context",
    );

    const activeState = shallowRef<BrewState>({ ...baseState, stage: "pre_boil", commands: [] });
    const stageApp = createApp({
      setup() {
        provideRecipeScreenUi(() => hass.value);
        return () => [
          h(BrewControls, {
            state: activeState.value,
            live: false,
            refresh: () => {},
            readSnapshot: async () => activeState.value,
            mutate: async () => {
              throw Error("Unexpected mutation");
            },
          }),
          h(BrewJournal, { state: activeState.value, readOnly: true }),
        ];
      },
    });
    const stageRoot = root.appendChild(document.createElement("div"));
    stageApp.mount(stageRoot);
    for (const isDark of [nextDark, dark]) {
      document.documentElement.classList.toggle("dark", isDark);
      hass.value = { ...client, themes: { darkMode: isDark } };
      for (const stage of stages) {
        activeState.value = { ...activeState.value, stage };
        const color = expectedColor(stage, isDark);
        await until(
          () => getComputedStyle(stageRoot.querySelector(".brew-controls .stage")!).color === color,
          "Wrong active stage color",
        );
        check(
          stageRoot.querySelector(".brew-controls .stage ha-icon")?.getAttribute("icon") ===
            stageAppearance(stage)!.icon,
          "Wrong active stage icon",
        );
      }
      const journal = [...stageRoot.querySelectorAll<HTMLElement>("ha-expansion-panel")].filter(
        (panel) => panel.style.getPropertyValue("--journal-stage-color"),
      );
      for (const [index, stage] of stages.entries()) {
        const panel = journal[index + 1]!;
        if (haModule && !panel.hasAttribute("expanded")) {
          panel.shadowRoot!.querySelector<HTMLElement>("#summary")!.click();
        }
        const icon = panel.querySelector(".entry-content > ha-icon")!;
        await until(
          () => getComputedStyle(icon).color === expectedColor(stage, isDark),
          "Wrong journal stage color " + stage,
        );
      }
      expectStageContrast(stages.map((stage) => expectedColor(stage, isDark)));
    }
    stageApp.unmount();
    stageRoot.remove();
    const records = [
      ...baseReport.cooling,
      ...[24, 10, 0].map((temperature_c, index) => ({
        occurred_at: new Date(
          Date.parse(baseReport.cooling[1]!.occurred_at) + (index + 1) * 10000,
        ).toISOString(),
        temperature_c,
      })),
    ];
    const temperatureTable = (host: ParentNode) =>
      [...host.querySelectorAll("table")].find((table) =>
        [...table.querySelectorAll("th")].some((cell) => cell.textContent === "°C"),
      );
    function expectTemperatureTable(host: ParentNode, readings: typeof records) {
      const table = temperatureTable(host);
      if (!readings.length) {
        check(!table, "Cooling invented a reading for an empty series");
        return;
      }
      check(table, "Cooling measurements table is missing");
      const rows = [...table.querySelectorAll<HTMLTableRowElement>("tbody tr")];
      check(rows.length === readings.length, "Cooling table contains interpolated or missing rows");
      for (const [index, row] of rows.entries()) {
        const reading = readings[index]!;
        const clock = row.querySelector("time");
        check(
          clock?.dateTime === reading.occurred_at &&
            /^\d{2}:\d{2}$/.test(clock.textContent!) &&
            row.cells[0]!.firstChild!.textContent!.trim().length > 0 &&
            parseFloat(row.cells[1]!.textContent!.replace(",", ".")) === reading.temperature_c,
          "Cooling table lost relative time, local time or measured temperature",
        );
      }
    }
    const reportCooling = cooling!.closest("section")!;
    for (const [index, count] of [1, 0, 2, 5].entries()) {
      const readings = count === 1 ? records.slice(-1) : records.slice(0, count);
      const revision = index + 8;
      const request = reports.length;
      publish(revision, { ...baseState, cooling: readings });
      await reportRequests(request + 1);
      reports[request]!.resolve({ ...baseReport, revision, cooling: readings });
      await until(
        () =>
          (temperatureTable(reportCooling)?.rows.length ?? 1) === count + 1 &&
          Boolean(reportCooling.querySelector(".apexcharts-gridline")) === count > 1,
        "Cooling report did not switch between single, missing and charted measurements",
      );
      expectTemperatureTable(reportCooling, readings);
      if (count > 1) expectSeries(reportCooling.querySelector("figure")!, "temperature", dark);
      if (count === 1)
        check(reportCooling.querySelector("dd")?.textContent === "0 °C", "Zero disappeared");
      if (count === 0)
        check(reportCooling.querySelector("dd")?.textContent === "—", "Missing became zero");
    }
    app.unmount();
    const chemistryHost = root.appendChild(document.createElement("div"));
    for (const quantity of ["ph", "density"] as const) {
      const report = {
        ...baseReport,
        ph: quantity === "ph" ? baseReport.ph : [],
        density: quantity === "density" ? baseReport.density : [],
      };
      const state = { ...baseState };
      delete state.mash_ph_target;
      const single = createApp({
        setup() {
          provideRecipeScreenUi(() => hass.value);
          return () => h(ReportChemistry, { report, state });
        },
      });
      single.mount(chemistryHost);
      await until(() => chemistryHost.querySelector(".apexcharts-marker"), "Missing single series");
      const plots = chemistryHost.querySelectorAll("figure");
      check(plots.length === 1, "Expected only " + quantity);
      expectSeries(plots[0]!, quantity, dark);
      single.unmount();
    }
    chemistryHost.remove();
    const activeStateCooling = shallowRef(baseState);
    const coolingApp = createApp({
      setup() {
        provideRecipeScreenUi(() => hass.value);
        return () => h(BrewCooling, { state: activeStateCooling.value });
      },
    });
    const coolingHost = root.appendChild(document.createElement("div"));
    coolingHost.style.setProperty("--ha-font-size-m", settings.has("large") ? "28px" : "14px");
    coolingApp.mount(coolingHost);
    await until(() => get("figure .time-label"), "Active cooling has no time axis");
    const active = get("figure");
    const activeTicks = expectTimeGeometry(active, 60, false);
    check(
      getComputedStyle(active.querySelector(".time-label")!).fontSize ===
        (settings.has("large") ? "28px" : "14px"),
      "Tick size differs from the requested text size",
    );
    for (const count of [2, 5, 1, 0]) {
      const readings = count === 1 ? records.slice(-1) : records.slice(0, count);
      activeStateCooling.value = { ...baseState, cooling: readings };
      await until(
        () =>
          (temperatureTable(coolingHost)?.rows.length ?? 1) === count + 1 &&
          Boolean(coolingHost.querySelector(".apexcharts-gridline")) === count > 1,
        "Active cooling did not switch between single, missing and charted measurements",
      );
      expectTemperatureTable(coolingHost, readings);
      if (count > 1) expectSeries(coolingHost.querySelector("figure")!, "temperature", dark);
      if (count === 1) check(coolingHost.textContent?.includes("0 °C"), "Active zero disappeared");
      if (count === 0)
        check(!coolingHost.textContent?.trim(), "Missing active temperature became zero");
    }
    const rateUnit = language === "ru" ? "°C/мин" : "°C/min";
    const basis = language === "ru" ? "Средняя по точкам" : "Average between points";
    const first = { occurred_at: sampleTime, temperature_c: 100 };
    const afterSeconds = (seconds: number) =>
      new Date(Date.parse(sampleTime) + seconds * 1000).toISOString();
    const last = { occurred_at: afterSeconds(120), temperature_c: 20 };
    // These are wire rows. The series does not carry the journal's automatic flag.
    async function expectCoolingMetrics(
      cooling: typeof records,
      cooling_c_per_minute: number | null,
      elapsed: number,
    ) {
      activeStateCooling.value = {
        ...baseState,
        stage_started_at: sampleTime,
        observed_at: afterSeconds(elapsed),
        cooling,
        cooling_c_per_minute,
      };
      await frame();
      const values = [...coolingHost.querySelectorAll(".metric-card dd:first-of-type")];
      check(
        values[0]?.textContent === cooling.at(-1)!.temperature_c + " °C",
        "Wrong last cooling point",
      );
      check(
        values[1]?.textContent ===
          (cooling_c_per_minute === null ? "—" : cooling_c_per_minute + " " + rateUnit),
        "The active cooling card did not use the server rate",
      );
      check(coolingHost.textContent?.includes(basis), "Missing average rate basis");
      expectTemperatureTable(coolingHost, cooling);
      for (const value of values) {
        const card = value.closest<HTMLElement>(".metric-card")!;
        check(card.scrollWidth <= card.clientWidth, "Cooling metric clipped horizontally");
        check(
          parseFloat(getComputedStyle(value).fontSize) >= (settings.has("large") ? 28 : 14),
          "Cooling metric lost the enlarged font",
        );
      }
      return coolingHost.querySelector(".metric-card .hint")!.textContent;
    }
    await expectCoolingMetrics([first], null, 0);
    await expectCoolingMetrics([last], null, 120);
    const ageAtReading = await expectCoolingMetrics([first, last], 40, 120);
    await until(
      () => coolingHost.querySelector(".apexcharts-gridline"),
      "Automatic and manual points did not chart",
    );
    const graph = coolingHost.querySelector("figure");
    const history = temperatureTable(coolingHost);
    const ageAfterWaiting = await expectCoolingMetrics([first, last], 40, 300);
    check(ageAfterWaiting !== ageAtReading, "Cooling point age did not advance");
    check(
      graph === coolingHost.querySelector("figure") && history === temperatureTable(coolingHost),
      "Waiting replaced the cooling chart or history",
    );
    await expectCoolingMetrics([first, { ...last, occurred_at: first.occurred_at }], null, 0);
    await expectCoolingMetrics([first, { ...last, temperature_c: 100 }], 0, 120);
    coolingApp.unmount();
    metrics.push({
      language,
      width,
      dark,
      before,
      after,
      activeTicks,
      edgeDomains: "0 → 0.75 → 4 → 0.75 → 0",
      liveThemeAndLocale: true,
      ha: Boolean(haModule),
    });
    return;
  }
  if (metrology) {
    const groups = [...report.querySelectorAll<HTMLElement>(".metrology .instrument-group")];
    const disclosures = groups.map((group) => group.querySelector("details")!);
    const summaries = disclosures.map((details) => details.querySelector("summary")!);
    check(
      disclosures.length === metrologyGroups.length &&
        disclosures.every((details) => !details.open),
      "Pairs should start collapsed",
    );
    for (const summary of summaries) summary.click();
    await until(
      () => figures.every((figure) => rendered.has(figure)),
      "Plots did not finish rendering",
    );
    summaries[0]!.focus();
    await frame();
    const beforeLayout = expectMetrology(report, groups);
    const beforeRows = groups.flatMap((group) => [...group.querySelectorAll(".pairs > li")]);
    const before = { ...operations };
    const wsBefore = ws;
    for (let index = 0; index < 100; index++) {
      hass.value = { ...client, states: { "sensor.unrelated": { state: String(index) } } };
      await frame();
      check(
        root.activeElement === summaries[0] && disclosures.every((details) => details.open),
        "Pair disclosure or focus was lost",
      );
    }
    const afterRows = [...report.querySelectorAll(".metrology .pairs > li")];
    check(
      get(".report") === report &&
        beforeRows.length === afterRows.length &&
        beforeRows.every((row, index) => row === afterRows[index]),
      "Background hass replaced the report or rows",
    );
    check(
      JSON.stringify(operations) === JSON.stringify(before) && ws === wsBefore,
      "Background hass triggered chart or WebSocket operations",
    );
    check(
      JSON.stringify(expectMetrology(report, groups)) === JSON.stringify(beforeLayout),
      "Background hass changed metrology",
    );
    metrics.push({
      language,
      width,
      dark,
      fontSize: getComputedStyle(report).fontSize,
      hassUpdates: 100,
      groups: beforeLayout,
      ha: Boolean(haModule),
    });
    return;
  }
  sg.click();
  const facts = figures.map((figure) => figure.closest("section")!.querySelector("details")!);
  check(facts.every(Boolean), "Missing observation details");
  check(!facts[4]!.open, "Pairs should start collapsed");
  for (const table of facts) table.querySelector("summary")!.click();
  const details = facts[0]!;
  const pairValues = facts[4]!.querySelector(".pair-values")!;
  const columns = getComputedStyle(pairValues).gridTemplateColumns.split(" ").length;
  const xLabels = [...figures[4]!.querySelectorAll(".apexcharts-xaxis-label")]
    .map((label) => label.textContent?.trim() ?? "")
    .filter(Boolean);
  check(
    facts.every((table) => table.open),
    "Observation tables did not open",
  );
  const expansion = get("ha-expansion-panel");
  const haHeader = expansion.shadowRoot?.querySelector<HTMLElement>("#summary");
  if (haModule) {
    check(haHeader, "HA expansion header was not rendered");
    haHeader.click();
    await until(() => expansion.hasAttribute("expanded"), "HA expansion did not open");
  }
  if (!haModule) sg.tabIndex = 0;
  sg.focus();
  scrollTo(0, sg.getBoundingClientRect().top + scrollY - 100);
  await frame();
  await new Promise((resolve) => setTimeout(resolve, 350));

  const tracked = [
    ...root.querySelectorAll<HTMLElement>(
      ".report header, .report > section, .plot, .plot-footer, .report footer",
    ),
  ];
  const geometry = () =>
    tracked.flatMap((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    });
  const baseline = geometry();
  const baselineScroll = scrollY;
  const time = () => get(".report header time").textContent;
  const originalTime = time();
  check(report.scrollWidth <= report.clientWidth, "Report content overflows horizontally");
  const footer = get(".plot-footer");
  const grid = () =>
    [...footer.parentElement!.querySelectorAll(".apexcharts-gridline")]
      .map((line) => line.getBoundingClientRect())
      .find(({ width }) => width > 0);
  const footerAligned = () => {
    const bounds = grid();
    const actual = footer.getBoundingClientRect();
    return (
      bounds && Math.abs(actual.left - bounds.left) < 1 && Math.abs(actual.width - bounds.width) < 1
    );
  };
  check(footerAligned(), "Lid band does not track the plot grid");
  const firstCounts = { ...operations };
  const firstWs = ws;
  const context = () =>
    get(".report") === report &&
    facts.every((table) => table.open) &&
    (!haModule || expansion.hasAttribute("expanded")) &&
    sg.getAttribute("aria-pressed") === "true" &&
    root.activeElement === sg &&
    scrollY === baselineScroll;
  const maxShift = () =>
    Math.max(...geometry().map((pixel, index) => Math.abs(pixel - baseline[index]!)));

  let shift = 0;
  for (let index = 0; index < 100; index++) {
    hass.value = { ...client, states: { "sensor.unrelated": { state: String(index) } } };
    await frame();
    shift = Math.max(shift, maxShift());
  }
  const delta = {
    render: operations.render - firstCounts.render,
    updateOptions: operations.updateOptions - firstCounts.updateOptions,
    destroy: operations.destroy - firstCounts.destroy,
    ws: ws - firstWs,
    px: shift,
  };
  metrics.push({
    language,
    width,
    text: document.documentElement.style.fontSize || "100%",
    ha: Boolean(haModule),
    charts: chartCount(),
    dark,
    pairColumns: columns,
    metrologyTicks: xLabels,
    ...delta,
  });
  check(
    Object.values(delta).every((count) => count === 0) && context(),
    "Background hass changed report",
  );

  // Read the accessible values from the actual sections, including the cooling table.
  function expectFacts(revised: boolean) {
    const numeric = (element: Element) =>
      Number(
        element
          .firstChild!.textContent!.trim()
          .replace(/[\s\u2212]/g, (char) => (char === "−" ? "-" : ""))
          .replaceAll(",", language === "ru" ? "." : "")
          .match(/^[+-]?\d+(?:\.\d+)?/)?.[0],
      );
    const values = (index: number, selector: string) =>
      [...facts[index]!.querySelectorAll(selector)].map((cell) => {
        check(cell.checkVisibility({ visibilityProperty: true }), "Observation value is hidden");
        return numeric(cell);
      });
    const actual = [
      values(0, "td.reading"),
      values(1, "td.reading"),
      values(2, "tbody td:nth-child(2)"),
      values(3, "tbody td:nth-child(2)"),
      values(4, ".pair-value"),
    ];
    const expected = revised
      ? [[5.4], [1.041, 1.044, 1.053], [2500, 1700], [95, 41.5], [13, 14, 1.08, 0.5]]
      : [[5.3], [1.04, 1.044, 1.05], [2500, 1800], [95, 42.5], [12.4, 13, 1.05, 0.1]];
    check(
      JSON.stringify(actual) === JSON.stringify(expected),
      "Wrong observation values: " + JSON.stringify(actual),
    );
  }
  function expectPlots(revised: boolean) {
    const [ph, density, boil, cooling, pairs] = figures.map(
      (figure) => rendered.get(figure)!.series,
    );
    expectPoints(ph![1]!.data, [point(10, revised ? 5.4 : 5.3)], "pH");
    expectPoints(
      density![0]!.data,
      [point(10, revised ? 1.041 : 1.04), point(3600, 1.044), point(5460, revised ? 1.053 : 1.05)],
      "SG",
    );
    const power = revised ? 1700 : 1800;
    expectPoints(boil![0]!.data, [point(0, 2500), point(1800, power), point(3600, power)], "Power");
    const temperatures = [point(0, 95), point(60, revised ? 41.5 : 42.5)];
    expectPoints(cooling![0]!.data, temperatures, "Cooling line");
    expectPoints(cooling![1]!.data, temperatures, "Cooling markers");
    expectPoints(
      pairs![0]!.data,
      [revised ? point(13.25, 0.5) : point((12.4 + 13.02 / 1.04) / 2, 13.02 / 1.04 - 12.4)],
      "WCF pair",
    );
  }
  await until(
    () => figures.every((figure) => rendered.has(figure)),
    "Plots did not finish their initial render",
  );
  expectPlots(false);
  expectFacts(false);

  publish(2);
  await reportRequests(2);
  await frame();
  check(
    !status() && busy() && context() && maxShift() === 0,
    "Deferred revision lost report context",
  );
  check(time() === originalTime, "Deferred revision mixed new state with an old report");
  expectPlots(false);
  expectFacts(false);
  const oldPlots = figures.map((figure) => rendered.get(figure)!);
  reports[1]!.resolve(newer);
  await until(
    () =>
      figures.every((figure, index) => rendered.get(figure)!.updates > oldPlots[index]!.updates),
    "Revision did not finish updating each plot",
  );
  check(
    figures.every((figure, index) => rendered.get(figure)!.chart === oldPlots[index]!.chart),
    "Revision recreated charts",
  );
  check(
    root.activeElement === sg &&
      facts[0]!.open &&
      (!haModule || expansion.hasAttribute("expanded")) &&
      get(".report") === report,
    "Revision lost report DOM",
  );
  check(
    sg.getAttribute("aria-pressed") === "true" && !status() && !busy(),
    "Revision did not retain SG",
  );
  check(time() !== originalTime, "Associated state was not installed with the new report");
  expectPlots(true);
  expectFacts(true);
  const settledScroll = scrollY;
  await frame();
  const settledGeometry = geometry();

  // An old request cannot win after disconnect, reconnect, failure and a direct retry.
  const delayed = boilRevision(3, 1675);
  publish(3, delayed.state);
  await reportRequests(3);
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  await frame();
  check(
    status()?.startsWith(stale) && heading() === "Pinned A" && get(".report") === report,
    "Disconnect hid the agreed snapshot",
  );
  state = { ...revisedState, revision: 4 };
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await reportRequests(4);
  reports[2]!.resolve(delayed.report);
  reports[3]!.reject(new Error("Fixture transport failure"));
  await until(() => get('ha-alert[role="alert"]'), "Expected visible report error");
  check(
    root.activeElement === sg && details.open && scrollY === settledScroll,
    "Failed refresh lost context",
  );
  check(
    geometry().every((value, index) => value === settledGeometry[index]),
    "Failed refresh moved report sections",
  );
  check(
    status()?.startsWith(stale) && heading() === "Pinned A" && get(".report") === report,
    "Failed refresh lost the visible stale snapshot",
  );
  expectPlots(true);
  expectFacts(true);
  const retry = get("ha-alert[role=alert] + ha-button");
  retry.click();
  await reportRequests(5);
  reports[4]!.resolve({ ...newer, revision: 4 });
  recipes[1]!.resolve(pinned(batchA, "Pinned A"));
  await until(() => !busy() && !status(), "Retry failed");
  check(
    get(".report") === report && details.open && sg.getAttribute("aria-pressed") === "true",
    "Retry replaced report",
  );
  const renderedBounds = () => get(".plot-footer").getBoundingClientRect().width;
  const previousWidth = renderedBounds();
  card.style.width = width - 30 + "px";
  await until(
    () => renderedBounds() !== previousWidth && footerAligned(),
    "Footer did not realign on resize",
  );
  const beforeTheme = operations.updateOptions;
  hass.value = { ...client, language: language === "en" ? "ru" : "en", themes: { darkMode: true } };
  await until(
    () => operations.updateOptions >= beforeTheme + 5,
    "Theme/locale did not update all plots",
  );

  // The analytical read can observe a revision before the subscription does.
  publish(5);
  await reportRequests(6);
  reports[5]!.resolve({ ...newer, revision: 6 });
  await until(() => get('ha-alert[role="alert"]'), "Expected visible revision mismatch");
  check(get(".report") === report && details.open, "Mismatched revision replaced the snapshot");
  state = { ...state, revision: 6 };
  get("ha-alert[role=alert] + ha-button").click();
  await reportRequests(7);
  reports[6]!.resolve({ ...newer, revision: 6 });
  await until(() => !busy() && !status(), "Mismatch retry did not read fresh state");

  publish(7);
  await reportRequests(8);
  connection.dispatchEvent(new Event("ready"));
  await reportRequests(9);
  navigation.push({ name: "report", batchId: batchB });
  await reportRequests(10);
  check(!get(".report"), "Another batch inherited the old report");
  const pendingRecipeB = recipes.at(-1)!;
  const lateRecipeA = recipes.at(-2)!;
  pendingRecipeB.resolve(pinned(batchB, "Pinned B"));
  reports[9]!.resolve({
    ...newer,
    batch_id: batchB,
    revision: 7,
    ph: [],
    density: [],
    cooling: [],
    boil_conditions: [],
    wcf: [],
  });
  await until(
    () => heading() === "Pinned B" && chartCount() === 0,
    "Empty second report did not load",
  );
  lateRecipeA.resolve(pinned(batchA, "Late A"));
  reports[7]!.resolve({ ...newer, revision: 7 });
  reports[8]!.resolve({ ...newer, revision: 7 });
  await frame();
  check(heading() === "Pinned B" && chartCount() === 0, "Late response leaked into another batch");

  app.unmount();
  const active = shallowRef(baseState);
  const coolingApp = createApp({
    setup() {
      provideRecipeScreenUi(() => hass.value);
      return () => h(BrewCooling, { state: active.value });
    },
  });
  coolingApp.mount(root.appendChild(document.createElement("div")));
  await until(() => chartCount() === 1, "Active cooling plot is missing");
  const beforeCooling = { ...operations };
  const activeReading = { occurred_at: baseState.observed_at, temperature_c: 39 };
  const cooled = structuredClone(baseState);
  cooled.revision = 2;
  cooled.cooling!.push(activeReading);
  cooled.journal.at(-1)!.entries.push(
    fact({
      id: "temperature-2",
      type: "measurement",
      metric: "temperature",
      stage: "cooling",
      occurred_at: activeReading.occurred_at,
      value: { value: activeReading.temperature_c, unit: "C" },
    }),
  );
  active.value = cooled;
  const activeFigure = get("figure.report-chart");
  await until(
    () => (rendered.get(activeFigure)?.updates ?? 0) > 0,
    "Active cooling did not finish updating",
  );
  check(
    operations.render === beforeCooling.render && operations.destroy === beforeCooling.destroy,
    "Active cooling recreated its plot",
  );
  const actualCooling = rendered.get(activeFigure)!.series;
  const measured = [point(0, 95), point(60, 42.5), point(90, 39)];
  expectPoints(actualCooling[1]!.data, measured, "Active cooling markers");
  const curve = actualCooling[0]!.data;
  expectPoints(curve, samplePchip(measured), "Active cooling PCHIP");
  check(
    curve.length > measured.length && Math.abs(curve[6]!.y! - 68.75) > 0.1,
    "Cooling curve stayed linear",
  );

  check(
    [...root.querySelectorAll("ha-expansion-panel tbody td:nth-child(2)")]
      .map((cell) => parseFloat(cell.textContent!.replace(",", ".")))
      .join() === "95,42.5,39",
    "Active cooling table contains interpolated or missing values",
  );
  coolingApp.unmount();

  card.style.maxWidth = "none";
  card.style.width = "640px";
  state = baseState;
  const freshRead = reports.length;
  navigation.push({ name: "report", batchId: batchA });
  const boilApp = createApp(() => h(Card, { hass: hass.value, navigation, back: navigation.back }));
  boilApp.mount(root.appendChild(document.createElement("div")));
  await reportRequests(freshRead + 1);
  recipes.at(-1)!.resolve(pinned(batchA, "Pinned A"));
  reports[freshRead]!.resolve(baseReport);
  const band = () => get(".plot-footer");
  const boilFigure = () => band()?.parentElement;
  const aligned = () => {
    const grid = [...(boilFigure()?.querySelectorAll(".apexcharts-gridline") ?? [])]
      .map((line) => line.getBoundingClientRect())
      .find(({ width }) => width > 0);
    const box = band()?.getBoundingClientRect();
    return (
      grid && box && Math.abs(box.left - grid.left) < 1 && Math.abs(box.width - grid.width) < 1
    );
  };
  await until(aligned, "Wide lid band did not align");
  const boilSection = band().closest("section")!;
  const boilDetails = boilSection.querySelector("details")!;
  boilDetails.open = true;
  const tableRegion = boilDetails.querySelector<HTMLElement>(".table-region")!;
  const table = boilDetails.querySelector("table")!;
  const fits = (element: Element) => {
    const box = element.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    return box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
  };
  const tableFits = () =>
    fits(tableRegion) && (fits(table) || getComputedStyle(tableRegion).overflowX === "auto");
  const figure = boilFigure()!;
  const wide = band().getBoundingClientRect();
  check(wide.width > 320, "The original lid band must exceed the narrow card width");
  rejectUpdate = figure;
  publish(2);
  await reportRequests(freshRead + 2);
  reports[freshRead + 1]!.resolve(newer);
  await until(
    () =>
      figure.querySelector(".chart-error")?.checkVisibility() &&
      !figure.querySelector(".apexcharts-gridline"),
    "Expected the failed chart to lose its grid",
  );
  check(
    band().getBoundingClientRect().width === wide.width &&
      band().getBoundingClientRect().left === wide.left,
    "The lid band moved on failure at the same width",
  );
  const failedChart = rendered.get(figure)!.chart;
  card.style.width = "320px";
  await until(
    () => fits(band()) && tableFits(),
    "The lid band or table overflowed after narrowing without a grid",
  );
  check(
    !figure.querySelector(".apexcharts-gridline") && rendered.get(figure)!.chart === failedChart,
    "Resize retried a failed chart with unchanged data",
  );
  const recovered = boilRevision(3, 1600);
  publish(3, recovered.state);
  await reportRequests(freshRead + 3);
  reports[freshRead + 2]!.resolve(recovered.report);
  await until(
    () =>
      rendered.get(figure)!.chart !== failedChart &&
      !figure.querySelector(".chart-error") &&
      aligned(),
    "Recovery did not realign the narrow lid band",
  );
  check(fits(band()) && tableFits() && boilDetails.open, "Recovered lid band or table overflows");
  boilApp.unmount();
  metrics.push({
    changedSeries: 5,
    delayedRevision: "pass",
    reconnect: "pass",
    retry: "pass",
    switchBatch: "pass",
    cooling: "pass",
    resize: "pass",
    failedFooterResize: "pass",
  });
}

void run().then(
  () => {
    result.dataset.status = "pass";
    result.textContent = JSON.stringify(metrics);
  },
  (error: unknown) => {
    result.dataset.status = "fail";
    result.textContent =
      JSON.stringify(metrics) + "\n" + String(error instanceof Error ? error.stack : error);
  },
);
