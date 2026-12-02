import { checkLateRegistration } from "./fixture.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export async function checkCard(card) {
  const section = card.shadowRoot.querySelector("section");
  const select = section.querySelector("ha-select");
  const summary = section.querySelector("p");
  const type = "custom:brewery-lit-poc";
  const first = "pilsen";
  const second = "dublin";

  card.setConfig({ type, selected_id: first });
  await card.updateComplete;
  await select.updateComplete;
  assert(select.value === first && summary.textContent.includes("Пльзень"), "Initial choice");

  const root = card.shadowRoot;
  const records = [];
  const mutations = new MutationObserver((batch) => records.push(...batch));
  mutations.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  const focus = root.activeElement;
  assert(focus, "The open select should hold focus inside the card");
  const dropdown = select.shadowRoot.querySelector("ha-dropdown");
  const open = dropdown.open;
  assert(open, "Open the HA select before running the browser check");

  const themeColor = card.style.getPropertyValue("--primary-text-color");
  const themePriority = card.style.getPropertyPriority("--primary-text-color");
  const outsideStyles = document.createElement("style");
  outsideStyles.textContent = "section { padding: 1px !important; }";
  document.head.append(outsideStyles);
  card.style.setProperty("--primary-text-color", "rgb(11, 22, 33)");
  try {
    assert(getComputedStyle(section).color === "rgb(11, 22, 33)", "HA theme variable");
    assert(getComputedStyle(select).getPropertyValue("--primary-text-color").trim() === "rgb(11, 22, 33)", "Theme variable reached HA select");
    assert(getComputedStyle(section).padding === "16px", "Shadow DOM CSS isolation");
  } finally {
    outsideStyles.remove();
    card.style.setProperty("--primary-text-color", themeColor, themePriority);
  }
  const hass = card.hass;
  card.hass = { ...hass, states: { ...hass?.states, "sensor.poc_unrelated": { state: "2" } } };
  await card.updateComplete;
  try {
    assert(records.length + mutations.takeRecords().length === 0, "Unrelated hass update mutated the DOM");
    assert(root.activeElement === focus && dropdown.open === open, "Focus/open state changed");
  } finally {
    mutations.disconnect();
    card.hass = hass;
  }

  card.selectedId = second;
  await card.updateComplete;
  assert(select.value === second && summary.textContent.includes("Дублин"), "External choice");

  const parent = card.parentNode;
  const next = card.nextSibling;
  card.remove();
  parent.insertBefore(card, next);
  await card.updateComplete;
  assert(root.querySelector("ha-select") === select, "Reconnect replaced the select");

  select.dispatchEvent(new CustomEvent("selected", { detail: { value: "invalid" } }));
  assert(card.selectedId === second, "Unknown ID changed the choice");
  const selected = new CustomEvent("selected", { detail: { value: first } });
  let calls = 0;
  Object.defineProperty(selected, "detail", {
    get() {
      calls += 1;
      return { value: first };
    },
  });
  select.dispatchEvent(selected);
  assert(calls === 1, "Expected exactly one selection handler after reconnect");
  await card.updateComplete;
  assert(select.value === first && summary.textContent.includes("Пльзень"), "Choice after reconnect");

  const fixture = document.createElement("div");
  document.body.append(fixture);
  try {
    checkLateRegistration(fixture);
  } finally {
    fixture.remove();
  }
}
