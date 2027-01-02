import { computed, ref, shallowRef, type Ref } from "vue";
import type { GrainInput } from "../../session/planning-draft";
import type { Commands } from "../../../../websocket/models.jsonschema";

type Batch = Commands["brewery/batches/get"]["result"];
type GrainChanges = Commands["brewery/batches/patch_grain"]["request"]["changes"];

type Patch = { type: "brewery/batches/patch_grain" } & Omit<
  Commands["brewery/batches/patch_grain"]["request"],
  "batch_id" | "expected_revision"
>;
export function useGrainEditor(
  batch: Readonly<Ref<Batch | undefined>>,
  submit: (command?: Patch) => void,
  blocked: () => boolean,
) {
  type GrainDraft = Pick<
    Commands["brewery/batches/preview_grain"]["request"],
    "milling_indices" | "grain_conditioning"
  >;
  const savedGrainInput = shallowRef<GrainInput>();
  const grainEdited = ref(false);
  const grainFinishing = ref(false);
  const grainEditorVersion = ref(0);
  const grainOutdated = computed(
    () => batch.value?.batch.clarifications?.milling_selection_outdated === true,
  );
  const grainRecipeRevision = computed(() => batch.value?.recipe_revision);
  const savedGrain = computed<GrainDraft>(() => {
    const clarifications = batch.value?.batch.clarifications;
    return {
      milling_indices: clarifications?.milling_indices,
      grain_conditioning: clarifications?.grain_conditioning?.value,
    };
  });

  function changeGrain(draft: GrainDraft, valid: boolean) {
    if (blocked()) return;
    if (!grainEdited.value || !valid || grainFinishing.value) return;
    const changes: GrainChanges = {};
    if (draft.milling_indices !== undefined) changes.milling_indices = draft.milling_indices;
    const conditioning = savedGrainInput.value?.conditioning;
    if (conditioning !== undefined) changes.grain_conditioning = draft.grain_conditioning ?? null;
    grainEdited.value = false;
    submit(
      Object.keys(changes).length
        ? {
            type: "brewery/batches/patch_grain",
            changes,
            expected_recipe_revision: grainRecipeRevision.value!,
          }
        : undefined,
    );
  }

  function editGrainDraft(input: GrainInput) {
    if (blocked()) return;
    savedGrainInput.value = input;
    grainEdited.value = true;
    submit();
  }

  function resetGrain() {
    grainEdited.value = false;
    grainFinishing.value = false;
    savedGrainInput.value = undefined;
    grainEditorVersion.value++;
  }
  return {
    grainEdited,
    grainFinishing,
    grainEditorVersion,
    grainOutdated,
    grainRecipeRevision,
    savedGrain,
    changeGrain,
    editGrainDraft,
    resetGrain,
  };
}
