import type { FormDraft } from "./forms/form-values";

export type PlanningDraft = {
  form?: FormDraft;
  focus?: string;
  anchor?: "mash_water_volume" | "sparge_water_volume";
  restoreVolumes?: boolean;
  grain?: { selection?: number[]; conditioning?: string };
};

export function planningDrafts(view: Window, scope: string) {
  function key(recipeId: string, batchId?: string) {
    return `ha-brewery/planning:${JSON.stringify([1, scope, batchId ? "water" : "create", batchId ?? recipeId])}`;
  }
  return {
    read(recipeId: string, batchId?: string): PlanningDraft | undefined {
      try {
        const raw = view.sessionStorage.getItem(key(recipeId, batchId));
        if (raw === null) return;
        const draft: PlanningDraft | null = JSON.parse(raw);
        if (!draft || typeof draft !== "object" || Array.isArray(draft)) return;
        if (
          draft.form?.numbers &&
          Object.values(draft.form.numbers).some((text) => typeof text !== "string")
        )
          return;
        if (draft.grain?.selection && !Array.isArray(draft.grain.selection)) return;
        return draft;
      } catch {
        return undefined;
      }
    },
    save(recipeId: string, batchId: string | undefined, draft?: PlanningDraft) {
      try {
        const storage = view.sessionStorage;
        if (draft) storage.setItem(key(recipeId, batchId), JSON.stringify(draft));
        else storage.removeItem(key(recipeId, batchId));
      } catch {
        // Storage is optional even when the browser exposes sessionStorage.
      }
    },
  };
}

export type PlanningDrafts = ReturnType<typeof planningDrafts>;
