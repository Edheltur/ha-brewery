import { findScene, groups, profile } from "./scenes.js";

const get = (id) => document.getElementById(id);
const form = get("profile");
const search = get("search");
const preview = get("preview");
const feedback = get("feedback");
const error = get("error");
const direct = get("direct");
let current;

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
        open(scene.id, settings);
      });
      row.append(link);
      list.append(row);
    }
    nav.append(heading, list);
  }
}

function render() {
  const { id, settings } = current;
  const ru = settings.lang === "ru";
  document.documentElement.lang = settings.lang;
  document.documentElement.dataset.theme = settings.theme;
  for (const [name, value] of Object.entries(settings)) form.elements[name].value = value;
  const labels = {
    "search-label": ru ? "Поиск сценария" : "Find a scenario",
    "language-label": ru ? "Язык" : "Language",
    "theme-label": ru ? "Тема" : "Theme",
    "width-label": ru ? "Ширина viewport" : "Viewport",
    "size-label": ru ? "Текст" : "Text",
    reset: ru ? "Сбросить" : "Reset",
    copy: ru ? "Копировать ссылку" : "Copy link",
    direct: ru ? "Только превью" : "Preview only",
  };
  for (const [key, label] of Object.entries(labels)) get(key).textContent = label;
  form.elements.theme.options[0].text = ru ? "Светлая" : "Light";
  form.elements.theme.options[1].text = ru ? "Тёмная" : "Dark";
  form.elements.width.options[0].text = ru ? "Свободная" : "Free";
  form.elements.size.options[0].text = ru ? "Обычный" : "Default";
  renderList();
  stopResize?.();
  preview.replaceChildren();
  const scene = findScene(id);
  feedback.hidden = true;
  error.hidden = Boolean(scene);
  error.textContent = ru ? `Неизвестный сценарий: ${id}` : `Unknown scenario: ${id}`;
  get("copy").disabled = get("reset").disabled = !scene;
  direct.hidden = !scene;
  get("viewport").textContent = "";
  if (!scene) return;
  const iframe = document.createElement("iframe");
  iframe.title = scene.title[ru ? 1 : 0];
  iframe.style.width = settings.width === "free" ? "100%" : `${settings.width}px`;
  direct.href = iframe.src = urlFor(id, settings, true);
  const resize = new ResizeObserver(() => {
    get("viewport").textContent = `Viewport · ${iframe.clientWidth} CSS px`;
  });
  stopResize = () => resize.disconnect();
  resize.observe(iframe);
  preview.append(iframe);
}

let stopResize;
function open(id, settings) {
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

search.addEventListener("input", renderList);
form.addEventListener("submit", (event) => event.preventDefault());
form.addEventListener("change", () =>
  open(current.id, profile(new URLSearchParams(new FormData(form)))),
);
get("reset").addEventListener("click", render);
get("copy").addEventListener("click", async () => {
  const url = urlFor(current.id, current.settings).href;
  const ru = current.settings.lang === "ru";
  try {
    await navigator.clipboard.writeText(url);
    feedback.textContent = ru ? "Ссылка скопирована" : "Link copied";
  } catch {
    feedback.textContent = url;
  }
  feedback.hidden = false;
});
addEventListener("popstate", readUrl);
readUrl();

try {
  const response = await fetch("./build.json");
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const { sha, dirty, ha } = await response.json();
  get("build").textContent = `${sha}${dirty ? " (working tree)" : ""} · ${ha}`;
} catch (error) {
  get("build").textContent = error.message;
}
