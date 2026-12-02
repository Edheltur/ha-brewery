import type {} from "../src/elements";
import { html, render } from "lit";
import { profiles, type WaterProfile } from "../src/profiles";

class ProfileOption extends HTMLElement {
  declare profiles: WaterProfile[];
  declare profile: WaterProfile;

  connectedCallback(): void {
    this.textContent = this.profile.matchesStyle
      ? `${this.profile.name} ✓`
      : this.profile.name;
  }
}

export function checkLateRegistration(container: HTMLElement): void {
  const profile = profiles[0];
  render(html`
    <brewery-poc-profile-option .profiles=${profiles} .profile=${profile}>
    </brewery-poc-profile-option>
  `, container);

  const option = container.querySelector("brewery-poc-profile-option");
  if (!option || customElements.get(option.localName)) {
    throw new Error("The fixture must render before registration");
  }

  customElements.define(option.localName, ProfileOption);
  if (!(option instanceof ProfileOption) || option.profiles !== profiles ||
      option.profile !== profile || option.textContent !== "Пльзень ✓") {
    throw new Error("Late registration lost object bindings or the selected profile");
  }
}
