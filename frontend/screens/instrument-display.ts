import instruments from "../../custom_components/brewery/data/instruments.json";
import type { FormDefinition } from "../forms/models.jsonschema";
import type { BreweryLocalization } from "../localization";

const types = new Map(instruments.profiles.map(({ name, principle }) => [name, principle]));

export function instrumentType(i18n: BreweryLocalization, id: string) {
  const principle = types.get(id);
  if (!principle) return undefined;
  return i18n.translateOptional(`brew.sample.${principle === "ph_meter" ? "ph" : principle}`);
}

export function startInstrumentForm(
  form: FormDefinition,
  i18n: BreweryLocalization,
): FormDefinition {
  return {
    ...form,
    schema: form.schema.map((field) => {
      if (field.name !== "instruments" || !("selector" in field) || !("select" in field.selector)) {
        return field;
      }
      const select = field.selector.select;
      return {
        ...field,
        selector: {
          select: {
            ...select,
            options: select.options.map((option) => {
              const type = instrumentType(i18n, option.value);
              const title = option.label ?? i18n.translateDynamic(option.label_key) ?? option.value;
              const label = type ? `${type} · ${title}` : title;
              return { ...option, label };
            }),
          },
        },
      };
    }),
  };
}
