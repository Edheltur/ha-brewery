import { createRoot, type Root } from "react-dom/client";
import css from "./card.css?inline";
import { profiles, profileLabel } from "./profiles";
import { ProfileView } from "./view";

export { defineLateProfile } from "./late-profile";

interface CardConfig {
  selected_profile_id?: string;
  late_fixture?: boolean;
}

const tag = "brewery-react-poc";
const options = profiles.map((profile) => ({
  value: profile.id,
  label: profileLabel(profile),
}));

class BreweryReactCard extends HTMLElement {
  #mount = document.createElement("div");
  #root?: Root;
  #selectedId = profiles[0].id;
  #lateFixture = false;

  // This scenario reads no hass data, so HA state updates need no React render.
  hass?: object;

  constructor() {
    super();
    const style = document.createElement("style");
    style.textContent = css;
    this.attachShadow({ mode: "open" }).append(style, this.#mount);
  }

  connectedCallback(): void {
    void customElements.whenDefined("ha-select").then(() => this.#render());
  }

  disconnectedCallback(): void {
    this.#root?.unmount();
    this.#root = undefined;
  }

  setConfig(config: CardConfig): void {
    const id = config.selected_profile_id ?? profiles[0].id;
    if (!profiles.some((profile) => profile.id === id)) {
      throw new Error(`Неизвестный профиль воды: ${id}`);
    }
    this.#selectedId = id;
    this.#lateFixture = config.late_fixture ?? false;
    this.#render();
  }

  getCardSize(): number {
    return 2;
  }

  #select = (id: string): void => {
    if (id !== this.#selectedId && profiles.some((profile) => profile.id === id)) {
      this.#selectedId = id;
      this.#render();
    }
  };

  #render(): void {
    if (!this.isConnected || !customElements.get("ha-select")) return;
    const selected = profiles.find((profile) => profile.id === this.#selectedId)!;
    this.#root ??= createRoot(this.#mount);
    this.#root.render(
      <ProfileView
        profiles={profiles}
        options={options}
        selected={selected}
        onSelect={this.#select}
        lateFixture={this.#lateFixture}
      />,
    );
  }
}

if (!customElements.get(tag)) {
  customElements.define(tag, BreweryReactCard);
}
