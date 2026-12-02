import { mount, unmount } from "svelte";
import { writable } from "svelte/store";
import Card from "./Card.svelte";
import { profiles } from "./profiles";

interface CardConfig {
  type: string;
  profile_id?: string;
  fixture?: boolean;
}

interface Hass {
  readonly states: Readonly<Record<string, unknown>>;
}

class BrewerySveltePoc extends HTMLElement {
  #root = this.attachShadow({ mode: "open" });
  #selection = writable(profiles[0].id);
  #fixture = writable(false);
  #app: ReturnType<typeof mount> | undefined;
  #hass: Hass | undefined;

  set hass(value: Hass) {
    this.#hass = value;
  }

  get hass(): Hass | undefined {
    return this.#hass;
  }

  setConfig(config: CardConfig): void {
    this.selectedProfileId = config.profile_id ?? profiles[0].id;
    this.#fixture.set(config.fixture === true);
  }

  set selectedProfileId(id: string) {
    if (!profiles.some((profile) => profile.id === id)) {
      throw new Error(`Неизвестный профиль воды: ${id}`);
    }

    this.#selection.set(id);
  }

  getCardSize(): number {
    return 2;
  }

  connectedCallback(): void {
    this.#app = mount(Card, {
      target: this.#root,
      props: {
        selectedId: this.#selection,
        fixture: this.#fixture,
        select: (id: string) => { this.selectedProfileId = id; },
      },
    });
  }

  disconnectedCallback(): void {
    if (this.#app) {
      void unmount(this.#app);
      this.#app = undefined;
    }
  }
}

customElements.define("brewery-svelte-poc", BrewerySveltePoc);
