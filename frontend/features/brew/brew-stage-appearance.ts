const preparation = { icon: "mdi:clipboard-check-outline", light: "#666B73", dark: "#A6ABB3" };
const boil = { icon: "mdi:fire", light: "#B23C70", dark: "#ED70A3" };
const cooling = { icon: "mdi:snowflake", light: "#3B51A9", dark: "#7186DE" };

const series = {
  temperature: cooling,
  power: boil,
  ph: { light: "#845DC5", dark: "#C2A3FF" },
  density: { light: "#3784DB", dark: "#70B5FF" },
  difference: { light: "#147D81", dark: "#54C9C4" },
};

export function seriesColor(quantity: keyof typeof series, dark: boolean) {
  return series[quantity][dark ? "dark" : "light"];
}

export const brewStageAppearance = new Map([
  ["preparation", preparation],
  ["mash_water_heating", { icon: "mdi:thermometer-water", light: "#006D80", dark: "#66C9E1" }],
  ["mashing", { icon: "mdi:barley", light: "#8C6335", dark: "#C29B72" }],
  ["lautering", { icon: "mdi:filter-outline", light: "#607B20", dark: "#A8C85C" }],
  ["pre_boil", { icon: boil.icon, light: "#934A34", dark: "#B96C51" }],
  ["boil", boil],
  ["cooling", cooling],
  ["transfer", { icon: "mdi:transfer", light: "#8956AA", dark: "#D5A1E9" }],
  [
    "completed",
    {
      icon: "mdi:check-circle-outline",
      light: "var(--success-color, var(--primary-text-color))",
      dark: "var(--success-color, var(--primary-text-color))",
    },
  ],
  [
    "cancelled",
    {
      icon: "mdi:cancel",
      light: "var(--secondary-text-color)",
      dark: "var(--secondary-text-color)",
    },
  ],
]);

export function stageAppearance(stage: string) {
  return brewStageAppearance.get(stage);
}
