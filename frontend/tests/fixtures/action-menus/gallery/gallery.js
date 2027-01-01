import { findScene, groups, profile, scenes } from "./scenes.js";

const get = (id) => document.getElementById(id);
const form = get("profile");
const search = get("search");
const preview = get("preview");
const feedback = get("feedback");
const error = get("error");
const direct = get("direct");
const panels = ["catalog", "settings", "info", "notice"];
let current;
let panel;
let sidebar;
let inline;
let measuredWidth;
let build;
let copyRevision = 0;

function syncPanels() {
  for (const id of panels) {
    get(id).hidden = id !== panel && !(id === "catalog" && sidebar);
    get(`${id}-toggle`)?.setAttribute("aria-expanded", String(id === panel));
  }
}

function showPanel(next, restore = true) {
  copyRevision++;
  const previous = panel;
  panel = next;
  syncPanels();
  if (next) {
    get(`${next}-close`).focus({ preventScroll: true });
    if (next === "catalog" && !search.value.trim()) {
      get("scenes").querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    }
  } else if (previous && restore) {
    (get(`${previous}-toggle`) ?? get("copy")).focus({ preventScroll: true });
  }
}

function layout() {
  const width = document.documentElement.clientWidth;
  const preset = Number(current.settings.width) || 0;
  const nextSidebar = width >= Math.max(900, preset + 248);
  const nextInline = width >= 1100;
  if (sidebar === nextSidebar && inline === nextInline) return;
  copyRevision++;
  const active = document.activeElement;
  const catalogFocused = get("catalog").contains(active);
  const settingsFocused =
    get("settings").contains(active) || form.contains(active) || get("actions").contains(active);
  sidebar = nextSidebar;
  inline = nextInline;
  document.body.classList.toggle("sidebar", sidebar);
  document.body.classList.toggle("inline", inline);
  get("catalog-toggle").hidden = sidebar;
  get("story-heading").hidden = !sidebar;
  get("settings-toggle").hidden = inline;
  if (inline) {
    get("inline").append(form);
    get("inline-actions").append(get("actions"));
  } else {
    get("settings-body").append(form, get("actions"));
  }
  if ((sidebar && panel === "catalog") || (inline && panel === "settings")) panel = undefined;
  syncPanels();
  if (
    (catalogFocused || active === get("catalog-toggle")) &&
    active.getClientRects().length === 0
  ) {
    (sidebar ? search : get("catalog-toggle")).focus();
  }
  if (settingsFocused || active === get("settings-toggle")) {
    (active.isConnected && active.getClientRects().length
      ? active
      : inline
        ? form.elements.lang
        : get("settings-toggle")
    ).focus();
  }
}

function positionPanels() {
  const viewport = window.visualViewport;
  const style = document.documentElement.style;
  style.setProperty("--visible-top", `${viewport.offsetTop}px`);
  style.setProperty("--visible-height", `${viewport.height}px`);
  style.setProperty(
    "--visible-bottom",
    `${Math.max(0, innerHeight - viewport.height - viewport.offsetTop)}px`,
  );
}

function renderSummary() {
  const { settings } = current;
  const ru = settings.lang === "ru";
  const dark = settings.theme === "dark";
  const normal = settings.size === "normal";
  const free = settings.width === "free";
  const text = normal ? (ru ? "Обыч." : "Default") : "28 px";
  const shortText = normal ? (ru ? "Обыч." : "Std.") : "28";
  const width = free
    ? [ru ? "Своб." : "Free", measuredWidth && `${measuredWidth} px`].filter(Boolean).join(" ")
    : `${settings.width} px`;
  get("summary").textContent =
    `${settings.lang.toUpperCase()} · ${dark ? "☾" : "☀︎"} · ${shortText}`;
  get("summary-width").textContent = width;
  get("viewport").textContent = measuredWidth ? `${measuredWidth} CSS px` : "";
  get("settings-toggle").setAttribute(
    "aria-label",
    [
      ru ? "Настройки превью" : "Preview settings",
      settings.lang.toUpperCase(),
      dark ? (ru ? "Тёмная" : "Dark") : ru ? "Светлая" : "Light",
      text,
      width,
    ].join(", "),
  );
}

function renderBuild() {
  const ru = current.settings.lang === "ru";
  get("build").textContent = build?.sha
    ? `${build.sha}${build.dirty ? (ru ? " (рабочее дерево)" : " (working tree)") : ""} · ${build.ha}`
    : build
      ? ru
        ? "Сведения о сборке недоступны"
        : "Build information unavailable"
      : ru
        ? "Загрузка…"
        : "Loading…";
}

function urlFor(id, settings, bare = false) {
  const url = new URL(bare ? "../" : "./", location.href);
  url.search = new URLSearchParams({ scene: id, ...settings });
  return url;
}

function renderList() {
  const nav = get("scenes");
  const { id, settings } = current;
  const term = search.value.trim().toLowerCase();
  const locale = settings.lang === "ru" ? 1 : 0;
  const position = nav.scrollTop;
  nav.replaceChildren();
  for (const { title, scenes } of groups) {
    const matches = scenes.filter((scene) =>
      [scene.id, ...scene.title].some((value) => value.toLowerCase().includes(term)),
    );
    if (!matches.length) continue;
    const heading = document.createElement("h2");
    heading.textContent = title[locale];
    const list = document.createElement("ul");
    for (const scene of matches) {
      const row = document.createElement("li");
      const link = document.createElement("a");
      link.href = urlFor(scene.id, settings);
      link.textContent = scene.title[locale];
      if (scene.id === id) link.setAttribute("aria-current", "page");
      link.addEventListener("click", (event) => {
        if (event.button || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey)
          return;
        event.preventDefault();
        if (panel === "catalog") showPanel();
        open(scene.id, settings);
        if (sidebar) nav.querySelector('[aria-current="page"]')?.focus();
      });
      row.append(link);
      list.append(row);
    }
    nav.append(heading, list);
  }
  nav.scrollTop = position;
  get("no-results").hidden = nav.hasChildNodes();
  get("clear").disabled = !search.value;
}

function render() {
  copyRevision++;
  const { id, settings } = current;
  const ru = settings.lang === "ru";
  document.documentElement.lang = settings.lang;
  layout();
  for (const [name, value] of Object.entries(settings)) form.elements[name].value = value;
  const labels = {
    "search-label": ru ? "Поиск сценария" : "Find a scenario",
    "language-label": ru ? "Язык" : "Language",
    "theme-label": ru ? "Тема" : "Theme",
    "width-label": ru ? "Ширина viewport" : "Viewport",
    "size-label": ru ? "Текст" : "Text",
    reset: ru ? "Сбросить story" : "Reset story",
    "catalog-title": ru ? "Каталог сценариев" : "Scenarios",
    "settings-title": ru ? "Настройки превью" : "Preview settings",
    "info-title": ru ? "Сведения о сборке" : "Build information",
    "no-results": ru ? "Сценарии не найдены" : "No matching scenarios",
    direct: ru ? "Только превью" : "Preview only",
  };
  for (const [key, label] of Object.entries(labels)) get(key).textContent = label;
  search.placeholder = labels["search-label"];
  const names = {
    copy: ru ? "Копировать ссылку" : "Copy link",
    clear: ru ? "Очистить поиск" : "Clear search",
    previous: ru ? "Предыдущий сценарий" : "Previous scenario",
    next: ru ? "Следующий сценарий" : "Next scenario",
    "info-toggle": labels["info-title"],
    "copy-url": ru ? "Ссылка на сценарий" : "Scenario link",
  };
  for (const id of panels) names[`${id}-close`] = ru ? "Закрыть" : "Close";
  for (const [key, label] of Object.entries(names)) get(key).setAttribute("aria-label", label);
  renderBuild();
  form.elements.theme.options[0].text = ru ? "Светлая" : "Light";
  form.elements.theme.options[1].text = ru ? "Тёмная" : "Dark";
  form.elements.width.options[0].text = ru ? "Свободная" : "Free";
  form.elements.size.options[0].text = ru ? "Обычный" : "Default";
  renderList();
  stopResize?.();
  preview.replaceChildren();
  const scene = findScene(id);
  if (panel === "notice") showPanel(undefined, false);
  const title = scene?.title[ru ? 1 : 0] ?? id;
  for (const key of ["story-heading", "story-name"]) get(key).textContent = title;
  get("catalog-toggle").title = title;
  get("story-heading").title = title;
  const index = scenes.indexOf(scene);
  get("previous").disabled = index <= 0;
  get("next").disabled = index < 0 || index === scenes.length - 1;
  error.hidden = Boolean(scene);
  error.textContent = ru ? `Неизвестный сценарий: ${id}` : `Unknown scenario: ${id}`;
  get("copy").disabled = get("reset").disabled = !scene;
  direct.hidden = !scene;
  measuredWidth = 0;
  renderSummary();
  if (!scene) return;
  const iframe = document.createElement("iframe");
  iframe.title = scene.title[ru ? 1 : 0];
  iframe.style.width = settings.width === "free" ? "100%" : `${settings.width}px`;
  direct.href = iframe.src = urlFor(id, settings, true);
  const resize = new ResizeObserver(() => {
    measuredWidth = iframe.clientWidth;
    renderSummary();
  });
  stopResize = () => resize.disconnect();
  resize.observe(iframe);
  preview.append(iframe);
}

let stopResize;
function open(id, settings) {
  if (
    id === current.id &&
    Object.keys(settings).every((key) => settings[key] === current.settings[key])
  )
    return;
  const url = urlFor(id, settings);
  if (url.href !== location.href) history.pushState(null, "", url);
  current = { id, settings };
  render();
}

function readUrl() {
  const query = new URLSearchParams(location.search);
  current = { id: query.get("scene") ?? "catalog", settings: profile(query) };
  render();
}

search.addEventListener("input", () => {
  get("scenes").scrollTop = 0;
  renderList();
});
get("clear").addEventListener("click", () => {
  search.value = "";
  renderList();
  search.focus();
});
for (const id of panels) {
  get(`${id}-toggle`)?.addEventListener("click", () => showPanel(panel === id ? undefined : id));
  get(`${id}-close`).addEventListener("click", () => showPanel());
}
for (const [id, delta] of [
  ["previous", -1],
  ["next", 1],
]) {
  get(id).addEventListener("click", () => {
    const neighbor = scenes[scenes.indexOf(findScene(current.id)) + delta];
    if (panel) showPanel(undefined, false);
    open(neighbor.id, current.settings);
    if (get(id).disabled)
      (sidebar
        ? get("scenes").querySelector('[aria-current="page"]')
        : get("catalog-toggle")
      )?.focus();
  });
}
document.addEventListener("keydown", (event) => {
  if (!panel) return;
  if (event.key === "Escape" && !event.defaultPrevented) {
    event.preventDefault();
    showPanel();
  }
});
addEventListener("resize", layout);
visualViewport.addEventListener("resize", positionPanels);
visualViewport.addEventListener("scroll", positionPanels);
positionPanels();
form.addEventListener("submit", (event) => event.preventDefault());
form.addEventListener("change", () =>
  open(current.id, profile(new URLSearchParams(new FormData(form)))),
);
get("reset").addEventListener("click", render);
get("copy").addEventListener("click", async () => {
  const revision = ++copyRevision;
  const focused = document.activeElement;
  const url = urlFor(current.id, current.settings).href;
  const ru = current.settings.lang === "ru";
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch {
    // The URL field is the fallback when the clipboard is unavailable.
  }
  if (revision !== copyRevision || focused !== document.activeElement) return;
  const field = get("copy-url");
  field.hidden = copied;
  if (copied) {
    feedback.textContent = ru ? "Ссылка скопирована" : "Link copied";
  } else {
    feedback.textContent = ru ? "Выделите и скопируйте ссылку" : "Select and copy the link";
    field.value = url;
  }
  showPanel("notice");
  if (!field.hidden) {
    field.focus();
    field.select();
  }
});
addEventListener("popstate", readUrl);
readUrl();

try {
  const response = await fetch("./build.json");
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  build = await response.json();
} catch {
  build = {};
}
renderBuild();
