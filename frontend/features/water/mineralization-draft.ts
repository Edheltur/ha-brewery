import saltCatalog from "../../../custom_components/brewery/data/salts.json";
import type { FormDraft } from "../../shared/forms/form-values";

export type MineralizationDraft = {
  forms: string[];
  // A selected KHCO₃ keeps its position while unavailable. Null records no parked selection.
  potassiumIndex?: number | null;
};

export const saltForms = saltCatalog.salts.filter(({ ions }) => ions !== null);
const potassiumBicarbonate = "potassium_bicarbonate";

export function availableSaltForms(hasPotassiumTarget: boolean) {
  return saltForms.filter(({ name }) => hasPotassiumTarget || name !== potassiumBicarbonate);
}

const defaultForms = saltForms.map(({ name }) => name);
const defaultWithoutPotassium = defaultForms.filter((name) => name !== potassiumBicarbonate);

export function normalizeMineralizationDraft(
  draft: MineralizationDraft,
  hasPotassiumTarget: boolean,
): MineralizationDraft {
  const forms = draft.forms.filter((name) => defaultForms.includes(name));
  const index = forms.indexOf(potassiumBicarbonate);
  const legacyDefault =
    draft.potassiumIndex === undefined &&
    forms.length === defaultWithoutPotassium.length &&
    forms.every((name, i) => name === defaultWithoutPotassium[i]);
  const parked = legacyDefault ? defaultForms.indexOf(potassiumBicarbonate) : draft.potassiumIndex;
  if (hasPotassiumTarget) {
    if (index < 0 && typeof parked === "number") forms.splice(parked, 0, potassiumBicarbonate);
    return { forms, potassiumIndex: null };
  }
  if (index >= 0) forms.splice(index, 1);
  return { forms, potassiumIndex: index >= 0 ? index : (parked ?? null) };
}

export function mineralizationDraft(
  hasPotassiumTarget: boolean,
  previous?: FormDraft,
): MineralizationDraft {
  const forms = previous?.edits?.preferred_forms;
  return normalizeMineralizationDraft(
    { forms: Array.isArray(forms) ? forms : defaultForms },
    hasPotassiumTarget,
  );
}
