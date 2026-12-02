import { profileLabel, type WaterProfile } from "./profiles";

const tag = "brewery-poc-late-profile";

export class LateProfileElement extends HTMLElement {
  profiles: readonly WaterProfile[] = [];
  #selected?: WaterProfile;

  get selected(): WaterProfile | undefined {
    return this.#selected;
  }

  set selected(profile: WaterProfile) {
    this.#selected = profile;
    this.textContent = profileLabel(profile);
  }
}

export function defineLateProfile(): void {
  if (!customElements.get(tag)) {
    customElements.define(tag, LateProfileElement);
  }
}

export function LateProfile({
  profiles,
  selected,
}: {
  profiles: readonly WaterProfile[];
  selected: WaterProfile;
}) {
  return (
    <brewery-poc-late-profile
      ref={(element) => {
        if (!element) return;
        const assign = () => {
          element.profiles = profiles;
          element.selected = selected;
        };
        if (customElements.get(tag)) {
          assign();
          return;
        }
        // React checks for DOM properties at commit time, before the element upgrades.
        let active = true;
        void customElements.whenDefined(tag).then(() => {
          if (active) assign();
        });
        return () => { active = false; };
      }}
    />
  );
}
