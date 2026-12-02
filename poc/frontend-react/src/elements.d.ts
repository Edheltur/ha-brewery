import type { DetailedHTMLProps, HTMLAttributes } from "react";
import type { LateProfileElement } from "./late-profile";

export interface SelectOption {
  value: string | number;
  label?: string;
}

type ElementProps<T extends HTMLElement> = DetailedHTMLProps<HTMLAttributes<T>, T>;

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "ha-card": ElementProps<HTMLElement>;
      "ha-select": ElementProps<HTMLElement> & {
        label: string;
        options: SelectOption[];
        value: string | number;
        onselected: (event: CustomEvent<{ value: string | number }>) => void;
      };
      "brewery-poc-late-profile": ElementProps<LateProfileElement>;
    }
  }
}
