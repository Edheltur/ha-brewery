import type { HTMLAttributes } from "svelte/elements";

export interface SelectOption {
  value: string;
  label: string;
}

export type SelectedEvent = CustomEvent<{ value: string | number | undefined }>;

declare global {
  interface HTMLElementEventMap {
    selected: SelectedEvent;
  }
}

declare module "svelte/elements" {
  export interface SvelteHTMLElements {
    "ha-select": HTMLAttributes<HTMLElement> & {
      label?: string;
      options: SelectOption[];
      value: string;
      onselected?: (event: SelectedEvent) => void;
    };
    "brewery-poc-profile-fixture": HTMLAttributes<HTMLElement>;
  }
}
