import { ProfileFixture } from "./profile-fixture.js";
import "../dist/brewery-svelte-poc.js";

const BrewerySveltePoc = customElements.get("brewery-svelte-poc");

class SelectFixture extends HTMLElement {
  #options = [];
  #input = document.createElement("select");
  writes = 0;

  constructor() {
    super();
    this.attachShadow({ mode: "open" }).append(this.#input);
    this.#input.addEventListener("change", () => {
      this.dispatchEvent(new CustomEvent("selected", {
        detail: { value: this.#input.value },
      }));
    });
  }

  set options(options) {
    this.writes++;
    this.#options = options;
    this.#input.replaceChildren(...options.map(({ value, label }) => new Option(label, value)));
  }

  get options() {
    return this.#options;
  }

  set value(value) {
    this.writes++;
    this.#input.value = value;
  }

  get value() {
    return this.#input.value;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const result = document.querySelector("#result");

try {
  const card = new BrewerySveltePoc();
  card.setConfig({ type: "custom:brewery-svelte-poc", fixture: true });
  card.hass = { states: { "sensor.unrelated": { state: "1" } } };
  document.body.append(card);
  await tick();

  const root = card.shadowRoot;
  const fixture = root.querySelector("brewery-poc-profile-fixture");
  assert(fixture && !Object.hasOwn(fixture, "selected"), "Pre-upgrade fixture");
  customElements.define("brewery-poc-profile-fixture", ProfileFixture);
  customElements.define("ha-select", SelectFixture);
  await tick();

  const select = root.querySelector("ha-select");
  const input = select.shadowRoot.querySelector("select");
  const profiles = fixture.profiles;
  assert(profiles.length === 2 && fixture.selected === profiles[0], "Object identity after upgrade");
  assert(fixture.textContent === profiles[0].title, "Selection visible after upgrade");
  assert(select.options.length === 2 && select.options[1].label.includes("подходит стилю"), "Option labels");
  assert(input.value === profiles[0].id, "Initial select");

  const section = root.querySelector("section");
  const caption = root.querySelector("[aria-live]");
  assert(getComputedStyle(section).color === "rgb(26, 64, 87)", "Theme token and selector isolation");
  assert(getComputedStyle(document.querySelector("#outside")).color === "rgb(255, 0, 0)", "Styles outside card");

  input.focus();
  let mutationCount = 0;
  const mutations = new MutationObserver((records) => { mutationCount += records.length; });
  mutations.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  const writes = select.writes;
  card.hass = { states: { "sensor.unrelated": { state: "2" } } };
  assert(mutations.takeRecords().length === 0, "Synchronous DOM mutation on hass update");
  await tick();
  assert(mutationCount + mutations.takeRecords().length === 0, "Deferred DOM mutation on hass update");
  mutations.disconnect();
  assert(select.writes === writes && select.shadowRoot.activeElement === input, "No select writes or focus loss");

  card.selectedProfileId = profiles[1].id;
  await tick();
  assert(input.value === profiles[1].id && caption.textContent.includes(profiles[1].title), "External selection");
  assert(fixture.profiles === profiles && fixture.selected === profiles[1], "Object identity after update");

  let selections = 0;
  Object.defineProperty(card, "selectedProfileId", {
    set(id) {
      selections++;
      Reflect.set(BrewerySveltePoc.prototype, "selectedProfileId", id, this);
    },
  });
  card.remove();
  document.body.append(card);
  await tick();
  const newSelect = root.querySelector("ha-select");
  const newInput = newSelect.shadowRoot.querySelector("select");
  assert(newSelect !== select && newInput.value === profiles[1].id, "Reconnection preserves selection");
  select.dispatchEvent(new CustomEvent("selected", { detail: { value: profiles[0].id } }));
  assert(selections === 0, "Detached select handler cleanup");
  newSelect.dispatchEvent(new CustomEvent("selected", { detail: { value: "invalid" } }));
  assert(selections === 0, "Invalid selected event");
  newInput.value = profiles[0].id;
  newInput.dispatchEvent(new Event("change"));
  await tick();
  assert(selections === 1 && root.querySelector("[aria-live]").textContent.includes(profiles[0].title), "One active handler");
  result.textContent = "PASS";
} catch (error) {
  result.textContent = `FAIL: ${error.stack}`;
}
