import saltCatalog from "../../../custom_components/brewery/data/salts.json";
import type { FormDraft } from "../../shared/forms/form-values";

export type MineralizationDraft = { forms: string[] };

export const saltForms = saltCatalog.salts.filter(({ ions }) => ions !== null);
const defaultForms = saltForms.map(({ name }) => name);

export function mineralizationDraft(previous?: FormDraft): MineralizationDraft {
  const forms = previous?.edits?.preferred_forms;
  return {
    forms: Array.isArray(forms)
      ? forms.filter((name) => defaultForms.includes(name))
      : [...defaultForms],
  };
}
