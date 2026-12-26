import { computed, ref, shallowRef, type Ref } from "vue";
import type BreweryForm from "../../../../shared/forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../../../../shared/forms/models.jsonschema";
import type { useI18n } from "../../../../shared/localization/localization";
import type { Commands } from "../../../../websocket/models.jsonschema";

type Batch = Commands["brewery/batches/get"]["result"];
type CoolingDraft = Commands["brewery/batches/patch_cooling"]["request"]["changes"];

type Patch = { type: "brewery/batches/patch_cooling"; changes: CoolingDraft };
export const coolingNames = new Set(["chiller_type", "use_prechiller"]);
export function useCoolingEditor(
  batch: Readonly<Ref<Batch | undefined>>,
  i18n: ReturnType<typeof useI18n>,
  submit: (command: Patch) => void,
) {
  const coolingFormView = shallowRef<InstanceType<typeof BreweryForm>>();
  const coolingChoice = ref<FormValues[string]>();
  const savedCooling = computed(() => batch.value?.batch.clarifications);
  const prechillerSummary = computed(() => {
    const saved = savedCooling.value;
    if (saved?.chiller_type === "none")
      return i18n.value.t("ui.planning.prechiller_not_applicable");
    if (saved?.use_prechiller === undefined) return i18n.value.t("ui.planning.unknown");
    return i18n.value.t(saved.use_prechiller ? "brew.report.yes" : "brew.report.no");
  });

  function coolingSchema(base: FormDefinition) {
    return base.schema.filter(
      ({ name }) =>
        coolingNames.has(name) &&
        (name !== "use_prechiller" || (coolingChoice.value ?? base.data.chiller_type) !== "none"),
    );
  }

  const coolingForm = computed<FormDefinition | undefined>(() => {
    const base = batch.value?.edit_form;
    if (!base) return undefined;
    const schema = coolingSchema(base);
    return schema.length ? { schema, data: base.data } : undefined;
  });

  function changeCooling(name: string, values: FormValues) {
    const desired = coolingFields(values);
    const changes = coolingChanges.value;
    const field = name === "chiller_type" ? "chiller_type" : "use_prechiller";
    if (field === "chiller_type") {
      coolingChoice.value = values.chiller_type;
      changes.chiller_type = desired.chiller_type ?? null;
    } else changes.use_prechiller = desired.use_prechiller ?? null;
    coolingChanges.value = { ...changes };
    submit({
      type: "brewery/batches/patch_cooling",
      changes: { ...changes },
    });
  }

  const coolingChanges = shallowRef<CoolingDraft>({});
  function coolingFields(values: FormValues): CoolingDraft {
    const { chiller_type, use_prechiller } = values;
    return {
      chiller_type:
        chiller_type === "immersion" ||
        chiller_type === "counterflow" ||
        chiller_type === "plate" ||
        chiller_type === "none"
          ? chiller_type
          : null,
      use_prechiller: typeof use_prechiller === "boolean" ? use_prechiller : null,
    };
  }

  const coolingEditorVersion = ref(0);
  function resetCooling() {
    coolingChanges.value = {};
    coolingChoice.value = undefined;
    coolingEditorVersion.value++;
  }
  return {
    coolingChanges,
    coolingFormView,
    savedCooling,
    prechillerSummary,
    coolingForm,
    changeCooling,
    coolingEditorVersion,
    resetCooling,
  };
}
