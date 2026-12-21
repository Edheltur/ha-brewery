import type { BreweryLocalization } from "../localization/localization";
import type { FormField } from "./models.jsonschema";

export function numberLimitMessage(
  t: BreweryLocalization["t"],
  format: (value: number) => string,
  limits: { min?: number; max?: number },
  unit?: string,
) {
  const { min, max } = limits;
  const suffix = unit ? ` ${unit}` : "";
  if (min !== undefined && max !== undefined)
    return t("ui.form.number_range", { min: format(min), max: format(max) + suffix });
  if (min !== undefined) return t("ui.form.number_min", { min: format(min) + suffix });
  if (max !== undefined) return t("ui.form.number_max", { max: format(max) + suffix });
}

export function fieldErrorMessage(
  t: BreweryLocalization["t"],
  format: (value: number) => string,
  selector: FormField["selector"],
  code: "required" | "invalid" | "range" | "step",
  unit?: string,
) {
  if ("number" in selector) {
    if (code === "invalid") return t("ui.form.number_invalid");
    if (code === "range") return numberLimitMessage(t, format, selector.number, unit);
    if (code === "step") {
      const { min = 0, step } = selector.number;
      if (step === 1) return t("ui.form.number_integer");
      if (step !== "any") {
        const suffix = unit ? ` ${unit}` : "";
        return t("ui.form.number_step", {
          step: format(step) + suffix,
          start: format(min) + suffix,
        });
      }
    }
  }
  return t(`ui.form.${code}`);
}
