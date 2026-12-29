import { computed, ref } from "vue";
import type { HopPassport } from "../../../hops/hop-passport";
import { parseDecimal } from "../../../../shared/forms/form-values";
import type { Commands } from "../../../../websocket/models.jsonschema";

type EditorRow = NonNullable<Commands["brewery/batches/get"]["result"]["hop_editor_rows"]>[number];
type Plan = Commands["brewery/batches/preview_hop_calculation"]["result"]["draft"];
type Dose = Plan["additions"][number];
type PackageSnapshot = Plan["packages"][string];
export type Row = {
  source: EditorRow;
  dose: Dose;
  grams: string;
  passport?: HopPassport["package"];
  passportRevision?: number;
  pinned?: PackageSnapshot;
};

export function useHopDraft() {
  const rows = ref<Row[]>();
  const editorGroups = computed(() => {
    const groups: {
      use: NonNullable<EditorRow["original"]["timing"]>["use"];
      step?: number;
      entries: { row: Row; index: number }[];
    }[] = [];
    for (const [index, row] of (rows.value ?? []).entries()) {
      const { use, step } = row.source.original.timing ?? {};
      const previous = groups.at(-1);
      if (previous && previous.use === use && previous.step === step) {
        previous.entries.push({ row, index });
      } else {
        groups.push({ use, step, entries: [{ row, index }] });
      }
    }
    return groups;
  });
  const editing = computed(() => Boolean(rows.value));
  const additions = computed(() => {
    if (!rows.value) return undefined;
    const doses: Dose[] = [];
    for (const row of rows.value) {
      const variety = row.dose.variety.trim();
      if (!variety) return undefined;
      if (row.dose.unsupported_amount) {
        doses.push({ ...row.dose, variety });
      } else {
        const grams = parseDecimal(row.grams);
        if (grams === undefined || grams < 0) return undefined;
        doses.push({ ...row.dose, variety, grams });
      }
    }
    return doses;
  });

  function loadDraft(
    sources: EditorRow[],
    packages: Plan["packages"] | undefined,
    format: (value: number) => string,
  ) {
    rows.value = sources.map((source) => ({
      source,
      dose: { ...source.dose },
      grams: source.dose.grams === undefined ? "" : format(source.dose.grams),
      passport: source.dose.package_id ? packages?.[source.dose.package_id]?.passport : undefined,
      pinned: source.dose.package_id ? packages?.[source.dose.package_id] : undefined,
    }));
  }
  return { rows, editorGroups, editing, additions, loadDraft };
}
