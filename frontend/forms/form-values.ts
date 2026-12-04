import type { FormDefinition, FormField, FormValues } from "./models.jsonschema";

type FieldError = "required" | "invalid" | "range" | "step";

function fieldError(
  field: FormField,
  value: FormValues[string] | undefined,
): FieldError | undefined {
  const selector = field.selector;
  if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
    if (field.required) return "required";
    if (value === undefined || (value === "" && "text" in selector)) return;
  }

  if ("number" in selector) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "invalid";
    const { min, max, step } = selector.number;
    if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
      return "range";
    }
    if (step !== "any") {
      const steps = (value - (min ?? 0)) / step;
      const integerStep = Number.isInteger(step) && Number.isInteger(min ?? 0);
      if (
        integerStep
          ? !Number.isInteger(steps)
          : Math.abs(steps - Math.round(steps)) > Number.EPSILON * Math.max(1, Math.abs(steps)) * 4
      ) {
        return "step";
      }
    }
    return;
  }

  if ("select" in selector) {
    const allowed = (option: string) =>
      selector.select.options.some(({ value }) => value === option);
    const valid = selector.select.multiple
      ? Array.isArray(value) && value.every(allowed) && new Set(value).size === value.length
      : typeof value === "string" && allowed(value);
    return valid ? undefined : "invalid";
  }

  if ("boolean" in selector) return typeof value === "boolean" ? undefined : "invalid";
  if (typeof value !== "string") return "invalid";
  if ("date" in selector || "datetime" in selector) {
    const dateTime = "datetime" in selector;
    const pattern = dateTime
      ? /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/
      : /^\d{4}-\d{2}-\d{2}$/;
    if (!pattern.test(value)) return "invalid";
    const date = value.slice(0, 10);
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(`${date}T`)) {
      return "invalid";
    }
  }
}

export function parseDecimal(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(text)) return;
  const value = Number(text.replace(",", "."));
  return Number.isFinite(value) ? value : undefined;
}

export function visibleFields(schema: FormDefinition["schema"], draft: FormValues) {
  const hidden = new Set<string>();
  const visibleValues = { ...draft };
  let changed = true;
  while (changed) {
    changed = false;
    for (const { name, visible } of schema) {
      if (!visible || hidden.has(name)) continue;
      if (
        Object.hasOwn(visibleValues, visible.field) &&
        visibleValues[visible.field] === visible.value
      ) {
        continue;
      }
      hidden.add(name);
      delete visibleValues[name];
      changed = true;
    }
  }
  return schema.filter(({ name }) => !hidden.has(name));
}

export function collectValues(
  schema: FormDefinition["schema"],
  draft: FormValues,
  numericInput: Readonly<Record<string, string>> = {},
) {
  const values: FormValues = {};
  const errors: Record<string, FieldError> = {};
  for (const field of visibleFields(schema, draft)) {
    const { name } = field;
    const value = Object.hasOwn(draft, name) ? draft[name] : undefined;
    const raw = Object.hasOwn(numericInput, name) ? numericInput[name] : "";
    const error = raw.trim() && value === undefined ? "invalid" : fieldError(field, value);
    if (error) errors[name] = error;
    else if (value !== undefined) values[name] = value;
  }
  return { values, errors };
}
