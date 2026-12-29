// Home Assistant Frontend 20261028.4, frontend_latest/app.b5128a74bf2d8376.js
// html rules (space, radius, typography), theme defaults and src/components/ha-*.ts.
// Additional color entries are permitted project reserves, not HA defaults.
const version = "20261028.4";
const tokens = {
  "--ha-space-5": ["spacing", "20px"],
  "--ha-space-1": ["spacing", "4px"],
  "--ha-space-2": ["spacing", "8px"],
  "--ha-space-3": ["spacing", "12px"],
  "--ha-space-4": ["spacing", "16px"],
  "--ha-border-radius-sm": ["radius", "4px"],
  "--ha-border-radius-md": ["radius", "8px"],
  "--ha-card-border-radius": ["radius", "12px"],
  "--ha-font-size-s": ["typography", "12px"],
  "--ha-font-size-m": ["typography", "14px"],
  "--ha-font-size-l": ["typography", "16px"],
  "--ha-font-size-xl": ["typography", "20px"],
  "--primary-text-color": ["text", "currentColor"],
  "--secondary-text-color": ["text", "inherit"],
  "--disabled-text-color": ["text"],
  "--primary-color": ["accent"],
  "--error-color": ["status", "#c62828"],
  "--ha-color-on-warning-quiet": ["status", "inherit"],
  "--warning-color": ["status", "#b85f00", "inherit"],
  "--success-color": ["status", "#388e3c"],
  "--divider-color": ["divider", "currentColor", "#888"],
  "--card-background-color": ["surface"],
  "--secondary-background-color": ["surface"],
  "--ha-color-form-background-disabled": ["surface"],
  "--ha-color-border-neutral-normal": ["border"],
  "--ha-color-border-neutral-quiet": ["border"],
  "--ha-checkbox-checked-background-color": ["surface"],
  "--ha-checkbox-checked-background-color-hover": ["surface"],
  "--expansion-panel-content-padding": ["spacing"],
  "--header-height": ["size", "56px"],
  "--ha-button-height": ["size"],
  "--ha-checkbox-size": ["size"],
  "--ha-icon-button-size": ["size"],
  "--ha-spinner-size": ["size"],
  "--iron-icon-height": ["size"],
  "--iron-icon-width": ["size"],
  "--mdc-icon-size": ["size"],
};
const parts = {
  "ha-button": ["base", "label", "start"],
  "ha-checkbox": ["base", "label", "control", "checked-icon"],
  "ha-tab-group-tab": ["base"],
  "ha-input": ["wa-base", "wa-input", "wa-hint"],
  "ha-radio-group": ["form-control-label"],
  "ha-list-item-button": ["headline", "supporting-text"],
};
// Exact exceptions to same-role fallbacks and host-specific declarations.
const reserves = {
  "--success-color": ["--primary-text-color"],
  "--ha-color-border-neutral-normal": ["--divider-color"],
  "--ha-color-border-neutral-quiet": ["--divider-color"],
  "--ha-color-form-background-disabled": ["--secondary-background-color"],
};
const hosts = {
  "--ha-button-height": "ha-button",
  "--ha-icon-button-size": "ha-icon-button",
  "--ha-checkbox-size": "ha-checkbox",
  "--ha-checkbox-checked-background-color": "ha-checkbox",
  "--ha-checkbox-checked-background-color-hover": "ha-checkbox",
  "--ha-spinner-size": "ha-spinner",
  "--expansion-panel-content-padding": "ha-expansion-panel",
  "--iron-icon-height": "ha-icon",
  "--iron-icon-width": "ha-icon",
  "--mdc-icon-size": "ha-icon",
};
module.exports = { version, tokens, parts, reserves, hosts };
