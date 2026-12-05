import type { HTMLAttributes, VNodeProps } from "vue";
import type { HomeAssistant } from "./brewery-card";
import type { FormValues } from "./forms/models.jsonschema";
import type { HaSelectorConfig } from "./ha-components";

type Element<Props> = new () => { $props: HTMLAttributes & VNodeProps & Props };

declare global {
  interface HTMLElementTagNameMap {
    "ha-button": HTMLElement & { disabled: boolean };
  }
}

declare module "vue" {
  interface HTMLAttributes {
    slot?: string;
  }

  interface GlobalComponents {
    "ha-button": Element<{
      disabled?: boolean;
      appearance?: "filled" | "plain";
      variant?: "brand";
      onClick?: (event: MouseEvent) => void;
    }>;
    "ha-alert": Element<{ alertType: "error" }>;
    "ha-spinner": Element<unknown>;
    "ha-list-base": Element<unknown>;
    "ha-list-item-base": Element<unknown>;
    "ha-list-item-button": Element<{ onClick?: (event: MouseEvent) => void }>;

    "ha-selector": Element<{
      hass: HomeAssistant;
      name: string;
      selector: HaSelectorConfig;
      value?: FormValues[string];
      label?: string;
      helper?: string;
      disabled: boolean;
      required: boolean;
      onValueChanged?: (event: CustomEvent<{ value?: FormValues[string] | null }>) => void;
    }>;
  }
}
