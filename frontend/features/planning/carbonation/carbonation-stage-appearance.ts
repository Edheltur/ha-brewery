const graphite = ["oklch(52.620% 0.01397 259.82)", "oklch(73.969% 0.01281 259.82)"];
const malachite = ["oklch(53.405% 0.09323 187.05)", "oklch(71.391% 0.10989 179.81)"];
const bronze = ["oklch(53.266% 0.08178 67.63)", "oklch(71.560% 0.07247 67.65)"];
const olive = ["oklch(54.326% 0.11997 124.79)", "oklch(78.644% 0.14020 123.35)"];
const amethyst = ["oklch(54.511% 0.13614 310.65)", "oklch(78.181% 0.11417 316.39)"];
const indigo = ["oklch(46.679% 0.14323 269.56)", "oklch(64.281% 0.13396 272.02)"];
const success = "var(--success-color, var(--primary-text-color))";

export const carbonationStageAppearance = new Map([
  ["preparing", { icon: "mdi:clipboard-check-outline", colors: graphite }],
  ["connecting", { icon: "mdi:gas-cylinder", colors: malachite }],
  ["charging", { icon: "mdi:gas-cylinder", colors: malachite }],
  ["setting_spunding", { icon: "mdi:tune", colors: malachite }],
  ["adding_primer", { icon: "mdi:bottle-soda-classic-outline", colors: bronze }],
  ["conditioning", { icon: "mdi:clock-outline", colors: olive }],
  ["resting", { icon: "mdi:clock-outline", colors: olive }],
  ["saturating", { icon: "mdi:gas-cylinder", colors: olive }],
  ["spunding", { icon: "mdi:gauge", colors: amethyst }],
  ["checking", { icon: "mdi:clipboard-check-outline", colors: indigo }],
  ["completed", { icon: "mdi:check-circle-outline", colors: [success, success] }],
]);

export const supplementaryCommands = new Set([
  "switch_continuous",
  "switch_periodic",
  "finish_early",
]);

export function stageFacts(stage: string): string[] {
  switch (stage) {
    case "charging":
      return ["regulator_setting"];
    case "saturating":
      return ["regulator_setting", "temperature_reading"];
    case "checking":
      return ["pressure_reading"];
    case "resting":
      return ["temperature_reading"];
    case "spunding":
      return ["pressure_reading", "spunding_setting", "gravity_reading"];
    default:
      return [];
  }
}
