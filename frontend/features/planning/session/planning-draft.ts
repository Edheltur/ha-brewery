import type { FormDraft } from "../../../shared/forms/form-values";

import type { MineralizationDraft } from "../../water/mineralization-draft";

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
  removeSaltsContext?: string;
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
          Array.isArray(draft.forms) &&
          draft.forms.every(string) &&
          optional(draft.potassiumIndex, (value) => value === null || index(value))),
    ) &&
    optional(value.removeSaltsContext, string) &&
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

type StoredPlanningDraft = PlanningDraft & { version?: string };

function storedDraft(raw: string | null): StoredPlanningDraft | undefined {
  if (raw === null) return;
  try {
    const draft: unknown = JSON.parse(raw);
    if (validDraft(draft) && (!("version" in draft) || typeof draft.version === "string"))
      return draft;
  } catch {
    return undefined;
  }
}

function newDraftVersion() {
  return [...crypto.getRandomValues(new Uint32Array(4))].join("-");
}

function draftContent({ focus: _focus, version: _version, ...draft }: StoredPlanningDraft) {
  return JSON.stringify(draft);
}

export function planningDrafts(view: Window, scope: string) {
  function key(recipeId: string, batchId?: string, version = batchId ? 1 : 2) {
    return `ha-brewery/planning:${JSON.stringify([version, scope, batchId ? "water" : "create", batchId ?? recipeId])}`;
  }

  return {
    hasLegacyCreation(recipeId: string) {
      return view.sessionStorage.getItem(key(recipeId, undefined, 1)) !== null;
    },
    clearOnConfirmation(recipeId: string, batchId: string) {
      try {
        const storage = view.sessionStorage;
        const draftKey = key(recipeId, batchId);
        const submitted = storedDraft(storage.getItem(draftKey));
        if (!submitted) return;
        const version = submitted.version || newDraftVersion();
        // An older draft may be submitted without edits. Give it an identity
        // before a replacement lease can persist a derived update.
        if (!submitted.version)
          storage.setItem(draftKey, JSON.stringify({ ...submitted, version }));
        // The confirmation may outlive the session lease. Clear only the stored
        // version captured on submission, even after unmount.
        return () => {
          try {
            if (storedDraft(storage.getItem(draftKey))?.version === version)
              storage.removeItem(draftKey);
          } catch {
            // Storage can become unavailable between submission and confirmation.
          }
        };
      } catch {
        return undefined;
      }
    },
    read(recipeId: string, batchId?: string): PlanningDraft | undefined {
      try {
        const saved = storedDraft(view.sessionStorage.getItem(key(recipeId, batchId)));
        if (!saved) return;
        const { version: _version, ...draft } = saved;
        return draft;
      } catch {
        return undefined;
      }
    },
    save(recipeId: string, batchId: string | undefined, draft?: PlanningDraft, source?: "derived") {
      try {
        const storage = view.sessionStorage;
        if (!batchId) storage.removeItem(key(recipeId, undefined, 1));
        const draftKey = key(recipeId, batchId);
        if (!draft) storage.removeItem(draftKey);
        else if (!batchId) storage.setItem(draftKey, JSON.stringify(draft));
        else {
          const previous = storedDraft(storage.getItem(draftKey));
          // A preview or focus update belongs to the existing edit. In particular,
          // it must not recreate a draft cleared by an ACK in another instance.
          if (source === "derived" && !previous) return;
          const version =
            (previous &&
              (source === "derived" || draftContent(previous) === draftContent(draft)) &&
              previous.version) ||
            newDraftVersion();
          storage.setItem(draftKey, JSON.stringify({ ...draft, version }));
        }
      } catch {
        // Storage is optional even when the browser exposes sessionStorage.
      }
    },
  };
}

export type PlanningDrafts = Omit<ReturnType<typeof planningDrafts>, "hasLegacyCreation">;
