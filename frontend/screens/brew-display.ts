import type { BreweryLocalization } from "../localization";
import { createQuantityFormatter } from "../quantity-format";
import type { BrewState } from "../websocket/models.jsonschema";
import type { HomeAssistant } from "../websocket/home-assistant";

export type JournalStage = BrewState["journal"][number];
export type JournalEntry = JournalStage["entries"][number];
export type BrewCommand = BrewState["commands"][number];
export type BrewAction = Extract<BrewCommand, { kind: "action" }>;

export function brewDisplay(i18n: BreweryLocalization, hass: HomeAssistant, zone: string) {
  const format = createQuantityFormatter(i18n, hass.language, hass.locale?.number_format);
  const localize = i18n.translateOptional;
  const dateTime = new Intl.DateTimeFormat(hass.language, {
    timeZone: zone,
    dateStyle: "short",
    timeStyle: "medium",
    hour12:
      hass.locale?.time_format === "12"
        ? true
        : hass.locale?.time_format === "24"
          ? false
          : undefined,
  });
  const [hours, minutes, seconds] = (["hour", "minute", "second"] as const).map(
    (unit) => new Intl.NumberFormat(hass.language, { style: "unit", unit, unitDisplay: "short" }),
  ) as [Intl.NumberFormat, Intl.NumberFormat, Intl.NumberFormat];

  function quantity(
    value: unknown,
    context: "source" | "ingredientDose" | "spargeRemainder" = "source",
  ) {
    if (
      !value ||
      typeof value !== "object" ||
      !("value" in value) ||
      typeof value.value !== "number" ||
      !("unit" in value) ||
      typeof value.unit !== "string"
    )
      return;
    const unit =
      value.unit === "C" || value.unit === "F"
        ? i18n.t(`units.temperature.${value.unit}`)
        : value.unit === "W"
          ? i18n.t("units.power.W")
          : undefined;
    return unit
      ? `${format.quantity({ value: value.value, unit: "1" }, context)} ${unit}`
      : format.quantity({ value: value.value, unit: value.unit }, context);
  }

  function command(stage: string, name: string, amount?: string) {
    const values = { amount: amount ?? "" };
    if (name === "add_sparge_water" && !amount) return i18n.t("brew.actions.add_sparge_water");
    return (
      localize(`process.stages.${stage}.commands.${name}.title`, values) ??
      localize(`process.common_commands.${name}.title`, values) ??
      name
    );
  }

  function volumeAtReference(liters: number) {
    return i18n.t("brew.messages.volume_at_reference", {
      volume: format.quantity({ value: liters, unit: "l" }, "measuredVolume") ?? "",
      temperature: i18n.t("units.temperature.C") ?? "",
    });
  }

  function hint(key: string, args: Record<string, unknown>) {
    const values: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(args)) {
      if (typeof value === "number") values[name] = value;
      else if (typeof value === "string")
        values[name] =
          name === "vessel"
            ? (localize(`water.vessels.${value}.title`) ?? value)
            : name === "salt"
              ? (localize(`salts.${value}.title`) ?? value)
              : value;
      else {
        const amount = quantity(value, "ingredientDose");
        if (amount !== undefined) values[name] = amount;
      }
    }
    return localize(`process.hints.${key}`, values) ?? localize(key, values);
  }

  function timing(action: BrewAction, row: BrewAction["timing"][number]) {
    const field = action.form.schema.find((field) => field.name === "recipe_addition_index");
    const option =
      field && "selector" in field && "select" in field.selector
        ? field.selector.select.options.find(
            ({ value }) => value === String(row.recipe_addition_index),
          )
        : undefined;
    let relative: string | undefined;
    if (row.timing) {
      const { offset, relative_to } = row.timing;
      const direction = offset.value === 0 ? "at" : offset.value < 0 ? "before" : "after";
      relative = localize(`process.timing.${direction}_${relative_to}`, {
        duration: quantity({ ...offset, value: Math.abs(offset.value) }) ?? "",
      });
    }
    return [option?.label, relative].filter(Boolean).join(" · ");
  }

  return {
    quantity,
    command,
    volumeAtReference,
    hint,
    timing,
    stage: (name: string) => localize(`process.stages.${name}.title`) ?? name,
    time: (value: string) => dateTime.format(new Date(value)),
    duration: (elapsed: number) => {
      const hour = Math.floor(elapsed / 3600);
      const minute = Math.floor(elapsed / 60) % 60;
      const second = Math.floor(elapsed) % 60;
      return [
        hour ? hours.format(hour) : "",
        minute ? minutes.format(minute) : "",
        second || (!hour && !minute) ? seconds.format(second) : "",
      ]
        .filter(Boolean)
        .join(" ");
    },
  };
}
