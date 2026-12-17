import saltCatalog from "../../custom_components/brewery/data/salts.json";
import { parseDecimal, type FormDraft } from "../forms/form-values";
import type { Commands } from "../websocket/models.jsonschema";

export type MineralizationDraft = {
  mode: "direct" | "inverse";
  forms: string[];
  doses: Record<string, string>;
};

export const saltForms = saltCatalog.salts.filter(({ ions }) => ions !== null);
const defaultForms = saltForms.map(({ name }) => name);

export function mineralizationDraft(
  hasTargets: boolean,
  previous?: FormDraft,
): MineralizationDraft {
  const mode = previous?.edits?.mineralization_mode;
  const forms = previous?.edits?.preferred_forms;
  const doses = Object.fromEntries(
    saltForms.flatMap(({ name }) => {
      const raw = previous?.numbers?.[name];
      const amount = previous?.edits?.[name];
      return raw !== undefined
        ? [[name, raw]]
        : typeof amount === "number"
          ? [[name, String(amount)]]
          : [];
    }),
  );
  return {
    mode: hasTargets && mode !== "direct" ? "inverse" : "direct",
    forms: Array.isArray(forms)
      ? forms.filter((name) => defaultForms.includes(name))
      : [...defaultForms],
    doses,
  };
}

export function mineralizationInput(
  mode: MineralizationDraft["mode"],
  draft: MineralizationDraft,
): Commands["brewery/batches/preview_draft_water_plan"]["request"]["calculation"] | undefined {
  if (mode === "inverse") return { preferred_forms: draft.forms };
  const doses: Record<string, number> = {};
  for (const { name } of saltForms) {
    const raw = draft.doses[name]?.trim();
    if (!raw) continue;
    const value = parseDecimal(raw);
    if (value === undefined || value < 0) return;
    doses[name] = value;
  }
  return { doses_g_l: doses };
}
