import type { WaterProfile } from "./profiles";

interface HaSelectOption {
  value: string;
  label: string;
}

interface HaSelect extends HTMLElement {
  label?: string;
  options?: HaSelectOption[];
  value?: string | number;
}

interface ProfileOption extends HTMLElement {
  profiles: WaterProfile[];
  profile: WaterProfile;
}

declare global {
  interface HTMLElementTagNameMap {
    "ha-card": HTMLElement;
    "ha-select": HaSelect;
    "brewery-poc-profile-option": ProfileOption;
  }

  interface HTMLElementEventMap {
    selected: CustomEvent<{ value: string | number | undefined }>;
  }
}
