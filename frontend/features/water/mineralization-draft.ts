import saltCatalog from "../../../custom_components/brewery/data/salts.json";
import type { FormDraft } from "../../shared/forms/form-values";

export type MineralizationDraft = { forms: string[] };

export const saltForms = saltCatalog.salts.filter(({ ions }) => ions !== null);
const potassiumBicarbonate = "potassium_bicarbonate";

export function availableSaltForms(hasPotassiumTarget: boolean) {
  return saltForms.filter(({ name }) => hasPotassiumTarget || name !== potassiumBicarbonate);
}

export function mineralizationDraft(
  hasPotassiumTarget: boolean,
  previous?: FormDraft,
): MineralizationDraft {
  const defaultForms = availableSaltForms(hasPotassiumTarget).map(({ name }) => name);
  const forms = previous?.edits?.preferred_forms;
  return {
    forms: Array.isArray(forms)
      ? forms.filter((name) => defaultForms.includes(name))
      : [...defaultForms],
  };
}
