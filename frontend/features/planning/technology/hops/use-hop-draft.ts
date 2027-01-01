import { groupHopNeighbors } from "./hop-neighbors";
import { computed, ref, shallowRef } from "vue";
import { samePassportValue, type HopPassport } from "../../../hops/hop-passport";
import { parseDecimal } from "../../../../shared/forms/form-values";
import type { Commands } from "../../../../websocket/models.jsonschema";

type Batch = Commands["brewery/batches/get"]["result"];
type EditorRow = NonNullable<Batch["hop_editor_rows"]>[number];
type Plan = Commands["brewery/batches/preview_hop_calculation"]["result"]["draft"];
type Dose = Plan["additions"][number];
type PackageSnapshot = Plan["packages"][string];
export type Row = {
  source: EditorRow;
  dose: Dose;
  grams: string;
  editedGrams?: boolean;
  passport?: HopPassport["package"];
  passportRevision?: number;
  pinned?: PackageSnapshot;
};

export function useHopDraft() {
  const rows = ref<Row[]>();
  const base = shallowRef<Batch>();
  const conflictedPackage = ref<string>();
  const reviewedPackages = computed(() => base.value?.batch.hop_plan?.packages);
  const assignmentChanged = computed(() => rows.value?.some(pinnedAssignmentChanged) ?? false);
  const packageRevisions = computed(() =>
    Object.fromEntries(
      (rows.value ?? []).flatMap(({ passport, passportRevision }) =>
        passport && passportRevision !== undefined ? [[passport.id, passportRevision]] : [],
      ),
    ),
  );
  const editorGroups = computed(() =>
    groupHopNeighbors(rows.value ?? [], (row) => row.source.original.timing ?? {}).map(
      ({ stage: { use, step }, entries }) => ({ use, step, entries }),
    ),
  );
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

  function loadDraft(batch: Batch, format: (value: number) => string) {
    base.value = batch;
    const packages = reviewedPackages.value;
    rows.value = batch.hop_editor_rows?.map((source) => ({
      source,
      dose: { ...source.dose },
      grams: source.dose.grams === undefined ? "" : format(source.dose.grams),
      passport: source.dose.package_id ? packages?.[source.dose.package_id]?.passport : undefined,
      pinned: source.dose.package_id ? packages?.[source.dose.package_id] : undefined,
    }));
  }
  function currentPin(row: Row) {
    const id = row.dose.package_id;
    return id ? reviewedPackages.value?.[id] : undefined;
  }

  function pinnedAssignmentChanged(row: Row) {
    return !samePassportValue(row.pinned, currentPin(row));
  }

  function assignPassport(
    packageId: string,
    passport: HopPassport["package"],
    pinned?: PackageSnapshot,
    revision?: number,
  ) {
    for (const assigned of rows.value ?? []) {
      if (assigned.dose.package_id !== packageId) continue;
      assigned.passport = passport;
      assigned.pinned = pinned;
      assigned.passportRevision = revision;
      assigned.dose.variety = passport.facts.name;
    }
    if (conflictedPackage.value === packageId) conflictedPackage.value = undefined;
  }

  function confirmPin(row: Row) {
    const pinned = currentPin(row);
    if (!pinned || !pinnedAssignmentChanged(row)) return;
    assignPassport(pinned.passport.id, pinned.passport, pinned);
  }

  function assignPackage(index: number, passport: HopPassport | null) {
    const row = rows.value?.[index];
    if (!row) return;
    const previousId = row.dose.package_id;
    if (passport) {
      const packageId = passport.package.id;
      const pinned = reviewedPackages.value?.[packageId];
      if (
        pinned &&
        rows.value?.some(
          (assigned) => assigned.dose.package_id === packageId && pinnedAssignmentChanged(assigned),
        )
      ) {
        return;
      }
      const revision = pinned ? undefined : passport.revision;
      if (
        conflictedPackage.value !== packageId &&
        previousId === packageId &&
        row.passportRevision === revision &&
        samePassportValue(row.passport, pinned?.passport ?? passport.package)
      ) {
        return;
      }
      row.dose.package_id = packageId;
      assignPassport(packageId, pinned?.passport ?? passport.package, pinned, revision);
    } else {
      delete row.dose.package_id;
      row.passport = undefined;
      row.pinned = undefined;
      row.passportRevision = undefined;
      row.dose.variety = row.source.original.name;
    }
    if (
      conflictedPackage.value === previousId &&
      !rows.value?.some((assigned) => assigned.dose.package_id === previousId)
    )
      conflictedPackage.value = undefined;
  }

  function reviewAgainst(batch: Batch) {
    base.value = batch;
  }

  function markPassportConflict(id: string) {
    conflictedPackage.value = id;
  }

  function adjustable(row: Row) {
    return (
      row.source.correctable &&
      !row.dose.unsupported_amount &&
      (row.source.original.amount?.value ?? 0) > 0
    );
  }

  function applyGrams(grams: readonly (number | null)[], format: (value: number) => string) {
    const current = rows.value;
    if (!current || grams.length !== current.length) return false;
    const next = [...current];
    for (const [index, row] of current.entries()) {
      const proposed = grams[index];
      if (row.dose.unsupported_amount) {
        if (proposed !== null) return false;
        continue;
      }
      if (proposed == null || !Number.isFinite(proposed) || proposed < 0) return false;
      if (proposed === parseDecimal(row.grams)) continue;
      if (!adjustable(row) || !row.dose.in_correction_group) return false;
      next[index] = { ...row, grams: format(proposed), editedGrams: true };
    }
    if (next.some((row, index) => row !== current[index])) rows.value = next;
    return true;
  }

  function closeDraft() {
    rows.value = undefined;
    conflictedPackage.value = undefined;
    base.value = undefined;
  }

  return {
    rows,
    base,
    editorGroups,
    editing,
    additions,
    loadDraft,
    closeDraft,
    reviewAgainst,
    markPassportConflict,
    applyGrams,
    adjustable,
    conflictedPackage,
    assignmentChanged,
    currentPin,
    pinnedAssignmentChanged,
    assignPackage,
    confirmPin,
    packageRevisions,
  };
}
