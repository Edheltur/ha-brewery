import { createApp, h, shallowRef } from "vue";
import Apex from "../charts/apex";
import Card from "../brewery-card.vue";
import BrewCooling from "../screens/brew-cooling.vue";
import { provideRecipeScreenUi } from "../screens/recipe-screen-ui";
import { createCardNavigation } from "../card-navigation";
import type { BrewReport } from "../screens/use-brew-report";
import type { HomeAssistant } from "../websocket/home-assistant";
import type { BrewState } from "../websocket/models.jsonschema";
import { fullReport, fullReportState } from "./brew-report";

const result = document.querySelector<HTMLElement>("#result")!;
const settings = new URLSearchParams(location.search);
const language = settings.get("lang") ?? "en";
const width = Number(settings.get("width") ?? 360);
document.documentElement.lang = language;
document.documentElement.style.fontSize = settings.has("large") ? "200%" : "";
const card = document.querySelector<HTMLElement>("#card")!;
card.style.width = width + "px";
card.style.maxWidth = "100%";
const root = card.attachShadow({ mode: "open" });
const metrics: unknown[] = [];
const operations = { render: 0, updateOptions: 0, destroy: 0 };
for (const name of ["render", "updateOptions", "destroy"] as const) {
  const original = Apex.prototype[name];
  Apex.prototype[name] = function (this: Apex, ...args: unknown[]) {
    operations[name]++;
    return Reflect.apply(original, this, args);
  };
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

async function run() {
  const haModule = settings.get("ha");
  const tags = ["ha-expansion-panel", "ha-button", "ha-alert", "ha-spinner"];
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

  const batchA = "batch-1";
  const batchB = "batch-2";
  const baseState = fullReportState();
  const baseReport = fullReport();
  // Three density observations exercise both PCHIP interpolation and actual markers.
  baseReport.density.unshift(
    {
      stage: "mashing",
      occurred_at: baseReport.ph[0]!.occurred_at,
      density: { plato: 10, sg: 1.04 },
    },
    {
      stage: "boil",
      occurred_at: baseReport.boil_conditions[1]!.occurred_at,
      density: { plato: 11, sg: 1.044 },
    },
  );
  baseState.mash_ph_target = { lower: 5.2, upper: 5.6 };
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
              ...state,
              batch_id: request.batch_id,
              stage: "completed",
              journal: [],
              cooling: [],
              mash_ph_target: undefined,
            },
      );
      return async () => {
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
    connection: connection as unknown as HomeAssistant["connection"],
    callWS: callWS as HomeAssistant["callWS"],
  };
  const hass = shallowRef<HomeAssistant>(client);
  const navigation = createCardNavigation();
  navigation.push({ name: "report", batchId: batchA });
  const app = createApp(() => h(Card, { hass: hass.value, navigation, back: navigation.back }));
  app.mount(root.appendChild(document.createElement("div")));

  function publish(revision: number, patch: Partial<BrewState> = {}) {
    state = { ...baseState, revision, ...patch };
    for (const receive of subscribers) receive(state);
  }
  function pinned(id: string, name: string) {
    return { batch: { id, brew: { recipe: { beerjson: { name } } } } };
  }
  const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
    root.querySelector<T>(selector)!;
  const chartCount = () => root.querySelectorAll(".plot .apexcharts-svg").length;
  const heading = () => get(".report header h3")?.textContent;
  const status = () => get(".report-status > span:not([aria-hidden])")?.textContent;
  const reportRequests = (count: number) =>
    until(() => reports.length === count, "Expected " + count + " report requests");

  await reportRequests(1);
  recipes[0]!.resolve(pinned(batchA, "Pinned A"));
  reports[0]!.resolve(baseReport);
  await until(
    () => chartCount() === 5 && heading() === "Pinned A",
    "Expected all five real charts",
  );
  await until(() => get(".plot-footer").style.width, "Lid footer did not align");
  const report = get(".report");
  const sg = get<HTMLButtonElement>(".report .scale ha-button:nth-of-type(2)");
  sg.click();
  const details = get<HTMLDetailsElement>(".report details");
  details.querySelector("summary")!.click();
  check(details.open, "Observation table did not open");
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
    details.open &&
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
    ...delta,
  });
  check(
    Object.values(delta).every((count) => count === 0) && context(),
    "Background hass changed report",
  );

  // A new revision may change every analytical series. State must not get ahead of its report.
  const newer = structuredClone(baseReport);
  newer.revision = 2;
  newer.stage = "completed";
  newer.ph[0]!.ph = 5.4;
  newer.density[0]!.density = { plato: 10.1, sg: 1.041 };
  newer.boil_conditions[1]!.power_w = 1700;
  newer.cooling[1]!.temperature_c = 41.5;
  newer.wcf[0]!.samples[0]!.sg_difference = 0.0007;
  publish(2, { stage: "completed", time_zone: "Asia/Yekaterinburg" });
  await reportRequests(2);
  await frame();
  check(status() && context() && maxShift() === 0, "Deferred revision lost report context");
  check(time() === originalTime, "Deferred revision mixed new state with an old report");
  const beforeRevision = { ...operations };
  reports[1]!.resolve(newer);
  await until(
    () => operations.updateOptions >= beforeRevision.updateOptions + 5,
    "Revision did not update all five plots",
  );
  check(
    operations.render === beforeRevision.render && operations.destroy === beforeRevision.destroy,
    "Revision recreated charts",
  );
  check(
    root.activeElement === sg && details.open && get(".report") === report,
    "Revision lost report DOM",
  );
  check(sg.getAttribute("aria-pressed") === "true" && !status(), "Revision did not retain SG");
  check(time() !== originalTime, "Associated state was not installed with the new report");
  const settledScroll = scrollY;
  await frame();
  const settledGeometry = geometry();

  // An old request cannot win after disconnect, reconnect, failure and a direct retry.
  publish(3);
  await reportRequests(3);
  connection.connected = false;
  connection.dispatchEvent(new Event("disconnected"));
  await frame();
  check(
    status() && heading() === "Pinned A" && get(".report") === report,
    "Disconnect hid the agreed snapshot",
  );
  connection.connected = true;
  connection.dispatchEvent(new Event("ready"));
  await reportRequests(4);
  reports[2]!.resolve({ ...newer, revision: 3, stage: "cancelled" });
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
  check(heading() === "Pinned A" && get(".report") === report, "Failed refresh mixed snapshots");
  const retry = get("ha-alert[role=alert] + ha-button");
  retry.click();
  await reportRequests(5);
  reports[4]!.resolve({ ...newer, revision: 3 });
  recipes[1]!.resolve(pinned(batchA, "Pinned A"));
  await until(() => !status(), "Retry failed");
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
  publish(4);
  await reportRequests(6);
  reports[5]!.resolve({ ...newer, revision: 5 });
  await until(() => get('ha-alert[role="alert"]'), "Expected visible revision mismatch");
  check(get(".report") === report && details.open, "Mismatched revision replaced the snapshot");
  state = { ...state, revision: 5 };
  get("ha-alert[role=alert] + ha-button").click();
  await reportRequests(7);
  reports[6]!.resolve({ ...newer, revision: 5 });
  await until(() => !status(), "Mismatch retry did not read fresh state");

  publish(6);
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
    ...fullReport(),
    stage: "completed",
    batch_id: batchB,
    revision: 6,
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
  reports[7]!.resolve({ ...newer, revision: 6 });
  reports[8]!.resolve({ ...newer, revision: 6 });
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
  active.value = {
    ...baseState,
    revision: 5,
    cooling: [...baseState.cooling!, { occurred_at: baseState.observed_at, temperature_c: 39 }],
  };
  await until(
    () => operations.updateOptions > beforeCooling.updateOptions,
    "Active cooling did not update",
  );
  check(
    operations.render === beforeCooling.render && operations.destroy === beforeCooling.destroy,
    "Active cooling recreated its plot",
  );
  metrics.push({
    changedSeries: 5,
    delayedRevision: "pass",
    reconnect: "pass",
    retry: "pass",
    switchBatch: "pass",
    cooling: "pass",
    resize: "pass",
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
