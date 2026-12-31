import type { HTMLAttributes, VNodeProps } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { FormValues } from "../forms/models.jsonschema";
import type { HaSelectorConfig, LoaderSelector } from "./ha-components";

type RadioGroup = HTMLElement & { value: string; disabled: boolean };

type Element<Props> = new () => { $props: HTMLAttributes & VNodeProps & Props };

declare global {
  interface HTMLElementTagNameMap {
    "ha-expansion-panel": HTMLElement & {
      header: string;
      expanded: boolean;
      noCollapse: boolean;
      secondary: string;
    };
    "ha-dialog": HTMLElement & { open: boolean };
    "ha-button": HTMLElement & { disabled: boolean };
    "ha-selector": HTMLElement & {
      hass: HomeAssistant;
      selector: HaSelectorConfig | { file: Record<string, never> } | LoaderSelector;
      disabled: boolean;
    };
    "ha-radio-group": RadioGroup;
  }
}

declare module "vue" {
  interface HTMLAttributes {
    slot?: string;
  }

  interface GlobalComponents {
    "ha-card": Element<unknown>;
    "ha-button-toggle-group": Element<{
      buttons: { label: string; value: string }[];
      active: string;
      size: "s" | "m";
      variant: "neutral";
      activeVariant?: "brand" | "neutral" | "success" | "warning" | "danger";
      onValueChanged?: (event: CustomEvent<{ value: string }>) => void;
    }>;
    "ha-icon": Element<{ icon: string }>;
    "ha-icon-button": Element<{
      label?: string;
      path: string;
      disabled?: boolean;
      onClick?: (event: MouseEvent) => void;
    }>;
    "ha-tab-group": Element<{
      active: string;
      withoutScrollControls?: boolean;
      onWaTabShow?: (event: CustomEvent<{ name: string }>) => void;
    }>;
    "ha-tab-group-tab": Element<{ panel: string; active?: boolean; disabled?: boolean }>;
    "ha-checkbox": Element<{
      checked: boolean;
      value?: string;
      disabled: boolean;
      onChange?: (event: Event) => void;
    }>;
    "ha-country-picker": Element<{
      value?: string;
      label?: string;
      disabled?: boolean;
      onValueChanged?: (event: CustomEvent<{ value?: string }>) => void;
    }>;
    "ha-input": Element<{
      type: "text";
      appearance: "outlined" | "material";
      label?: string;
      value: string;
      hint?: string;
      invalid: boolean;
      validationMessage?: string;
      required: boolean;
      disabled: boolean;
      onInput?: (event: Event) => void;
    }>;
    "ha-textarea": Element<{
      label?: string;
      value: string;
      disabled: boolean;
      onInput?: (event: Event) => void;
    }>;
    "ha-button": Element<{
      loading?: boolean;
      accessibleLabel?: string;
      type?: "button" | "submit";
      disabled?: boolean;
      appearance?: "filled" | "outlined" | "plain";
      variant?: "brand" | "danger";
      onClick?: (event: MouseEvent) => void;
    }>;
    "ha-select": Element<{
      label?: string;
      options: { value: string | number; label: string; secondary?: string; disabled?: boolean }[];
      value: number | string;
      disabled: boolean;
      onSelected?: (event: CustomEvent<{ value?: number | string }>) => void;
    }>;
    "ha-dropdown": Element<{
      placement?: "top-end";
      onWaSelect?: (event: CustomEvent<{ item: { value: string } }>) => void;
    }>;
    "ha-dropdown-item": Element<{
      value: string;
      selected?: boolean;
      disabled: boolean;
      variant?: "danger";
    }>;
    "ha-expansion-panel": Element<{
      header?: string;
      outlined?: boolean;
      secondary?: string;
      expanded?: boolean;
      noCollapse?: boolean;
      onExpandedChanged?: (event: CustomEvent<{ expanded: boolean }>) => void;
      onExpandedWillChange?: (event: CustomEvent<{ expanded: boolean }>) => void;
    }>;
    "ha-alert": Element<{ alertType: "error" | "warning" }>;
    "ha-spinner": Element<unknown>;
    "ha-list-base": Element<unknown>;
    "ha-list-item-base": Element<unknown>;
    "ha-list-item-button": Element<{ disabled?: boolean; onClick?: (event: MouseEvent) => void }>;

    "ha-radio-group": Element<{
      label?: string;
      orientation: "vertical";
      value: string;
      disabled: boolean;
      onChange?: (event: Event & { currentTarget: RadioGroup }) => void;
    }>;
    "ha-radio-option": Element<{ value: string }>;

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
