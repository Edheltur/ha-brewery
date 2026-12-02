import type {} from "./elements";
import { css, html, LitElement } from "lit";
import { property } from "lit/decorators.js";
import { profiles } from "./profiles";

interface CardConfig {
  type: string;
  selected_id?: string;
}

const options = profiles.map(({ id, name, matchesStyle }) => ({
  value: id,
  label: matchesStyle ? `${name} ✓` : name,
}));

export class BreweryLitPoc extends LitElement {
  hass?: { states: Readonly<Record<string, unknown>> };

  @property({ attribute: false }) selectedId = profiles[0].id;

  static styles = css`
    section {
      padding: 16px;
      color: var(--primary-text-color, inherit);
    }
  `;

  setConfig(config: CardConfig): void {
    const id = config.selected_id ?? profiles[0].id;
    if (!profiles.some((profile) => profile.id === id)) {
      throw new Error(`Неизвестный профиль воды: ${id}`);
    }
    this.selectedId = id;
  }

  private selectProfile(event: HTMLElementEventMap["selected"]): void {
    const { value } = event.detail;
    if (typeof value === "string" && profiles.some(({ id }) => id === value)) {
      this.selectedId = value;
    }
  }

  render() {
    const selected = profiles.find(({ id }) => id === this.selectedId);
    return html`
      <ha-card>
        <section>
          <ha-select
            .label=${"Профиль воды"}
            .options=${options}
            .value=${this.selectedId}
            @selected=${this.selectProfile}
          ></ha-select>
          <p>Выбранный профиль: ${selected?.name}</p>
        </section>
      </ha-card>
    `;
  }
}

customElements.define("brewery-lit-poc", BreweryLitPoc);
