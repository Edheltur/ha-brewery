import { createRegionalNumberFormatter } from "../formatting/quantity-format";
import type { FormDefinition, FormField, FormValues } from "./models.jsonschema";

export type FormDraft = {
  edits?: Record<string, FormValues[string] | null>;
  numbers?: Record<string, string>;
};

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
    if (step !== "any" && (!Number.isInteger(value) || (value - (min ?? 0)) % step !== 0)) {
      return "step";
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
  if ("text" in selector && field.required && !value.trim()) return "required";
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

export function decimalFormatter(language: string, regionalFormat: string | undefined) {
  return createRegionalNumberFormatter(language, regionalFormat, {
    useGrouping: false,
    maximumSignificantDigits: 17,
    numberingSystem: "latn",
  }).format;
}

export function parseDecimal(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(text)) return;
  const value = Number(text.replace(",", "."));
  return Number.isFinite(value) ? value : undefined;
}

function resolveFields(schema: FormDefinition["schema"], draft: FormValues): FormField[] {
  return schema.flatMap((field) => {
    if (!("depends_on" in field)) return [field];
    const alternative = field.alternatives.find(({ value }) => value === draft[field.depends_on]);
    return alternative ? [alternative.field] : [];
  });
}

function selectorType({ selector }: FormField) {
  if ("select" in selector && selector.select.multiple) return "multiple-select";
  return Object.keys(selector)[0];
}

export function validFormDefinition({
  schema,
  data,
  resets = [],
  rows = [],
}: FormDefinition): boolean {
  const fields = new Map(schema.map((field) => [field.name, field]));
  if (fields.size !== schema.length) return false;

  const grouped = new Set<string>();
  const indices = new Map(schema.map(({ name }, index) => [name, index]));
  for (const row of rows) {
    const start = indices.get(row[0]);
    if (row.length < 2 || start === undefined) return false;
    for (const [offset, name] of row.entries()) {
      if (indices.get(name) !== start + offset || grouped.has(name)) return false;
      grouped.add(name);
    }
  }

  function optionsFor(name: string) {
    const field = fields.get(name);
    if (!field || "depends_on" in field || field.visible || !("select" in field.selector)) return;
    if (field.selector.select.multiple) return;
    const values = field.selector.select.options.map(({ value }) => value);
    const options = new Set(values);
    if (options.size === values.length && !options.has("")) return options;
  }

  const controllers = new Set(resets.map(({ field }) => field));
  if (controllers.size !== resets.length) return false;
  for (const field of schema) {
    if (!("depends_on" in field)) {
      if (field.visible && !fields.has(field.visible.field)) return false;
      if ("boolean" in field.selector && typeof data[field.name] !== "boolean") return false;
      continue;
    }
    controllers.add(field.depends_on);
    const options = optionsFor(field.depends_on);
    const values = new Set<string>();
    if (!options || !field.alternatives.length) return false;
    const type = selectorType(field.alternatives[0].field);
    if (type === "boolean") return false;
    for (const alternative of field.alternatives) {
      if (
        alternative.field.name !== field.name ||
        selectorType(alternative.field) !== type ||
        !options.has(alternative.value) ||
        values.has(alternative.value) ||
        (alternative.field.visible && !fields.has(alternative.field.visible.field))
      )
        return false;
      values.add(alternative.value);
    }
  }

  for (const { field, targets } of resets) {
    if (!optionsFor(field) || !targets.length || new Set(targets).size !== targets.length) {
      return false;
    }
    for (const target of targets) {
      const definition = fields.get(target);
      if (!definition || controllers.has(target)) return false;
      if ("selector" in definition && "boolean" in definition.selector) return false;
    }
  }

  return true;
}

export function visibleFields(schema: FormDefinition["schema"], draft: FormValues) {
  const resolved = resolveFields(schema, draft);
  const hidden = new Set<string>();
  const visibleValues = { ...draft };
  const applicable = new Set(resolved.map(({ name }) => name));
  for (const { name } of schema) {
    if (!applicable.has(name)) delete visibleValues[name];
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const { name, visible } of resolved) {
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
  return resolved.filter(({ name }) => !hidden.has(name));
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
    const raw =
      "number" in field.selector && Object.hasOwn(numericInput, name) ? numericInput[name] : "";
    const error = raw.trim() && value === undefined ? "invalid" : fieldError(field, value);
    if (error) errors[name] = error;
    else if (value !== undefined) values[name] = value;
  }
  return { values, errors };
}
