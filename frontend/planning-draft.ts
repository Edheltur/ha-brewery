import type { FormDraft } from "./forms/form-values";

import type { MineralizationDraft } from "./screens/mineralization-draft";

export type ScaleIntent = "preview" | "restore";
type ScalePreview = { intent: ScaleIntent; phase: "pending" | "failed" | "invalid" | "ready" };
export type GrainInput = {
  selection?: number[];
  conditioning?: string;
  recipeRevision?: number;
  needsConfirmation?: boolean;
};

export type PlanningDraft = {
  form?: FormDraft;
  focus?: string;
  anchor?: "mash_water_volume" | "sparge_water_volume";
  restoreVolumes?: boolean;
  scalePreview?: ScalePreview;
  grain?: GrainInput;
  mineralization?: MineralizationDraft | null;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optional(value: unknown, valid: (value: unknown) => boolean) {
  return value === undefined || valid(value);
}

const string = (value: unknown) => typeof value === "string";
const index = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const map = (value: unknown, valid: (item: unknown) => boolean) =>
  record(value) && Object.values(value).every(valid);
const edit = (value: unknown) =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (Array.isArray(value) && value.every(string));

function validDraft(value: unknown): value is PlanningDraft {
  return (
    record(value) &&
    optional(
      value.form,
      (form) =>
        record(form) &&
        optional(form.edits, (edits) => map(edits, edit)) &&
        optional(form.numbers, (numbers) => map(numbers, string)),
    ) &&
    optional(
      value.grain,
      (grain) =>
        record(grain) &&
        optional(grain.conditioning, string) &&
        optional(grain.selection, (items) => Array.isArray(items) && items.every(index)) &&
        optional(grain.recipeRevision, index) &&
        optional(grain.needsConfirmation, (needed) => typeof needed === "boolean"),
    ) &&
    optional(
      value.anchor,
      (anchor) => anchor === "mash_water_volume" || anchor === "sparge_water_volume",
    ) &&
    optional(
      value.mineralization,
      (draft) =>
        draft === null ||
        (record(draft) &&
          (draft.mode === "direct" || draft.mode === "inverse") &&
          Array.isArray(draft.forms) &&
          draft.forms.every(string) &&
          map(draft.doses, string)),
    ) &&
    optional(value.focus, string) &&
    optional(value.restoreVolumes, (restore) => typeof restore === "boolean") &&
    optional(
      value.scalePreview,
      (preview) =>
        record(preview) &&
        (preview.intent === "preview" || preview.intent === "restore") &&
        (preview.phase === "pending" ||
          preview.phase === "failed" ||
          preview.phase === "invalid" ||
          preview.phase === "ready"),
    )
  );
}

export function planningDrafts(view: Window, scope: string) {
  function key(recipeId: string, batchId?: string, version = batchId ? 1 : 2) {
    return `ha-brewery/planning:${JSON.stringify([version, scope, batchId ? "water" : "create", batchId ?? recipeId])}`;
  }
  return {
    hasLegacyCreation(recipeId: string) {
      return view.sessionStorage.getItem(key(recipeId, undefined, 1)) !== null;
    },
    read(recipeId: string, batchId?: string): PlanningDraft | undefined {
      try {
        const raw = view.sessionStorage.getItem(key(recipeId, batchId));
        if (raw === null) return;
        const draft: unknown = JSON.parse(raw);
        return validDraft(draft) ? draft : undefined;
      } catch {
        return undefined;
      }
    },
    save(recipeId: string, batchId: string | undefined, draft?: PlanningDraft) {
      try {
        const storage = view.sessionStorage;
        if (!batchId) storage.removeItem(key(recipeId, undefined, 1));
        if (draft) storage.setItem(key(recipeId, batchId), JSON.stringify(draft));
        else storage.removeItem(key(recipeId, batchId));
      } catch {
        // Storage is optional even when the browser exposes sessionStorage.
      }
    },
  };
}

export type PlanningDrafts = ReturnType<typeof planningDrafts>;
